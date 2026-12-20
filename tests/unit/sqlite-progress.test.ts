import assert from "node:assert/strict";
import { test } from "node:test";

import { createWeightedProgress } from "../../src/middleware/sqlite/progress.ts";

test("small resources cannot complete the release database's share", () => {
  const totals: number[] = [];
  const report = createWeightedProgress((value) => totals.push(value));
  report("preRelease", 1);
  report("sql", 1);
  report("release", 0.5);
  report("release", 1);
  assert.deepEqual(totals, [0.05, 0.15, 0.575, 1]);
});

test("a cached release database contributes only 85 percent", () => {
  let total = 0;
  const report = createWeightedProgress((value) => (total = value));
  report("release", 1);
  assert.equal(total, 0.85);
  report("sql", 1);
  assert.equal(total, 0.95);
  report("preRelease", 1);
  assert.equal(total, 1);
});

test("each channel stays bounded and preserves its progress across retries", () => {
  let total = 0;
  const report = createWeightedProgress((value) => {
    assert.ok(value >= total && value <= 1);
    total = value;
  });
  report("release", -1);
  report("sql", 2);
  assert.equal(total, 0.1);
  report("release", 0.6);
  report("release", 0.2);
  report("sql", 0);
  report("preRelease", Number.NaN);
  report("preRelease", 0.8);
  report("preRelease", 0.1);
  assert.equal(total, 0.65);
  report("release", 1.1);
  assert.equal(total, 0.99);
  report("preRelease", 1);
  assert.equal(total, 1);
});
