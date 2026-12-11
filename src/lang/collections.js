// L014-collections: Array, object and set terms: `[…]`, `{k: v}`, `{a, b}`, `set()`, any value as a key,
// their elements evaluated (DESIGN.md "Leaves", "The parser", "Values").
//
// Parsing: `[` reads an array term, `{` an object term when the first element is followed by `:` and a set
// term otherwise (`{}` is the empty object; the empty set is `set()`, no space before the parenthesis). A
// `|` after the first element (or an object term's first value) is the comprehension separator and hands
// over to that leaf, unless what follows is a union element in a longer list (`[{1} | {2}, 3]`); an infix
// first element (`[1 + 2 | true]`) likewise keeps the `|` as union. An object term keeps one entry per
// key: of two entries whose keys are the same term, or ground keys of equal value, the later value stands
// and the earlier entry is not evaluated, as OPA's parser builds it.
//
// Evaluation: elements are evaluated in an order that binds variables before use, as OPA's compiler
// rewrites refs inside a collection ahead of the variables they bind (`[i, data.a[i]]`, `{i: data.a[i]}`);
// otherwise left to right, each under the env the ones before it bound, one value per combination. An
// undefined element makes that combination undefined: no pair at all, never a partial collection. Of two
// object entries with equal keys the non-ground key's value stands over a ground key's. A set's elements
// may be any value, composites included, and equal elements are one element. Equality is by value
// throughout, so `1` and `1.0` are the same key and the same element, and the first spelling stands.

import { evaluate, intercept } from '../core/eval.js';
import { defineNode, defineSyntax, syntaxOf } from '../core/registry.js';
import { arrayOf, keyOf, objectOf, setOf } from '../core/value.js';

function comprehension(p, kind, first, tok) {
  const fn = syntaxOf('comprehension', kind);
  if (fn === undefined) p.fail('comprehensions are not supported here');
  return fn(p, first, tok);
}

// The ground value of a term, or undefined when it is not ground (a ground value never is).
function groundValue(term) {
  if (term.kind === 'Scalar') return term.value;
  if (term.kind === 'ArrayTerm' || term.kind === 'SetTerm') {
    const values = term.items.map(groundValue);
    if (values.some((v) => v === undefined)) return undefined;
    return term.kind === 'ArrayTerm' ? arrayOf(values) : setOf(values);
  }
  if (term.kind === 'ObjectTerm') {
    const pairs = term.entries.map(([k, v]) => [groundValue(k), groundValue(v)]);
    if (pairs.some(([k, v]) => k === undefined || v === undefined)) return undefined;
    return objectOf(pairs);
  }
  return undefined;
}

// A structural key of a term: two key terms with the same key are the same term, spelling aside.
function termKey(term) {
  switch (term.kind) {
    case 'Scalar': return `scalar:${keyOf(term.value)}`;
    case 'Var': return `var:${term.name}`;
    case 'Ref': return `ref:${termKey(term.head)}[${term.path.map(termKey).join(',')}]`;
    case 'Call': return `call:${term.fn.text}(${term.args.map(termKey).join(',')})`;
    case 'ArrayTerm': return `array:[${term.items.map(termKey).join(',')}]`;
    case 'SetTerm': return `set:{${term.items.map(termKey).join(',')}}`;
    case 'ObjectTerm':
      return `object:{${term.entries.map(([k, v]) => `${termKey(k)}:${termKey(v)}`).join(',')}}`;
    default: return `${term.kind}:${term.text}`;
  }
}

function dedupeEntries(entries) {
  const kept = [];
  const seen = new Map();
  for (const [key, value] of entries) {
    const ground = groundValue(key);
    const id = ground !== undefined ? `ground:${keyOf(ground)}` : `term:${termKey(key)}`;
    const at = seen.get(id);
    if (at === undefined) { seen.set(id, kept.length); kept.push([key, value]); }
    else kept[at] = [kept[at][0], value];
  }
  return kept;
}

const LOW_INFIX = new Set(['==', '!=', '<', '<=', '>', '>=', 'in']);

// Whether the tokens from `mark` to here are one parenthesised term.
function parenthesised(p, mark) {
  if (p.peek(mark.pos - p.pos).value !== '(') return false;
  let depth = 0;
  for (let i = mark.pos - p.pos; i < 0; i += 1) {
    const value = p.peek(i).value;
    if (value === '(' || value === '[' || value === '{') depth += 1;
    else if (value === ')' || value === ']' || value === '}') depth -= 1;
    if (depth === 0) return i === -1;
  }
  return false;
}

// The first element of a collection (or an object term's first value): the term, and whether a
// comprehension separator `|` follows it, consumed. The element is first read stopping at `|` and at the
// looser infix operators; a looser operator, or an infix element, means the whole element is an ordinary
// term, union included. A `|` whose right side is one term of a longer list is union too; anything else
// (a body with `:=` or `;`, or the close straight after one term) is a comprehension.
function firstTerm(p) {
  const mark = p.mark();
  const term = p.parseTerm(31);
  if (LOW_INFIX.has(p.peek().value)) {
    p.reset(mark);
    return { term: p.parseTerm(0), pipe: false };
  }
  if (!p.at('|')) return { term, pipe: false };
  if (term.infix != null && !parenthesised(p, mark)) {
    p.reset(mark);
    return { term: p.parseTerm(0), pipe: false };
  }
  try {
    p.reset(mark);
    const full = p.parseTerm(0);
    if (p.at(',')) return { term: full, pipe: false };
  } catch (err) {
    if (err?.code !== 'rego_parse_error') throw err;
  }
  p.reset(mark);
  const first = p.parseTerm(31);
  p.expect('|');
  return { term: first, pipe: true };
}

// The elements after `first`, up to `close`: comma-separated terms, a trailing comma allowed.
function restItems(p, first, close) {
  const items = [first];
  while (p.accept(',')) {
    if (p.accept(close)) return items;
    items.push(p.parseTerm(0));
  }
  p.expect(close);
  return items;
}

function parseArray(p, tok) {
  if (p.accept(']')) return { kind: 'ArrayTerm', text: p.text(tok), items: [] };
  const { term, pipe } = firstTerm(p);
  if (pipe) return comprehension(p, 'array', term, tok);
  return { kind: 'ArrayTerm', text: p.text(tok), items: restItems(p, term, ']') };
}

function parseObject(p, tok, firstKey) {
  const { term: firstValue, pipe } = firstTerm(p);
  if (pipe) return comprehension(p, 'object', [firstKey, firstValue], tok);
  const entries = [[firstKey, firstValue]];
  while (p.accept(',')) {
    if (p.accept('}')) return { kind: 'ObjectTerm', text: p.text(tok), entries: dedupeEntries(entries) };
    const key = p.parseTerm(0);
    p.expect(':');
    entries.push([key, p.parseTerm(0)]);
  }
  p.expect('}');
  return { kind: 'ObjectTerm', text: p.text(tok), entries: dedupeEntries(entries) };
}

function parseBrace(p, tok) {
  if (p.accept('}')) return { kind: 'ObjectTerm', text: p.text(tok), entries: [] };
  const { term: first, pipe } = firstTerm(p);
  if (pipe) return comprehension(p, 'set', first, tok);
  if (p.accept(':')) return parseObject(p, tok, first);
  return { kind: 'SetTerm', text: p.text(tok), items: restItems(p, first, '}') };
}

function parseEmptySet(p, tok) {
  if (!p.adjacent()) p.fail('unexpected ) token');
  p.expect('(');
  p.expect(')');
  return { kind: 'SetTerm', text: p.text(tok), items: [] };
}

defineSyntax('term', '[', parseArray);
defineSyntax('term', '{', parseBrace);
defineSyntax('term', 'set()', parseEmptySet);

// The variables a term uses (`required`) and the ones a ref inside it binds (`bound`): a variable in a
// ref's path binds; a ref's head variable and every other variable must already be bound.
function collectVars(root, required, bound) {
  const stack = [root];
  while (stack.length > 0) {
    const term = stack.pop();
    switch (term.kind) {
      case 'Var':
        if (!term.name.startsWith('_$')) required.add(term.name);
        break;
      case 'Ref': {
        if (term.head.kind === 'Var') {
          if (term.head.name !== 'data' && term.head.name !== 'input') required.add(term.head.name);
        } else stack.push(term.head);
        for (const seg of term.path) {
          if (seg.kind === 'Var') bound.add(seg.name);
          else stack.push(seg);
        }
        break;
      }
      case 'Call': stack.push(...term.args); break;
      case 'ArrayTerm':
      case 'SetTerm': stack.push(...term.items); break;
      case 'ObjectTerm': for (const [k, v] of term.entries) stack.push(k, v); break;
      default: break;
    }
  }
}

function requiredVars(term) {
  const required = new Set();
  const bound = new Set();
  collectVars(term, required, bound);
  for (const name of bound) required.delete(name);
  return [...required];
}

// The refs inside `terms` whose path binds a variable, in reading order, each once: OPA's compiler
// extracts such refs ahead of the term, so a variable one sibling binds is bound for every other.
function binderRefs(terms) {
  const refs = [];
  const seen = new Set();
  const stack = [...terms].reverse();
  while (stack.length > 0) {
    const term = stack.pop();
    if (term.kind === 'Ref') {
      if (term.path.some((seg) => seg.kind === 'Var') && !seen.has(termKey(term))) {
        seen.add(termKey(term));
        refs.push(term);
      }
      if (term.head.kind !== 'Var') stack.push(term.head);
      stack.push(...[...term.path].reverse());
    } else if (term.kind === 'Call') stack.push(...[...term.args].reverse());
    else if (term.kind === 'ArrayTerm' || term.kind === 'SetTerm') stack.push(...[...term.items].reverse());
    else if (term.kind === 'ObjectTerm') stack.push(...term.entries.flatMap(([k, v]) => [v, k]).reverse());
  }
  return refs;
}

// The [values, env] pairs of evaluating every term of `terms`: the binder refs first, then at each step
// the first remaining term whose required variables are bound, else the first remaining term.
function* evalTerms(terms, env) {
  const positions = terms.map((term, index) => ({ term, index, required: requiredVars(term) }));
  yield* evalBinders(binderRefs(terms), 0, env, positions, terms.length);
}

function* evalBinders(refs, index, env, positions, count) {
  if (index === refs.length) yield* evalPositions([...positions], env, new Array(count));
  else for (const [, e] of evaluate(refs[index], env)) yield* evalBinders(refs, index + 1, e, positions, count);
}

function* evalPositions(positions, env, values) {
  const stack = [{ positions, env, values, iter: null, index: -1 }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.iter === null && frame.positions.length === 0) {
      stack.pop();
      yield [frame.values, frame.env];
      continue;
    }
    if (frame.iter === null) {
      let at = frame.positions.findIndex(({ required }) => required.every((n) => frame.env.isBound(n)));
      if (at === -1) at = 0;
      const [{ term, index }] = frame.positions.splice(at, 1);
      frame.index = index;
      frame.iter = evaluate(term, frame.env)[Symbol.iterator]();
    }
    const step = frame.iter.next();
    if (step.done) { stack.pop(); continue; }
    const [value, e] = step.value;
    const next = [...frame.values];
    next[frame.index] = value;
    stack.push({ positions: [...frame.positions], env: e, values: next, iter: null, index: -1 });
  }
}

function* evalArray(term, env) {
  for (const [values, e] of evalTerms(term.items, env)) yield [arrayOf(values), e];
}

function* evalSet(term, env) {
  for (const [values, e] of evalTerms(term.items, env)) yield [setOf(values), e];
}

function* evalObject(term, env) {
  const terms = term.entries.flatMap(([k, v]) => [k, v]);
  for (const [values, e] of evalTerms(terms, env)) {
    const pairs = term.entries.map((entry, i) => ({
      pair: [values[2 * i], values[2 * i + 1]],
      // A non-ground key's entry stands over a ground key's; then by key term text, as OPA orders keys.
      rank: groundValue(entry[0]) === undefined ? 1 : 0,
      text: entry[0].text,
    }));
    pairs.sort((a, b) => a.rank - b.rank || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
    yield [objectOf(pairs.map(({ pair }) => pair)), e];
  }
}

defineNode('ArrayTerm', evalArray);
defineNode('ObjectTerm', evalObject);
defineNode('SetTerm', evalSet);

// The core evaluates collection terms as a stopgap (its set skips composites); these take over.
intercept('node', 'ArrayTerm', (term, env) => evalArray(term, env));
intercept('node', 'ObjectTerm', (term, env) => evalObject(term, env));
intercept('node', 'SetTerm', (term, env) => evalSet(term, env));
