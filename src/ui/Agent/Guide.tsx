import prompt from "./guide.md?raw";
import styles from "./Guide.module.scss";
import { registerAgentGuide } from "./index";

registerAgentGuide(prompt);

export function Component() {
  return (
    <main lang="en" className={styles.guide}>
      {prompt.trim()}
    </main>
  );
}
