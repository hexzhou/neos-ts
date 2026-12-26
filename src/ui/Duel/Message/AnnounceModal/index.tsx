import { SearchOutlined } from "@ant-design/icons";
import classNames from "classnames";
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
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
  const { request: snapshot } = useSnapshot(declarationState);
  const selected = snapshot?.state.selected;
  // 快照仅用于订阅，事件校验必须捕获可与当前请求直接比较的代理对象。
  const request = declarationState.request;
  const activeReq = request;
  const [searchWord, setSearchWord] = useState("");
  const [namesOnly, setNamesOnly] = useState(false);
  const { t } = useTranslation("BuildDeck");
  const [cardList, setCardList] = useState<CardMeta[]>([]);
  const [page, setPage] = useState(1);
  const containerRef = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const searchSeqRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const resultSeq = searchSeqRef.current;

  const pageStart = (page - 1) * PAGE_SIZE;
  const visibleCards = cardList.slice(pageStart, pageStart + PAGE_SIZE);
  const selectionOnPage = visibleCards.some((card) => card.id === selected?.id);

  useLayoutEffect(() => {
    containerRef.current?.scrollTo({ top: 0 });
  }, [page]);

  const cancelPendingSearch = useCallback(() => {
    if (debounceTimerRef.current !== undefined) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = undefined;
    }
    searchSeqRef.current += 1;
  }, []);

  const scheduleSearch = (
    word: string,
    scopeNamesOnly: boolean,
    debounceMs = 0,
  ) => {
    if (
      !activeReq ||
      declarationState.request !== activeReq ||
      !activeReq.current()
    )
      return;
    cancelPendingSearch();
    const seq = searchSeqRef.current;
    activeReq.select();
    setCardList([]);
    setPage(1);

    const isCurrent = () =>
      seq === searchSeqRef.current &&
      declarationState.request === activeReq &&
      activeReq.current();
    const executeSearch = async () => {
      if (!isCurrent()) return;
      const legalCards = activeReq.searchAsync
        ? await activeReq.searchAsync(word, scopeNamesOnly)
        : activeReq.search(word, scopeNamesOnly);
      if (isCurrent()) setCardList(legalCards);
    };
    if (debounceMs > 0) {
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = undefined;
        void executeSearch();
      }, debounceMs);
    } else {
      void executeSearch();
    }
  };

  const handleSearch = () => {
    scheduleSearch(searchWord, namesOnly, 0);
  };

  useLayoutEffect(() => {
    cancelPendingSearch();
    setSearchWord("");
    setCardList([]);
    setPage(1);
    composing.current = false;
  }, [snapshot?.id, cancelPendingSearch]);

  useEffect(() => () => cancelPendingSearch(), [cancelPendingSearch]);

  return (
    <NeosModal
      movable
      className={classNames(dialogStyles.listDialog, styles.announce)}
      title={i18next.t("Duel:Announce")}
      open={!!request}
      footer={
        <Button
          type="primary"
          data-testid="duel-announce-submit"
          disabled={selected === undefined}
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
            checked={namesOnly}
            onChange={(event) => {
              const checked = event.target.checked;
              setNamesOnly(checked);
              scheduleSearch(searchWord, checked, SCOPE_DEBOUNCE_MS);
            }}
          >
            {t("SearchNameOnly")}
          </Checkbox>
        </div>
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
        <div
          key={page}
          className={styles.results}
          data-testid="duel-announce-results"
        >
          <ul className="neos-list">
            {visibleCards.map((item) => (
              <li
                key={item.id}
                className={styles.row}
                data-testid="duel-announce-card-option"
                data-card-code={item.id}
              >
                <Checkbox
                  className={styles.option}
                  aria-label={
                    item.text.name ||
                    i18next.t("Match:AIPreviewCard", { code: item.id })
                  }
                  checked={item.id === selected?.id}
                  onChange={(event) => {
                    if (
                      !activeReq ||
                      declarationState.request !== activeReq ||
                      !activeReq.current()
                    )
                      return;
                    if (resultSeq !== searchSeqRef.current) return;
                    activeReq.select(event.target.checked ? item : undefined);
                  }}
                >
                  <YgoCard
                    className={styles.card}
                    code={item.id}
                    loading="lazy"
                  />
                  <span className={styles.description}>
                    <strong>{quoteCardName(item.text.name)}</strong>
                    <span>
                      {(item.text.desc ?? "").substring(0, MAX_DESC_LEN)}
                      {(item.text.desc?.length ?? 0) > MAX_DESC_LEN && "…"}
                    </span>
                  </span>
                </Checkbox>
              </li>
            ))}
          </ul>
        </div>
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
};

export { displayAnnounceModal } from "@/service/duel/decisions";
