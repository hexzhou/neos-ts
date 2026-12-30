import { proxy, subscribe } from "valtio";

import type { NeosStore } from "./shared.ts";

export class ChatStore implements NeosStore {
  sender: number = -1;
  message: string = "";

  private sequence = 0;

  receive(sender: number, message: string) {
    this.sender = sender;
    this.message = message;
    // Repeated messages from the same player are separate events.
    this.sequence++;
  }

  reset(): void {
    this.message = "";
  }
}

export const chatStore = proxy<ChatStore>(new ChatStore());

/** Deliver each received packet and batch direct sender/message updates as one message. */
export function subscribeChatMessages(notify: () => void) {
  let dirty = false;
  let queued = false;
  const stop = subscribe(
    chatStore,
    (ops) => {
      for (const [, [field]] of ops) {
        if (field === "sequence") {
          // receive() has already written both fields. It owns this delivery.
          dirty = false;
          notify();
        } else if (field === "sender" || field === "message") {
          dirty = true;
          if (queued) continue;
          queued = true;
          queueMicrotask(() => {
            queued = false;
            if (!dirty) return;
            dirty = false;
            notify();
          });
        }
      }
    },
    true,
  );
  return () => {
    dirty = false;
    stop();
  };
}
