import { DownOutlined } from "@ant-design/icons";
import type {
  OverlayScrollbarsComponentProps,
  OverlayScrollbarsComponentRef,
} from "overlayscrollbars-react";
import React, {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { useTranslation } from "react-i18next";
import { proxy, useSnapshot } from "valtio";

import { Button, ChatInput, Drawer } from "@/ui/controls";
import { IconFont, ScrollableArea, useChat } from "@/ui/Shared";

import { cancelOnRightClick } from "../../cancelOnRightClick";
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
  // Keep recording messages and keep the draft while the drawer is unmounted.
  const { dialogs, input, setInput, onSend } = useChat(true);
  const scroll = useRef({ count: -1, top: 0 });
  const { present, afterOpenChange } = useDuelDrawerPresence(open);
  const { t: i18n } = useTranslation("Chat");
  const onClose = () => (store.open = false);

  if (!present) return null;
  return (
    <Drawer
      open={open}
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
      <ChatBoxContent
        dialogs={dialogs}
        input={input}
        setInput={setInput}
        onSend={onSend}
        scroll={scroll}
      />
    </Drawer>
  );
};

function ChatBoxContent({
  dialogs,
  input,
  setInput,
  onSend,
  scroll,
}: Pick<
  ReturnType<typeof useChat>,
  "dialogs" | "input" | "setInput" | "onSend"
> & {
  scroll: React.MutableRefObject<{ count: number; top: number }>;
}) {
  const { t: i18n } = useTranslation("Chat");
  return (
    <div className={styles.container}>
      <ChatMessages dialogs={dialogs} scroll={scroll} />
      <div className={styles.input}>
        <ChatInput
          value={input}
          onChange={(event) => setInput(event.target.value)}
          autoSize
          placeholder={i18n("PleaseEnterChatContent")}
          onPressEnter={(event) => {
            event.preventDefault();
            onSend();
          }}
        />
        <Button
          type="text"
          aria-label={i18n("WaitRoom:Send")}
          icon={<IconFont type="icon-send" size={14} />}
          onClick={onSend}
        />
      </div>
    </div>
  );
}

const ChatMessages = memo(function ChatMessages({
  dialogs,
  scroll,
}: {
  dialogs: readonly ChatItem[];
  scroll: React.MutableRefObject<{ count: number; top: number }>;
}) {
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
