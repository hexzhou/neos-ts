import { Fragment, memo, type ReactNode } from "react";

import styles from "./Desc.module.scss";

type Parts<T> = string | { plain: string; marked?: T }[];

function splitEffects<T>(
  text: string,
  pattern: RegExp,
  read: (effect: string) => T,
): Parts<T> {
  let cursor = 0;
  const parts = [];
  for (const { 0: match, index } of text.matchAll(pattern)) {
    parts.push({ plain: text.slice(cursor, index), marked: read(match) });
    cursor = index + match.length;
  }
  if (!parts.length) return text;
  parts.push({ plain: text.slice(cursor), marked: undefined });
  return parts;
}

const numberedEffect = /[①②③④⑤⑥⑦⑧⑨⑩]：.+?(?=([①②③④⑤⑥⑦⑧⑨⑩]：|$))/gs;
const bulletEffect = /●.+?(?=(●|$))/gs;
function parseDescription(desc: string) {
  return splitEffects(
    desc.replace(/\d+/g, (match) => " " + match + " "),
    numberedEffect,
    (effect) => ({
      marker: effect[0],
      body: splitEffects(effect.slice(2), bulletEffect, (bullet) =>
        bullet.slice(1),
      ),
    }),
  );
}

const descriptions = new Map<string, ReturnType<typeof parseDescription>>();
function readDescription(desc: string) {
  const cached = descriptions.get(desc);
  if (cached !== undefined) {
    descriptions.delete(desc);
    descriptions.set(desc, cached);
    return cached;
  }
  const parsed = parseDescription(desc);
  if (descriptions.size >= 256)
    descriptions.delete(descriptions.keys().next().value!);
  descriptions.set(desc, parsed);
  return parsed;
}

export const Desc = memo(function Desc({ desc = "" }: { desc?: string }) {
  if (!desc) return null;
  return (
    <div className={styles.desc}>
      <RegexWrapper
        parts={readDescription(desc)}
        wrap={({ marker, body }) => (
          <div className={styles["maro-item"]}>
            <span>{marker}</span>
            <span>
              <RegexWrapper
                parts={body}
                wrap={(bullet) => (
                  <div className={styles["maro-item"]}>
                    <span>●</span>
                    <span>{bullet}</span>
                  </div>
                )}
              />
            </span>
          </div>
        )}
      />
    </div>
  );
});

function RegexWrapper<T>({
  parts,
  wrap,
}: {
  parts: Parts<T>;
  wrap: (part: T) => ReactNode;
}) {
  if (typeof parts === "string") return <span>{parts}</span>;
  return parts.map(({ plain, marked }, index) => (
    <Fragment key={index}>
      <div>{plain}</div>
      {marked !== undefined && wrap(marked)}
    </Fragment>
  ));
}
