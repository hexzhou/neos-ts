import assert from "node:assert/strict";
import { test } from "node:test";

import {
  nativeDragOffset,
  nativeScrollGeometry,
  nativeThumbOffset,
} from "../../src/ui/Shared/Scrollbar/nativeScrollGeometry.ts";

test("scroll handle travel uses screen coordinates and clamps both endpoints", () => {
  const rail = nativeScrollGeometry(320, 960, 240)!;
  // CSS zoom changes track pixels without changing the native scroll range.
  assert.equal(rail.range, 640);
  assert.ok(Math.abs(rail.travel - 160) < 1e-6);
  assert.ok(
    Math.abs(nativeDragOffset(0, 80, rail.range, rail.travel) - 320) < 1e-6,
  );
  assert.equal(nativeDragOffset(0, 240, rail.range, rail.travel), 640);
  assert.equal(nativeDragOffset(320, -120, rail.range, rail.travel), 0);
  assert.equal(nativeThumbOffset(-10, rail.range, rail.thumb), 0);
  assert.equal(nativeThumbOffset(800, rail.range, rail.thumb), 1 - rail.thumb);
  assert.equal(nativeScrollGeometry(640, 640, 320), undefined);
});
