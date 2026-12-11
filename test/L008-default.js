// L008-default: default rules and functions. Expected outcomes are OPA v1.23.0's,
// checked against `opa eval --format json` (bindings compared as values).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rego } from '../src/index.js';

const bindings = (modules, query = 'data.t.p = x', extra = {}) => JSON.parse(
  rego({ modules: Array.isArray(modules) ? modules : [modules], query, ...extra }),
).map((row) => row.bindings);

test('a default on its own answers, in every form', () => {
  assert.deepEqual(bindings('package t\ndefault p := 1\n'), [{ x: 1 }]);
  assert.deepEqual(bindings('package t\ndefault p = 1\n'), [{ x: 1 }]);
  assert.deepEqual(bindings('package t\ndefault p\n'), [{ x: true }]);
  assert.deepEqual(bindings('package t\ndefault p := false\n'), [{ x: false }]);
  assert.deepEqual(bindings('package t\ndefault p.q := 1\n'), [{ x: { q: 1 } }]);
});

test('a definition that answers wins; undefined definitions fall back', () => {
  const mod = 'package t\ndefault p = 1\np := 2 if { input.x }\n';
  assert.deepEqual(bindings(mod, 'data.t.p = x', { input: '{"x":true}' }), [{ x: 2 }]);
  assert.deepEqual(bindings(mod, 'data.t.p = x', { input: '{"x":false}' }), [{ x: 1 }]);
  const read = 'package t\ndefault p = 1\np := 2 if { input.x }\nq := data.t.p\n';
  assert.deepEqual(bindings(read, 'data.t.q = x', { input: '{"x":false}' }), [{ x: 1 }]);
});

test('a function default answers the tuples no definition does', () => {
  const mod = 'package t\ndefault f(x) := 0\nf(x) := 1 if { x > 0 }\n';
  assert.deepEqual(bindings(mod, 'x := data.t.f(-1)'), [{ x: 0 }]);
  assert.deepEqual(bindings(mod, 'x := data.t.f(data.a[i])', { data: '{"a":[1,-1]}' }),
    [{ i: 0, x: 1 }, { i: 1, x: 0 }]);
});

test('two defaults on one path are OPA\u2019s compile error', () => {
  assert.throws(
    () => rego({ modules: ['package t\ndefault p := 1\ndefault p := 2\n'], query: 'data.t.p = x' }),
    (err) => err.code === 'rego_type_error'
      && err.message === 'multiple default rules data.t.p found at module-0.rego:2, module-0.rego:3',
  );
});
