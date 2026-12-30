import assert from "node:assert/strict";
import { test } from "node:test";

import { proxy } from "valtio";

import { createIdleActionAvailability } from "../../src/ui/Duel/PlayMat/PhaseControl/idleActionAvailability.ts";

test("phase hints track the availability of actions through card changes and replay board replacement", async () => {
  let unrelatedReads = 0;
  const cards = proxy({
    inner: [
      {
        code: 1,
        get idleInteractivities(): number[] {
          unrelatedReads++;
          return [];
        },
      },
      { code: 2, idleInteractivities: [] as number[] },
    ],
  });
  const availability = createIdleActionAvailability(cards);
  const changes: boolean[] = [];
  const unsubscribe = availability.subscribe(() =>
    changes.push(availability.getSnapshot()),
  );
  assert.equal(availability.getSnapshot(), false);

  unrelatedReads = 0;
  cards.inner[0].code = 3;
  await Promise.resolve();
  assert.equal(unrelatedReads, 0);

  cards.inner[1].idleInteractivities.push(7);
  await Promise.resolve();
  cards.inner[1].idleInteractivities.push(8);
  await Promise.resolve();
  assert.deepEqual(changes, [true]);

  cards.inner = [{ code: 4, idleInteractivities: [] }];
  await Promise.resolve();
  assert.deepEqual(changes, [true, false]);
  unsubscribe();
});
