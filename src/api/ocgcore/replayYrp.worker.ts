import {
  isCdnProxyUnavailable,
  setCdnProxyOrigin,
  setCdnProxyUnavailable,
} from "@/infra/cdnProxy";

import i18next from "../../infra/i18n.ts";
import type { ReleasedCardCodeMap } from "../releasedCardCodeMap";
import type { ReplayEngineCache } from "./localReplayEngine";
import type {
  ReplayResources,
  ReplayWorkerResourceKeys,
  ReplayWorkerResourcesPayload,
  ReplayWorkerResult,
} from "./replayWorker";
import { parseYrp, yrpDecks } from "./yrp";

interface ReplayWorkerRequest {
  data: ArrayBuffer;
  game: number;
  language: string;
  resources?: ReplayWorkerResourcesPayload;
  resourceKeys?: ReplayWorkerResourceKeys;
  cdnProxyUnavailable: boolean;
  cdnProxyOrigin?: string;
}

interface ReleasedCodesReply {
  releasedCardCodes: ReleasedCardCodeMap;
}

interface ColumnarBufferReply {
  columnarBuffer: ArrayBuffer | null;
}

const engineCache: ReplayEngineCache = {};
/** 暂存本次已接收的脚本包缓冲，以便其它资源 cacheMiss 重试时免于主线程二次传输已 detached 的 ArrayBuffer */
let stagedScripts: { key: string; buffers: ArrayBuffer[] } | undefined;
let pendingReleasedCodes: ((codes: ReleasedCardCodeMap) => void) | undefined;
let pendingColumnarBuffer: ((buffer: ArrayBuffer | null) => void) | undefined;

function requestReleasedCardCodes(): Promise<ReleasedCardCodeMap> {
  return new Promise((resolve) => {
    pendingReleasedCodes = resolve;
    self.postMessage({ requestReleasedCardCodes: true });
  });
}

function requestColumnarBuffer(): Promise<ArrayBuffer | null> {
  return new Promise((resolve) => {
    pendingColumnarBuffer = resolve;
    self.postMessage({ requestColumnarBuffer: true });
  });
}

function getCachedResourceKeys(): ReplayWorkerResourceKeys {
  const keys: ReplayWorkerResourceKeys = {};
  if (engineCache.scripts) {
    keys.scriptsKey = engineCache.scripts.key;
  } else if (stagedScripts) {
    keys.scriptsKey = stagedScripts.key;
  }
  if (engineCache.sql) {
    keys.sqlWasmKey = engineCache.sql.key;
  }
  if (engineCache.sources) {
    const [, releaseDbKey, preReleaseDbKey] =
      engineCache.sources.key.split("|");
    if (releaseDbKey && preReleaseDbKey) {
      keys.releaseDbKey = releaseDbKey;
      keys.preReleaseDbKey = preReleaseDbKey;
    }
  }
  if (engineCache.columnar) {
    keys.columnarKey = engineCache.columnar.key;
  }
  return keys;
}

function stageIncomingScripts(
  resources: ReplayWorkerResourcesPayload,
  keys?: ReplayWorkerResourceKeys,
) {
  if (
    resources.scripts &&
    resources.scripts.length > 0 &&
    resources.scripts.every((buf) => buf.byteLength > 0) &&
    keys?.scriptsKey
  ) {
    if (engineCache.scripts && engineCache.scripts.key !== keys.scriptsKey) {
      engineCache.scripts = undefined;
    }
    stagedScripts = { key: keys.scriptsKey, buffers: resources.scripts };
  }
}

function hasRequiredCachedResources(
  resources: ReplayWorkerResourcesPayload,
  keys?: ReplayWorkerResourceKeys,
): boolean {
  if (!resources.scripts) {
    if (!keys?.scriptsKey) return false;
    if (engineCache.scripts?.key === keys.scriptsKey) {
      // 将在 localReplayEngine.resolveScriptReader 中直接命中 engineCache.scripts
    } else if (stagedScripts?.key === keys.scriptsKey) {
      resources.scripts = stagedScripts.buffers;
    } else {
      return false;
    }
  }
  if (!resources.sqlWasm) {
    if (!keys?.sqlWasmKey || engineCache.sql?.key !== keys.sqlWasmKey) {
      return false;
    }
  }
  if (!resources.databases) {
    const dbKey =
      keys?.sqlWasmKey && keys?.releaseDbKey && keys?.preReleaseDbKey
        ? `${keys.sqlWasmKey}|${keys.releaseDbKey}|${keys.preReleaseDbKey}`
        : undefined;
    if (!dbKey || engineCache.sources?.key !== dbKey) {
      return false;
    }
  }
  if (!resources.columnarBuffer && keys?.columnarKey) {
    if (engineCache.columnar?.key !== keys.columnarKey) {
      return false;
    }
  }
  return true;
}

self.onmessage = async ({
  data: message,
}: MessageEvent<
  ReplayWorkerRequest | ReleasedCodesReply | ColumnarBufferReply
>) => {
  if ("releasedCardCodes" in message) {
    const resolve = pendingReleasedCodes;
    pendingReleasedCodes = undefined;
    resolve?.(message.releasedCardCodes);
    return;
  }
  if ("columnarBuffer" in message) {
    const resolve = pendingColumnarBuffer;
    pendingColumnarBuffer = undefined;
    resolve?.(message.columnarBuffer);
    return;
  }
  setCdnProxyOrigin(message.cdnProxyOrigin);
  setCdnProxyUnavailable(message.cdnProxyUnavailable);
  try {
    await i18next.changeLanguage(message.language);
    const yrp = parseYrp(message.data, !message.resources);
    const result: ReplayWorkerResult = { decks: yrpDecks(yrp, message.game) };
    if (message.resources) {
      stageIncomingScripts(message.resources, message.resourceKeys);
      if (
        !hasRequiredCachedResources(message.resources, message.resourceKeys)
      ) {
        self.postMessage({
          cacheMiss: true,
          cachedKeys: getCachedResourceKeys(),
          cdnProxyUnavailable: isCdnProxyUnavailable(),
        });
        return;
      }
      const { renderYrp } = await import("./localReplayEngine");
      const rendered = await renderYrp(
        yrp,
        message.data,
        message.resources as ReplayResources,
        (progress) => self.postMessage({ progress }),
        {
          game: message.game,
          loadReleasedCardCodes: requestReleasedCardCodes,
          loadColumnarBuffer: requestColumnarBuffer,
          cache: engineCache,
          resourceKeys: message.resourceKeys,
        },
      );
      if (
        engineCache.scripts &&
        stagedScripts?.key === engineCache.scripts.key
      ) {
        stagedScripts = undefined;
      }
      Object.assign(result, rendered);
    }
    self.postMessage(
      {
        result,
        cachedKeys: getCachedResourceKeys(),
        cdnProxyUnavailable: isCdnProxyUnavailable(),
      },
      result.replay ? { transfer: [result.replay] } : undefined,
    );
  } catch (error) {
    self.postMessage({
      error:
        error instanceof Error ? error.message : i18next.t("Errors:Processing"),
      cdnProxyUnavailable: isCdnProxyUnavailable(),
    });
  }
};
