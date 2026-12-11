// L028-object-compr: object comprehensions `{k: v | body}` and their key conflict (DESIGN.md "Leaves").
// Expected outcomes are OPA v1.23.0's.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rego } from '../src/index.js';

const bindings = (query, extra = {}) =>
  JSON.parse(rego({ query, ...extra })).map((row) => JSON.stringify(row.bindings ?? {}));

function throws(query, code, message) {
  assert.throws(() => rego({ query }), (err) => {
    assert.deepEqual([err.name, err.code, err.message], ['RegoError', code, message]);
    return true;
  });
}

test('entries from every way the body holds', () => {
  assert.deepEqual(bindings('y := {k: v | k := "a"; v := 1}'), ['{"y":{"a":1}}']);
  assert.deepEqual(bindings('y := {k: v | [k, v] = [["b",2],["a",1]][_]}'), ['{"y":{"a":1,"b":2}}']);
  assert.deepEqual(bindings('y := {k: v | k = [1,2,3][_]; v = k}'), ['{"y":{"1":1,"2":2,"3":3}}']);
  assert.deepEqual(bindings('y := {"a": 1 | false}'), ['{"y":{}}']);
  assert.deepEqual(bindings('y := {k: v | k := "a"; v := input.x}'), ['{"y":{}}']);
  assert.deepEqual(bindings('y := {[1,2][_]: 3 | true}'), ['{"y":{"1":3,"2":3}}']);
  assert.deepEqual(bindings('y := {{1,2}: "s" | true}'), ['{"y":{"[1,2]":"s"}}']);
  assert.deepEqual(bindings('y := {k: {x: x | x = [1,2][_]} | k := "a"}'), ['{"y":{"a":{"1":1,"2":2}}}']);
});

test('equal keys: one entry, or the conflict', () => {
  assert.deepEqual(bindings('y := {k: v | [k, v] = [["a",1],["a",1]][_]}'), ['{"y":{"a":1}}']);
  assert.deepEqual(bindings('y := {k: v | [k, v] = [[1.0,"a"],[1,"a"]][_]}'), ['{"y":{"1.0":"a"}}']);
  throws('y := {k: v | [k, v] = [[1,"a"],[1,"b"]][_]}', 'eval_conflict_error', 'object keys must be unique');
  throws('y := {"a": [1,2][_] | true}', 'eval_conflict_error', 'object keys must be unique');
});

test('scope: declared names are its own, the rest is captured', () => {
  assert.deepEqual(bindings('x := 1; y := {k: v | x := 2; k := "a"; v := x}'), ['{"x":1,"y":{"a":2}}']);
  assert.deepEqual(bindings('x := 1; y := {k: v | k := "a"; v := x}'), ['{"x":1,"y":{"a":1}}']);
  assert.deepEqual(bindings('x := 1; y := {k: v | x = 2; k := "a"; v := 3}'), ['{"x":1,"y":{}}']);
  assert.deepEqual(bindings('k := "outer"; y := {k: 1 | some k; k = "inner"}'), ['{"k":"outer","y":{"inner":1}}']);
  assert.deepEqual(bindings('y := {k: v | x := 1; k := "a"; v := x}; x = 2'), ['{"x":2,"y":{"a":1}}']);
});

test('the locals errors of its own scope', () => {
  throws('y := {k: 1 | }', 'rego_parse_error', 'unexpected } token');
  throws('y := {k: v | k := "a"; v := 1; k := "b"}', 'rego_compile_error', 'var k assigned above');
  throws('y := {k: v | k = "a"; k := "b"; v = 1}', 'rego_compile_error', 'var k referenced above');
  throws('y := {k: v | some k; k := "a"; v := 1}', 'rego_compile_error', 'var k declared above');
  throws('y := {k: v | some k; some k; k = "a"; v = 1}', 'rego_compile_error', 'var k declared above');
});
