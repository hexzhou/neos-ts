/**
 * 纹理与缩略图离线解码 Worker。
 *
 * 复用浏览器 HTTP 磁盘缓存拉取卡图并按需做硬件降采样：
 * - thumbnail：借助 createImageBitmap + OffscreenCanvas.convertToBlob 生成极小缩略 Blob，供主线程创建 ObjectURL；
 * - bitmap：直接生成并零拷贝 Transferable 回传 ImageBitmap，供后续决斗盘渲染层消费。
 */

export interface TextureWorkerRequest {
  id: number;
  kind: "thumbnail" | "bitmap";
  url: string;
  width: number;
  height: number;
  quality?: number;
  /** 主线程已解码位图零拷贝直传（彻底避免 Worker 重新 fetch 穿透 302 no-store 网关）。 */
  sourceBitmap?: ImageBitmap;
}

export type TextureWorkerResponse =
  | {
      id: number;
      ok: true;
      kind: "thumbnail";
      blob: Blob;
    }
  | {
      id: number;
      ok: true;
      kind: "bitmap";
      bitmap: ImageBitmap;
    }
  | {
      id: number;
      ok: false;
      kind: "thumbnail" | "bitmap";
      unsupported?: boolean;
      reason?: string;
    };

const DEFAULT_THUMB_QUALITY = 0.82;

interface ResizeCapableBitmapOptions extends ImageBitmapOptions {
  resizeWidth?: number;
  resizeHeight?: number;
  resizeQuality?: "pixelated" | "low" | "medium" | "high";
}

function isPositiveSize(width: number, height: number): boolean {
  return (
    Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
  );
}

/** 将主线程已传入的 ImageBitmap 按目标尺寸缩放（若已满足尺寸则直接原样复用）。 */
function scaleExistingBitmap(
  input: ImageBitmap,
  width: number,
  height: number,
): ImageBitmap {
  const targetWidth = isPositiveSize(width, height) ? Math.round(width) : 0;
  const targetHeight = isPositiveSize(width, height) ? Math.round(height) : 0;
  if (
    targetWidth <= 0 ||
    targetHeight <= 0 ||
    (input.width <= targetWidth && input.height <= targetHeight) ||
    typeof OffscreenCanvas !== "function"
  ) {
    return input;
  }
  try {
    const canvas = new OffscreenCanvas(targetWidth, targetHeight);
    const ctx = canvas.getContext("2d");
    if (!ctx) return input;
    ctx.drawImage(input, 0, 0, targetWidth, targetHeight);
    input.close();
    return canvas.transferToImageBitmap();
  } catch {
    return input;
  }
}

/** 优先走浏览器原生硬件降采样，旧环境自动回退到 OffscreenCanvas 缩放。 */
async function decodeScaledBitmap(
  sourceBlob: Blob,
  width: number,
  height: number,
): Promise<ImageBitmap | null> {
  if (typeof createImageBitmap !== "function") {
    return null;
  }

  const targetWidth = isPositiveSize(width, height) ? Math.round(width) : 0;
  const targetHeight = isPositiveSize(width, height) ? Math.round(height) : 0;

  if (targetWidth > 0 && targetHeight > 0) {
    try {
      const options: ResizeCapableBitmapOptions = {
        resizeWidth: targetWidth,
        resizeHeight: targetHeight,
        resizeQuality: "medium",
      };
      return await createImageBitmap(sourceBlob, options);
    } catch {
      // 某些浏览器不支持 resizeWidth 选项，降级为无参解码后再用离屏画布缩放。
    }
  }

  const fullBitmap = await createImageBitmap(sourceBlob);
  if (
    targetWidth <= 0 ||
    targetHeight <= 0 ||
    (fullBitmap.width <= targetWidth && fullBitmap.height <= targetHeight)
  ) {
    return fullBitmap;
  }

  if (typeof OffscreenCanvas !== "function") {
    return fullBitmap;
  }

  try {
    const canvas = new OffscreenCanvas(targetWidth, targetHeight);
    const ctx = canvas.getContext("2d");
    if (!ctx) return fullBitmap;
    ctx.drawImage(fullBitmap, 0, 0, targetWidth, targetHeight);
    fullBitmap.close();
    return canvas.transferToImageBitmap();
  } catch {
    return fullBitmap;
  }
}

/** 将降采样后的 ImageBitmap 编码为轻量 WebP，不支持 WebP 编码时自动回退 JPEG。 */
async function encodeThumbnailBlob(
  bitmap: ImageBitmap,
  quality: number,
): Promise<Blob | null> {
  if (
    typeof OffscreenCanvas !== "function" ||
    typeof OffscreenCanvas.prototype.convertToBlob !== "function"
  ) {
    return null;
  }

  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height);

  try {
    const webp = await canvas.convertToBlob({
      type: "image/webp",
      quality,
    });
    if (webp.size > 0 && webp.type === "image/webp") {
      return webp;
    }
  } catch {
    // 部分内核不支持 WebP 离屏编码，继续尝试 JPEG。
  }

  try {
    const jpeg = await canvas.convertToBlob({
      type: "image/jpeg",
      quality,
    });
    if (jpeg.size > 0) {
      return jpeg;
    }
  } catch {
    // 忽略并交由上层回退原始 URL。
  }

  return null;
}

async function handleRequest(request: TextureWorkerRequest): Promise<void> {
  const { id, kind, url, width, height, sourceBitmap } = request;

  if (typeof createImageBitmap !== "function" && !sourceBitmap) {
    const reply: TextureWorkerResponse = {
      id,
      ok: false,
      kind,
      unsupported: true,
      reason: "createImageBitmap-unavailable",
    };
    self.postMessage(reply);
    return;
  }

  if (
    kind === "thumbnail" &&
    (typeof OffscreenCanvas !== "function" ||
      typeof OffscreenCanvas.prototype.convertToBlob !== "function")
  ) {
    sourceBitmap?.close();
    const reply: TextureWorkerResponse = {
      id,
      ok: false,
      kind,
      unsupported: true,
      reason: "offscreen-canvas-unavailable",
    };
    self.postMessage(reply);
    return;
  }

  try {
    let bitmap: ImageBitmap | null = null;
    if (sourceBitmap) {
      bitmap = scaleExistingBitmap(sourceBitmap, width, height);
    } else {
      // 同源与跨域公开卡图均允许命中 HTTP 磁盘缓存。
      const response = await fetch(url, {
        mode: "cors",
        credentials: "omit",
      });
      if (!response.ok) {
        const reply: TextureWorkerResponse = {
          id,
          ok: false,
          kind,
          reason: `http-${response.status}`,
        };
        self.postMessage(reply);
        return;
      }

      const sourceBlob = await response.blob();
      if (!sourceBlob.size || sourceBlob.type === "image/svg+xml") {
        // SVG 无法被多数浏览器的 createImageBitmap 直接位图化，直接交回原 URL。
        const reply: TextureWorkerResponse = {
          id,
          ok: false,
          kind,
          reason: "unsupported-mime",
        };
        self.postMessage(reply);
        return;
      }

      bitmap = await decodeScaledBitmap(sourceBlob, width, height);
    }

    if (!bitmap) {
      const reply: TextureWorkerResponse = {
        id,
        ok: false,
        kind,
        unsupported: true,
        reason: "bitmap-decode-unavailable",
      };
      self.postMessage(reply);
      return;
    }

    if (kind === "bitmap") {
      const reply: TextureWorkerResponse = {
        id,
        ok: true,
        kind: "bitmap",
        bitmap,
      };
      self.postMessage(reply, { transfer: [bitmap] });
      return;
    }

    let thumbBlob: Blob | null = null;
    try {
      thumbBlob = await encodeThumbnailBlob(
        bitmap,
        request.quality ?? DEFAULT_THUMB_QUALITY,
      );
    } finally {
      // 编码完成后立即释放位图，避免 Worker 侧累积显存/内存。
      bitmap.close();
    }

    if (!thumbBlob) {
      const reply: TextureWorkerResponse = {
        id,
        ok: false,
        kind: "thumbnail",
        unsupported: true,
        reason: "encode-failed",
      };
      self.postMessage(reply);
      return;
    }

    const reply: TextureWorkerResponse = {
      id,
      ok: true,
      kind: "thumbnail",
      blob: thumbBlob,
    };
    self.postMessage(reply);
  } catch (error) {
    const reply: TextureWorkerResponse = {
      id,
      ok: false,
      kind,
      reason: error instanceof Error ? error.message : "worker-fetch-failed",
    };
    self.postMessage(reply);
  }
}

self.onmessage = (event: MessageEvent<TextureWorkerRequest>) => {
  void handleRequest(event.data);
};
