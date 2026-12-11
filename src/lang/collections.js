// L014-collections: Array, object and set terms: `[…]`, `{k: v}`, `{a, b}`, `set()`, any
// value as a key, their elements evaluated (DESIGN.md "Leaves", "The parser", "Values").
//
// Parsing: `[` reads an array term, `{` reads an object term when the first element is
// followed by `:` and a set term otherwise (`{}` is the empty object; the empty set is
// `set()`), and `set()` is the empty set. A `|` after the first element hands the term to
// the comprehension leaf that owns it, exactly as the parser core's stopgap did. Elements
// are full terms, so nested collections, refs, calls and operators all stand inside.
//
// Evaluation: elements are evaluated left to right, each under the env the ones before it
// bound (a ref with an unbound variable inside a collection binds it, once per key), and
// the collection takes one value per combination. An element that is undefined makes that
// combination undefined: no pair at all, never a partial collection. An object's keys may
// be any value; of two entries with equal keys the later value stands under the first
// key's spelling, as OPA v1.23.0 builds the object. A set's elements may be any value too, composites included, and equal
// elements are one element. Equality is by value throughout, so `1` and `1.0` are the
// same key and the same element, and the first spelling stands.

import { evaluate, intercept } from '../core/eval.js';
import { defineNode, defineSyntax, syntaxOf } from '../core/registry.js';
import { arrayOf, objectOf, setOf } from '../core/value.js';

function comprehension(p, kind, first, tok) {
  const fn = syntaxOf('comprehension', kind);
  if (fn === undefined) p.fail('comprehensions are not supported here');
  return fn(p, first, tok);
}

// The elements after `first`, up to `close`: comma-separated terms, a trailing comma
// allowed, as OPA's parser reads a collection.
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
  const first = p.parseTerm(0);
  if (p.accept('|')) return comprehension(p, 'array', first, tok);
  return { kind: 'ArrayTerm', text: p.text(tok), items: restItems(p, first, ']') };
}

function parseObject(p, tok, firstKey) {
  const first = [firstKey, p.parseTerm(0)];
  if (p.accept('|')) return comprehension(p, 'object', first, tok);
  const entries = [first];
  while (p.accept(',')) {
    if (p.accept('}')) return { kind: 'ObjectTerm', text: p.text(tok), entries };
    const key = p.parseTerm(0);
    p.expect(':');
    entries.push([key, p.parseTerm(0)]);
  }
  p.expect('}');
  return { kind: 'ObjectTerm', text: p.text(tok), entries };
}

function parseBrace(p, tok) {
  if (p.accept('}')) return { kind: 'ObjectTerm', text: p.text(tok), entries: [] };
  const first = p.parseTerm(0);
  if (p.accept(':')) return parseObject(p, tok, first);
  if (p.accept('|')) return comprehension(p, 'set', first, tok);
  return { kind: 'SetTerm', text: p.text(tok), items: restItems(p, first, '}') };
}

function parseEmptySet(p, tok) {
  p.expect('(');
  p.expect(')');
  return { kind: 'SetTerm', text: p.text(tok), items: [] };
}

defineSyntax('term', '[', parseArray);
defineSyntax('term', '{', parseBrace);
defineSyntax('term', 'set()', parseEmptySet);

// The [values, env] pairs of evaluating every term of `items` left to right.
function* evalItems(items, env, index, acc) {
  if (index === items.length) {
    yield [acc, env];
    return;
  }
  for (const [value, e] of evaluate(items[index], env)) {
    yield* evalItems(items, e, index + 1, [...acc, value]);
  }
}

function* evalArray(term, env) {
  for (const [values, e] of evalItems(term.items, env, 0, [])) yield [arrayOf(values), e];
}

function* evalSet(term, env) {
  for (const [values, e] of evalItems(term.items, env, 0, [])) yield [setOf(values), e];
}

// The [pairs, env] pairs of an object term's entries, key then value, entry by entry.
function* evalEntries(entries, env, index, acc) {
  if (index === entries.length) {
    yield [acc, env];
    return;
  }
  const [keyTerm, valueTerm] = entries[index];
  for (const [key, e1] of evaluate(keyTerm, env)) {
    for (const [value, e2] of evaluate(valueTerm, e1)) {
      yield* evalEntries(entries, e2, index + 1, [...acc, [key, value]]);
    }
  }
}

function* evalObject(term, env) {
  for (const [pairs, e] of evalEntries(term.entries, env, 0, [])) yield [objectOf(pairs), e];
}

defineNode('ArrayTerm', evalArray);
defineNode('ObjectTerm', evalObject);
defineNode('SetTerm', evalSet);

// The core evaluates collection terms itself as a stopgap (its set skips composite
// elements, which is not OPA's answer); this leaf's evaluators take the three kinds over.
intercept('node', 'ArrayTerm', (term, env) => evalArray(term, env));
intercept('node', 'ObjectTerm', (term, env) => evalObject(term, env));
intercept('node', 'SetTerm', (term, env) => evalSet(term, env));
