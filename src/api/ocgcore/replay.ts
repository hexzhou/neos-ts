import type { YGOProMsgReloadField } from "ygopro-msg-encode";
import { readYrp3dPackets } from "ygopro-yrp3d-encode";

import { DESCRIPTION_LIMIT } from "../releasedCardCodeMap";
import { chainCardLocation, decodeGame } from "./ocgAdapter/decodeGame";
import { duelMessageName } from "./ocgAdapter/duelEvent";
import {
  MSG_ANNOUNCE_ATTRIB,
  MSG_ANNOUNCE_CARD,
  MSG_ANNOUNCE_NUMBER,
  MSG_ANNOUNCE_RACE,
  MSG_HINT,
  MSG_SELECT_CARD,
  MSG_SELECT_DISFIELD,
  MSG_SELECT_OPTION,
  MSG_SELECT_PLACE,
  MSG_SELECT_SUM,
  MSG_SELECT_TRIBUTE,
  MSG_SELECT_UNSELECT_CARD,
  MSG_UPDATE_CARD,
  MSG_UPDATE_DATA,
  MSG_WAITING,
} from "./ocgAdapter/protoDecl";
import { type DuelEvent, ygopro } from "./protocol";
import { gameMessageHasPossibleReleasedCard } from "./replayReleasedCards";

export type ReplayChainSources = ReadonlyMap<
  number,
  YGOProMsgReloadField["chains"]
>;

export type ReplayShuffleUpdates = ReadonlyMap<number, readonly Uint8Array[]>;

interface ReplayRecord {
  func: number;
  data: ArrayBuffer;
}

export function parseYrp3dRecords(buffer: ArrayBuffer): ReplayRecord[] {
  return readYrp3dPackets(new Uint8Array(buffer)).map(({ type, payload }) => ({
    func: type,
    data: payload.slice().buffer as ArrayBuffer,
  }));
}

function cloneLocation(location: ygopro.CardLocation): ygopro.CardLocation {
  return new ygopro.CardLocation(location);
}

function cloneDuelEvent(event: DuelEvent | undefined): DuelEvent | undefined {
  if (!event) return undefined;
  switch (event.kind) {
    case "card-hint":
      return { ...event, location: cloneLocation(event.location) };
    case "battle":
      return {
        ...event,
        attacker: {
          ...event.attacker,
          location: cloneLocation(event.attacker.location),
        },
        defender: event.defender
          ? {
              ...event.defender,
              location: cloneLocation(event.defender.location),
            }
          : undefined,
      };
    default:
      return { ...event };
  }
}

/**
 * 轻量结构克隆已解码的对局消息，避免回放 seek 时重复执行二进制解包，
 * 同时隔离 move / update_data 等处理器对 CardLocation 与数组的原地写入。
 */
export function cloneGameMessage(
  message: ygopro.StocGameMessage,
): ygopro.StocGameMessage {
  const duelEvent = cloneDuelEvent(message.duelEvent);
  const attachEvent = <T extends ygopro.StocGameMessage>(cloned: T): T =>
    duelEvent ? { ...cloned, duelEvent } : cloned;

  switch (message.gameMsg) {
    case "move":
      return attachEvent({
        ...message,
        move: {
          ...message.move,
          from: cloneLocation(message.move.from),
          to: cloneLocation(message.move.to),
        },
      });
    case "update_data":
      return attachEvent({
        ...message,
        update_data: {
          ...message.update_data,
          actions: message.update_data.actions.map(
            (action) =>
              new ygopro.StocGameMessage.MsgUpdateData.Action({
                ...action,
                location: action.location
                  ? cloneLocation(action.location)
                  : undefined,
                equip_card: action.equip_card
                  ? cloneLocation(action.equip_card)
                  : undefined,
                target_cards: action.target_cards.map(cloneLocation),
                overlay_cards: [...action.overlay_cards],
                counters: new Map(action.counters),
                relationUpdate: action.relationUpdate
                  ? {
                      ...action.relationUpdate,
                      target: action.relationUpdate.target
                        ? cloneLocation(action.relationUpdate.target)
                        : undefined,
                    }
                  : undefined,
              }),
          ),
        },
      });
    case "chaining":
      return attachEvent({
        ...message,
        chaining: {
          ...message.chaining,
          location: cloneLocation(message.chaining.location),
          trigger: message.chaining.trigger
            ? cloneLocation(message.chaining.trigger)
            : undefined,
        },
      });
    case "become_target":
      return attachEvent({
        ...message,
        become_target: {
          locations: message.become_target.locations.map(cloneLocation),
        },
      });
    case "swap":
      return attachEvent({
        ...message,
        swap: {
          ...message.swap,
          location1: message.swap.location1
            ? cloneLocation(message.swap.location1)
            : undefined,
          location2: message.swap.location2
            ? cloneLocation(message.swap.location2)
            : undefined,
        },
      });
    case "shuffle_set_card":
      return attachEvent({
        ...message,
        shuffle_set_card: {
          ...message.shuffle_set_card,
          from_locations:
            message.shuffle_set_card.from_locations.map(cloneLocation),
          overlay_locations:
            message.shuffle_set_card.overlay_locations.map(cloneLocation),
        },
      });
    case "reload_field":
      return attachEvent({
        ...message,
        reload_field: {
          ...message.reload_field,
          actions: message.reload_field.actions.map((action) => ({
            ...action,
            zone_actions: action.zone_actions.map((zone) => ({ ...zone })),
            chain_actions: action.chain_actions.map((chain) => ({
              ...chain,
              location: cloneLocation(chain.location),
            })),
          })),
        },
      });
    case "attack":
      return attachEvent({
        ...message,
        attack: {
          ...message.attack,
          attacker_location: cloneLocation(message.attack.attacker_location),
          target_location: message.attack.target_location
            ? cloneLocation(message.attack.target_location)
            : undefined,
        },
      });
    case "set":
      return attachEvent({
        ...message,
        set: { ...message.set, location: cloneLocation(message.set.location) },
      });
    case "summoning":
      return attachEvent({
        ...message,
        summoning: {
          ...message.summoning,
          location: cloneLocation(message.summoning.location),
        },
      });
    case "sp_summoning":
      return attachEvent({
        ...message,
        sp_summoning: {
          ...message.sp_summoning,
          location: cloneLocation(message.sp_summoning.location),
        },
      });
    case "flip_summoning":
      return attachEvent({
        ...message,
        flip_summoning: {
          ...message.flip_summoning,
          location: cloneLocation(message.flip_summoning.location),
        },
      });
    case "pos_change":
      return attachEvent({
        ...message,
        pos_change: {
          ...message.pos_change,
          card_info: { ...message.pos_change.card_info },
        },
      });
    case "update_counter":
      return attachEvent({
        ...message,
        update_counter: {
          ...message.update_counter,
          location: cloneLocation(message.update_counter.location),
        },
      });
    case "confirm_cards":
      return attachEvent({
        ...message,
        confirm_cards: {
          ...message.confirm_cards,
          cards: message.confirm_cards.cards.map((card) => ({ ...card })),
        },
      });
    case "draw":
      return attachEvent({
        ...message,
        draw: { ...message.draw, cards: [...message.draw.cards] },
      });
    case "shuffle_hand_extra":
      return attachEvent({
        ...message,
        shuffle_hand_extra: {
          ...message.shuffle_hand_extra,
          cards: [...message.shuffle_hand_extra.cards],
        },
      });
    case "shuffle_deck":
      return attachEvent({
        ...message,
        shuffle_deck: {
          ...message.shuffle_deck,
          deckOperation: message.shuffle_deck.deckOperation
            ? { ...message.shuffle_deck.deckOperation }
            : undefined,
        },
      });
    case "tag_swap":
      return attachEvent({
        ...message,
        hand: [...message.hand],
        extra: [...message.extra],
      });
    case "hint":
      return attachEvent({
        ...message,
        hint: { ...message.hint },
      });
    case "field_disabled":
      return attachEvent({
        ...message,
        field_disabled: {
          actions: message.field_disabled.actions.map((action) => ({
            ...action,
          })),
        },
      });
    case "random_selected":
      return attachEvent({
        ...message,
        locations: message.locations.map(cloneLocation),
      });
    case "missed_effect":
      return attachEvent({
        ...message,
        location: cloneLocation(message.location),
      });
    default:
      return attachEvent({ ...message });
  }
}

/** 缓存预解析后的录像消息对象，分发时仅做轻量克隆，避免 seek 重复二进制解码。 */
class ReplayFrame {
  private readonly cachedMessage: ygopro.StocGameMessage;
  private readonly cachedShuffleUpdates?: readonly ygopro.StocGameMessage[];

  constructor(
    decodedMessage: ygopro.StocGameMessage,
    readonly chainSources?: ygopro.CardLocation[],
    decodedShuffleUpdates?: readonly ygopro.StocGameMessage[],
  ) {
    this.cachedMessage = decodedMessage;
    this.cachedShuffleUpdates = decodedShuffleUpdates;
  }

  /** 返回缓存的只读消息原型（仅用于只读检查或二次缓存）。 */
  peek(): ygopro.StocGameMessage {
    return this.cachedMessage;
  }

  /** 返回缓存的只读洗牌补丁列表。 */
  peekShuffleUpdates(): readonly ygopro.StocGameMessage[] | undefined {
    return this.cachedShuffleUpdates;
  }

  decodeShuffleUpdates() {
    return this.cachedShuffleUpdates?.map(cloneGameMessage);
  }

  decode() {
    return cloneGameMessage(this.cachedMessage);
  }
}

// These prompts consume the player's pending HINT_SELECTMSG. Only SELECT_PLACE
// interprets it as a password. SELECT_DISFIELD uses an effect description.
const consumesSelectHint = new Set([
  MSG_SELECT_OPTION,
  MSG_SELECT_CARD,
  MSG_SELECT_UNSELECT_CARD,
  MSG_SELECT_PLACE,
  MSG_SELECT_DISFIELD,
  MSG_SELECT_TRIBUTE,
  MSG_SELECT_SUM,
  MSG_ANNOUNCE_CARD,
  MSG_ANNOUNCE_NUMBER,
  MSG_ANNOUNCE_RACE,
  MSG_ANNOUNCE_ATTRIB,
]);

function findSelectHintConsumers(records: ReturnType<typeof readYrp3dPackets>) {
  const pending = new Map<number, number>();
  const consumers = new Map<number, boolean>();
  for (const [index, { type, payload }] of records.entries()) {
    if (
      type === MSG_HINT &&
      payload[0] === ygopro.StocGameMessage.MsgHint.HintType.HINT_SELECTMSG
    )
      pending.set(payload[1], index);
    else if (consumesSelectHint.has(type)) {
      // SELECT_SUM puts its mode before the selecting player.
      const player = payload[type === MSG_SELECT_SUM ? 1 : 0];
      const hint = pending.get(player);
      if (hint !== undefined) consumers.set(hint, type === MSG_SELECT_PLACE);
      pending.clear();
    } else if (
      type !== MSG_WAITING &&
      type !== MSG_UPDATE_CARD &&
      type !== MSG_UPDATE_DATA
    ) {
      // If the engine auto-selected a place, a later action starts a new prompt window.
      pending.clear();
    }
  }
  return consumers;
}

interface ReplayHintLookup {
  hasCard: (code: number) => boolean;
  hasDescription: (word: number) => boolean;
  hasSystemString: (id: number) => boolean;
}

function selectionHintKind(
  word: number,
  place: boolean | undefined,
  lookup: ReplayHintLookup,
) {
  // The engine hides the password with -1 when the opponent places a face-down card.
  if (word === -1) return true;
  if (word <= 0 || place === false) return false;
  // A low password can name a real card. Keep a system string if no such card exists.
  if (word <= DESCRIPTION_LIMIT)
    return (
      (place === true || !lookup.hasSystemString(word)) && lookup.hasCard(word)
    );
  if (place === true) return true;
  // A partial recording or an automated placement can omit the consuming prompt.
  // Recognizable strings need no changelog. Leave other words ambiguous until mapping.
  return lookup.hasDescription(word) ? false : undefined;
}

export function prepareReplayTimeline(
  data: ArrayBuffer,
  lookup: ReplayHintLookup,
  chainSources?: ReplayChainSources,
  shuffleUpdates?: ReplayShuffleUpdates,
) {
  const records = readYrp3dPackets(new Uint8Array(data)).filter(
    (record) => record.type !== 231,
  );
  const consumers = findSelectHintConsumers(records);
  const names: (string | undefined)[] = [];
  let hasPossibleReleasedCard = false;
  const frames = records.map((record, index) => {
    const bytes = new Uint8Array(1 + record.payload.length);
    bytes[0] = record.type;
    bytes.set(record.payload, 1);
    const message = decodeGame(bytes);
    const hint = message.gameMsg === "hint" ? message.hint : undefined;
    if (
      hint?.hint_type === ygopro.StocGameMessage.MsgHint.HintType.HINT_SELECTMSG
    )
      hint.selectPlace = selectionHintKind(
        hint.hint_data,
        consumers.get(index),
        lookup,
      );
    names.push(duelMessageName(message));
    hasPossibleReleasedCard ||= gameMessageHasPossibleReleasedCard(message);
    const decodedShuffleUpdates = shuffleUpdates
      ?.get(index)
      ?.map((updateBytes) => {
        const update = decodeGame(updateBytes);
        hasPossibleReleasedCard ||= gameMessageHasPossibleReleasedCard(update);
        return update;
      });
    return new ReplayFrame(
      message,
      chainSources?.get(index)?.map(chainCardLocation),
      decodedShuffleUpdates,
    );
  });
  return { frames, names, hasPossibleReleasedCard };
}

type ReplayTimeline = ReturnType<typeof prepareReplayTimeline>;

export interface ReplayPlaybackInput extends ReplayTimeline {
  resolveCode: (code: number) => number;
}
