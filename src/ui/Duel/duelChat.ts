import { useEffect } from "react";
import { proxy } from "valtio";

import { subscribeChatMessages } from "@/stores/chatStore";
import { type ChatItem, readChatLine } from "@/ui/Shared/chatHook";

export const duelChatLog = proxy({
  messages: [] as ChatItem[],
  latest: undefined as ChatItem | undefined,
});
export const duelChatDraft = proxy({ text: "" });

export function DuelChatSession() {
  useEffect(() => {
    const receive = () => {
      const line = readChatLine(true);
      if (line) {
        duelChatLog.messages.push(line);
        duelChatLog.latest = line;
      }
    };
    receive();
    const stop = subscribeChatMessages(receive);
    return () => {
      stop();
      duelChatLog.messages = [];
      duelChatLog.latest = undefined;
      duelChatDraft.text = "";
    };
  }, []);
  return null;
}
