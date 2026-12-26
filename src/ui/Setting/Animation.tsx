import { PlayCircleOutlined } from "@ant-design/icons";
import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useSnapshot } from "valtio";

import {
  getGlassTierSnapshot,
  type GlassTier,
  type GlassTierPreference,
  setGlassTierPreference,
  subscribeGlassTier,
} from "@/infra/glassTier";
import { settingStore } from "@/stores/settingStore";
import { Select } from "@/ui/controls";

import { Level, Toggle } from "./Controls";
import styles from "./index.module.scss";

interface GlassLabels {
  label: string;
  hint: (autoTier: string) => string;
  options: Record<GlassTierPreference, string>;
  tierName: Record<GlassTier, string>;
}

const GLASS_LABELS: Record<"cn" | "en" | "br", GlassLabels> = {
  cn: {
    label: "磨砂画质",
    hint: (autoTier) =>
      `按设备性能分级控制半透明磨砂渲染，当前自动判定：${autoTier}。`,
    options: {
      auto: "自动",
      baked: "极速（推荐手机）",
      lite: "均衡",
      full: "完整",
    },
    tierName: {
      baked: "极速（零实时模糊）",
      lite: "均衡（面板和浮层轻度模糊）",
      full: "完整（全量实时磨砂）",
    },
  },
  en: {
    label: "Frosted Glass Quality",
    hint: (autoTier) =>
      `Adjusts translucent backdrop blur by hardware tier. Auto-detected: ${autoTier}.`,
    options: {
      auto: "Auto",
      baked: "Fast (Recommended for mobile)",
      lite: "Balanced",
      full: "Full",
    },
    tierName: {
      baked: "Fast (Baked)",
      lite: "Balanced (Light blur on panels and popups)",
      full: "Full (Live blur)",
    },
  },
  br: {
    label: "Qualidade do vidro fosco",
    hint: (autoTier) =>
      `Ajusta o desfoque translúcido conforme o hardware. Detectado automaticamente: ${autoTier}.`,
    options: {
      auto: "Automático",
      baked: "Rápido (Recomendado p/ celular)",
      lite: "Equilibrado",
      full: "Completo",
    },
    tierName: {
      baked: "Rápido (Pré-assado)",
      lite: "Equilibrado (Desfoque leve em painéis e pop-ups)",
      full: "Completo (Desfoque em tempo real)",
    },
  },
};

function resolveGlassLabels(language: string): GlassLabels {
  if (language.startsWith("en")) return GLASS_LABELS.en;
  if (language.startsWith("br") || language.startsWith("pt")) {
    return GLASS_LABELS.br;
  }
  return GLASS_LABELS.cn;
}

export const AnimationSetting = () => {
  const { animation } = useSnapshot(settingStore);
  const { t, i18n } = useTranslation("SystemSettings");
  const glass = useSyncExternalStore(subscribeGlassTier, getGlassTierSnapshot);
  const labels = resolveGlassLabels(i18n.language);

  return (
    <div className={styles.controls}>
      <div className={styles.row}>
        <Toggle
          icon={<PlayCircleOutlined />}
          label={t("EnableAnimations")}
          checked={animation.enabled}
          testId="animation-enabled"
          onChange={(enabled) => settingStore.saveAnimationConfig({ enabled })}
        />
        <Level
          label={t("AnimationSpeed")}
          value={animation.speed}
          disabled={!animation.enabled}
          onChange={(speed) => settingStore.saveAnimationConfig({ speed })}
        />
      </div>
      <div className={styles.row}>
        <label htmlFor="neos-glass-tier" className={styles.fieldLabel}>
          {labels.label}
        </label>
        <Select<GlassTierPreference>
          id="neos-glass-tier"
          aria-label={labels.label}
          data-testid="glass-tier-setting"
          value={glass.preference}
          onChange={(preference) => setGlassTierPreference(preference)}
          options={[
            { value: "auto", label: labels.options.auto },
            { value: "baked", label: labels.options.baked },
            { value: "lite", label: labels.options.lite },
            { value: "full", label: labels.options.full },
          ]}
        />
        <p className={styles.hint}>
          {labels.hint(labels.tierName[glass.autoTier])}
        </p>
      </div>
    </div>
  );
};
