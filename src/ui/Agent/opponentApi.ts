import { proxy } from "valtio";

import type { Answer } from "@/service/duel/agent/session";
import { counts } from "@/service/room/pair";

import type { OpponentMatch, Reason, Stage } from "./opponent";

// 大厅路由尚未加载时也提供完整的同步接口，未收到邀请时拒绝所有操作。
export const opponentState = proxy({
  stage: undefined as Stage | undefined,
  reason: undefined as Reason | undefined,
});
export let available = () => false;
export const seat: {
  current?: OpponentMatch;
  last?:
    | {
        sid: string;
        stage: Stage;
        reason?: Reason;
        result: string | null;
        until: number;
      }
    | undefined;
} = {};
export function configureOpponent(idle: () => boolean, exit: () => void) {
  available = idle;
  returnLobby = exit;
}
export function opponentBusy() {
  return !!seat.current;
}

export function leaveOpponent() {
  seat.current?.stop("Stopped", true);
  opponentState.stage = undefined;
  opponentState.reason = undefined;
}

export function stopOpponent() {
  seat.current?.stop("Stopped");
}
export let returnLobby: (() => void) | undefined;

const session = (sid: string) =>
  seat.current?.matches(sid) ? seat.current : undefined;
export const opponent = Object.freeze({
  pending: () => seat.current?.pending() ?? null,
  create: (invite: string) => seat.current?.create(invite) ?? null,
  status(sid: string) {
    if (seat.current?.matches(sid, true)) return seat.current.status();
    if (seat.last && seat.last.sid === sid && Date.now() < seat.last.until)
      return {
        stage: seat.last.stage,
        reason: seat.last.reason,
        result: seat.last.result,
      };
    return null;
  },
  deck(sid: string) {
    const d = session(sid)?.deck;
    return d
      ? { main: counts(d.main), extra: counts(d.extra), side: counts(d.side) }
      : null;
  },
  waitForAction: (sid: string) => session(sid)?.wait() ?? Promise.resolve(null),
  ready: (sid: string, id: string) =>
    session(sid)?.submit("ready", id) ?? "rejected",
  chooseHand: (sid: string, id: string, hand: string) =>
    session(sid)?.submit("chooseHand", id, hand) ?? "rejected",
  chooseTurn: (sid: string, id: string, turn: string) =>
    session(sid)?.submit("chooseTurn", id, turn) ?? "rejected",
  observe: (sid: string) => session(sid)?.agent?.observe() ?? null,
  waitForDecision: (sid: string, after?: number) =>
    session(sid)?.agent?.waitForDecision(after) ?? Promise.resolve(null),
  declarations: (sid: string, id: number, q: string | number, page?: number) =>
    session(sid)?.declarations(id, q, page) ?? null,
  act: (sid: string, answer: Answer, expiresAt?: number) =>
    session(sid)?.agent?.act(answer, expiresAt) ?? "rejected",
  heartbeat: (sid: string) => session(sid)?.heartbeat() ?? false,
  stop: (sid: string) => session(sid)?.stop("Stopped"),
});
