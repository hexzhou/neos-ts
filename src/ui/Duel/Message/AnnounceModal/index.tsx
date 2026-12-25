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

import { type CardMeta, searchCardAsync } from "@/api";
import { quoteCardName } from "@/api/cardText";
import { isCardDatabaseReady } from "@/middleware/sqlite";
import { emptySearchConditions } from "@/middleware/sqlite/fts";
import { declarationState } from "@/service/duel/decisions";
import { Button, Checkbox, Input, Pagination } from "@/ui/controls";
import { YgoCard } from "@/ui/Shared";
import dialogStyles from "@/ui/Shared/LobbyDialog/index.module.scss";

import { NeosModal } from "../NeosModal";
import styles from "./index.module.scss";

const MAX_DESC_LEN = 20;
const PAGE_SIZE = 30;
/** 连续切换搜索范围时的异步防抖时间（毫秒） */
const SCOPE_DEBOUNCE_MS = 60;

export const AnnounceModal: React.FC = () => {
  const { request } = useSnapshot(declarationState);
  const selected = request?.state.selected;
  const search = request?.search;
  const lookup = request?.lookup;
  const current = request?.current;
  const select = request?.select;
  const id = request?.id;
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
  const prevNamesOnlyRef = useRef(namesOnly);
  const searchWordRef = useRef(searchWord);
  searchWordRef.current = searchWord;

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

  /** 执行异步零阻塞宣言卡片检索（Worker 全文检索 + 合法宣言卡号校验，严格屏蔽过期回包） */
  const executeSearch = useCallback(
    async (word: string, scopeNamesOnly: boolean, seq: number) => {
      if (!search || !lookup || !current || !current()) return;
      if (!isCardDatabaseReady()) {
        if (seq !== searchSeqRef.current || !current()) return;
        setCardList(search(word, scopeNamesOnly));
        return;
      }
      const candidates = await searchCardAsync({
        query: word,
        conditions: emptySearchConditions,
        namesOnly: scopeNamesOnly,
      });
      if (seq !== searchSeqRef.current || !current()) return;
      const legalCards = candidates.filter(
        (card) => lookup(card.id).length > 0,
      );
      setCardList(legalCards);
    },
    [current, lookup, search],
  );

  const scheduleSearch = useCallback(
    (word: string, scopeNamesOnly: boolean, debounceMs = 0) => {
      if (!search) return;
      cancelPendingSearch();
      const seq = searchSeqRef.current;
      select?.();
      setPage(1);
      if (debounceMs > 0) {
        debounceTimerRef.current = setTimeout(() => {
          debounceTimerRef.current = undefined;
          void executeSearch(word, scopeNamesOnly, seq);
        }, debounceMs);
      } else {
        void executeSearch(word, scopeNamesOnly, seq);
      }
    },
    [cancelPendingSearch, executeSearch, search, select],
  );

  const handleSearch = () => {
    scheduleSearch(searchWord, namesOnly, 0);
  };

  useEffect(() => {
    cancelPendingSearch();
    setSearchWord("");
    setCardList([]);
    setPage(1);
    composing.current = false;
  }, [id, cancelPendingSearch]);

  useEffect(() => {
    if (prevNamesOnlyRef.current === namesOnly) return;
    prevNamesOnlyRef.current = namesOnly;
    // 搜索范围改变时防抖异步重查当前宣言列表，并清除不再可靠的旧选择。
    scheduleSearch(searchWordRef.current, namesOnly, SCOPE_DEBOUNCE_MS);
  }, [namesOnly, scheduleSearch]);

  useEffect(() => () => cancelPendingSearch(), [cancelPendingSearch]);

  return (
    <NeosModal
      movable
      className={classNames(dialogStyles.listDialog, styles.announce)}
      title="请输入关键字并选择宣言的卡"
      open={!!request}
      footer={
        <Button
          type="primary"
          data-testid="duel-announce-submit"
          disabled={selected === undefined}
          onClick={() => request?.confirm()}
        >
          确定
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
            aria-label="宣言卡片搜索"
            placeholder="请输入宣言卡名(或关键字)"
            variant="borderless"
            value={searchWord}
            onChange={(e) => setSearchWord(e.target.value)}
            suffix={
              <Button
                data-testid="duel-announce-search-submit"
                aria-label="搜索宣言卡片"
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
            onChange={(event) => setNamesOnly(event.target.checked)}
          >
            {t("SearchNameOnly")}
          </Checkbox>
        </div>
        <div className={styles.summary} role="status" aria-live="polite">
          <span data-testid="duel-announce-results-count">
            共 {cardList.length} 张
            {cardList.length > 0 &&
              `，当前显示 ${pageStart + 1}–${pageStart + visibleCards.length}`}
          </span>
          <span data-testid="duel-announce-selected">
            {selected
              ? `已选：${selected.text.name || selected.id}${
                  selectionOnPage ? "" : "（不在当前页）"
                }`
              : "尚未选择卡片"}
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
                  aria-label={item.text.name || `卡片 ${item.id}`}
                  checked={item.id === selected?.id}
                  onChange={(event) =>
                    select?.(event.target.checked ? item : undefined)
                  }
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
