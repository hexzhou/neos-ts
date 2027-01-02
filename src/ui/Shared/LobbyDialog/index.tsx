import classNames from "classnames";
import { type RefObject, useLayoutEffect, useState } from "react";

import { useConfig } from "@/config";
import { useLobbyMotion } from "@/hook/useLobbyMotion";
import { Modal, type ModalProps } from "@/ui/controls";
import { NativeDuelDialog } from "@/ui/controls/NativeDuelDialog";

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
  animateEntry: allowEntry = true,
  nativePhase = false,
  nativeDuel = false,
  docked = false,
  initialFocus,
  ...modal
}: ModalProps & {
  flush?: boolean;
  showEmblem?: boolean;
  animateEntry?: boolean;
  nativePhase?: boolean;
  nativeDuel?: boolean;
  docked?: boolean;
  initialFocus?: RefObject<HTMLElement>;
}) {
  const motion = useLobbyMotion() && allowEntry;
  const duel = /^\/duel\/?$/.test(window.location.pathname);
  const animate = motion && !duel;
  const [animateEntry, setAnimateEntry] = useState(motion);
  const native = nativePhase || nativeDuel || duel;
  useLayoutEffect(() => {
    // Once motion stops, re-arm the entrance only after this opening closes.
    if (!motion || !modal.open) setAnimateEntry(motion);
  }, [motion, modal.open]);

  const enter =
    animateEntry && animate && modal.open && modal.transitionName === undefined;
  const duelEnter = duel && animateEntry && motion && modal.open;
  const { assetsPath } = useConfig();
  const Shell = native ? NativeDuelDialog : Modal;
  return (
    <Shell
      centered
      width={600}
      {...modal}
      {...(native ? { docked, initialFocus } : {})}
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
        nativePhase && "duel-phase-dialog",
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
    </Shell>
  );
}
