import assert from "node:assert/strict";
import { test } from "node:test";

import {
  chatStore,
  subscribeChatMessages,
} from "../../src/stores/chatStore.ts";

test("duel chat accepts direct updates and delivers repeated packets once each", async () => {
  const seen: [number, string][] = [];
  const stop = subscribeChatMessages(() => {
    if (chatStore.message) seen.push([chatStore.sender, chatStore.message]);
  });
  try {
    chatStore.receive(0, "previous player message");
    chatStore.sender = 8;
    chatStore.message = "system notice";
    await Promise.resolve();
    chatStore.receive(1, "buffered message");
    chatStore.receive(1, "buffered message");
    await Promise.resolve();
    assert.deepEqual(seen, [
      [0, "previous player message"],
      [8, "system notice"],
      [1, "buffered message"],
      [1, "buffered message"],
    ]);
  } finally {
    stop();
    chatStore.reset();
  }
});
