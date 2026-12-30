import { DownOutlined } from "@ant-design/icons";
import type {
  OverlayScrollbarsComponentProps,
  OverlayScrollbarsComponentRef,
} from "overlayscrollbars-react";
import React, {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { useTranslation } from "react-i18next";
import { proxy, useSnapshot } from "valtio";

import { Button, Drawer } from "@/ui/controls";
import { IconFont, ScrollableArea } from "@/ui/Shared";
import { sendChatLine } from "@/ui/Shared/chatHook";

import { cancelOnRightClick } from "../../cancelOnRightClick";
import { duelChatDraft, duelChatLog } from "../../duelChat";
import { useDuelOverlayFlag } from "../../duelOverlayFlags";
import { focusReader, isTouchDuel } from "../../useDecisionPriority";
import { useDuelDrawerPresence } from "../../useDuelDrawerPresence";
import styles from "./index.module.scss";

const store = proxy({ open: false });

interface ChatItem {
  name: string;
  content: string;
}

export const ChatBox: React.FC = () => {
  const { open } = useSnapshot(store);
  useDuelOverlayFlag("data-duel-chat-open", open);
  const scroll = useRef({ count: -1, top: 0 });
  const { present, afterOpenChange } = useDuelDrawerPresence(open);
  const { t: i18n } = useTranslation("Chat");
  const onClose = () => (store.open = false);

  if (!present) return null;
  return (
    <Drawer
      open={open}
      autoFocus={false}
      afterOpenChange={afterOpenChange}
      placement="bottom"
      title={i18n("ChatRoom", { ns: "Menu" })}
      rootClassName="duel-translucent-drawer duel-chat"
      mask={false}
      className={styles.chatbox}
      onClose={onClose}
      drawerRender={(node) => (
        <div
          style={{ display: "contents" }}
          onContextMenu={cancelOnRightClick(onClose)}
        >
          {node}
        </div>
      )}
      maskClosable
      closeIcon={<DownOutlined />}
    >
      <div className={styles.container}>
        <ChatMessages scroll={scroll} />
        <ChatComposer open={open} />
      </div>
    </Drawer>
  );
};

const ChatComposer = memo(function ChatComposer({ open }: { open: boolean }) {
  const { text } = useSnapshot(duelChatDraft);
  const { t } = useTranslation("Chat");
  const textarea = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const input = textarea.current;
    if (!input || CSS.supports("field-sizing", "content")) return;
    // Older browsers measure only this field, after a change to its value.
    input.style.height = "auto";
    if (text) input.style.height = input.scrollHeight + "px";
  }, [text]);
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(
      () => textarea.current?.focus({ preventScroll: true }),
    );
    return () => cancelAnimationFrame(frame);
  }, [open]);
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
  const ref = useRef<OverlayScrollbarsComponentRef<"div">>(null);
  const count = useRef(dialogs.length);
  const restoreScroll = useCallback(
    (viewport: HTMLElement) => {
      const top =
        scroll.current.count === count.current
          ? scroll.current.top
          : viewport.scrollHeight;
      scroll.current = { count: count.current, top };
      viewport.scrollTop = top;
    },
    [scroll],
  );
  const scrollProps = useMemo<OverlayScrollbarsComponentProps>(
    () => ({
      // Deferred initialization emits this event before the React ref is ready.
      events: {
        initialized: (instance) => restoreScroll(instance.elements().viewport),
      },
      onScrollCapture: (event: React.UIEvent<HTMLElement>) => {
        const target = event.target;
        if (
          target instanceof HTMLElement &&
          target === ref.current?.osInstance()?.elements().viewport
        ) {
          scroll.current.top = target.scrollTop;
        }
      },
    }),
    [restoreScroll, scroll],
  );
  useLayoutEffect(() => {
    count.current = dialogs.length;
    const frame = requestAnimationFrame(() => {
      const viewport = ref.current?.osInstance()?.elements().viewport;
      if (viewport) restoreScroll(viewport);
    });
    return () => cancelAnimationFrame(frame);
  }, [dialogs.length, restoreScroll]);

  return (
    <ScrollableArea
      mode="native"
      className={styles.dialogs}
      ref={ref}
      scrollProps={scrollProps}
    >
      {dialogs.map((item, idx) => (
        <DialogItem key={idx} {...item} />
      ))}
    </ScrollableArea>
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
