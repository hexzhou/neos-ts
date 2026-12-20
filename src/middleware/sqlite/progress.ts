/** 三个资源独立计进度，重试和乱序回调都不能让已完成的部分倒退。 */
export function createWeightedProgress(onProgress?: (value: number) => void) {
  const progress = { release: 0, sql: 0, preRelease: 0 };
  return (channel: keyof typeof progress, value: number) => {
    if (Number.isNaN(value)) return;
    progress[channel] = Math.max(progress[channel], Math.min(1, value));
    const total =
      (progress.release * 85 + progress.sql * 10 + progress.preRelease * 5) /
      100;
    onProgress?.(Math.min(1, total));
  };
}
