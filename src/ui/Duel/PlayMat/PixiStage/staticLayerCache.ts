import type { ViewportProjectionParams } from "./projection";

/** 每层单独比较投影、视角和可见几何签名；调用方可复用签名数组。 */
export class StaticLayerCache {
  private viewport?: ViewportProjectionParams;
  private perspectiveOwner?: number;
  private readonly signature: number[] = [];

  changed(
    viewport: ViewportProjectionParams,
    perspectiveOwner: number,
    signature: ArrayLike<number>,
  ): boolean {
    const previous = this.viewport;
    if (
      previous &&
      (previous === viewport ||
        (previous.width === viewport.width &&
          previous.height === viewport.height &&
          previous.scale === viewport.scale &&
          previous.planeRotateX === viewport.planeRotateX &&
          previous.perspective === viewport.perspective)) &&
      this.perspectiveOwner === perspectiveOwner &&
      this.signature.length === signature.length
    ) {
      let i = 0;
      while (i < signature.length && this.signature[i] === signature[i]) i++;
      if (i === signature.length) return false;
    }

    this.viewport = viewport;
    this.perspectiveOwner = perspectiveOwner;
    this.signature.length = signature.length;
    for (let i = 0; i < signature.length; i++) this.signature[i] = signature[i];
    return true;
  }
}
