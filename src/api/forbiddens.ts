import { YGOProLFList, type YGOProLFListItem } from "ygopro-lflist-encode";

import type { CardResourceFetcher } from "@/infra/pfetch";
import { banlistStore, type DeckEnvironment } from "@/stores/banlistStore";

import type { CardMeta } from "./cards";

export class Forbidden {
  private tables = new Map<string, Map<number, number>>();
  private tablesByHash = new Map<number, Map<number, number>>();
  private groups: Record<DeckEnvironment, YGOProLFListItem[]> = {
    ocg: [],
    tcg: [],
    "408": [],
    "1103": [],
  };
  private byKey = new Map<string, YGOProLFListItem>();
  private keys = new WeakMap<YGOProLFListItem, string>();
  items: YGOProLFListItem[] = [];

  constructor(readonly environment: DeckEnvironment) {}

  key(item: YGOProLFListItem) {
    let key = this.keys.get(item);
    if (!key) {
      key = `${item.getHash()}:${item.name}`;
      this.keys.set(item, key);
    }
    return key;
  }

  itemsFor(environment: DeckEnvironment = this.environment) {
    return this.groups[environment];
  }

  selectedFor(environment: DeckEnvironment = this.environment) {
    const items = this.itemsFor(environment);
    const preferred = this.byKey.get(banlistStore.selected[environment]);
    return preferred && items.includes(preferred) ? preferred : items[0];
  }

  get selected() {
    return this.selectedFor();
  }

  get time() {
    return this.selected?.name ?? "?";
  }

  async init(url: string, download: CardResourceFetcher): Promise<void> {
    this.load(await (await download(url)).text());
  }

  load(text: string) {
    this.items = new YGOProLFList().fromText(text).items;
    this.keys = new WeakMap();
    this.byKey = new Map(this.items.map((item) => [this.key(item), item]));
    this.tables = new Map(
      this.items.map((item) => [
        this.key(item),
        new Map(item.entries.map(({ code, limit }) => [code, limit])),
      ]),
    );
    this.groups = { ocg: [], tcg: [], "408": this.items, "1103": this.items };
    this.tablesByHash.clear();
    for (const item of this.items) {
      this.groups[/\bTCG\b/i.test(item.name) ? "tcg" : "ocg"].push(item);
      const hash = item.getHash() >>> 0;
      if (!this.tablesByHash.has(hash))
        this.tablesByHash.set(hash, this.tables.get(this.key(item))!);
    }
    banlistStore.revision += 1;
  }

  select(key: string, environment: DeckEnvironment = this.environment) {
    if (this.itemsFor(environment).some((item) => this.key(item) === key))
      banlistStore.selected[environment] = key;
  }

  set(cardId: number, limitCount: number) {
    const item = this.selected;
    if (item) this.tables.get(this.key(item))?.set(cardId, limitCount);
  }

  get(
    card: CardMeta,
    hash?: number,
    environment: DeckEnvironment = this.environment,
  ): number | undefined {
    const selected =
      hash === undefined ? this.selectedFor(environment) : undefined;
    const entries =
      hash !== undefined
        ? this.tablesByHash.get(hash >>> 0)
        : selected && this.tables.get(this.key(selected));
    return entries?.get(card.id) ?? entries?.get(card.data.alias ?? 0);
  }
}

export const forbidden = new Forbidden("ocg");
export const forbidden_408 = new Forbidden("408");
export const forbidden_1103 = new Forbidden("1103");

export function forbiddenFor(environment: DeckEnvironment) {
  if (environment === "1103") return forbidden_1103;
  return environment === "408" ? forbidden_408 : forbidden;
}
