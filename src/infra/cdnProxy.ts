import { useConfig } from "@/config";

import { CDN_ORIGIN, CDN_PROXY_HEADER, matchCdnResource } from "./cdnRules";
import i18next from "./i18n.ts";
import {
  type CardResourceFetcher,
  type FetchOptions,
  pfetch,
  ResourceHttpError,
} from "./pfetch";

export { CDN_PROXY_HEADER };

let proxyUnavailable = false;
let proxyOrigin = "";

export function isCdnProxyUnavailable() {
  return proxyUnavailable;
}

export function setCdnProxyUnavailable(value: boolean) {
  proxyUnavailable = value;
}

export function setCdnProxyOrigin(origin?: string) {
  if (!origin) {
    proxyOrigin = "";
    return;
  }
  try {
    const parsed = new URL(origin);
    proxyOrigin =
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.origin === origin
        ? parsed.origin
        : "";
  } catch {
    proxyOrigin = "";
  }
}

export function resetCdnProxyState() {
  setCdnProxyUnavailable(false);
  setCdnProxyOrigin();
}

export function resolveCdnProxyUrl(
  rawUrl: string,
  proxyPath = useConfig().cdnProxyPath,
) {
  const prefix = proxyPath.replace(/\/+$/, "");
  const protocol = globalThis.location?.protocol;
  const sameOrigin = protocol === "http:" || protocol === "https:";
  if (!/^\/(?!\/)[^\\?#]+$/.test(prefix) || (!sameOrigin && !proxyOrigin))
    return;
  const resource = matchCdnResource(rawUrl);
  if (resource?.origin === CDN_ORIGIN)
    return (
      (sameOrigin ? "" : proxyOrigin) +
      prefix +
      resource.path.slice("/cdn".length)
    );
  return undefined;
}

function isProxyResponse(response: Response) {
  return response.headers.get(CDN_PROXY_HEADER) === "1";
}

async function withCdnFallback(
  rawUrl: string,
  signal: AbortSignal | null | undefined,
  request: (url: string, proxy: boolean) => Promise<Response>,
) {
  if (signal?.aborted) throw new Error(i18next.t("Errors:CancelLoad"));
  const proxyUrl = !proxyUnavailable && resolveCdnProxyUrl(rawUrl);
  if (proxyUrl) {
    try {
      const response = await request(proxyUrl, true);
      if (signal?.aborted) throw new Error(i18next.t("Errors:CancelLoad"));
      if (!response.ok || !isProxyResponse(response))
        throw new ResourceHttpError(response.status, response.headers);
      return response;
    } catch (error) {
      if (signal?.aborted) throw new Error(i18next.t("Errors:CancelLoad"));
      if (error instanceof ResourceHttpError && error.status < 500) {
        // 带标记的错误和调用方拒收的响应都不应改用直连绕过检查。
        if (error.headers?.get(CDN_PROXY_HEADER) === "1") throw error;
        setCdnProxyUnavailable(true);
      }
      // 无论是否有代理标记，服务端错误和网络异常都仅影响本次请求。
    }
  }
  return request(rawUrl, false);
}

export function fetchCdnResource(
  rawUrl: string,
  options?: FetchOptions,
  direct: CardResourceFetcher | typeof pfetch = pfetch,
) {
  let maxProgress = 0;
  const progressCallback = (value: number) => {
    if (value <= maxProgress) return;
    maxProgress = value;
    options?.progressCallback?.(value);
  };
  return withCdnFallback(rawUrl, options?.init?.signal, (url, proxy) => {
    if (!proxy) return direct(url, { ...options, progressCallback });
    const headers = new Headers(options?.init?.headers);
    headers.delete("Range");
    return pfetch(url, {
      ...options,
      init: { ...options?.init, headers },
      chunkSize: undefined,
      progressCallback,
      acceptResponse: (response) => {
        if (!isProxyResponse(response)) return false;
        if (response.status !== 200 || response.headers.has("content-range"))
          throw new ResourceHttpError(
            response.status,
            response.headers,
            i18next.t("Errors:PartialResponse"),
          );
        return options?.acceptResponse?.(response) ?? true;
      },
    });
  });
}

export function headCdnResource(rawUrl: string, signal?: AbortSignal) {
  return withCdnFallback(rawUrl, signal, async (url) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(abort, 5_000);
    try {
      const response = await fetch(url, {
        method: "HEAD",
        cache: "no-cache",
        signal: controller.signal,
      });
      if (controller.signal.aborted) throw new Error("资源校验超时或已取消");
      return response;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    }
  });
}
