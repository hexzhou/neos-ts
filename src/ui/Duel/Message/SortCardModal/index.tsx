import classNames from "classnames";
import type { OverlayScrollbarsComponentProps } from "overlayscrollbars-react";
import { memo } from "react";
import { useSnapshot } from "valtio";

import { sortState } from "@/service/duel/decisions";
import { Button } from "@/ui/controls";
import i18next from "@/ui/I18N/resources";
import { ScrollableArea, YgoCard } from "@/ui/Shared";

import { showCardModal } from "../CardModal";
import { NeosModal } from "../NeosModal";
import styles from "./index.module.scss";

const scrollProps: OverlayScrollbarsComponentProps = {
  tabIndex: 0,
  options: {
    overflow: { x: "scroll", y: "hidden" },
    scrollbars: { autoHide: "never", theme: "os-theme-light" },
  },
};

export const SortCardModal = () =>
  useSnapshot(sortState).list ? <SortCardModalContent /> : null;

const SortCardModalContent = () => {
  const { options, list } = useSnapshot(sortState);
  const selecteds = list?.selected ?? [];
  const complete = options.length > 0 && selecteds.length === options.length;

  const submit = list?.submit;
  const orderByResponse = new Map(
    selecteds.map((response, index) => [response, index + 1]),
  );
  return (
    <NeosModal
      movable
      title={i18next.t("Duel:Sort")}
      className={styles.sort}
      width="min(612px, calc(100vw - 24px))"
      open={!!list}
      footer={
        <>
          <Button onClick={() => list?.keep()}>{i18next.t("Duel:Keep")}</Button>
          <Button
            data-testid="duel-sort-card-reset"
            disabled={selecteds.length === 0}
            onClick={() => list?.clear()}
          >
            {i18next.t("Duel:Reset")}
          </Button>
          <Button
            data-testid="duel-sort-card-quick-select"
            disabled={options.length === 0}
            title={i18next.t("Duel:QuickHint")}
            onClick={() => list?.fill()}
          >
            {i18next.t("Duel:Quick")}
          </Button>
          <Button
            data-testid="duel-sort-card-submit"
            type="primary"
            disabled={!complete}
            onClick={() => submit?.()}
          >
            {i18next.t("Duel:SubmitOrder")}
          </Button>
        </>
      }
    >
      <div data-testid="duel-sort-card-modal">
        <p className={styles.hint}>{i18next.t("Duel:SortHint")}</p>
        <ScrollableArea
          mode="native"
          className={styles.cards}
          scrollProps={scrollProps}
        >
          {options.map((option) => (
            <SortCardOption
              key={option.response}
              option={option}
              order={orderByResponse.get(option.response) ?? 0}
              toggle={list?.toggle}
            />
          ))}
        </ScrollableArea>
        <p className={styles.progress} aria-live="polite">
          {i18next.t("Duel:Sorted", {
            done: selecteds.length,
            total: options.length,
          })}
        </p>
      </div>
    </NeosModal>
  );
};

const SortCardOption = memo(function SortCardOption({
  option,
  order,
  toggle,
}: {
  option: (typeof sortState.options)[number];
  order: number;
  toggle: NonNullable<typeof sortState.list>["toggle"] | undefined;
}) {
  return (
    <button
      type="button"
      className={classNames(styles.card, {
        [styles.selected]: order > 0,
      })}
      data-testid="duel-sort-card-option"
      data-card-code={option.meta.id}
      data-card-response={option.response}
      data-card-order={order || undefined}
      aria-label={`${option.meta.text.name || i18next.t("Duel:Card")}，${
        order > 0
          ? i18next.t("Duel:Order", { index: order })
          : i18next.t("Duel:Unordered")
      }`}
      aria-pressed={order > 0}
      onClick={() => {
        showCardModal(option);
        toggle?.(option.response);
      }}
    >
      <YgoCard code={option.meta.id} width="100%" />
      {order > 0 && (
        <span className={styles.order} aria-hidden>
          {order}
        </span>
      )}
    </button>
  );
});

export { displaySortCardModal } from "@/service/duel/decisions";
