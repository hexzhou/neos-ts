import { HAND_HOVER_LIFT_Y } from "./projection.ts";

/** 悬停位移随真实经过时间变化，到达亚像素阈值后精确停在目标。 */
export class HandHoverMotion {
  private current = 0;
  private target = 0;
  private lastTime = 0;

  get offset(): number {
    return this.current;
  }

  get moving(): boolean {
    return this.current !== this.target;
  }

  setLifted(lifted: boolean, nowMs: number): void {
    const target = lifted ? HAND_HOVER_LIFT_Y : 0;
    if (this.target === target) return;
    this.lastTime = nowMs;
    this.target = target;
  }

  snap(lifted: boolean): void {
    this.current = this.target = lifted ? HAND_HOVER_LIFT_Y : 0;
  }

  step(nowMs: number, maxDeltaMs: number): boolean {
    if (!this.moving || nowMs <= this.lastTime) return false;
    const dtSec = Math.min(nowMs - this.lastTime, maxDeltaMs) / 1000;
    this.lastTime = nowMs;
    this.current += (this.target - this.current) * (1 - Math.exp(-26 * dtSec));
    if (Math.abs(this.target - this.current) < 0.05) this.current = this.target;
    return true;
  }
}
