// L008-default: `default` rules and functions: the value when every definition is
// undefined (DESIGN.md "Leaves", "Rules and documents").
//
// A default rule's value is a ground term (the parser refuses a ref, a var or a call in
// it, and a body): `default p := v`, `default p = v` and the bare `default p` (true) all
// answer when no definition of the complete rule set does, including a default standing
// on its own with no definition beside it and one at a ground multi-segment head
// (`default p.q := 1`). A definition that answers wins over the default, and a conflict
// among definitions is still the conflict error: the default never masks either. Two
// defaults on one path are OPA's compile error, in OPA's words.
//
// The complete leaf answers an assigned default beside real definitions; the rest is
// this leaf's. It registers the `default` rule entry DESIGN.md gives it and wraps the
// complete entry's value: an undefined answer from a rule set holding a default is the
// default's value instead, cached on the context like any rule value. A function
// default answers through the function leaf when it lands; until then a function rule
// set is that leaf's stub, as before.

import { afterStages } from '../core/compile.js';
import { Env } from '../core/env.js';
import { CODES, compileErrors } from '../core/errors.js';
import { treeNodeAt } from '../compiler/modules.js';
import { evalBody, evaluate, intercept, match } from '../core/eval.js';
import { defineRule, ruleOf } from '../core/registry.js';
import { refPathText } from '../core/text.js';
import { isArray, isObject, isSet } from '../core/value.js';

// The default rule's value: its head term under its (empty) body, or true when bare.
function defaultValue(rs, ctx) {
  const rule = rs.default;
  if (rule === null || rule === undefined) return undefined;
  for (const env of evalBody(rule.body, Env.of(ctx))) {
    if (rule.value === null) return true;
    for (const [value] of evaluate(rule.value, env)) return value;
  }
  return undefined;
}

defineRule('default', { value: defaultValue });

const complete = ruleOf('complete');
if (complete !== null && typeof complete === 'object' && typeof complete.value === 'function') {
  const completeValue = complete.value;
  complete.value = (rs, ctx) => {
    const value = completeValue(rs, ctx);
    if (value !== undefined || rs.default === null) return value;
    const fallback = defaultValue(rs, ctx);
    ctx.cache.set(rs, fallback);
    return fallback;
  };
}

// Every rule set of the tree, in path order as the tree holds them.
function* ruleSets(node) {
  if (node.rules !== null) yield node.rules;
  for (const child of node.children.values()) yield* ruleSets(child);
}

afterStages((program) => {
  if (program.tree === null) return;
  const errors = [];
  for (const rs of ruleSets(program.tree)) {
    if (rs.defaults.length > 1) {
      const at = rs.defaults.map((rule) => `module-${rule.module}.rego:${rule.line}`).join(', ');
      errors.push({
        code: CODES.type,
        message: `multiple default rules ${refPathText(rs.path)} found at ${at}`,
      });
    }
  }
  if (errors.length > 0) throw compileErrors(errors);
});

// A call of a function with a default: every answer the definitions give, and the
// default's value for an argument tuple they leave undefined.
function* evalArgs(terms, env, index, acc) {
  if (index === terms.length) {
    yield [acc, env];
    return;
  }
  for (const [value, e] of evaluate(terms[index], env)) {
    yield* evalArgs(terms, e, index + 1, [...acc, value]);
  }
}

function* matchArgs(patterns, vals, env, index) {
  if (index === patterns.length) {
    yield env;
    return;
  }
  for (const e of match(patterns[index], vals[index], env)) {
    yield* matchArgs(patterns, vals, e, index + 1);
  }
}

// Whether any definition of the function answers on `vals` (its value is the function
// leaf's to give; here only existence decides the default).
function definitionAnswers(rs, vals, ctx) {
  for (const rule of rs.rules) {
    for (const e1 of matchArgs(rule.args ?? [], vals, Env.of(ctx), 0)) {
      for (const e2 of evalBody(rule.body, e1)) {
        if (rule.value === null) return true;
        for (const _pair of evaluate(rule.value, e2)) return true;
      }
    }
  }
  return false;
}

function* callWithDefault(node, env, next) {
  const rs = node.target?.kind === 'function'
    ? treeNodeAt(env.ctx.program.tree, node.target.path)?.rules
    : null;
  if (!rs || rs.default === null) {
    yield* next();
    return;
  }
  const arity = rs.rules[0]?.args?.length ?? rs.default.args?.length ?? 0;
  const hasOut = node.args.length === arity + 1;
  if (node.args.length !== arity && !hasOut) {
    yield* next();
    return;
  }
  yield* next();
  const inputTerms = hasOut ? node.args.slice(0, arity) : node.args;
  const outputTerm = hasOut ? node.args[arity] : null;
  const value = defaultValue(rs, env.ctx);
  if (value === undefined) return;
  for (const [vals, e] of evalArgs(inputTerms, env, 0, [])) {
    if (definitionAnswers(rs, vals, e.ctx)) continue;
    if (outputTerm === null) yield [value, e];
    else for (const e2 of match(outputTerm, value, e)) yield [true, e2];
  }
}

intercept('node', 'Call', callWithDefault);

// A ground ref into a default-only complete rule set, read from inside another rule:
// the complete leaf's demand trampoline computes such a set without this leaf's
// wrapper, so the ref answers the default itself when the ordinary walk gives nothing
// (or demands the set). A set with definitions is left to the trampoline, whose
// restart then reaches the wrapper above.
function stepInto(value, key) {
  if (isArray(value)) {
    const idx = typeof key === 'object' && key !== null && 'text' in key ? Number(key.text) : -1;
    return Number.isInteger(idx) && idx >= 0 && idx < value.length ? value[idx] : undefined;
  }
  if (isObject(value)) return value.get(key);
  if (isSet(value)) return value.has(key) ? key : undefined;
  return undefined;
}

function* refWithDefault(node, env, next) {
  const ground = node.head?.kind === 'Var' && node.head.name === 'data'
    && node.path.every((seg) => seg.kind === 'Scalar');
  if (!ground) {
    yield* next();
    return;
  }
  const path = node.path.map((seg) => seg.value);
  let rs = null;
  let rest = [];
  for (let n = path.length; n > 0; n -= 1) {
    const found = treeNodeAt(env.ctx.program.tree, path.slice(0, n))?.rules;
    if (found) {
      rs = found;
      rest = path.slice(n);
      break;
    }
  }
  if (!rs || rs.kind !== 'complete' || rs.default === null) {
    yield* next();
    return;
  }
  let answered = false;
  try {
    for (const pair of next()) {
      answered = true;
      yield pair;
    }
  } catch (err) {
    // A demand for a set with definitions belongs to the trampoline; only a
    // default-only set, whose value is already known, answers here.
    if (err?.rs !== rs || rs.rules.length > 0) throw err;
  }
  if (answered) return;
  let value = defaultValue(rs, env.ctx);
  for (const key of rest) {
    if (value === undefined) return;
    value = stepInto(value, key);
  }
  if (value !== undefined) yield [value, env];
}

intercept('node', 'Ref', refWithDefault);
