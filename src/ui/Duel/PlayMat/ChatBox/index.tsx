import { DownOutlined } from "@ant-design/icons";
import React, {
  memo,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
} from "react";
import { useTranslation } from "react-i18next";
import { proxy, useSnapshot } from "valtio";

import { Button } from "@/ui/controls";
import { NativeDuelDrawer } from "@/ui/controls/NativeDuelDrawer";
import { IconFont } from "@/ui/Shared";
import { sendChatLine } from "@/ui/Shared/chatHook";

import { duelChatDraft, duelChatLog } from "../../duelChat";
import { focusReader, isTouchDuel } from "../../useDecisionPriority";
import styles from "./index.module.scss";

const store = proxy({ open: false });

interface ChatItem {
  name: string;
  content: string;
}

export const ChatBox: React.FC = () => {
  const { open } = useSnapshot(store);
  const scroll = useRef({ count: -1, top: 0 });
  return open ? <OpenChatDrawer scroll={scroll} /> : null;
};

const closeChat = () => {
  store.open = false;
};
function OpenChatDrawer({
  scroll,
}: {
  scroll: React.MutableRefObject<{ count: number; top: number }>;
}) {
  const { t } = useTranslation("Chat");
  const textarea = useRef<HTMLTextAreaElement>(null);
  return (
    <NativeDuelDrawer
      open
      placement="bottom"
      height={378}
      rootClassName="duel-translucent-drawer duel-chat"
      className={styles.chatbox}
      title={t("ChatRoom", { ns: "Menu" })}
      closeIcon={<DownOutlined aria-hidden />}
      onClose={closeChat}
      initialFocus={textarea}
    >
      <div className={styles.container}>
        <ChatMessages scroll={scroll} />
        <ChatComposer textarea={textarea} />
      </div>
    </NativeDuelDrawer>
  );
}

let lastLineWidth = 420;

const ChatComposer = memo(function ChatComposer({
  textarea,
}: {
  textarea: RefObject<HTMLTextAreaElement>;
}) {
  const { text } = useSnapshot(duelChatDraft);
  const { t } = useTranslation("Chat");
  const lineWidth = useRef(lastLineWidth);
  const expanded = useRef(false);
  const resize = useCallback(() => {
    const input = textarea.current;
    if (!input) return;
    const value = input.value;
    // Short lines cannot wrap, so ordinary typing never reads layout or writes height.
    const glyphBudget = /[^\x20-\x7e]|[MW@%]/.test(value) ? 16 : 10;
    const mayWrap =
      value.includes("\n") ||
      (value.length > 0 && value.length * glyphBudget > lineWidth.current);
    if (!mayWrap) {
      if (expanded.current) input.style.height = "";
      expanded.current = false;
      return;
    }
    if (expanded.current) input.style.height = "";
    const contentHeight = input.scrollHeight;
    expanded.current = contentHeight > input.clientHeight;
    if (expanded.current) input.style.height = contentHeight + "px";
  }, [textarea]);
  useLayoutEffect(() => {
    const input = textarea.current;
    if (!input) return;
    const observer = new ResizeObserver(([entry]) => {
      const width =
        entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width;
      if (width === lineWidth.current) return;
      if (width <= 0) return;
      lineWidth.current = lastLineWidth = width;
      resize();
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, [resize, textarea]);
  useLayoutEffect(() => {
    void text;
    resize();
  }, [resize, text]);
  const send = () => {
    if (duelChatDraft.text && sendChatLine(duelChatDraft.text, true))
      duelChatDraft.text = "";
  };
  const placeholder = t("PleaseEnterChatContent");
  return (
    <div className={styles.input}>
      <textarea
        ref={textarea}
        className="neos-input neos-input-flat"
        rows={1}
        value={text}
        onChange={(event) => {
          duelChatDraft.text = event.currentTarget.value;
        }}
        placeholder={placeholder}
        aria-label={placeholder}
        onKeyDown={(event) => {
          if (
            event.key !== "Enter" ||
            event.shiftKey ||
            event.nativeEvent.isComposing ||
            event.nativeEvent.keyCode === 229
          )
            return;
          event.preventDefault();
          send();
        }}
      />
      <Button
        type="text"
        aria-label={t("WaitRoom:Send")}
        icon={<IconFont type="icon-send" size={14} />}
        onClick={send}
      />
    </div>
  );
});

const ChatMessages = memo(function ChatMessages({
  scroll,
}: {
  scroll: React.MutableRefObject<{ count: number; top: number }>;
}) {
  const { messages: dialogs } = useSnapshot(duelChatLog);
  const count = dialogs.length;
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const frame = requestAnimationFrame(() => {
      const viewport = ref.current;
      if (!viewport) return;
      const saved = scroll.current;
      // 原生滚动会钳制超出范围的值，避免在挂载时强制测量消息高度。
      viewport.scrollTop = saved.count === count ? saved.top : 1_000_000_000;
      saved.count = count;
    });
    return () => cancelAnimationFrame(frame);
  }, [count, scroll]);

  return (
    <div
      data-overlayscrollbars="native"
      style={{
        display: "flex",
        flexDirection: "column",
        flex: 1,
        minHeight: 0,
        overflow: "hidden",
      }}
    >
      <div
        data-overlayscrollbars-viewport="native"
        className={styles.dialogs}
        style={{ flex: 1, minHeight: 0, overflowY: "auto" }}
        ref={ref}
        onScroll={(event) => {
          scroll.current.top = event.currentTarget.scrollTop;
        }}
      >
        {dialogs.map((item, idx) => (
          <DialogItem key={idx} {...item} />
        ))}
      </div>
    </div>
  );
});

const DialogItem = memo(({ name, content }: ChatItem) => (
  <div className={styles.item}>
    <div className={styles.name}>{name}</div>
    <span>{` > `}</span>
    <div className={styles.content}>{content}</div>
  </div>
));

function isChatCovered() {
  if (!isTouchDuel()) return false;
  // A question can reset the preferred reader while two drawers stay open.
  // Check which one actually covers the draft before changing their order.
  const input = document.querySelector(".duel-chat textarea");
  if (!input) return false;
  if (getComputedStyle(input).visibility === "hidden") return true;
  const { left, top, width, height } = input.getBoundingClientRect();
  const drawer = document
    .elementsFromPoint(left + width / 2, top + height / 2)
    .find((element) =>
      element.closest(".duel-translucent-drawer.neos-drawer-open"),
    );
  return !!drawer?.closest(".duel-history, .duel-inspection-list");
}

export const openChatBox = () => {
  store.open = !store.open || isChatCovered();
  if (store.open) focusReader("chat");
};
