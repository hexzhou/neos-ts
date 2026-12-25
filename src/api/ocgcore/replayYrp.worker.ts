import {
  isCdnProxyUnavailable,
  setCdnProxyOrigin,
  setCdnProxyUnavailable,
} from "@/infra/cdnProxy";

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
  resources?: ReplayWorkerResourcesPayload;
  resourceKeys?: ReplayWorkerResourceKeys;
  cdnProxyUnavailable: boolean;
  cdnProxyOrigin?: string;
}

interface ReleasedCodesReply {
  releasedCardCodes: ReleasedCardCodeMap;
}

const engineCache: ReplayEngineCache = {};
let pendingReleasedCodes: ((codes: ReleasedCardCodeMap) => void) | undefined;

function requestReleasedCardCodes(): Promise<ReleasedCardCodeMap> {
  return new Promise((resolve) => {
    pendingReleasedCodes = resolve;
    self.postMessage({ requestReleasedCardCodes: true });
  });
}

function getCachedResourceKeys(): ReplayWorkerResourceKeys {
  const keys: ReplayWorkerResourceKeys = {};
  if (engineCache.scripts) {
    keys.scriptsKey = engineCache.scripts.key;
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
  return keys;
}

function hasRequiredCachedResources(
  resources: ReplayWorkerResourcesPayload,
  keys?: ReplayWorkerResourceKeys,
): boolean {
  if (!resources.scripts) {
    if (!keys?.scriptsKey || engineCache.scripts?.key !== keys.scriptsKey) {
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
  return true;
}

self.onmessage = async ({
  data: message,
}: MessageEvent<ReplayWorkerRequest | ReleasedCodesReply>) => {
  if ("releasedCardCodes" in message) {
    const resolve = pendingReleasedCodes;
    pendingReleasedCodes = undefined;
    resolve?.(message.releasedCardCodes);
    return;
  }
  setCdnProxyOrigin(message.cdnProxyOrigin);
  setCdnProxyUnavailable(message.cdnProxyUnavailable);
  try {
    const yrp = parseYrp(message.data, !message.resources);
    const result: ReplayWorkerResult = { decks: yrpDecks(yrp, message.game) };
    if (message.resources) {
      if (
        !hasRequiredCachedResources(message.resources, message.resourceKeys)
      ) {
        self.postMessage({
          cacheMiss: true,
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
          cache: engineCache,
          resourceKeys: message.resourceKeys,
        },
      );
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
      error: error instanceof Error ? error.message : "录像处理失败",
      cdnProxyUnavailable: isCdnProxyUnavailable(),
    });
  }
};
