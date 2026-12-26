import { SearchOutlined } from "@ant-design/icons";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSnapshot } from "valtio";

import {
  cardImageRegistry,
  shouldUseAnonymousCrossOrigin,
} from "@/infra/cardImageRegistry";
import {
  appearanceStore,
  sleeveCatalog,
  type SleeveSlot,
  sleeveUrl,
} from "@/stores/appearanceStore";
import { Button, Empty, Input } from "@/ui/controls";
import { LobbyDialog } from "@/ui/Shared/LobbyDialog";

import styles from "./index.module.scss";

const slots: SleeveSlot[] = ["meMain", "meExtra", "opMain", "opExtra"];

export const Appearance = ({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) => {
  const { t } = useTranslation("Match");
  const selected = useSnapshot(appearanceStore);
  const [slot, setSlot] = useState<SleeveSlot>("meMain");
  const [query, setQuery] = useState("");
  const options = useMemo(
    () =>
      sleeveCatalog.filter((sleeve) =>
        `${sleeve.name} ${sleeve.id}`
          .toLowerCase()
          .includes(query.trim().toLowerCase()),
      ),
    [query],
  );
  return (
    <LobbyDialog
      className={styles.appearance}
      title={t("SleeveTitle")}
      open={open}
      onCancel={onClose}
      footer={
        <Button type="primary" onClick={onClose}>
          {t("Done")}
        </Button>
      }
      width={870}
      centered
    >
      <p className={styles.intro}>{t("SleeveDescription")}</p>
      <div className={styles.studio}>
        <div className={styles.previews}>
          {slots.map((value) => {
            const url = sleeveUrl(selected[value]);
            return (
              <button
                type="button"
                key={value}
                onClick={() => setSlot(value)}
                aria-pressed={slot === value}
                data-selected={slot === value}
                data-testid={`sleeve-slot-${value}`}
              >
                <img
                  src={url}
                  crossOrigin={
                    shouldUseAnonymousCrossOrigin(url) ? "anonymous" : undefined
                  }
                  alt=""
                  onLoad={(e) => cardImageRegistry.adopt(url, e.currentTarget)}
                />
                <span>{t("Sleeve_" + value)}</span>
              </button>
            );
          })}
        </div>
        <div className={styles.browser}>
          <Input
            prefix={<SearchOutlined aria-hidden />}
            aria-label={t("SleeveSearch")}
            placeholder={t("SleeveSearch")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            allowClear
          />
          <p className={styles.count}>
            {t("SleeveCount", { count: options.length })} ·{" "}
            {t("Sleeve_" + slot)}
          </p>
          <div
            className={styles.catalog}
            role="group"
            aria-label={t("SleeveTitle")}
          >
            {!options.length && <Empty />}
            {options.map((sleeve) => {
              const url = sleeveUrl(sleeve.id);
              return (
                <button
                  type="button"
                  key={sleeve.id}
                  data-testid="sleeve-option"
                  data-sleeve-id={sleeve.id}
                  aria-pressed={selected[slot] === sleeve.id}
                  onClick={() => {
                    appearanceStore[slot] = sleeve.id;
                  }}
                >
                  <img
                    src={url}
                    crossOrigin={
                      shouldUseAnonymousCrossOrigin(url)
                        ? "anonymous"
                        : undefined
                    }
                    alt={sleeve.name}
                    loading="lazy"
                    onLoad={(e) =>
                      cardImageRegistry.adopt(url, e.currentTarget)
                    }
                  />
                  <span>{sleeve.name}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </LobbyDialog>
  );
};
