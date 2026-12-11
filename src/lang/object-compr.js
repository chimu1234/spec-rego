// L028-object-compr: Object comprehensions `{k: v | body}` and their key conflict (DESIGN.md "Leaves").
//
// The body is evaluated under the variables bound around the comprehension, save the ones the comprehension
// itself declares (`:=`, `some`, `some … in`): those are its own, shadowing any outer name, and nothing the
// body binds is seen outside. For every way the body holds, the key term and then the value term are
// evaluated under that solution's bindings, each as many values as it takes; every pair is an entry. A body
// that never holds, or a key or value undefined for a solution, contributes nothing. Two entries with equal
// keys and different values are OPA's `eval_conflict_error`, `object keys must be unique`; equal keys with
// equal values are one entry, under the first key's spelling.

import { patternNames } from '../core/ast.js';
import { walk } from '../core/ast-walk.js';
import { afterStages } from '../core/compile.js';
import { Env } from '../core/env.js';
import { CODES, compileErrors, regoError } from '../core/errors.js';
import { evalBody, evaluate } from '../core/eval.js';
import { defineNode, defineSyntax } from '../core/registry.js';
import { equal, keyOf, objectOf } from '../core/value.js';

const CLOSURES = new Set(['ArrayCompr', 'SetCompr', 'ObjectCompr', 'Every']);

const isAssign = (node) =>
  node.kind === 'Expr' && !node.negated && node.term.kind === 'Call' && node.term.args.length === 2 &&
  (node.term.infix === ':=' || (node.term.fn.kind === 'Ref' && node.term.fn.head.name === 'assign' &&
    node.term.fn.path.length === 0));

// The names `node` declares in this comprehension's scope: a `:=` target's pattern, a `some`'s variables, a
// `some … in`'s key and value patterns. A nested comprehension or `every` declares in its own scope, and a
// negated literal declares nothing here.
function declaredIn(node, names) {
  if (CLOSURES.has(node.kind) || node.negated) return false;
  if (isAssign(node)) for (const name of patternNames(node.term.args[0])) names.add(name);
  else if (node.kind === 'Some') for (const v of node.vars) names.add(v.name);
  else if (node.kind === 'SomeIn') {
    for (const term of [node.key, node.value]) {
      if (term !== null && term !== undefined) for (const name of patternNames(term)) names.add(name);
    }
  }
  return true;
}

const declaredCache = new WeakMap();

// The names the comprehension `node` declares as its own.
function declared(node) {
  if (!declaredCache.has(node)) {
    const names = new Set();
    walk([...node.body, node.key, node.value], (inner) => declaredIn(inner, names));
    declaredCache.set(node, names);
  }
  return declaredCache.get(node);
}

// `env` with the comprehension's own names unbound: what the body starts from.
function innerEnv(node, env) {
  const own = declared(node);
  if (own.size === 0) return env;
  let inner = Env.of(env.ctx);
  for (const name of env.names()) if (!own.has(name)) inner = inner.bind(name, env.lookup(name));
  return inner;
}

function* evalObjectCompr(node, env) {
  const pairs = [];
  const seen = new Map();
  for (const solution of evalBody(node.body, innerEnv(node, env))) {
    for (const [key, keyEnv] of evaluate(node.key, solution)) {
      for (const [value] of evaluate(node.value, keyEnv)) {
        const id = keyOf(key);
        if (seen.has(id) && !equal(seen.get(id), value)) {
          throw regoError(CODES.evalConflict, 'object keys must be unique');
        }
        if (!seen.has(id)) {
          seen.set(id, value);
          pairs.push([key, value]);
        }
      }
    }
  }
  yield [objectOf(pairs), env];
}

// `{k: v | body}`, the first entry read and the `|` consumed by the collections leaf. An empty body is
// OPA's parse error, as is a body that is a list instead: the collections leaf reads that `|` as the
// operator when a comma follows the failure.
function parseObjectCompr(p, [key, value], open) {
  if (p.at('}')) p.fail('unexpected } token');
  const body = p.parseBody('}');
  return { kind: 'ObjectCompr', text: p.text(open), key, value, body };
}

defineSyntax('comprehension', 'object', parseObjectCompr);
defineNode('ObjectCompr', evalObjectCompr);

// The compile errors OPA's rewriteLocalVars raises for a comprehension's own scope, which the landed locals
// stage's check does not reach inside one: a name assigned or declared after it was assigned, declared or
// referenced above in the body. References inside a nested comprehension or `every` body are that scope's,
// not this one's; the head sees the body's locals, so its references come after them all.

// The variable nodes of `term` that a `:=` or `some … in` pattern declares.
function patternVars(term, out = new Set()) {
  if (term.kind === 'Var') out.add(term);
  else if (term.kind === 'ArrayTerm') for (const item of term.items) patternVars(item, out);
  else if (term.kind === 'ObjectTerm') for (const [, value] of term.entries) patternVars(value, out);
  return out;
}

// The names referenced under `roots` in this scope, in order, a call's function name not one of them.
function references(roots, skip = new Set()) {
  const names = [];
  walk(roots, (node) => {
    if (CLOSURES.has(node.kind)) {
      if (node.kind === 'Every') names.push(...references([node.domain], skip));
      return false;
    }
    if (node.kind === 'Call' && node.fn.head?.kind === 'Var') skip.add(node.fn.head);
    if (node.kind === 'Ref' && node.path.length === 0 && node.head.kind === 'Var' &&
      (node.head.name === 'data' || node.head.name === 'input')) skip.add(node.head);
    for (const mod of node.with ?? []) walk([mod.target], (inner) => { skip.add(inner); return true; });
    if (node.kind === 'Var' && !skip.has(node) && !node.name.startsWith('_$')) names.push(node.name);
    return true;
  });
  return names;
}

function checkScope(node, errors) {
  const state = new Map();
  const refer = (names) => {
    for (const name of names) if (!state.has(name)) state.set(name, 'referenced');
  };
  const declare = (name, as) => {
    if (name.startsWith('_$')) return;
    const before = state.get(name);
    if (before !== undefined) errors.push({ code: CODES.compile, message: `var ${name} ${before} above` });
    else state.set(name, as);
  };
  for (const literal of node.body) {
    if (isAssign(literal)) {
      const [target, value] = literal.term.args;
      refer(references([value, ...(literal.with ?? []).map((mod) => mod.value)]));
      refer(references([target], patternVars(target)));
      for (const name of patternNames(target)) declare(name, 'assigned');
    } else if (literal.kind === 'Some' && !literal.negated) {
      for (const v of literal.vars) declare(v.name, 'declared');
    } else if (literal.kind === 'SomeIn' && !literal.negated) {
      refer(references([literal.domain]));
      for (const term of [literal.key, literal.value]) {
        if (term !== null && term !== undefined) for (const name of patternNames(term)) declare(name, 'declared');
      }
    } else {
      refer(references([literal]));
    }
  }
}

afterStages((program) => {
  const errors = [];
  walk([...program.modules, ...program.query], (node) => {
    if (node.kind === 'ObjectCompr') checkScope(node, errors);
    return true;
  });
  if (errors.length > 0) throw compileErrors(errors);
});
