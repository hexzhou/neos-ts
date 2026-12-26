import { sendTimeConfirm, ygopro } from "@/api";
import { Container } from "@/container";
import { defaultNow } from "@/infra/packetLookahead";

export interface HandleTimeLimitOptions {
  /** 队列前方存在未播完前置包时挂起权威倒计时，跨过栅栏后再按真实流逝扣减激活 */
  deferClock?: boolean;
  /** 协议包抵达客户端时的单调时间戳（performance.now） */
  serverArrivedAt?: number;
  /** 暂存权威读秒关联的开局世代 */
  generation?: number;
}

export default function handleTimeLimit(
  container: Container,
  timeLimit: ygopro.StocTimeLimit,
  options: HandleTimeLimitOptions = {},
) {
  // 正常关闭连接后仍会排空剩余包，此时不再启动时钟或回发确认。
  if (container.conn.isClosed() || container.conn.cancelled) return;
  const context = container.context;
  const selfType =
    context.matStore.timeLimits.authoritativeSelfType ||
    context.matStore.selfType;
  const isParticipatingTurnOwner =
    (selfType === 1 && timeLimit.player === 0) ||
    (selfType === 2 && timeLimit.player === 1);
  const tagSeats =
    context.matStore.timeLimits.authoritativeTagSeats ??
    context.roomStore.tagSeats;
  const isMatchingTagSeat =
    context.roomStore.mode !== 2 ||
    (context.roomStore.localSeat !== undefined &&
      tagSeats?.[timeLimit.player] === context.roomStore.localSeat);
  // 旁路高优快车道：仅当确认为参战己方席位时 0 延迟回复 CTOS_TIME_CONFIRM，观战者(3)与未知席位(0)绝不发送。
  if (
    isParticipatingTurnOwner &&
    isMatchingTagSeat &&
    container.conn.ws.readyState === WebSocket.OPEN
  ) {
    sendTimeConfirm(container.conn);
  }
  if (options.deferClock) {
    context.matStore.timeLimits.stageAuthoritative(
      timeLimit.player,
      timeLimit.left_time,
      options.serverArrivedAt ?? defaultNow(),
      options.generation,
    );
  } else {
    context.matStore.timeLimits.set(timeLimit.player, timeLimit.left_time);
  }
}
