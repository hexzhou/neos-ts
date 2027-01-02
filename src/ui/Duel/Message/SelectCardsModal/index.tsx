import { CheckOutlined, LockOutlined } from "@ant-design/icons";
import classnames from "classnames";
import type { OverlayScrollbarsComponentProps } from "overlayscrollbars-react";
import { memo, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useSnapshot } from "valtio";

import { Region, ygopro } from "@/api";
import { fetchStrings } from "@/api";
import { matStore } from "@/stores";
import type { CardSelectionProcess } from "@/stores/cardSelectionProcess";
import type {
  CardSelectionOption as Option,
  CardSelectionRequest,
} from "@/stores/cardSelectionTypes";
import { tributeContribution } from "@/stores/selectionRules";
import { Button, Space } from "@/ui/controls";
import i18next from "@/ui/I18N/resources";

export type { CardSelectionOption as Option } from "@/stores/cardSelectionTypes";
import { ScrollableArea, YgoCard } from "@/ui/Shared";
import dialogStyles from "@/ui/Shared/LobbyDialog/index.module.scss";

import { useDuelOverlayFlag } from "../../duelOverlayFlags";
import { CardChoices } from "../../PlayMat/FieldSelection/CardChoices";
import picker from "../../PlayMat/FieldSelection/index.module.scss";
import {
  useDecisionPriority,
  useTouchDuelLayout,
} from "../../useDecisionPriority";
import { useDisplayedSelectionControls } from "../../useDisplayedSelectionControls";
import { groupBy } from "../../utils";
import { CardEffectTip } from "../CardEffectTip";
import { showCardModal } from "../CardModal";
import { NeosModal } from "../NeosModal";
import styles from "./index.module.scss";

export interface SelectCardsModalProps {
  process: CardSelectionProcess<Option>;
}

const rowScrollProps: OverlayScrollbarsComponentProps = {
  tabIndex: 0,
  options: {
    overflow: { x: "scroll", y: "hidden" },
    scrollbars: { autoHide: "never", theme: "os-theme-light" },
  },
};

type DisplayOption = Omit<Option, "card">;

function useGroupedCards(
  language: string,
  request?: Pick<
    CardSelectionRequest<DisplayOption>,
    "horizontal" | "selectables"
  >,
) {
  return useMemo(() => {
    if (!request || request.horizontal) return [];
    const t = i18next.getFixedT(language, "Duel");
    return groupBy(
      request.selectables.map((card, index) => ({
        card,
        index,
        label: `${t("Candidate", {
          name: card.meta.text.name || t("UnknownCard"),
          index: index + 1,
        })}${card.effectDesc ? `，${card.effectDesc}` : ""}${
          card.selected ? t("Undo") : ""
        }`,
      })),
      ({ card }) => card.location?.zone!,
    );
  }, [request, language]);
}

function selectedTribute(
  options: readonly DisplayOption[],
  selected: readonly number[],
) {
  return tributeContribution(selected.map((index) => options[index]));
}

export const SelectCardsModal: React.FC<SelectCardsModalProps> = ({
  process,
}) => {
  const pickerPanel = useRef<HTMLDivElement>(null);
  const state = useSnapshot(process.state);
  useDecisionPriority(state.request);
  const hint = useSnapshot(matStore.hint);
  const { t: i18n, i18n: translator } = useTranslation("SelectCardModal");
  const { request, id: requestId } = state;
  const layout = useTouchDuelLayout();
  const portrait = layout === "portrait";
  useDuelOverlayFlag(
    "data-duel-choice-gallery",
    layout !== null && !!(state.active && request?.horizontal),
  );
  useDuelOverlayFlag(
    "data-duel-picker-centered",
    portrait && !!(state.active && request?.horizontal),
  );
  const controls = useDisplayedSelectionControls(process, requestId, request);
  const resourceLanguage = translator.language;
  const grouped = useGroupedCards(resourceLanguage, request);
  const zoneTitles = useMemo(() => {
    void resourceLanguage;
    return new Map(
      grouped.map(([zone]) => [zone, fetchStrings(Region.System, zone + 1000)]),
    );
  }, [grouped, resourceLanguage]);
  const [submitText, finishText, cancelText] = useMemo(() => {
    void resourceLanguage;
    return [1211, 1296, 1295].map((id) => fetchStrings(Region.System, id));
  }, [resourceLanguage]);
  if (!state.active || !request) return null;
  const selected = new Set(state.selected);
  const {
    min,
    max,
    horizontal,
    single,
    selecteds = [],
    selectables,
    mustSelects,
    cancelable,
    finishable,
    isChain = false,
  } = request;
  // 分组只调整展示顺序；勾选仍取原候选索引，响应仍使用服务器序号。
  // card.selected 展示累计已选的边框，checked 只表示玩家本次勾选。
  const multipleZones = grouped.length > 1;
  const preHintMsg = hint.esHint || "";
  const selectHintMsg = hint.esSelectHint || i18next.t("Duel:SelectCards");
  const count = state.selected.length;
  // Only ordinary count requests describe the cards checked in this dialog.
  // The server can offer fewer candidates than its maximum.
  const countOnly =
    request.selectionKind === "count" &&
    !single &&
    !isChain &&
    mustSelects.length === 0;
  const limit = countOnly ? Math.min(max, selectables.length) : max;
  const ranged = countOnly && min < limit && limit > 1;
  const minMaxText = min === limit ? min : `${min}-${limit}`;
  let selectionProgress = `${count} / ${single ? 1 : minMaxText}`;
  if (request.selectionKind === "tribute") {
    selectionProgress = `${selectedTribute(
      selectables,
      state.selected,
    )} / ${min}`;
  } else if (ranged) {
    if (count < min)
      selectionProgress = i18n("ChooseRange", { count, min, max: limit });
    else if (count < limit)
      selectionProgress = i18n("CanSelectMore", { count, more: limit - count });
    else if (count === limit)
      selectionProgress = i18n("LimitReached", { count });
    else
      selectionProgress = i18n("DeselectExcess", {
        count,
        excess: count - limit,
      });
  }
  const progress = (
    <p
      className={classnames(styles.progress, ranged && styles.range)}
      data-testid="duel-select-card-progress"
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >
      <span>{selectionProgress}</span>
      {mustSelects.length > 0 && (
        <span
          aria-label={i18next.t("Duel:Required", {
            count: mustSelects.length,
          })}
        >
          <LockOutlined aria-hidden /> {mustSelects.length}
        </span>
      )}
    </p>
  );
  const pastSelections = selecteds.length > 0 && (
    <section className={styles.container}>
      <h3 className={styles["group-title"]}>
        {fetchStrings(Region.System, 212)}
      </h3>
      <div className={styles["check-group"]}>
        {selecteds.map((card, i) => (
          <button
            key={grouped.length + i}
            data-card-effect={card.effectDesc}
            type="button"
            className={styles.option}
            data-testid="duel-select-card-selected-option"
            data-card-code={card.meta.id}
            data-card-response={card.response}
            aria-label={i18next.t("Duel:SelectedDetails", {
              name: card.meta.text.name || i18next.t("Duel:UnknownCard"),
            })}
            onClick={() => showCardModal(card)}
          >
            <span className={classnames(styles["check-card"], styles.selected)}>
              <YgoCard
                loading={i >= 12 ? "lazy" : undefined}
                code={card.meta.id}
                targeted={card.targeted}
                className={styles.card}
              />
            </span>
          </button>
        ))}
      </div>
    </section>
  );

  return (
    <NeosModal
      movable
      dock
      cardPrompt="choice"
      promptKey={requestId}
      rootClassName="duel-card-choice"
      className={
        horizontal
          ? picker.dialog
          : classnames(styles.choice, dialogStyles.listDialog)
      }
      animateEntry={false}
      transitionName=""
      maskTransitionName=""
      title={
        <>
          <span>{preHintMsg}</span>
          {preHintMsg && " "}
          <span>{selectHintMsg}</span>
          {single && max > 1 && (
            <span>
              {" "}
              · {minMaxText} {i18n("Cards")}
            </span>
          )}
        </>
      }
      width="min(612px, calc(100vw - 24px))"
      okButtonProps={{
        disabled: !state.valid,
      }}
      open={state.active}
      onRightClickCancel={cancelable ? () => controls.cancel() : undefined}
      footer={
        <>
          {horizontal && progress}
          {cancelable && (
            <Button
              data-testid="duel-select-card-cancel"
              onClick={() => controls.cancel()}
            >
              {cancelText}
            </Button>
          )}
          {finishable && (
            <Button
              data-testid="duel-select-card-finish"
              type="primary"
              onClick={() => controls.finish()}
            >
              {finishText}
            </Button>
          )}
          <Button
            data-testid="duel-select-card-submit"
            type="primary"
            disabled={!state.valid}
            onClick={() => controls.submit()}
          >
            {ranged
              ? i18n("ConfirmCount", { action: submitText, count })
              : submitText}
          </Button>
        </>
      }
    >
      {horizontal ? (
        <Space
          className={picker.gallery}
          data-testid="duel-select-cards-modal"
          data-select-min={min}
          data-select-max={max}
          data-select-single={single}
          data-select-is-chain={isChain}
          data-select-cancelable={cancelable}
          data-select-finishable={finishable}
          direction="vertical"
          style={{ width: "100%", overflow: "hidden" }}
        >
          <CardChoices kind="dialog" />
          {pastSelections}
        </Space>
      ) : (
        <div
          ref={pickerPanel}
          className={styles.picker}
          data-testid="duel-select-cards-modal"
          data-select-min={min}
          data-select-max={max}
          data-select-single={single}
          data-select-is-chain={isChain}
          data-select-cancelable={cancelable}
          data-select-finishable={finishable}
        >
          {progress}
          <div className={styles.groups} data-testid="duel-select-card-groups">
            {mustSelects.length > 0 && (
              <section
                className={styles.container}
                data-testid="duel-select-card-mandatory"
              >
                <h3 className={styles["group-title"]}>
                  {fetchStrings(Region.System, 212)}
                </h3>
                <div className={styles["check-group"]}>
                  {mustSelects.map((card, i) => (
                    <button
                      key={i}
                      data-card-effect={card.effectDesc}
                      type="button"
                      className={classnames(
                        styles.option,
                        styles["mandatory-card"],
                      )}
                      data-testid="duel-select-card-mandatory-option"
                      data-card-code={card.meta.id}
                      data-card-response={card.response}
                      aria-label={i18next.t("Duel:RequiredDetails", {
                        name:
                          card.meta.text.name || i18next.t("Duel:UnknownCard"),
                      })}
                      onClick={() => showCardModal(card)}
                    >
                      <span
                        className={classnames(
                          styles["check-card"],
                          "neos-choice neos-choice-checked",
                        )}
                      >
                        <YgoCard
                          loading={i >= 12 ? "lazy" : undefined}
                          code={card.meta.id}
                          targeted={card.targeted}
                          className={styles.card}
                        />
                      </span>
                      <LockOutlined
                        className={styles["mandatory-lock"]}
                        aria-hidden
                      />
                    </button>
                  ))}
                </div>
              </section>
            )}
            {grouped.map(([zone, cards]) => (
              <CardZoneGroup
                zone={zone}
                label={zoneTitles.get(zone)!}
                horizontal={multipleZones}
                key={zone}
              >
                <div
                  className={classnames(styles["check-group"], {
                    [styles["horizontal-group"]]: multipleZones,
                  })}
                >
                  {cards.map(({ card, index, label }) => (
                    <SelectableCard
                      label={label}
                      key={index}
                      index={index}
                      card={card}
                      checked={selected.has(index)}
                      disabled={!process.canChoose(index)}
                      controls={controls}
                    />
                  ))}
                </div>
              </CardZoneGroup>
            ))}
            {pastSelections}
          </div>
        </div>
      )}
      {!horizontal && <CardEffectTip key={requestId} panel={pickerPanel} />}
    </NeosModal>
  );
};

const SelectableCard = memo(function SelectableCard({
  label,
  card,
  index,
  checked,
  disabled,
  controls,
}: {
  card: DisplayOption;
  label: string;
  index: number;
  disabled: boolean;
  checked: boolean;
  controls: ReturnType<CardSelectionProcess<Option>["controls"]>;
}) {
  return (
    <button
      data-card-effect={card.effectDesc}
      type="button"
      className={styles.option}
      data-testid="duel-select-card-option"
      aria-label={label}
      disabled={disabled}
      aria-pressed={checked}
      data-card-code={card.meta.id}
      data-card-controller={card.location?.controller}
      data-card-zone={
        card.location?.zone === undefined
          ? undefined
          : ygopro.CardZone[card.location.zone]
      }
      data-card-zone-value={card.location?.zone}
      data-card-sequence={card.location?.sequence}
      data-card-response={card.response}
      onDoubleClick={() => controls.quick(index)}
      onClick={() => {
        showCardModal(card);
        controls.toggle(index);
      }}
    >
      <span
        className={classnames(styles["check-card"], "neos-choice", {
          [styles.selected]: card.selected,
          "neos-choice-checked": checked,
        })}
      >
        <YgoCard
          loading={index >= 12 ? "lazy" : undefined}
          code={card.meta.id}
          targeted={card.targeted}
          disabled={card.disabled}
          className={styles.card}
        />
      </span>
      {(checked || card.selected) && (
        <span
          data-testid="duel-select-card-mark"
          className={styles["selection-badge"]}
          aria-hidden="true"
        >
          {checked ? <CheckOutlined aria-hidden /> : "↶"}
        </span>
      )}
    </button>
  );
});

const CardZoneGroup: React.FC<
  React.PropsWithChildren<{
    zone: ygopro.CardZone;
    label: string;
    horizontal: boolean;
  }>
> = ({ zone, label, horizontal, children }) => {
  return (
    <section
      className={styles.container}
      data-testid="duel-select-card-group"
      data-card-zone={ygopro.CardZone[zone]}
      aria-label={label}
    >
      {horizontal && <h3 className={styles["group-title"]}>{label}</h3>}
      <div
        className={horizontal ? styles["row-viewport"] : undefined}
        data-testid="duel-select-card-row"
      >
        {horizontal ? (
          <ScrollableArea
            mode="native"
            nativeRail="x"
            className={styles["row-content"]}
            scrollProps={rowScrollProps}
          >
            {children}
          </ScrollableArea>
        ) : (
          children
        )}
      </div>
    </section>
  );
};
