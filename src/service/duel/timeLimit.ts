import { sendTimeConfirm, ygopro } from "@/api";
import { Container } from "@/container";
import { defaultNow } from "@/infra/packetLookahead";

export interface HandleTimeLimitOptions {
  /** 队列前方存在未播完前置包时挂起权威倒计时，跨过栅栏后再按真实流逝扣减激活 */
  deferClock?: boolean;
  /** 协议包抵达客户端时的单调时间戳（performance.now） */
  serverArrivedAt?: number;
}

export default function handleTimeLimit(
  container: Container,
  timeLimit: ygopro.StocTimeLimit,
  options: HandleTimeLimitOptions = {},
) {
  // 正常关闭连接后仍会排空剩余包，此时不再启动时钟或回发确认。
  if (container.conn.isClosed() || container.conn.cancelled) return;
  const context = container.context;
  // 旁路高优快车道：属于己方席位时 0 延迟立即回复 CTOS_TIME_CONFIRM，防止服务端误判超时。
  if (
    context.matStore.isMe(timeLimit.player) &&
    (context.roomStore.mode !== 2 ||
      (context.roomStore.localSeat !== undefined &&
        context.roomStore.tagSeats?.[timeLimit.player] ===
          context.roomStore.localSeat)) &&
    container.conn.ws.readyState === WebSocket.OPEN
  ) {
    sendTimeConfirm(container.conn);
  }
  if (options.deferClock) {
    context.matStore.timeLimits.stageAuthoritative(
      timeLimit.player,
      timeLimit.left_time,
      options.serverArrivedAt ?? defaultNow(),
    );
  } else {
    context.matStore.timeLimits.set(timeLimit.player, timeLimit.left_time);
  }
}
