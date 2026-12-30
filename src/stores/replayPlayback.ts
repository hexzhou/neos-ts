import { settleInFlightPresentation } from "../infra/presentationSettlement.ts";

export const ReplayAdvanceFlag = {
  START: 1 << 0,
  DRAW: 1 << 1,
  NEW_TURN: 1 << 2,
  NEW_PHASE: 1 << 3,
  MOVE: 1 << 4,
  SET: 1 << 5,
  SWAP: 1 << 6,
  SUMMONING: 1 << 7,
  SUMMONED: 1 << 8,
  FLIP_SUMMONING: 1 << 9,
  FLIP_SUMMONED: 1 << 10,
  SP_SUMMONING: 1 << 11,
  SP_SUMMONED: 1 << 12,
  CHAINING: 1 << 13,
  CHAIN_SOLVED: 1 << 14,
  CHAIN_END: 1 << 15,
  ATTACK: 1 << 16,
  POS_CHANGE: 1 << 17,
  UPDATE_HP: 1 << 18,
  WIN: 1 << 19,
  BECOME_TARGET: 1 << 20,
  RELOAD_FIELD: 1 << 21,
  SHUFFLE_HAND_EXTRA: 1 << 22,
  SHUFFLE_SET_CARD: 1 << 23,
  FIELD_DISABLED: 1 << 24,
  CONFIRM_CARDS: 1 << 25,
  UPDATE_COUNTER: 1 << 26,
  UPDATE_DATA: 1 << 27,
  DECK: 1 << 28,
} as const;

// UPDATE_DATA 是常规资料同步，默认不单独停顿，避免把一次动作拆成多个步骤。
export const DEFAULT_REPLAY_ADVANCE_MASK =
  ReplayAdvanceFlag.START |
  ReplayAdvanceFlag.DRAW |
  ReplayAdvanceFlag.NEW_TURN |
  ReplayAdvanceFlag.NEW_PHASE |
  ReplayAdvanceFlag.MOVE |
  ReplayAdvanceFlag.SET |
  ReplayAdvanceFlag.SWAP |
  ReplayAdvanceFlag.SUMMONING |
  ReplayAdvanceFlag.SUMMONED |
  ReplayAdvanceFlag.FLIP_SUMMONING |
  ReplayAdvanceFlag.FLIP_SUMMONED |
  ReplayAdvanceFlag.SP_SUMMONING |
  ReplayAdvanceFlag.SP_SUMMONED |
  ReplayAdvanceFlag.CHAINING |
  ReplayAdvanceFlag.CHAIN_SOLVED |
  ReplayAdvanceFlag.CHAIN_END |
  ReplayAdvanceFlag.ATTACK |
  ReplayAdvanceFlag.POS_CHANGE |
  ReplayAdvanceFlag.UPDATE_HP |
  ReplayAdvanceFlag.WIN |
  ReplayAdvanceFlag.BECOME_TARGET |
  ReplayAdvanceFlag.RELOAD_FIELD |
  ReplayAdvanceFlag.SHUFFLE_HAND_EXTRA |
  ReplayAdvanceFlag.SHUFFLE_SET_CARD |
  ReplayAdvanceFlag.FIELD_DISABLED |
  ReplayAdvanceFlag.CONFIRM_CARDS |
  ReplayAdvanceFlag.UPDATE_COUNTER |
  ReplayAdvanceFlag.DECK;

const GAME_MSG_ADVANCE_FLAGS: Record<string, number> = {
  start: ReplayAdvanceFlag.START,
  draw: ReplayAdvanceFlag.DRAW,
  new_turn: ReplayAdvanceFlag.NEW_TURN,
  new_phase: ReplayAdvanceFlag.NEW_PHASE,
  move: ReplayAdvanceFlag.MOVE,
  set: ReplayAdvanceFlag.SET,
  swap: ReplayAdvanceFlag.SWAP,
  summoning: ReplayAdvanceFlag.SUMMONING,
  summoned: ReplayAdvanceFlag.SUMMONED,
  flip_summoning: ReplayAdvanceFlag.FLIP_SUMMONING,
  flip_summoned: ReplayAdvanceFlag.FLIP_SUMMONED,
  sp_summoning: ReplayAdvanceFlag.SP_SUMMONING,
  sp_summoned: ReplayAdvanceFlag.SP_SUMMONED,
  chaining: ReplayAdvanceFlag.CHAINING,
  chain_solved: ReplayAdvanceFlag.CHAIN_SOLVED,
  chain_end: ReplayAdvanceFlag.CHAIN_END,
  attack: ReplayAdvanceFlag.ATTACK,
  battle: ReplayAdvanceFlag.ATTACK,
  pos_change: ReplayAdvanceFlag.POS_CHANGE,
  update_hp: ReplayAdvanceFlag.UPDATE_HP,
  win: ReplayAdvanceFlag.WIN,
  become_target: ReplayAdvanceFlag.BECOME_TARGET,
  reload_field: ReplayAdvanceFlag.RELOAD_FIELD,
  shuffle_hand_extra: ReplayAdvanceFlag.SHUFFLE_HAND_EXTRA,
  shuffle_set_card: ReplayAdvanceFlag.SHUFFLE_SET_CARD,
  field_disabled: ReplayAdvanceFlag.FIELD_DISABLED,
  confirm_cards: ReplayAdvanceFlag.CONFIRM_CARDS,
  update_counter: ReplayAdvanceFlag.UPDATE_COUNTER,
  update_data: ReplayAdvanceFlag.UPDATE_DATA,
  shuffle_deck: ReplayAdvanceFlag.DECK,
  refresh_deck: ReplayAdvanceFlag.DECK,
};

export interface ReplayPlaybackState {
  isReplay: boolean;
  paused: boolean;
  /** 单步中的连续数据同步共用一次牌面发布。 */
  batching?: boolean;
  waiting: boolean;
  /** 当前正在执行或已完成的消息索引；-1 表示尚未执行消息。 */
  currentIndex: number;
  total: number;
  /** 从请求定位到界面渲染确认的整个过程，期间暂停普通推进。 */
  seeking: boolean;
  /** 正在从开局执行协议消息；界面暂时卸载牌面，重建后重新挂载。 */
  rebuilding: boolean;
  /** 协议状态已重建，正在等待界面确认牌面渲染完成。 */
  renderPending: boolean;
  ended: boolean;
  speed: number;
  swapped: boolean;
  /** 定位或取消时递增，用于忽略旧消息和旧界面的渲染确认。 */
  revision: number;
  keyframes: number[];
  turns: number[];
}

export interface ReplayInputSession {
  execute(dispatch: (index: number) => Promise<void>): Promise<void>;
  close(): void;
  isClosed(): boolean;
}

export interface ReplaySeekPlan {
  /** 命中的最近快照帧索引；-1 表示无可用快照，需从第 0 帧全量重建 */
  checkpointIndex: number;
  /** 是否允许同局不卸载决斗盘原地 Diff 调和 */
  inPlace: boolean;
  /** 将全部对局状态恢复到 checkpointIndex */
  restore: () => void;
}

export interface ReplayCheckpointHooks {
  /** 仅在当前消息已结束时尝试翻转已发布的牌面。 */
  flipView?: (swapped: boolean, revision: number) => boolean;
  /** 每执行完第 index 帧协议消息后回调，用于按周期与回合节点录制快照 */
  afterDispatch?: (index: number, gameMsg: string | undefined) => void;
  /** 在 seek 开始重建前规划最优最近快照路径 */
  prepareSeek?: (target: number) => ReplaySeekPlan;
  /** 增量重放到目标帧后，在进入 renderPending 双 rAF 前同步弹簧瞬移落位 */
  afterSeekReconcile?: (inPlace: boolean) => Promise<void>;
  /** 会话关闭或重开时清理缓存 */
  clear?: () => void;
}

interface ReplayInspection {
  records: ReadonlySet<number>;
  afterRender(index: number): Promise<void>;
}

interface SeekRequest {
  inspection?: ReplayInspection;
  index: number;
  beforeRestore?: Promise<void>;
  resolve: (completed: boolean) => void;
}

interface PlaybackSession {
  closed: boolean;
  cursor: number;
  reset: () => void;
  checkpoints?: ReplayCheckpointHooks;
  seek?: SeekRequest;
  wake?: () => void;
}

/** 管理推进、定位重建与渲染确认，输入负责分发消息，界面负责确认渲染。 */
export class ReplayPlayback {
  private state: ReplayPlaybackState;
  private presentation: { seeking: boolean; speed: number; settling?: boolean };
  private delay: (duration: number) => Promise<void>;
  private session?: PlaybackSession;
  private activeAdvanceMask?: number;
  private batchSize = 0;
  private advanceResolvers: (() => void)[] = [];
  private renderWait?: {
    revision: number;
    resolve: (completed: boolean) => void;
  };
  private seekRequest?: SeekRequest;
  // A view flip changes what is displayed without invalidating a waiting packet.
  private dispatchRevision = 0;
  private cancelPresentation: () => void;
  private timelineMessages: (string | undefined)[] = [];

  constructor(
    state: ReplayPlaybackState,
    presentation: { seeking: boolean; speed: number; settling?: boolean },
    delay: (duration: number) => Promise<void>,
    cancelPresentation: () => void = () => {},
  ) {
    this.state = state;
    this.presentation = presentation;
    this.delay = delay;
    this.cancelPresentation = cancelPresentation;
  }

  begin() {
    this.cancel();
    this.timelineMessages = [];
    Object.assign(this.state, {
      isReplay: true,
      paused: false,
      waiting: false,
      currentIndex: -1,
      total: 0,
      ended: false,
      swapped: false,
      keyframes: [],
      turns: [],
    });
  }

  setTimeline(messages: (string | undefined)[]) {
    this.timelineMessages = messages.slice();
    const keyframes: number[] = [];
    const turns: number[] = [];
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i];
      if (matchesAdvanceMask(DEFAULT_REPLAY_ADVANCE_MASK, message))
        keyframes.push(i);
      if (message === "new_turn") turns.push(i);
    }
    this.state.keyframes = keyframes;
    this.state.turns = turns;
  }

  setSpeed(speed: number) {
    if (![0.5, 1, 1.5, 2, 4].includes(speed)) return;
    this.state.speed = speed;
    this.presentation.speed = speed;
  }

  /** 每个输入拥有独立会话；关闭旧输入时不得影响后来打开的录像。 */
  open(
    total: number,
    reset: () => void,
    checkpoints?: ReplayCheckpointHooks,
  ): ReplayInputSession {
    if (this.session) this.closeSession(this.session);
    const session: PlaybackSession = {
      closed: false,
      cursor: 0,
      reset,
      checkpoints,
    };
    this.session = session;
    this.state.total = total;
    return {
      execute: (dispatch) => this.execute(session, dispatch),
      close: () => this.closeSession(session),
      isClosed: () => session.closed,
    };
  }

  /** 从开局重建并执行目标消息，渲染完成返回 true，取消或无法定位返回 false。 */
  seek(index: number, inspection?: ReplayInspection): Promise<boolean> {
    if (!this.canSeek() || !Number.isFinite(index))
      return Promise.resolve(false);
    const target = Math.max(
      0,
      Math.min(this.state.total - 1, Math.trunc(index)),
    );
    this.state.paused = true;
    this.state.seeking = true;
    this.state.ended = false;
    this.presentation.seeking = true;
    this.cancelPresentation();
    this.state.revision += 1;
    this.dispatchRevision++;
    this.activeAdvanceMask = undefined;
    this.finishBatch();
    const promise = new Promise<boolean>((resolve) => {
      // 定位状态先交给界面提交，快照恢复仍须等待当前消息处理完成。
      const beforeRestore = inspection ? undefined : this.delay(0);
      const request = {
        index: target,
        resolve,
        inspection,
        beforeRestore,
      };
      this.seekRequest = request;
      this.session!.seek = request;
    });
    // 唤醒暂停或文件结束处的等待，execute 会在当前 handler 完成后处理定位。
    this.releaseAll();
    this.session!.wake?.();
    return promise;
  }

  previous() {
    const { currentIndex, keyframes } = this.state;
    return this.seek(
      keyframes[firstIndexAfter(keyframes, currentIndex - 1) - 1] ?? 0,
    );
  }

  restart() {
    return this.seek(this.state.keyframes[0] ?? 0);
  }

  nextTurn() {
    const { turns, currentIndex, total } = this.state;
    return this.seek(turns[firstIndexAfter(turns, currentIndex)] ?? total - 1);
  }

  swapView() {
    if (!this.canSeek()) return Promise.resolve(false);
    const { currentIndex, paused, waiting, ended } = this.state;
    const session = this.session!;
    const swapped = !this.state.swapped;
    const revision = this.state.revision + 1;
    if (
      paused &&
      (waiting || ended) &&
      currentIndex >= 0 &&
      session.cursor === currentIndex + 1 &&
      session.checkpoints?.flipView?.(swapped, revision)
    ) {
      this.state.swapped = swapped;
      this.state.revision = revision;
      return Promise.resolve(true);
    }
    this.state.swapped = swapped;
    return this.seek(Math.max(0, currentIndex));
  }

  finishRender(revision: number) {
    // 页面可能留下上一轮的动画帧回调，只接受本次定位的渲染确认。
    if (
      revision !== this.state.revision ||
      revision !== this.renderWait?.revision
    )
      return;
    this.state.renderPending = false;
    this.renderWait.resolve(true);
    this.renderWait = undefined;
  }

  cancel() {
    this.cancelPresentation();
    if (this.session) {
      this.session.closed = true;
      this.session.wake?.();
      this.session = undefined;
    }
    // 让旧 handler 失效，并结束定位、渲染和推进等待，避免退出后留下悬挂任务。
    this.state.revision += 1;
    this.dispatchRevision++;
    this.seekRequest?.resolve(false);
    this.seekRequest = undefined;
    this.renderWait?.resolve(false);
    this.renderWait = undefined;
    this.state.renderPending = false;
    this.state.seeking = false;
    this.state.rebuilding = false;
    this.presentation.seeking = false;
    this.presentation.settling = false;
    this.activeAdvanceMask = undefined;
    this.finishBatch();
    this.releaseAll();
    this.setSpeed(1);
  }

  pause() {
    if (!this.state.isReplay || this.state.paused || this.state.seeking) return;
    this.presentation.settling = true;
    this.state.paused = true;
    settleInFlightPresentation();
  }

  resume() {
    if (!this.state.isReplay || this.state.seeking || this.state.ended) return;
    this.state.paused = false;
    this.presentation.settling = false;
    this.activeAdvanceMask = undefined;
    this.finishBatch();
    this.releaseAll();
  }

  /** 暂停时继续处理消息，执行到匹配掩码的动作后再次等待。 */
  advance(advanceMask = DEFAULT_REPLAY_ADVANCE_MASK) {
    if (
      !this.state.isReplay ||
      !this.state.paused ||
      this.state.seeking ||
      this.state.ended
    )
      return;
    this.activeAdvanceMask =
      Number.isFinite(advanceMask) && advanceMask > 0 ? advanceMask : undefined;
    const resolve = this.advanceResolvers.shift();
    if (resolve) this.presentation.settling = false;
    resolve?.();
    this.state.waiting = this.advanceResolvers.length > 0;
  }

  async handleMessage(
    gameMsg: string | undefined,
    handler: () => Promise<void>,
    isCancelled = () => false,
  ) {
    const revision = this.dispatchRevision;
    if (
      this.state.paused &&
      this.activeAdvanceMask === undefined &&
      !this.state.seeking
    )
      await this.waitForAdvance();
    if (isCancelled() || revision !== this.dispatchRevision) return false;
    // 动画开始前记录进度，上一步才能退到屏幕上当前动作之前。
    const mask = this.activeAdvanceMask;
    // 只合并无需展示的中间包，动画开始前必须发布同步后的牌面。
    if (
      this.state.paused &&
      !this.state.seeking &&
      mask !== undefined &&
      gameMsg &&
      !matchesAdvanceMask(mask, gameMsg) &&
      BATCHABLE.has(gameMsg)
    ) {
      if (!this.batchSize) this.state.batching = true;
      this.batchSize++;
    } else this.finishBatch();
    this.state.currentIndex++;
    try {
      await handler();
    } catch (error) {
      if (revision === this.dispatchRevision) this.finishBatch();
      throw error;
    }
    if (isCancelled() || revision !== this.dispatchRevision) {
      if (revision === this.dispatchRevision) this.finishBatch();
      return false;
    }
    if (
      this.activeAdvanceMask !== undefined &&
      matchesAdvanceMask(this.activeAdvanceMask, gameMsg)
    )
      this.activeAdvanceMask = undefined;
    return true;
  }

  private finishBatch() {
    if (!this.batchSize) return;
    this.batchSize = 0;
    this.state.batching = false;
  }

  private canSeek() {
    return (
      this.state.isReplay &&
      !this.state.seeking &&
      this.session !== undefined &&
      this.state.total > 0
    );
  }

  private async waitForAdvance() {
    if (!this.state.isReplay || !this.state.paused || this.state.seeking)
      return;
    if (this.activeAdvanceMask !== undefined) {
      this.state.waiting = false;
      return;
    }
    this.state.waiting = true;
    await new Promise<void>((resolve) => this.advanceResolvers.push(resolve));
    this.state.waiting = this.advanceResolvers.length > 0;
  }

  private async execute(
    session: PlaybackSession,
    dispatch: (index: number) => Promise<void>,
  ) {
    try {
      while (this.session === session && !session.closed) {
        if (session.seek) {
          const request = session.seek;
          session.seek = undefined;
          if (request.beforeRestore) {
            await request.beforeRestore;
            if (this.session !== session || session.closed) return;
          }
          const seekPlan =
            !request.inspection && session.checkpoints?.prepareSeek
              ? session.checkpoints.prepareSeek(request.index)
              : undefined;
          let startIndex = 0;
          let inPlace = false;
          if (seekPlan && seekPlan.checkpointIndex >= 0) {
            // 命中最近 Checkpoint：同局且决斗盘已挂载时保持 rebuilding=false 不卸载 DOM。
            inPlace = seekPlan.inPlace;
            if (!inPlace) this.state.rebuilding = true;
            seekPlan.restore();
            this.state.currentIndex = seekPlan.checkpointIndex;
            startIndex = seekPlan.checkpointIndex + 1;
          } else {
            // 未命中可用快照或处于全量诊断采样：卸载牌面并从开局重建协议状态。
            this.state.rebuilding = true;
            session.reset();
            this.state.currentIndex = -1;
          }

          if (startIndex > request.index) {
            // 精确命中目标帧快照：0 帧增量重放，同步弹簧后直接等待双 rAF 渲染确认。
            await session.checkpoints?.afterSeekReconcile?.(inPlace);
            if (this.session !== session || session.closed) return;
            const rendered = new Promise<boolean>((resolve) => {
              this.renderWait = { revision: this.state.revision, resolve };
            });
            this.state.renderPending = true;
            this.state.rebuilding = false;
            if (!(await rendered) || this.session !== session || session.closed)
              return;
            this.state.currentIndex = request.index;
          } else {
            // 增量跨度 >= 4 帧时先让出一次事件循环把快照原地恢复与增量消息重放拆入不同宏任务，确保跨回合跳帧零 >50ms 长任务。
            if (!request.inspection && request.index - startIndex >= 3) {
              await this.delay(0);
              if (this.session !== session || session.closed) return;
            }
            // 包含目标消息本身。按用时和消息数分批，给输入和渲染留出帧内时间。
            let batchStart = startIndex;
            let deadline = performance.now() + 4;
            for (
              let index = startIndex;
              index <= request.index &&
              this.session === session &&
              !session.closed;
              index++
            ) {
              await dispatch(index);
              if (this.session !== session || session.closed) return;
              session.checkpoints?.afterDispatch?.(
                index,
                this.timelineMessages[index],
              );
              if (
                index < request.index &&
                (index - batchStart + 1 >= 10 || performance.now() >= deadline)
              ) {
                await this.delay(0);
                batchStart = index + 1;
                deadline = performance.now() + 4;
              }
              if (this.session !== session || session.closed) return;
              const inspect = request.inspection?.records.has(index);
              if (index === request.index || inspect) {
                if (index === request.index) {
                  await session.checkpoints?.afterSeekReconcile?.(inPlace);
                  if (this.session !== session || session.closed) return;
                }
                // Each observation needs a fresh render token, including consecutive records.
                if (inspect) this.state.revision++;
                // 状态恢复不等于 DOM 已更新；保持 seeking，直到界面明确确认渲染。
                const rendered = new Promise<boolean>((resolve) => {
                  this.renderWait = { revision: this.state.revision, resolve };
                });
                this.state.renderPending = true;
                this.state.rebuilding = false;
                if (
                  !(await rendered) ||
                  this.session !== session ||
                  session.closed
                )
                  return;
                this.state.currentIndex = index;
                if (inspect) {
                  await request.inspection!.afterRender(index);
                  if (this.session !== session || session.closed) return;
                  this.state.rebuilding = index !== request.index;
                }
              }
            }
          }
          if (this.session !== session || session.closed) return;
          session.cursor = request.index + 1;
          this.state.seeking = false;
          this.state.paused = true;
          this.state.waiting = true;
          this.presentation.seeking = false;
          this.seekRequest = undefined;
          request.resolve(true);
          continue;
        }
        if (session.cursor >= this.state.total) {
          this.finishBatch();
          // 文件结束后保留牌面和输入会话，等待回退、重新播放或关闭。
          this.state.ended = true;
          this.state.paused = true;
          this.state.waiting = true;
          await new Promise<void>((resolve) => {
            session.wake = resolve;
          });
          session.wake = undefined;
          continue;
        }
        // 连续播放保留原有节奏。单步不插入包间定时器，长段每 64 包让出一次事件循环。
        if (!this.state.paused) await this.delay(10 / this.state.speed);
        else if (this.batchSize >= 64) {
          this.finishBatch();
          await this.delay(0);
        }
        if (this.session !== session || session.closed || session.seek)
          continue;
        const dispatchedIndex = session.cursor;
        await dispatch(dispatchedIndex);
        if (!session.seek && !session.closed && this.session === session) {
          session.checkpoints?.afterDispatch?.(
            dispatchedIndex,
            this.timelineMessages[dispatchedIndex],
          );
          session.cursor += 1;
        }
      }
    } catch (error) {
      this.closeSession(session);
      throw error;
    }
  }

  private closeSession(session: PlaybackSession) {
    session.closed = true;
    session.wake?.();
    session.checkpoints?.clear?.();
    // 旧输入会话的关闭不能释放或重置新会话的等待。
    if (this.session === session) this.cancel();
  }

  private releaseAll() {
    this.advanceResolvers.splice(0).forEach((resolve) => resolve());
    this.state.waiting = false;
  }
}

const BATCHABLE = new Set([
  "update_data",
  "update_card",
  "hint",
  "time_limit",
  "reset_time",
  "wait",
  "card_hint",
  "player_hint",
  "field_disabled",
  "chain_solving",
  "chain_disabled",
  "chain_negated",
  "chain_end",
  "update_counter",
  "show_hint",
]);

const matchesAdvanceMask = (advanceMask: number, gameMsg?: string) => {
  if (!gameMsg) return false;
  const flag = GAME_MSG_ADVANCE_FLAGS[gameMsg];
  return flag !== undefined && (advanceMask & flag) !== 0;
};

function firstIndexAfter(positions: readonly number[], index: number): number {
  let lo = 0;
  let hi = positions.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (positions[mid] <= index) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
