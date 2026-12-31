import { useEffect, useLayoutEffect, useState } from "react";

import { getPortalRoot } from "@/ui/controls/portalRoot";

import { createFrameRateSampler } from "./frameRate";
import styles from "./index.module.scss";

export const FpsCounter = () => {
  const [fps, setFps] = useState<number>();

  useLayoutEffect(() => {
    const root = getPortalRoot();
    root.setAttribute("data-duel-fps", "");
    return () => root.removeAttribute("data-duel-fps");
  }, []);

  useEffect(() => {
    let frame: number | undefined;
    const syncVisibility = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      setFps(undefined);
      if (document.hidden) return;

      const sample = createFrameRateSampler();
      const tick = (timestamp: number) => {
        const value = sample(timestamp);
        if (value !== undefined) setFps(value);
        frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
    };

    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <span className={styles.fps} data-testid="duel-fps">
      {fps ?? "–"} FPS
    </span>
  );
};
