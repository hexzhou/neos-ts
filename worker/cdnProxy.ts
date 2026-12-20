import {
  CDN_ORIGIN,
  CDN_PROXY_HEADER,
  matchCdnResource,
} from "../src/infra/cdnRules.ts";

interface ProxyContext {
  cache: {
    match(key: Request): Promise<Response | undefined>;
    put(key: Request, response: Response): Promise<void>;
  };
  waitUntil(task: Promise<void>): void;
  fetch(url: string, init: RequestInit): Promise<Response>;
}

function errorResponse(status: number) {
  const headers = new Headers({
    [CDN_PROXY_HEADER]: "1",
    "Cache-Control": "no-store",
  });
  if (status === 405) headers.set("Allow", "GET, HEAD");
  return new Response(null, { status, headers });
}

const sqliteHeader = new TextEncoder().encode("SQLite format 3\0");

/** 只复制校验所需的字节；跨过边界的同一块数据在返回时补回。 */
async function readPrefix(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limit: number,
) {
  let bytes = new Uint8Array(Math.min(limit, 4096));
  let size = 0;
  let rest: Uint8Array | undefined;
  while (size < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    const take = Math.min(value.byteLength, limit - size);
    if (size + take > bytes.length) {
      const next = new Uint8Array(
        Math.min(limit, Math.max(bytes.length * 2, size + take)),
      );
      next.set(bytes);
      bytes = next;
    }
    bytes.set(value.subarray(0, take), size);
    size += take;
    if (take < value.byteLength) rest = value.subarray(take);
  }
  return { bytes: bytes.subarray(0, size), rest };
}

function validText(bytes: Uint8Array, file: string) {
  const text = new TextDecoder().decode(bytes).trim();
  if (!text || /^(?:<!doctype|<html|<\?xml|<error)/i.test(text)) return false;
  if (file.endsWith(".txt")) return /^\d{1,20}$/.test(text);
  if (file.endsWith(".json")) {
    const list: unknown = JSON.parse(text);
    return (
      Array.isArray(list) &&
      list.every(
        (item: unknown) =>
          typeof item === "object" &&
          item !== null &&
          "id" in item &&
          Number.isFinite(item.id),
      )
    );
  }
  return true;
}

async function checkedBody(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  path: string,
  minBytes?: number,
) {
  const file = path.split("?", 1)[0];
  const prefixLength = minBytes ?? (file.endsWith(".conf") ? 512 : undefined);
  if (prefixLength === undefined) {
    // 多读一个字节即可区分恰好达到上限和正文超限，按解码后的实际大小校验。
    const limit = file.endsWith(".txt")
      ? 64
      : file.endsWith(".lua")
      ? 1024 * 1024
      : 2 * 1024 * 1024;
    const { bytes } = await readPrefix(reader, limit + 1);
    if (bytes.length > limit || !validText(bytes, file))
      throw new Error("资源正文无效");
    return bytes;
  }

  const { bytes, rest } = await readPrefix(reader, prefixLength);
  if (minBytes !== undefined) {
    if (
      bytes.length < minBytes ||
      !sqliteHeader.every((byte, i) => bytes[i] === byte)
    )
      throw new Error("卡库文件头或长度无效");
  } else if (!validText(bytes, file)) throw new Error("配置文件正文无效");

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      if (rest) controller.enqueue(rest);
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

export async function handleCdnRequest(request: Request, ctx: ProxyContext) {
  const { method } = request;
  if (method !== "GET" && method !== "HEAD") return errorResponse(405);
  const resource = matchCdnResource(request.url);
  if (!resource) return errorResponse(404);

  const { origin, path, contentType, edgeTtl, minBytes } = resource;
  const key = new Request(origin + path, { method: "GET" });
  let cached: Response | undefined;
  try {
    cached = await ctx.cache.match(key);
  } catch {
    // 边缘缓存不可用时直接回源。
  }
  if (cached) {
    return method === "HEAD"
      ? new Response(null, { status: cached.status, headers: cached.headers })
      : cached;
  }

  let upstream: Response;
  try {
    // 不转发浏览器的 Range、Cookie 或条件请求头。
    upstream = await ctx.fetch(CDN_ORIGIN + path, {
      method,
      redirect: "follow",
    });
  } catch {
    return errorResponse(502);
  }
  if (upstream.status !== 200) {
    void upstream.body?.cancel().catch(() => {});
    const invalid =
      upstream.ok || (method === "HEAD" && upstream.status >= 500);
    return errorResponse(invalid ? 502 : upstream.status);
  }

  const source = upstream.headers;
  const mime = source
    .get("content-type")
    ?.split(";", 1)[0]
    .trim()
    .toLowerCase();
  const rawLength = source.get("content-length");
  const length = rawLength && /^\d+$/.test(rawLength) ? rawLength : undefined;
  const encoding = source.get("content-encoding")?.toLowerCase();
  const identity = !encoding || encoding === "identity";
  // 所有白名单资源都拒绝错误页和部分响应，避免污染边缘缓存。
  if (
    source.has("content-range") ||
    mime === "text/html" ||
    mime === "application/xml" ||
    mime === "text/xml" ||
    (identity &&
      minBytes !== undefined &&
      length !== undefined &&
      Number(length) < minBytes)
  ) {
    void upstream.body?.cancel().catch(() => {});
    return errorResponse(502);
  }

  const headers = new Headers({
    "Content-Type": contentType,
    "Cache-Control":
      method === "HEAD" ? "no-store" : `public, max-age=0, s-maxage=${edgeTtl}`,
    [CDN_PROXY_HEADER]: "1",
    "X-Content-Type-Options": "nosniff",
  });
  for (const name of ["ETag", "Last-Modified"]) {
    const value = source.get(name);
    if (value) headers.set(name, value);
  }
  if (length && identity) headers.set("X-Uncompressed-Content-Length", length);
  if (method === "HEAD") return new Response(null, { headers });

  const reader = upstream.body?.getReader();
  if (!reader) return errorResponse(502);
  let body: BodyInit;
  try {
    body = await checkedBody(reader, path, minBytes);
  } catch {
    void reader.cancel().catch(() => {});
    return errorResponse(502);
  }
  const out = new Response(body, { headers });
  const cachedClone = out.clone();
  ctx.waitUntil(
    Promise.resolve()
      .then(() => ctx.cache.put(key, cachedClone))
      .catch(() => {
        // 写入失败时释放缓存分支，不影响客户端继续读取。
        void cachedClone.body?.cancel().catch(() => {});
      }),
  );
  return out;
}
