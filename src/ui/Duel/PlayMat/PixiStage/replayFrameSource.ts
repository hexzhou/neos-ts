interface ReplayFrameSourceOptions<T> {
  read: () => T;
  isRestoring: () => boolean;
  watch: (notify: () => void) => () => void;
}

/** 保留上一份已发布的牌面，直到本次回放定位进入渲染确认。 */
export function createReplayFrameSource<T>({
  read,
  isRestoring,
  watch,
}: ReplayFrameSourceOptions<T>) {
  let visible: T;
  let hasVisible = false;
  let subscriptions = 0;
  const getSnapshot = () => {
    if (!hasVisible || !isRestoring()) {
      visible = read();
      hasVisible = true;
    }
    return visible;
  };
  return {
    getSnapshot,
    subscribe(notify: () => void) {
      let previous = getSnapshot();
      subscriptions++;
      const stop = watch(() => {
        const next = getSnapshot();
        if (Object.is(previous, next)) return;
        previous = next;
        notify();
      });
      return () => {
        stop();
        if (--subscriptions === 0) hasVisible = false;
      };
    },
  };
}
