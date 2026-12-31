import {
  AppstoreOutlined,
  ArrowLeftOutlined,
  CloudOutlined,
  DeleteOutlined,
  FilterOutlined,
  SearchOutlined,
  SortAscendingOutlined,
} from "@ant-design/icons";
import { isEqual } from "lodash-es";
import { OverlayScrollbarsComponentRef } from "overlayscrollbars-react";
import React, {
  memo,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useDrop } from "react-dnd";
import { useTranslation } from "react-i18next";
import { ref as storeRef, useSnapshot } from "valtio";

import { CardMeta, searchCardAsync } from "@/api";
import { deckPoolIssue, inDeckPool } from "@/api/deckPool";
import { parse408Pool } from "@/api/pool408";
import { isToken } from "@/common";
import { envConfig } from "@/config/env";
import { fetchCardResource } from "@/infra/cardResource";
import { emptySearchConditions, FtsConditions } from "@/middleware/sqlite/fts";
import { banlistStore } from "@/stores/banlistStore";
import { mdproDeckStore } from "@/stores/mdproDeckStore";
import {
  Button,
  Checkbox,
  Dropdown,
  Input,
  type InputRef,
  type MenuProps,
} from "@/ui/controls";
import { DeckCardDragItem, Loading, ScrollableArea, Select } from "@/ui/Shared";
import { useRequireLogin } from "@/ui/Shared/useRequireLogin";

import { Filter } from "../Filter";
import styles from "../index.module.scss";
import { editDeckStore } from "../store";
import { focusAtCurrentZoom } from "../utils";
import { CardResults } from "./CardResults";
import { DeckResults } from "./DeckResults";
import { RelatedResults } from "./RelatedResults";

export interface RelatedRequest {
  id: number;
  name?: string;
}

const EMPTY_RESULTS: readonly CardMeta[] = [];
const defaultSort = (a: CardMeta, b: CardMeta) => a.id - b.id;
const searchScrollProps = {
  defer: false,
  options: { update: { elementEvents: null } },
};

type SearchPool = Pick<
  typeof banlistStore,
  "environment" | "pool408" | "pool1103"
>;

interface SearchBatch {
  sequence: number;
  pool: SearchPool;
  cards: readonly CardMeta[];
}

function readSearchPool(): SearchPool {
  const { environment, pool408, pool1103 } = banlistStore;
  return { environment, pool408, pool1103 };
}

function sameSearchPool(a: SearchPool, b: SearchPool) {
  return (
    a.environment === b.environment &&
    (a.environment !== "408" || a.pool408 === b.pool408) &&
    (a.environment !== "1103" || a.pool1103 === b.pool1103)
  );
}

/** 卡片库，选择卡片加入正在编辑的卡组 */
export const DeckDatabase: React.FC<{
  requestedTab?: { showDecks: boolean };
  guideAdd: boolean;
  related?: RelatedRequest;
  onReturn: () => void;
}> = memo(({ requestedTab, guideAdd, related, onReturn }) => {
  const [tab, setTab] = useState({
    request: requestedTab,
    showDecks: requestedTab?.showDecks ?? false,
  });
  // 手动切换只更新卡库面板；引导仍可独立指定目标标签。
  if (tab.request !== requestedTab) {
    setTab({
      request: requestedTab,
      showDecks: requestedTab?.showDecks ?? tab.showDecks,
    });
  }
  const { showDecks: showMdproDecks } = tab;
  const setShowMdproDecks = (showDecks: boolean) => {
    setTab((current) =>
      current.showDecks === showDecks ? current : { ...current, showDecks },
    );
  };
  const requireLogin = useRequireLogin();
  const [filterOpen, setFilterOpen] = useState(false);
  const filterButton = useRef<HTMLButtonElement>(null);
  const closeFilter = () => {
    setFilterOpen(false);
    filterButton.current?.focus({ preventScroll: true });
  };
  const keywordInput = useRef<InputRef>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    let height = viewport.height;
    let scale = viewport.scale;
    const revealAboveKeyboard = () => {
      const input = keywordInput.current?.input;
      if (
        input &&
        input === document.activeElement &&
        scale > 1 &&
        viewport.scale === scale &&
        viewport.height < height
      ) {
        const rect = input.getBoundingClientRect();
        if (
          rect.bottom > viewport.offsetTop + viewport.height ||
          rect.top < viewport.offsetTop
        ) {
          input.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
      }
      height = viewport.height;
      scale = viewport.scale;
    };
    viewport.addEventListener("resize", revealAboveKeyboard);
    return () => viewport.removeEventListener("resize", revealAboveKeyboard);
  }, []);
  const [cardQuery, setCardQuery] = useState("");
  const [deckQuery, setDeckQuery] = useState(() => mdproDeckStore.state.query);
  const [namesOnly, setNamesOnly] = useState(false);
  const [searchConditions, setSearchConditions] = useState<FtsConditions>(
    emptySearchConditions,
  );
  const [searchBatch, setSearchBatch] = useState<SearchBatch>();
  const [requestedSearch, setRequestedSearch] = useState(0);
  const [sort, setSort] = useState(() => defaultSort);
  const searchSeqRef = useRef(0);
  const [visitedDecks, setVisitedDecks] = useState(showMdproDecks);
  if (showMdproDecks && !visitedDecks) setVisitedDecks(true);
  const [sortEdited, setSortEdited] = useState(false);

  const { onlyMine, total } = useSnapshot(mdproDeckStore.state);
  const searchWord = showMdproDecks ? deckQuery : cardQuery;
  const setSearchWord = showMdproDecks ? setDeckQuery : setCardQuery;

  const setSortRef = (sort: (a: CardMeta, b: CardMeta) => number) => {
    startTransition(() => setSort(() => sort));
    setSortEdited(true);
  };

  const genSort = (
    key: "atk" | "def" | "level" | "lscale",
    scale: 1 | -1 = 1,
  ) => {
    return () =>
      setSortRef(
        (a: CardMeta, b: CardMeta) =>
          ((a.data?.[key] ?? 0) - (b.data?.[key] ?? 0)) * scale,
      );
  };
  const { t } = useTranslation("BuildDeck");
  const dropdownOptions: MenuProps["items"] = (
    [
      [`${t("FromNewToOld")}`, () => setSortRef((a, b) => b.id - a.id)],
      [`${t("FromOldToNew")}`, () => setSortRef((a, b) => a.id - b.id)],
      [`${t("AttackPowerFromHighToLow")}`, genSort("atk", -1)],
      [`${t("AttackPowerFromLowToHigh")}`, genSort("atk")],
      [`${t("DefensePowerFromHighToLow")}`, genSort("def", -1)],
      [`${t("DefensePowerFromLowToHigh")}`, genSort("def")],
      [`${t("StarsRanksLevelsLinkFromHighToLow")}`, genSort("level", -1)],
      [`${t("StarsRanksLevelsLinkFromLowToHigh")}`, genSort("level")],
      [`${t("PendulumScaleFromHighToLow")}`, genSort("lscale", -1)],
      [`${t("PendulumScaleFromLowToHigh")}`, genSort("lscale")],
    ] as const
  ).map(([label, onClick], key) => ({ key, label, onClick }));

  const selection = useSnapshot(banlistStore);
  const { environment } = selection;
  const pool408 = environment === "408" ? selection.pool408 : undefined;
  const pool1103 = environment === "1103" ? selection.pool1103 : undefined;
  const issue = deckPoolIssue({ environment, pool408, pool1103 });
  const currentPool =
    !!searchBatch &&
    sameSearchPool(searchBatch.pool, { environment, pool408, pool1103 });
  const pendingSearch =
    !currentPool || (searchBatch?.sequence ?? 0) < requestedSearch;
  const [fullBatch, setFullBatch] = useState<Omit<SearchBatch, "sequence">>();
  const needsCatalog = !!related;
  const catalog = useMemo(() => {
    if (
      !needsCatalog ||
      !fullBatch ||
      !sameSearchPool(fullBatch.pool, banlistStore)
    )
      return;
    return fullBatch.cards.filter(
      (card) =>
        !isToken(card.data.type ?? 0) && inDeckPool(card, fullBatch.pool),
    );
  }, [needsCatalog, fullBatch, environment, pool408, pool1103]);
  const searchCardResult = useMemo(() => {
    if (!currentPool || !searchBatch?.cards.length) return EMPTY_RESULTS;
    return searchBatch.cards
      .filter(
        (card) =>
          !isToken(card.data.type ?? 0) && inDeckPool(card, searchBatch.pool),
      )
      .sort(sort);
  }, [currentPool, searchBatch, sort]);
  const [attempt, setAttempt] = useState(0);
  useLayoutEffect(() => {
    if (environment !== "408") return;
    const controller = new AbortController();
    const { signal } = controller;
    banlistStore.pool408 = undefined;
    fetchCardResource(envConfig.env408Resource.pool, {
      init: { cache: "no-store", signal },
    })
      .then((response) => response.text())
      .then((html) => {
        if (!signal.aborted)
          banlistStore.pool408 = storeRef(parse408Pool(html));
      })
      .catch(() => {
        if (!signal.aborted) banlistStore.pool408 = null;
      });
    return () => {
      controller.abort();
      banlistStore.pool408 = undefined;
    };
  }, [environment, attempt]);

  const searchPool = async (conditions: FtsConditions, initialLoad = false) => {
    const sequence = ++searchSeqRef.current;
    const pool = readSearchPool();
    const isCurrent = () =>
      sequence === searchSeqRef.current && sameSearchPool(pool, banlistStore);
    const publish = (cards: readonly CardMeta[]) => {
      if (!isCurrent()) return;
      const next = { sequence, pool, cards };
      startTransition(() => {
        if (!cardQuery && isEqual(conditions, emptySearchConditions))
          setFullBatch(next);
        setSearchBatch((previous) =>
          previous && previous.sequence > sequence ? previous : next,
        );
      });
    };
    // 初次加载没有可点击的旧结果，不为同一禁用状态额外提交一帧。
    if (!initialLoad || searchCardResult.length > 0)
      setRequestedSearch(sequence);
    if (deckPoolIssue(pool)) {
      publish(EMPTY_RESULTS);
      return;
    }

    const params = { query: cardQuery, conditions, namesOnly };
    // 1103 和 Worker 不可用时会在主线程检索，先交还控制权给提交按钮与筛选弹窗。
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (!isCurrent()) return;
    try {
      const cards =
        pool.environment === "1103"
          ? pool.pool1103?.search(params) ?? EMPTY_RESULTS
          : await searchCardAsync(params);
      publish(cards);
    } catch {
      publish(EMPTY_RESULTS);
    }
  };

  const handleSearch = (conditions: FtsConditions = searchConditions) => {
    if (showMdproDecks) void mdproDeckStore.search(deckQuery);
    else void searchPool(conditions);
  };

  // 切换卡池先清空旧视图。即使正在浏览卡组广场，也只刷新本地检索。
  useEffect(() => {
    void searchPool(searchConditions, true);
    return () => {
      searchSeqRef.current++;
    };
  }, [namesOnly, environment, pool1103, pool408]);

  const [_, dropRef] = useDrop({
    accept: ["Card"], // 指明该区域允许接收的拖放物。可以是单个，也可以是数组
    // 里面的值就是useDrag所定义的type
    // 当拖拽物在这个拖放区域放下时触发,这个item就是拖拽物的item（拖拽物携带的数据）
    drop: ({ value, source, index }: DeckCardDragItem) => {
      // 拖回搜索区表示删除，索引用于区分卡组中的多个同名副本。
      if (source !== "search") {
        editDeckStore.remove(source, value, index);
      }
    },
  });

  /** 滚动条的ref，用来在翻页之后快速回顶并向虚拟列表提供精确滚动视口 */
  const ref = useRef<OverlayScrollbarsComponentRef<"div">>(null);
  const getScrollElement = useCallback((): HTMLElement | null => {
    const viewport = ref.current?.osInstance()?.elements().viewport;
    if (viewport instanceof HTMLElement) return viewport;
    const root = ref.current?.getElement();
    if (root instanceof HTMLElement) {
      return (
        root.querySelector<HTMLElement>("[data-overlayscrollbars-viewport]") ??
        root
      );
    }
    return null;
  }, []);
  const scrollToTop = useCallback(() => {
    const viewport = getScrollElement();
    if (viewport) viewport.scrollTop = 0;
  }, [getScrollElement]);
  // Each explicit request should reveal the results, even for the same ID.
  const source = showMdproDecks ? undefined : related;
  // 筛选结果不能用作关联卡索引。只在需要且未命中空查询缓存时读取完整卡池。
  useEffect(() => {
    if (
      !source ||
      catalog ||
      issue ||
      (pendingSearch &&
        !cardQuery &&
        isEqual(searchConditions, emptySearchConditions))
    )
      return;
    let active = true;
    const pool = readSearchPool();
    const params = { query: "", conditions: emptySearchConditions };
    const load = async () =>
      pool.environment === "1103"
        ? pool.pool1103?.search(params) ?? EMPTY_RESULTS
        : searchCardAsync(params);
    void load()
      .catch(() => EMPTY_RESULTS)
      .then((cards) => {
        if (active && sameSearchPool(pool, banlistStore))
          setFullBatch({ pool, cards });
      });
    return () => {
      active = false;
    };
  }, [
    source,
    catalog,
    issue,
    environment,
    pool408,
    pool1103,
    pendingSearch,
    cardQuery,
    searchConditions,
  ]);
  const sourceName = useMemo(() => {
    if (!source) return undefined;
    return (
      catalog?.find((card) => card.id === source.id)?.text.name ?? source.name
    );
  }, [source, catalog]);
  const relatedHeader = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    scrollToTop();
    if (source) relatedHeader.current?.scrollIntoView({ block: "start" });
  }, [source, scrollToTop]);
  return (
    <div className={styles.container} ref={dropRef}>
      {filterOpen && (
        <Filter
          conditions={searchConditions}
          onConfirm={(next) => {
            setSearchConditions(next);
            closeFilter();
            handleSearch(next);
          }}
          onCancel={closeFilter}
        />
      )}
      <div className={styles.sourceTabs} role="group" aria-label={t("Source")}>
        <button
          type="button"
          data-tour="cards"
          aria-pressed={!showMdproDecks}
          onClick={() => setShowMdproDecks(false)}
        >
          <AppstoreOutlined aria-hidden />
          {t("CardDatabase")}
        </button>
        <button
          type="button"
          data-tour="decks"
          aria-pressed={showMdproDecks}
          onClick={() => setShowMdproDecks(true)}
        >
          <CloudOutlined aria-hidden />
          {t("MDProOnlineDeck")}
        </button>
      </div>
      {source && (
        <div
          className={styles.relatedHeader}
          ref={relatedHeader}
          data-testid="related-source"
        >
          <div>
            <span>{t("RelatedCards")}</span>
            <strong>{sourceName}</strong>
          </div>
          <Button icon={<ArrowLeftOutlined />} onClick={onReturn}>
            {t("ReturnToSearch")}
          </Button>
        </div>
      )}
      <div
        hidden={!!source}
        data-tour="query"
        className={`${styles.title} ${styles["database-title"]}`}
      >
        <Input
          ref={keywordInput}
          data-testid="deck-search-input"
          placeholder={t("KeywordsPlaceholder")}
          onMouseDown={focusAtCurrentZoom}
          variant="borderless"
          suffix={
            <Button
              data-testid="deck-search-submit"
              type="text"
              icon={<SearchOutlined />}
              aria-label={t("Search")}
              onClick={() => handleSearch()}
            />
          }
          value={searchWord}
          onChange={(e) => setSearchWord(e.target.value)}
          onKeyUp={(e) => e.key === "Enter" && handleSearch()}
          allowClear
        />
      </div>
      <div hidden={!!source} className={styles["select-btns"]}>
        {!showMdproDecks && (
          <Checkbox
            className={styles["search-name-only"]}
            data-testid="deck-search-name-only"
            checked={namesOnly}
            onChange={(event) => {
              setNamesOnly(event.target.checked);
            }}
          >
            {t("SearchNameOnly")}
          </Checkbox>
        )}
        {showMdproDecks ? (
          <Select
            title=""
            data-testid="mdpro-deck-scope"
            data-tour={onlyMine ? "mine" : undefined}
            style={{ width: "100%" }}
            value={onlyMine ? "mine" : "all"}
            options={[
              { value: "mine", label: t("OnlyShowDecksIUploaded") },
              { value: "all", label: t("ShowAllOnlineDecks") },
            ]}
            onChange={(value) => {
              if (value === "mine" && !requireLogin("EditorCloud")) return;
              void mdproDeckStore.search(searchWord, value === "mine");
            }}
          />
        ) : (
          <Button
            type={
              isEqual(emptySearchConditions, searchConditions)
                ? "text"
                : "primary"
            }
            data-tour="filter"
            ref={filterButton}
            icon={<FilterOutlined />}
            onClick={() => setFilterOpen(true)}
          >
            {t("Filter")}
          </Button>
        )}
        {showMdproDecks ? (
          <span className={styles.resultCount}>
            {t("ResultCount", { count: total })}
          </span>
        ) : (
          <>
            <Dropdown
              menu={{ items: dropdownOptions }}
              trigger={["click"]}
              placement="bottom"
              arrow
            >
              <Button
                type={sortEdited ? "primary" : "text"}
                icon={<SortAscendingOutlined />}
              >
                <span>
                  {t("SortBy")}
                  <span className={styles["search-count"]}>
                    ({searchCardResult.length})
                  </span>
                </span>
              </Button>
            </Dropdown>
            <Button
              type="text"
              icon={<DeleteOutlined />}
              onClick={() => {
                setSearchConditions(emptySearchConditions);
                setSortRef(defaultSort);
                setSortEdited(false);
                handleSearch(emptySearchConditions);
              }}
            >
              {t("Reset")}
            </Button>
          </>
        )}
      </div>
      <ScrollableArea
        className={styles["search-cards-container"]}
        ref={ref}
        scrollProps={searchScrollProps}
      >
        <div hidden={showMdproDecks} className={styles.resultPane}>
          {issue === "BuildDeck:Load408Failed" ? (
            <div role="alert" className={styles.poolError}>
              {t(issue)}
              <Button onClick={() => setAttempt((value) => value + 1)}>
                {t("RetryPool")}
              </Button>
            </div>
          ) : issue ? (
            <Loading />
          ) : source ? (
            catalog ? (
              <RelatedResults
                catalog={catalog}
                source={source.id}
                scrollToTop={scrollToTop}
                getScrollElement={getScrollElement}
              />
            ) : (
              <Loading />
            )
          ) : (
            <div
              style={{ display: "contents" }}
              ref={(node) => {
                // 保留虚拟列表和已有拖拽源，等待最新一轮结果时禁止从旧卡片发起交互。
                if (node) node.inert = pendingSearch;
              }}
              onMouseUpCapture={(event) => {
                if (pendingSearch && (event.button === 1 || event.button === 2))
                  event.stopPropagation();
              }}
              onDragStartCapture={(event) => {
                if (pendingSearch) {
                  event.preventDefault();
                  event.stopPropagation();
                }
              }}
            >
              <CardResults
                active={!showMdproDecks}
                guideAdd={guideAdd && !showMdproDecks}
                results={searchCardResult}
                scrollToTop={scrollToTop}
                getScrollElement={getScrollElement}
              />
            </div>
          )}
        </div>
        {visitedDecks && (
          <div hidden={!showMdproDecks} className={styles.resultPane}>
            <DeckResults active={showMdproDecks} />
          </div>
        )}
      </ScrollableArea>
    </div>
  );
});
