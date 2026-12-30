import { useRootClass } from "@/hook/useRootClass";

import styles from "./Guide.module.scss";
import { AGENT_GUIDE_TEXT } from "./guideText";
import { registerAgentGuide } from "./index";

registerAgentGuide(AGENT_GUIDE_TEXT);

export function Component() {
  useRootClass(styles.viewport);
  return (
    <main lang="en" className={styles.guide}>
      {AGENT_GUIDE_TEXT}
    </main>
  );
}
