import { DownOutlined } from "@ant-design/icons";
import type {
  OverlayScrollbarsComponentProps,
  OverlayScrollbarsComponentRef,
} from "overlayscrollbars-react";
import React, {
  memo,
  type RefObject,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { proxy, useSnapshot } from "valtio";

import { Button } from "@/ui/controls";
import { getPortalRoot } from "@/ui/controls/portalRoot";
import { useOverlayFocus } from "@/ui/controls/useOverlayFocus";
import { IconFont, ScrollableArea } from "@/ui/Shared";
import { sendChatLine } from "@/ui/Shared/chatHook";

import { cancelOnRightClick } from "../../cancelOnRightClick";
import { duelChatDraft, duelChatLog } from "../../duelChat";
import { useDuelOverlayFlag } from "../../duelOverlayFlags";
import { focusReader, isTouchDuel } from "../../useDecisionPriority";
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
  return open ? <OpenChatDrawer scroll={scroll} /> : null;
};

const closeChat = () => {
  store.open = false;
};
const closeChatOnRightClick = cancelOnRightClick(closeChat);
const chatDrawerSize = { height: 378 };

function OpenChatDrawer({
  scroll,
}: {
  scroll: React.MutableRefObject<{ count: number; top: number }>;
}) {
  const { t } = useTranslation("Chat");
  const title = useId();
  const panel = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  useOverlayFocus(panel, textarea);
  return createPortal(
    <div
      className="neos-drawer neos-drawer-bottom neos-drawer-open duel-translucent-drawer duel-chat"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        closeChat();
      }}
    >
      <div className="neos-drawer-content-wrapper" style={chatDrawerSize}>
        <div
          ref={panel}
          className={"neos-drawer-content " + styles.chatbox}
          role="dialog"
          aria-modal="false"
          aria-labelledby={title}
          tabIndex={-1}
          onContextMenu={closeChatOnRightClick}
        >
          <header className="neos-drawer-header">
            <div className="neos-drawer-header-title">
              <button
                type="button"
                className="neos-drawer-close"
                aria-label={t("Controls:Close")}
                onClick={closeChat}
              >
                <DownOutlined aria-hidden />
              </button>
              <div className="neos-drawer-title" id={title}>
                {t("ChatRoom", { ns: "Menu" })}
              </div>
            </div>
          </header>
          <div className="neos-drawer-body">
            <div className={styles.container}>
              <ChatMessages scroll={scroll} />
              <ChatComposer textarea={textarea} />
            </div>
          </div>
        </div>
      </div>
    </div>,
    getPortalRoot(),
  );
}

const ChatComposer = memo(function ChatComposer({
  textarea,
}: {
  textarea: RefObject<HTMLTextAreaElement>;
}) {
  const { text } = useSnapshot(duelChatDraft);
  const { t } = useTranslation("Chat");
  const lineWidth = useRef(0);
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
      lineWidth.current = width;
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
