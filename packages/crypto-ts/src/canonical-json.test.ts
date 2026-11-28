import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalJson, type JsonValue } from "./canonical-json.ts";
import { hasCode, loadVector } from "./test-support.ts";

interface Case {
  readonly name: string;
  readonly input: string;
  readonly canonical: string;
}

const vectors = loadVector("canonical-json") as {
  valid: readonly Case[];
  invalid: readonly Omit<Case, "canonical">[];
};

const parse = (text: string): JsonValue => JSON.parse(text) as JsonValue;

test("canonical json matches shared vectors", () => {
  for (const { name, input, canonical } of vectors.valid) {
    assert.equal(canonicalJson(parse(input)), canonical, name);
  }
});

test("canonical json rejects shared invalid vectors", () => {
  for (const { name, input } of vectors.invalid) {
    assert.throws(
      () => canonicalJson(parse(input)),
      hasCode("invalid_json"),
      name,
    );
  }
});

test("canonical json rejects values outside the json data model", () => {
  const bad: unknown[] = [
    NaN,
    Infinity,
    undefined,
    1n,
    { a: undefined },
    [() => 1],
    new Date(0),
  ];
  for (const value of bad) {
    assert.throws(
      () => canonicalJson(value as JsonValue),
      hasCode("invalid_json"),
    );
  }
});

test("canonical json accepts null-prototype objects", () => {
  const value = Object.assign(
    Object.create(null) as Record<string, JsonValue>,
    { b: 1, a: 2 },
  );
  assert.equal(canonicalJson(value), '{"a":2,"b":1}');
});
