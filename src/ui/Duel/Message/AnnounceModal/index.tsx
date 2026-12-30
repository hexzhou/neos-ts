import { SearchOutlined } from "@ant-design/icons";
import classNames from "classnames";
import React, {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useSnapshot } from "valtio";

import { type CardMeta } from "@/api";
import { quoteCardName } from "@/api/cardText";
import { declarationState } from "@/service/duel/decisions";
import { Button, Checkbox, Input, Pagination } from "@/ui/controls";
import i18next from "@/ui/I18N/resources";
import { YgoCard } from "@/ui/Shared";
import dialogStyles from "@/ui/Shared/LobbyDialog/index.module.scss";

import { NeosModal } from "../NeosModal";
import styles from "./index.module.scss";

const MAX_DESC_LEN = 20;
const PAGE_SIZE = 30;
/** 连续切换搜索范围时的异步防抖时间（毫秒） */
const SCOPE_DEBOUNCE_MS = 60;

export const AnnounceModal: React.FC = () => {
  const id = useSnapshot(declarationState).request?.id;
  const namesOnly = useRef(false);
  return id === undefined ? null : (
    <AnnounceContent key={id} namesOnly={namesOnly} />
  );
};

function AnnounceContent({
  namesOnly,
}: {
  namesOnly: React.MutableRefObject<boolean>;
}) {
  const { request: snapshot } = useSnapshot(declarationState);
  const selected = snapshot?.state.selected;
  const activeReq = declarationState.request;
  const [cardList, setCardList] = useState<CardMeta[]>([]);
  const [page, setPage] = useState(1);
  const containerRef = useRef<HTMLDivElement>(null);
  const searchSeqRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const [resultSeq, setResultSeq] = useState(0);
  const [searching, setSearching] = useState(false);

  const pageStart = (page - 1) * PAGE_SIZE;
  const visibleCards = useMemo(
    () => cardList.slice(pageStart, pageStart + PAGE_SIZE),
    [cardList, pageStart],
  );
  const selectionOnPage = visibleCards.some((card) => card.id === selected?.id);

  useLayoutEffect(() => {
    containerRef.current?.scrollTo({ top: 0 });
  }, [page, cardList]);

  const cancelPendingSearch = useCallback(() => {
    if (debounceTimerRef.current !== undefined) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = undefined;
    }
    searchSeqRef.current += 1;
  }, []);

  const scheduleSearch = useCallback(
    (word: string, scopeNamesOnly: boolean, debounceMs = 0) => {
      if (
        !activeReq ||
        declarationState.request !== activeReq ||
        !activeReq.current()
      )
        return;
      cancelPendingSearch();
      const seq = searchSeqRef.current;
      setSearching(true);
      activeReq.select();

      const isCurrent = () =>
        seq === searchSeqRef.current &&
        declarationState.request === activeReq &&
        activeReq.current();
      const executeSearch = async () => {
        if (!isCurrent()) return;
        const legalCards = activeReq.searchAsync
          ? await activeReq.searchAsync(word, scopeNamesOnly)
          : activeReq.search(word, scopeNamesOnly);
        if (isCurrent()) {
          setCardList(legalCards);
          setResultSeq(seq);
          setSearching(false);
          setPage(1);
        }
      };
      if (debounceMs > 0) {
        debounceTimerRef.current = setTimeout(() => {
          debounceTimerRef.current = undefined;
          void executeSearch();
        }, debounceMs);
      } else {
        void executeSearch();
      }
    },
    [activeReq, cancelPendingSearch],
  );

  const selectCard = useCallback(
    (item?: CardMeta) => {
      if (
        activeReq &&
        declarationState.request === activeReq &&
        activeReq.current() &&
        resultSeq === searchSeqRef.current
      )
        activeReq.select(item);
    },
    [activeReq, resultSeq],
  );

  useEffect(() => () => cancelPendingSearch(), [cancelPendingSearch]);

  return (
    <NeosModal
      movable
      className={classNames(dialogStyles.listDialog, styles.announce)}
      title={i18next.t("Duel:Announce")}
      open
      footer={
        <Button
          type="primary"
          data-testid="duel-announce-submit"
          disabled={
            selected === undefined || resultSeq !== searchSeqRef.current
          }
          onClick={() => {
            if (
              !activeReq ||
              declarationState.request !== activeReq ||
              !activeReq.current()
            )
              return;
            if (resultSeq !== searchSeqRef.current) return;
            activeReq.confirm();
          }}
        >
          {i18next.t("Menu:Confirm")}
        </Button>
      }
    >
      <div
        ref={containerRef}
        className={styles.container}
        data-testid="duel-announce-modal"
      >
        <AnnounceSearchInput namesOnly={namesOnly} search={scheduleSearch} />
        <div className={styles.summary} role="status" aria-live="polite">
          <span data-testid="duel-announce-results-count">
            {i18next.t("Duel:Found", { count: cardList.length })}
            {cardList.length > 0 &&
              i18next.t("Duel:Showing", {
                first: pageStart + 1,
                last: pageStart + visibleCards.length,
              })}
          </span>
          <span data-testid="duel-announce-selected">
            {selected
              ? `${i18next.t("Duel:Selected", {
                  name: selected.text.name || selected.id,
                })}${selectionOnPage ? "" : i18next.t("Duel:OffPage")}`
              : i18next.t("Duel:NoneSelected")}
          </span>
        </div>
        <AnnounceResultList
          searching={searching}
          cards={visibleCards}
          selected={selected?.id}
          choose={selectCard}
        />
        {cardList.length > PAGE_SIZE && (
          <Pagination
            className={styles.pagination}
            current={page}
            total={cardList.length}
            pageSize={PAGE_SIZE}
            onChange={setPage}
          />
        )}
      </div>
    </NeosModal>
  );
}

function AnnounceSearchInput({
  namesOnly,
  search,
}: {
  namesOnly: React.MutableRefObject<boolean>;
  search: (value: string, namesOnly: boolean, debounce?: number) => void;
}) {
  const [searchWord, setSearchWord] = useState("");
  const [scope, setScope] = useState(namesOnly.current);
  const composing = useRef(false);
  const { t } = useTranslation("BuildDeck");
  const handleSearch = () => search(searchWord, scope);
  return (
    <div className={styles.search}>
      <Input
        className={styles.input}
        data-testid="duel-announce-search"
        aria-label={i18next.t("Duel:AnnounceSearch")}
        placeholder={i18next.t("Duel:AnnounceHint")}
        variant="borderless"
        value={searchWord}
        onChange={(e) => setSearchWord(e.target.value)}
        suffix={
          <Button
            data-testid="duel-announce-search-submit"
            aria-label={i18next.t("Duel:SearchCards")}
            type="text"
            icon={<SearchOutlined />}
            onClick={() => handleSearch()}
          />
        }
        onCompositionStart={() => (composing.current = true)}
        onCompositionEnd={() => (composing.current = false)}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            !composing.current &&
            !event.nativeEvent.isComposing &&
            event.nativeEvent.keyCode !== 229
          ) {
            event.preventDefault();
            handleSearch();
          }
        }}
        allowClear
      />
      <Checkbox
        data-testid="duel-announce-name-only"
        checked={scope}
        onChange={(event) => {
          const checked = event.target.checked;
          namesOnly.current = checked;
          setScope(checked);
          search(searchWord, checked, SCOPE_DEBOUNCE_MS);
        }}
      >
        {t("SearchNameOnly")}
      </Checkbox>
    </div>
  );
}

const AnnounceResultList = memo(function AnnounceResultList({
  searching,
  cards,
  selected,
  choose,
}: {
  searching: boolean;
  cards: readonly CardMeta[];
  selected?: number;
  choose: (card?: CardMeta) => void;
}) {
  return (
    <div className={styles.results} data-testid="duel-announce-results">
      {/* 防抖和查询期间复用旧列表，整组禁用，避免勾选尚未验证的结果。 */}
      <fieldset disabled={searching}>
        <ul className="neos-list">
          {/* A page is a fixed set of slots. Their code and selection are controlled. */}
          {cards.map((item, index) => (
            <AnnounceResultOption
              key={index}
              item={item}
              selected={item.id === selected}
              choose={choose}
            />
          ))}
        </ul>
      </fieldset>
    </div>
  );
});

const AnnounceResultOption = memo(function AnnounceResultOption({
  item,
  selected,
  choose,
}: {
  item: CardMeta;
  selected: boolean;
  choose: (card?: CardMeta) => void;
}) {
  return (
    <li
      className={styles.row}
      data-testid="duel-announce-card-option"
      data-card-code={item.id}
    >
      <Checkbox
        className={styles.option}
        aria-label={
          item.text.name || i18next.t("Match:AIPreviewCard", { code: item.id })
        }
        checked={selected}
        onChange={(event) => choose(event.target.checked ? item : undefined)}
      >
        <YgoCard className={styles.card} code={item.id} loading="lazy" />
        <span className={styles.description}>
          <strong>{quoteCardName(item.text.name)}</strong>
          <span>
            {(item.text.desc ?? "").substring(0, MAX_DESC_LEN)}
            {(item.text.desc?.length ?? 0) > MAX_DESC_LEN && "…"}
          </span>
        </span>
      </Checkbox>
    </li>
  );
});

export { displayAnnounceModal } from "@/service/duel/decisions";
