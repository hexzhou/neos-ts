export const CDN_ORIGIN = "https://sapi.moecube.com:444";
export const CDN_PROXY_HEADER = "x-neos-cdn-proxy";

interface CdnRule {
  pattern: RegExp;
  contentType: string;
  edgeTtl: number;
  allowVersion: boolean;
  minBytes?: number;
}

const database = "application/x-protobuf";
const plainText = "text/plain; charset=utf-8";
const hourly = { edgeTtl: 3600, allowVersion: false };
const preRelease = { edgeTtl: 300, allowVersion: true };
const rules: CdnRule[] = [
  {
    pattern:
      /^\/cdn\/ygopro-database\/(zh-CN|en-US|ja-JP|ko-KR|es-ES)\/cards\.cdb$/,
    contentType: database,
    minBytes: 4096,
    ...hourly,
  },
  {
    pattern:
      /^\/cdn\/ygopro-database\/(zh-CN|en-US|ja-JP|ko-KR|es-ES)\/(lflist|strings)\.conf$/,
    contentType: plainText,
    ...hourly,
  },
  {
    pattern: /^\/cdn\/cn-database\/env408-zh-CN\/expansions\/lflist\.conf$/,
    contentType: plainText,
    ...hourly,
  },
  {
    pattern: /^\/cdn\/ygopro-super-pre\/data\/version\.txt$/,
    contentType: plainText,
    edgeTtl: 60,
    allowVersion: false,
  },
  {
    pattern: /^\/cdn\/ygopro-super-pre\/data\/test-release\.cdb$/,
    contentType: database,
    minBytes: 16,
    ...preRelease,
  },
  {
    pattern: /^\/cdn\/ygopro-super-pre\/data\/test-release-v2\.json$/,
    contentType: "application/json; charset=utf-8",
    ...preRelease,
  },
  {
    pattern:
      /^\/cdn\/ygopro-super-pre\/data\/script\/[A-Za-z0-9_-][A-Za-z0-9._-]*\.lua$/,
    contentType: plainText,
    ...preRelease,
  },
];

/** 浏览器和边缘代理共用白名单，回源地址和缓存键使用同一个规范路径。 */
export function matchCdnResource(rawUrl: string) {
  // URL 解析会折叠点段并把反斜杠改为斜杠，先检查原始路径。
  if (/\.\.|[\\\0]|%(?:2e|2f|5c|00)/i.test(rawUrl.split(/[?#]/, 1)[0])) return;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return;
  }
  if (url.username || url.password) return;
  const rule = rules.find(({ pattern }) => pattern.test(url.pathname));
  if (!rule) return;
  const version = rule.allowVersion && url.searchParams.get("v");
  const search = version && /^\d{1,20}$/.test(version) ? "?v=" + version : "";
  return {
    origin: url.origin,
    path: url.pathname + search,
    contentType: rule.contentType,
    edgeTtl: search ? 86400 : rule.edgeTtl,
    minBytes: rule.minBytes,
  };
}
