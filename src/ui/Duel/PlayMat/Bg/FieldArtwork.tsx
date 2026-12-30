import { useState } from "react";
import { useSnapshot } from "valtio";

import { cardStore, matStore } from "@/stores";
import { settingStore } from "@/stores/settingStore";

import { fieldArtworkCode, fieldArtworkSources } from "./fieldArtworkSources";
import styles from "./index.module.scss";

export const FieldArtwork = () => {
  const { inner } = useSnapshot(cardStore);
  useSnapshot(matStore).selfType;
  useSnapshot(matStore).observerSide;
  const { duel } = useSnapshot(settingStore);
  if (!duel.fieldArtwork) return null;
  return (
    <>
      {inner
        .filter((card) => fieldArtworkCode(card))
        .map((card) => (
          <FieldImage
            key={`${card.uuid}-${card.code}`}
            code={card.code}
            player={matStore.isMe(card.location.controller) ? "me" : "op"}
          />
        ))}
    </>
  );
};

const FieldImage = ({
  code,
  player,
}: {
  code: number;
  player: "me" | "op";
}) => {
  // 与 ygopro2_unity2021 一致，只下载专用场地图，不用普通卡图替代。
  const { primary, remote } = fieldArtworkSources(code);
  const [source, setSource] = useState(primary);
  const [missing, setMissing] = useState(false);
  if (missing) return null;
  return (
    <img
      className={styles.artwork}
      data-testid="duel-field-artwork"
      data-card-code={code}
      data-player={player}
      src={source}
      crossOrigin={/^(?:blob|data):/i.test(source) ? undefined : "anonymous"}
      alt=""
      draggable={false}
      onError={() => {
        if (source !== remote) setSource(remote);
        else setMissing(true);
      }}
    />
  );
};
