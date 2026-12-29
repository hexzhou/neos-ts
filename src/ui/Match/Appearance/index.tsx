import { SearchOutlined } from "@ant-design/icons";
import { memo, useCallback, useDeferredValue, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSnapshot } from "valtio";

import {
  cardImageRegistry,
  shouldUseAnonymousCrossOrigin,
} from "@/infra/cardImageRegistry";
import {
  appearanceStore,
  type Sleeve,
  sleeveCatalog,
  type SleeveSlot,
  sleeveUrl,
} from "@/stores/appearanceStore";
import { Button, Empty, Input } from "@/ui/controls";
import { LobbyDialog } from "@/ui/Shared/LobbyDialog";

import styles from "./index.module.scss";

const slots: SleeveSlot[] = ["meMain", "meExtra", "opMain", "opExtra"];
const searchableSleeves = sleeveCatalog.map((sleeve) => ({
  sleeve,
  searchKey: (sleeve.name + " " + sleeve.id).toLowerCase(),
}));

export const Appearance = ({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) => {
  const { t } = useTranslation("Match");
  const [slot, setSlot] = useState<SleeveSlot>("meMain");
  const [query, setQuery] = useState("");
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
      {open && (
        <SleeveStudio
          slot={slot}
          onSlotChange={setSlot}
          query={query}
          onQueryChange={setQuery}
        />
      )}
    </LobbyDialog>
  );
};

const SleeveStudio = ({
  slot,
  onSlotChange,
  query,
  onQueryChange,
}: {
  slot: SleeveSlot;
  onSlotChange: (slot: SleeveSlot) => void;
  query: string;
  onQueryChange: (query: string) => void;
}) => {
  const { t } = useTranslation("Match");
  const selected = useSnapshot(appearanceStore);
  const deferredQuery = useDeferredValue(query);
  const options = useMemo(() => {
    const text = deferredQuery.trim().toLowerCase();
    return text
      ? searchableSleeves.filter(({ searchKey }) => searchKey.includes(text))
      : searchableSleeves;
  }, [deferredQuery]);
  const selectSleeve = useCallback(
    (id: string) => {
      appearanceStore[slot] = id;
    },
    [slot],
  );

  return (
    <>
      <p className={styles.intro}>{t("SleeveDescription")}</p>
      <div className={styles.studio}>
        <div className={styles.previews}>
          {slots.map((value) => {
            const url = sleeveUrl(selected[value]);
            return (
              <button
                type="button"
                key={value}
                onClick={() => onSlotChange(value)}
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
            onChange={(event) => onQueryChange(event.target.value)}
            allowClear
          />
          <p className={styles.count}>
            {t("SleeveCount", { count: options.length })} ·{" "}
            {t("Sleeve_" + slot)}
          </p>
          <SleeveCatalog
            label={t("SleeveTitle")}
            options={options}
            selectedId={selected[slot]}
            onSelect={selectSleeve}
          />
        </div>
      </div>
    </>
  );
};

const SleeveCatalog = memo(
  ({
    label,
    options,
    selectedId,
    onSelect,
  }: {
    label: string;
    options: typeof searchableSleeves;
    selectedId: string;
    onSelect: (id: string) => void;
  }) => (
    <div
      className={styles.catalog}
      role="group"
      aria-label={label}
      onClick={(event) => {
        if (!(event.target instanceof Element)) return;
        const button = event.target.closest<HTMLButtonElement>(
          "button[data-sleeve-id]",
        );
        const id = button?.dataset.sleeveId;
        if (id) onSelect(id);
      }}
    >
      {!options.length && <Empty />}
      {options.map(({ sleeve }) => (
        <SleeveOption
          key={sleeve.id}
          sleeve={sleeve}
          selected={sleeve.id === selectedId}
        />
      ))}
    </div>
  ),
);

const SleeveOption = memo(
  ({ sleeve, selected }: { sleeve: Sleeve; selected: boolean }) => {
    const url = sleeveUrl(sleeve.id);
    return (
      <button
        type="button"
        data-testid="sleeve-option"
        data-sleeve-id={sleeve.id}
        aria-pressed={selected}
      >
        <img
          src={url}
          crossOrigin={
            shouldUseAnonymousCrossOrigin(url) ? "anonymous" : undefined
          }
          alt={sleeve.name}
          loading="lazy"
          onLoad={(event) => cardImageRegistry.adopt(url, event.currentTarget)}
        />
        <span>{sleeve.name}</span>
      </button>
    );
  },
);
