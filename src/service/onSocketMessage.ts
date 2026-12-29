/*
 * 长连接消息事件订阅处理逻辑
 *
 * 按连接容器串行排队，并在首次收到协议消息时按需加载决斗分发运行时，
 * 避免未进入对局时把全量协议处理器拉入首屏入口包。
 */
import type { Container } from "@/container";
import { detachLookahead } from "@/infra/packetLookahead";

type SocketRuntime = typeof import("./duel/socketRuntime");

// 每个容器维护自己的顺序队列，新连接不会等待旧对局尚未完成的弹窗或动画。
const queues = new WeakMap<Container, Promise<void>>();
let cachedRuntime: SocketRuntime | undefined;
let runtimePromise: Promise<SocketRuntime> | undefined;

function loadSocketRuntime(): Promise<SocketRuntime> {
  if (cachedRuntime) return Promise.resolve(cachedRuntime);
  if (!runtimePromise) {
    runtimePromise = import("./duel/socketRuntime")
      .then((mod) => {
        cachedRuntime = mod;
        return mod;
      })
      .catch((error) => {
        runtimePromise = undefined;
        throw error;
      });
  }
  return runtimePromise;
}

export function preloadSocketRuntime(): Promise<SocketRuntime> {
  return loadSocketRuntime();
}

/** Start loading the packet dispatcher while the lazy route runs its loader. */
export function withSocketRuntime<Args extends unknown[], Result>(
  loader: (...args: Args) => Result,
  { optional = false } = {},
) {
  return async (...args: Args) => {
    const warmup = preloadSocketRuntime();
    const [, result] = await Promise.all([
      optional ? warmup.catch(() => undefined) : warmup,
      Promise.resolve().then(() => loader(...args)),
    ]);
    return result;
  };
}

export default async function handleSocketMessage(
  container: Container,
  e: MessageEvent,
) {
  // 动画和选卡处理需要等待完成，后续协议消息才能读取对应的最新状态。
  const next = (queues.get(container) ?? Promise.resolve()).then(async () => {
    if (container.conn.cancelled) {
      detachLookahead(container.conn);
      return;
    }
    const runtime = cachedRuntime ?? (await loadSocketRuntime());
    if (container.conn.cancelled) {
      detachLookahead(container.conn);
      return;
    }
    await runtime.dispatchSocketMessage(container, e);
  });
  queues.set(container, next);
  await next;
}
