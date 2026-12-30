import classNames from "classnames";
import { useLayoutEffect, useState } from "react";

import { useConfig } from "@/config";
import { useLobbyMotion } from "@/hook/useLobbyMotion";
import { Modal, type ModalProps } from "@/ui/controls";

import styles from "./index.module.scss";

/** Pages where the board must stay readable behind a dialog. */
const inPlayRoute = () =>
  /^\/(duel|side|waitroom)(\/|$)/.test(window.location.pathname);

export function LobbyDialog({
  title,
  children,
  className,
  rootClassName,
  flush = false,
  showEmblem = true,
  ...modal
}: ModalProps & { flush?: boolean; showEmblem?: boolean }) {
  const motion = useLobbyMotion();
  const duel = /^\/duel\/?$/.test(window.location.pathname);
  const animate = motion && !duel;
  const [animateEntry, setAnimateEntry] = useState(motion);
  const restoreFocus = modal.focusTriggerAfterClose !== false;
  useLayoutEffect(() => {
    if (!duel || !modal.open || !restoreFocus) return;
    const opener = document.activeElement;
    if (!(opener instanceof HTMLElement) || opener === document.body) return;
    return () => {
      // Duel prompts can unmount immediately. Don't steal focus from a replacement prompt.
      queueMicrotask(() => {
        if (document.activeElement === document.body && opener.isConnected)
          opener.focus({ preventScroll: true });
      });
    };
  }, [modal.open, duel, restoreFocus]);
  useLayoutEffect(() => {
    // Once motion stops, re-arm the entrance only after this opening closes.
    if (!motion || !modal.open) setAnimateEntry(motion);
  }, [motion, modal.open]);

  // rc-dialog focuses and restores its own panel. Keep the visual entrance
  // independent of that lifecycle so focus does not wait for animationend.
  const enter =
    animateEntry && animate && modal.open && modal.transitionName === undefined;
  const duelEnter = duel && animateEntry && motion && modal.open;
  const { assetsPath } = useConfig();
  return (
    <Modal
      centered
      width={600}
      {...modal}
      focusTriggerAfterClose={duel ? false : modal.focusTriggerAfterClose}
      transitionName={
        animate ? modal.transitionName ?? (modal.open ? "" : "neos-dialog") : ""
      }
      maskTransitionName={animate ? modal.maskTransitionName : ""}
      rootClassName={classNames(
        styles.root,
        !inPlayRoute() && styles.lobbyRoot,
        rootClassName,
      )}
      className={classNames(
        styles.dialog,
        enter && styles.enter,
        duelEnter && "duel-prompt-enter",
        !flush && styles.padded,
        className,
      )}
      title={
        <div
          className={classNames(styles.banner, {
            [styles.noClose]: modal.closable === false,
          })}
        >
          {showEmblem && <img src={assetsPath + "/neos-emblem.svg"} alt="" />}
          <div>{title}</div>
        </div>
      }
    >
      {children}
    </Modal>
  );
}
