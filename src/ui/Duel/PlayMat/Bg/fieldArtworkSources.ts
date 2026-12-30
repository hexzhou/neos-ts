import availableArt from "neos-filed/artwork/manifest.json";

import { ygopro } from "@/api";
import { duelAssetUrl } from "@/api/duelAssets";
import { useConfig } from "@/config";
import type { CardType } from "@/stores";

// 清单和图片固定在同一个子模块提交，避免更新素材时只更新其中一项。
const available = new Set(availableArt);
const sources = new Map<number, { primary: string; remote: string }>();

export function fieldArtworkSources(code: number) {
  let source = sources.get(code);
  if (!source) {
    const remote = `${useConfig().releaseResource.img}/field/${code}.jpg`;
    source = {
      primary: available.has(code)
        ? duelAssetUrl(`fields/${code}.webp`)
        : remote,
      remote,
    };
    sources.set(code, source);
  }
  return source;
}

export function fieldArtworkCode({
  location,
  code,
}: Pick<CardType, "location" | "code">): number {
  const { FACEUP, FACEUP_ATTACK, FACEUP_DEFENSE } = ygopro.CardPosition;
  return location.zone === ygopro.CardZone.SZONE &&
    location.sequence === 5 &&
    !location.is_overlay &&
    code > 0 &&
    (location.position === FACEUP ||
      location.position === FACEUP_ATTACK ||
      location.position === FACEUP_DEFENSE)
    ? code
    : 0;
}
