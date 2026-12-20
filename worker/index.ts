import { handleCdnRequest } from "./cdnProxy.ts";

interface ExecutionContext {
  waitUntil(task: Promise<void>): void;
}

declare const caches: CacheStorage & { default: Cache };

export default {
  fetch(request: Request, _env: unknown, ctx: ExecutionContext) {
    return handleCdnRequest(request, {
      cache: caches.default,
      waitUntil: (task) => ctx.waitUntil(task),
      fetch: (url, init) => fetch(url, init),
    });
  },
};
