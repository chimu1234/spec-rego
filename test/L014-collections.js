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

test('variables bind before use, wherever the ref stands', () => {
  assert.deepEqual(bindings('x := [i, data.a[i]]'), [{ i: 0, x: [0, 10] }, { i: 1, x: [1, 20] }]);
  assert.deepEqual(bindings('x := {i: data.a[i]}'), [{ i: 0, x: { 0: 10 } }, { i: 1, x: { 1: 20 } }]);
  assert.deepEqual(bindings('x := [[j, k], {data.a[j]: k}, {data.b[k]: j}]', { data: '{"a":[10,20],"b":{"x":1}}' }),
    [{ j: 0, k: 'x', x: [[0, 'x'], { 10: 'x' }, { 1: 0 }] },
      { j: 1, k: 'x', x: [[1, 'x'], { 20: 'x' }, { 1: 1 }] }]);
});

test('one object entry per key, the overwritten entry unevaluated', () => {
  assert.deepEqual(bindings('x := {"a": input.missing, "a": 2}'), [{ x: { a: 2 } }]);
  assert.deepEqual(bindings('x := {"a": data.a[i], "a": 2}'), [{ x: { a: 2 } }]);
  assert.deepEqual(bindings('{"a": x, "a": y} = {"a": 1}'), [{ y: 1 }]);
  assert.deepEqual(bindings('x := {data.a[0]: 1, 10: 2}'), [{ x: { 10: 1 } }]);
  assert.deepEqual(bindings('x := {10: 2, data.a[0]: 1}'), [{ x: { 10: 1 } }]);
});

test('set() takes no space, a comprehension pipe hands over', () => {
  for (const query of ['x := set ()', 'x := [set ()]']) {
    assert.throws(() => rego({ query }), (err) => err.code === 'rego_parse_error');
  }
  for (const query of ['x := [v | v := 1]', 'x := {v | v := 1}', 'x := {k: v | k := "a"; v := 1}']) {
    assert.throws(() => rego({ query }), (err) => err.code === 'rego_parse_error');
  }
});
