// 聊天框的通用Hook

import { OverlayScrollbarsComponentRef } from "overlayscrollbars-react";
import { useEffect, useRef, useState } from "react";
import { subscribe } from "valtio";

import { sendChat } from "@/api";
import { getUIContainer } from "@/container/compat";
// TODO: access store via `Container`
import { chatStore, isMe, roomStore } from "@/stores";
import { connectionStore } from "@/stores/connectionStore";
import i18next from "@/ui/I18N/resources";

export interface ChatItem {
  name: string;
  time: string;
  content: string;
}

export const useChat = (isDuel: boolean = false) => {
  const [chatList, setChatList] = useState<ChatItem[]>([]);
  const [input, setInput] = useState<string | undefined>(undefined);
  /** 滚动条的ref */
  const ref = useRef<OverlayScrollbarsComponentRef<"div">>(null);

  /** dialogs 滚动到最底下 */
  const scrollToBottom = () => {
    const viewport = ref.current?.osInstance()?.elements().viewport;
    if (viewport) {
      viewport.scrollTop = viewport.scrollHeight;
    }
  };

  /** 发信息 */
  const onSend = () => {
    if (input !== undefined && sendChatLine(input, isDuel)) setInput("");
  };

  useEffect(() => {
    // Each dispatched chat can arrive in the same render batch as the next.
    const receive = () => {
      const line = readChatLine(isDuel);
      if (line) {
        setChatList((prev) => [...prev, line]);
        scrollToBottom();
      }
    };
    receive();
    return subscribe(chatStore, receive);
  }, [isDuel]);

  return {
    dialogs: chatList,
    input,
    setInput,
    ref,
    onSend,
  };
};

export function sendChatLine(value: string, isDuel: boolean) {
  if (isDuel && connectionStore.phase === "resuming") return false;
  return sendChat(getUIContainer().conn, value);
}

export function readChatLine(isDuel: boolean): ChatItem | undefined {
  const { sender, message } = chatStore;
  if (sender < 0 || !message) return undefined;
  return {
    name: getSenderName(sender, isDuel) ?? "?",
    time: formatTimeToHHMMSS(),
    content: message,
  };
}

function getSenderName(sender: number, isDuel: boolean) {
  if (sender < roomStore.players.length) {
    if (isDuel && roomStore.tagSeats && sender < 4) {
      // Chat uses post-choice wire seats, including the inactive partner.
      return roomStore.getTagChatPlayer(sender)?.name;
    }
    if (isDuel) {
      // 决斗内和决斗外场景sender是不一样的
      if (isMe(sender)) {
        return roomStore.getMePlayer()?.name;
      } else {
        return roomStore.getOpPlayer()?.name;
      }
    } else {
      return roomStore.players[sender]?.name;
    }
  } else if (sender <= 8 || (sender >= 11 && sender <= 19)) {
    return i18next.t("Chat:System");
  }
  return undefined;
}

function formatTimeToHHMMSS() {
  const now = new Date();
  const hours = String(now.getHours()).padStart(2, "0");
  const minutes = String(now.getMinutes()).padStart(2, "0");
  const seconds = String(now.getSeconds()).padStart(2, "0");
  return `${hours}:${minutes}:${seconds}`;
}
