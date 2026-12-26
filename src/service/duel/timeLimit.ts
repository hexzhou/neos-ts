import { sendTimeConfirm, ygopro } from "@/api";
import { Container } from "@/container";
import { defaultNow } from "@/infra/packetLookahead";

/** 只取该阵营当时的活动席位，不能保留会被换人包原地修改的数组。 */
export function captureTimeLimitSeats(container: Container, player: number) {
  const { matStore: mat, roomStore: room } = container.context;
  return {
    selfType: mat.timeLimits.authoritativeSelfType || mat.selfType,
    tag: room.mode === 2,
    activeSeat: (mat.timeLimits.authoritativeTagSeats ?? room.tagSeats)?.[
      player
    ],
    localSeat: room.localSeat,
  };
}

export interface HandleTimeLimitOptions {
  /** 队列前方存在未播完前置包时挂起权威倒计时，跨过栅栏后再按真实流逝扣减激活 */
  deferClock?: boolean;
  /** 协议包抵达客户端时的单调时间戳（performance.now） */
  serverArrivedAt?: number;
  /** 暂存权威读秒关联的开局世代 */
  generation?: number;
  packetSeq?: number;
  seats?: ReturnType<typeof captureTimeLimitSeats>;
}

export default function handleTimeLimit(
  container: Container,
  timeLimit: ygopro.StocTimeLimit,
  options: HandleTimeLimitOptions = {},
) {
  // 正常关闭连接后仍会排空剩余包，此时不再启动时钟或回发确认。
  if (container.conn.isClosed() || container.conn.cancelled) return;
  const { timeLimits } = container.context.matStore;
  if (
    options.generation !== undefined &&
    options.generation !== timeLimits.authoritativeGeneration
  )
    return;
  const { selfType, tag, activeSeat, localSeat } =
    options.seats ?? captureTimeLimitSeats(container, timeLimit.player);
  const isParticipatingTurnOwner =
    (selfType === 1 && timeLimit.player === 0) ||
    (selfType === 2 && timeLimit.player === 1);
  const isMatchingTagSeat =
    !tag || (localSeat !== undefined && activeSeat === localSeat);
  // 旁路高优快车道：仅当确认为参战己方席位时 0 延迟回复 CTOS_TIME_CONFIRM，观战者(3)与未知席位(0)绝不发送。
  if (
    isParticipatingTurnOwner &&
    isMatchingTagSeat &&
    container.conn.ws.readyState === WebSocket.OPEN
  ) {
    sendTimeConfirm(container.conn);
  }
  if (options.deferClock) {
    timeLimits.stageAuthoritative(
      timeLimit.player,
      timeLimit.left_time,
      options.serverArrivedAt ?? defaultNow(),
      options.generation,
      options.packetSeq,
    );
  } else {
    timeLimits.set(timeLimit.player, timeLimit.left_time);
  }
}
