// L014-collections: array, object and set terms. Expected outcomes are OPA v1.23.0's,
// checked against `opa eval --format json` (bindings compared as values).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rego } from '../src/index.js';

const data = '{"a":[10,20]}';
const input = '{"a":5,"b":6}';
const bindings = (query, extra = {}) => JSON.parse(rego({ query, data, input, ...extra }))
  .map((row) => row.bindings);

test('arrays, objects and sets of scalars and composites', () => {
  assert.deepEqual(bindings('x := [1, "a", [2], {"k": {3}}]'), [{ x: [1, 'a', [2], { k: [3] }] }]);
  assert.deepEqual(bindings('x := []'), [{ x: [] }]);
  assert.deepEqual(bindings('x := {}'), [{ x: {} }]);
  assert.deepEqual(bindings('x := set()'), [{ x: [] }]);
  assert.deepEqual(bindings('x := {{1, 2}, {2, 3}}'), [{ x: [[1, 2], [2, 3]] }]);
  assert.deepEqual(bindings('x := {[1, 2], {"foo": "bar"}, set(), {}}'),
    [{ x: [[1, 2], {}, { foo: 'bar' }, []] }]);
  assert.deepEqual(bindings('x := {2, 1, 2, 1.0}'), [{ x: [1, 2] }]);
});

test('any value as an object key, later duplicate value stands', () => {
  assert.deepEqual(
    bindings('x := {1: "one", true: "t", null: "n", [1]: "arr", {1, 2}: "set"}'),
    [{ x: { null: 'n', true: 't', 1: 'one', '[1]': 'arr', '[1,2]': 'set' } }],
  );
  assert.deepEqual(bindings('x := {1: 2, 1.0: 3}'), [{ x: { 1: 3 } }]);
  assert.deepEqual(bindings('x := {[1, 2]: "a", [1, 2]: "b"}'), [{ x: { '[1,2]': 'b' } }]);
});

test('elements are evaluated, refs bind, undefined is undefined', () => {
  assert.deepEqual(bindings('x := [input.a, input.b]'), [{ x: [5, 6] }]);
  assert.deepEqual(bindings('x := [data.a[i], i]'), [{ i: 0, x: [10, 0] }, { i: 1, x: [20, 1] }]);
  assert.deepEqual(bindings('x := {data.a[i]: i}'), [{ i: 0, x: { 10: 0 } }, { i: 1, x: { 20: 1 } }]);
  assert.deepEqual(bindings('x := [input.missing]'), []);
  assert.deepEqual(bindings('x := {input.missing: 1}'), []);
  assert.deepEqual(bindings('x := {1: input.missing}'), []);
  assert.deepEqual(bindings('x := {input.missing}'), []);
});

test('trailing commas, indexing a collection, mixed braces refuse', () => {
  assert.deepEqual(bindings('x := [1, 2,]'), [{ x: [1, 2] }]);
  assert.deepEqual(bindings('x := {"a": 1,}'), [{ x: { a: 1 } }]);
  assert.deepEqual(bindings('x := [1, 2][0]'), [{ x: 1 }]);
  assert.deepEqual(bindings('x := {"a": 1}.a'), [{ x: 1 }]);
  for (const query of ['x := {1, 2: 3}', 'x := {1: 2, 3}', 'x := [1 2]', 'x := {1: }']) {
    assert.throws(() => rego({ query }), (err) => err.code === 'rego_parse_error');
  }
});
