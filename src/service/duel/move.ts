import { v4 as v4uuid } from "uuid";

import { fetchCardReadonly, ygopro } from "@/api";
import { Container } from "@/container";
import { AudioActionType, playEffect } from "@/infra/audio";
import { callCardMove } from "@/infra/duelPresentationBus";
import { CardType } from "@/stores";

import { REASON_DESTROY, TYPE_TOKEN } from "../../common";
import { genCard } from "../utils";

const NO_MATERIALS: readonly CardType[] = [];

type MsgMove = ygopro.StocGameMessage.MsgMove;
const { EMPTY, HAND, GRAVE, REMOVED, DECK, EXTRA, MZONE, SZONE, TZONE } =
  ygopro.CardZone;
const { FACEDOWN, FACEDOWN_ATTACK, FACEDOWN_DEFENSE } = ygopro.CardPosition;

/*
 * 超量素材的位置记录宿主的区域、控制方和序号。
 * 召唤前宿主还在额外卡组，素材也保留这个地址；宿主移动时一起更新。
 * 素材之间的转移由各自的 MSG_MOVE 处理，不随成为素材的旧宿主提前转移。
 *
 * * 衍生物的`Location`
 * - 在neos视角中，衍生物放在`TZONE`区域；
 * - 在ygopro后端视角中，衍生物放在`DECK`区域；
 * - 当衍生物进场和离场的时候，from和to的zone都是`DECK`，因此这里手动修改；
 * - 通过`meta.data.type`判断一张卡是否是衍生物。
 *
 * */
export default async (container: Container, move: MsgMove) => {
  const context = container.context;
  const code = move.code;
  const reason = move.reason;
  const meta = fetchCardReadonly(code);
  const isToken = ((meta.data.type ?? 0) & TYPE_TOKEN) > 0;
  const normalize = (location: ygopro.CardLocation) =>
    isToken && location.zone === DECK
      ? new ygopro.CardLocation({ ...location, zone: TZONE })
      : location;
  const from = normalize(move.from);
  let to = normalize(move.to);
  const fromEmpty = from.zone === EMPTY;
  const toEmpty = to.zone === EMPTY;

  let target: CardType;

  if (fromEmpty) {
    target = genCard({
      uuid: v4uuid(),
      code,
      location: new ygopro.CardLocation(to),
      counters: {},
      idleInteractivities: [],
      meta,
      isToken,
      targeted: false,
      selectInfo: {
        selectable: false,
        selected: false,
      },
      status: 0,
    });
  } else if (from.is_overlay) {
    // 超量素材的去除
    const overlayMaterial = context.cardStore.at(
      from.zone,
      from.controller,
      from.sequence,
      from.overlay_sequence,
    );
    if (overlayMaterial) {
      target = overlayMaterial;
    } else {
      console.warn(
        `<Move>overlayMaterial from zone=${from.zone}, controller=${from.controller},
          sequence=${from.sequence}, overlay_sequence=${from.overlay_sequence} is null`,
      );
      return;
    }
  } else {
    const card = context.cardStore.at(
      from.zone,
      from.controller,
      from.sequence,
    );
    if (card) {
      target = card;
    } else {
      console.warn(
        `<Move>card from zone=${from.zone}, controller=${from.controller} sequence=${from.sequence} is null`,
      );
      return;
    }
  }

  const declaration = context.matStore.attackDeclaration;
  if (
    declaration &&
    [declaration.attackerUuid, declaration.targetUuid].includes(target.uuid)
  )
    context.matStore.clearAttackPresentation();

  // 在更新目标位置前确定附属素材，避免将刚叠放的卡自身误认为附属素材。
  // 额外卡组中的宿主在召唤前也可能带有素材，按旧序号分组，避免为每张移位卡扫描全盘。
  let extraMaterials: Map<number, CardType[]> | undefined;
  const materialsAt = ({ zone, controller, sequence }: ygopro.CardLocation) => {
    if (zone === MZONE || zone === SZONE)
      return context.cardStore.findOverlay(zone, controller, sequence);
    if (zone !== EXTRA) return NO_MATERIALS;
    if (!extraMaterials) {
      extraMaterials = new Map();
      for (const card of context.cardStore.inner) {
        const loc = card.location;
        if (
          loc.zone !== EXTRA ||
          loc.controller !== controller ||
          !loc.is_overlay
        )
          continue;
        const group = extraMaterials.get(loc.sequence);
        if (group) group.push(card);
        else extraMaterials.set(loc.sequence, [card]);
      }
    }
    return extraMaterials.get(sequence) ?? NO_MATERIALS;
  };
  const attachedMaterials =
    !fromEmpty && !from.is_overlay && !to.is_overlay ? materialsAt(from) : [];

  // 随额外卡组中宿主的序号同步更新召唤前素材。
  const shiftSequences = (cards: CardType[], delta: number) => {
    for (const card of cards) {
      const materials = materialsAt(card.location);
      const nextSequence = card.location.sequence + delta;
      card.location = new ygopro.CardLocation({
        ...card.location,
        sequence: nextSequence,
      });
      for (const material of materials) {
        material.location = new ygopro.CardLocation({
          ...material.location,
          sequence: nextSequence,
        });
      }
    }
    extraMaterials = undefined;
  };
  if (
    !fromEmpty &&
    [HAND, GRAVE, REMOVED, DECK, EXTRA, TZONE].includes(from.zone) &&
    !from.is_overlay
  )
    shiftSequences(
      context.cardStore
        .at(from.zone, from.controller)
        .filter((c) => c.location.sequence > from.sequence),
      -1,
    );
  if (
    !toEmpty &&
    !to.is_overlay &&
    [HAND, GRAVE, REMOVED, DECK, EXTRA, TZONE].includes(to.zone)
  )
    shiftSequences(
      context.cardStore
        .at(to.zone, to.controller)
        .filter((c) => c !== target && c.location.sequence >= to.sequence),
      1,
    );
  if (!fromEmpty && from.is_overlay) {
    // 超量素材的序号也需要维护
    const overlay_sequence = from.overlay_sequence;
    for (const overlay of materialsAt(from)) {
      if (overlay.location.overlay_sequence > overlay_sequence) {
        overlay.location = new ygopro.CardLocation({
          ...overlay.location,
          overlay_sequence: overlay.location.overlay_sequence - 1,
        });
      }
    }
  }

  // 消失、身份变为未知或进入牌堆后解除场上连锁编号，列表保留发动时的公开卡号。
  if (toEmpty || code === 0 || [DECK, EXTRA].includes(to.zone)) {
    context.matStore.clearChainBindings([target.uuid]);
  }
  target.hint = undefined;
  if (code === 0 || toEmpty || [DECK, EXTRA].includes(to.zone))
    target.descriptionHints = {};
  if (to.is_overlay && [MZONE, SZONE].includes(to.zone)) {
    const host = context.cardStore.at(to.zone, to.controller, to.sequence);
    if (host)
      to = new ygopro.CardLocation({ ...to, position: host.location.position });
  }
  target.handCode = to.zone === HAND ? code : undefined;
  // 确认卡组顶前可能先把已知卡原地移回。它没有重新盖放，保留查询属性。
  const sameDeckCard =
    code !== 0 &&
    target.code === code &&
    from.zone === DECK &&
    to.zone === DECK &&
    !from.is_overlay &&
    !to.is_overlay &&
    from.controller === to.controller &&
    from.sequence === to.sequence &&
    from.position === to.position &&
    target.location.position === to.position &&
    from.revealed === to.revealed;
  target.code = code;
  // 区域变化、成为或脱离素材、盖放时重置旧状态；同区移位或换控制方保留。
  if (
    !fromEmpty &&
    !sameDeckCard &&
    (from.zone !== to.zone ||
      from.is_overlay !== to.is_overlay ||
      [FACEDOWN, FACEDOWN_ATTACK, FACEDOWN_DEFENSE].includes(to.position))
  )
    context.cardStore.resetFieldState(target);
  target.location = new ygopro.CardLocation(to);
  if (fromEmpty) {
    context.cardStore.inner.push(target);
  }
  if (toEmpty) {
    context.cardStore.inner = context.cardStore.inner.filter(
      (card) => card.uuid !== target.uuid,
    );
    return;
  }
  if (!(from.zone === MZONE && to.zone === MZONE)) {
    // 怪兽区域内移位保留取对象标记，其他移动清除本次对象状态。
    target.targeted = false;
  }

  if (
    (to.zone !== MZONE && to.zone !== SZONE) ||
    (to.zone === MZONE && reason !== 0)
  )
    context.historyStore.putMove(context, code, from, to);

  for (const material of attachedMaterials) {
    material.location = new ygopro.CardLocation({
      ...material.location,
      zone: to.zone,
      controller: to.controller,
      sequence: to.sequence,
      position: to.position,
    });
  }

  await context.presentation.run(async () => {
    // 维护完了之后，开始播放音效和动画

    if (to.zone === REMOVED) {
      playEffect(AudioActionType.SOUND_BANISHED);
    } else if (
      (to.zone === MZONE || to.zone === SZONE) &&
      (to.position === FACEDOWN ||
        to.position === FACEDOWN_ATTACK ||
        to.position === FACEDOWN_DEFENSE)
    ) {
      playEffect(AudioActionType.SOUND_SET);
    } else if ((reason & REASON_DESTROY) > 0) {
      playEffect(AudioActionType.SOUND_DESTROYED);
    }

    const overlayAnimation = to.is_overlay
      ? [MZONE, SZONE].includes(to.zone)
        ? "attach"
        : !from.is_overlay
        ? "prepare"
        : undefined
      : undefined;
    const enteringWithMaterials =
      to.zone === MZONE && from.zone !== MZONE && attachedMaterials.length > 0;
    const targetMove = fromEmpty
      ? Promise.resolve()
      : callCardMove(target.uuid, {
          fromZone: from.zone,
          overlayAnimation,
          destruction:
            (reason & REASON_DESTROY) !== 0 &&
            !from.is_overlay &&
            !to.is_overlay &&
            [MZONE, SZONE, HAND].includes(from.zone) &&
            ![MZONE, SZONE, HAND].includes(to.zone)
              ? { position: from.position }
              : undefined,
        });
    const moveMaterials = () =>
      Promise.all(
        attachedMaterials.map((material) =>
          callCardMove(material.uuid, {
            overlayAnimation: enteringWithMaterials ? "summon" : undefined,
          }),
        ),
      );
    // 先让宿主落场，再让素材一起滑入卡底，避免素材逐张往返或遮住宿主。
    const p = enteringWithMaterials
      ? targetMove.then(moveMaterials)
      : Promise.all([targetMove, moveMaterials()]);
    // 如果from或者to是手卡，那么需要刷新除了这张卡之外，这个玩家的所有手卡
    if ([from.zone, to.zone].includes(HAND)) {
      const pHands = context.cardStore
        .at(HAND, target.location.controller)
        .filter((c) => c.uuid !== target.uuid)
        .map(async (c) => await callCardMove(c.uuid));
      await Promise.all([p, ...pHands]);
    } else {
      await p;
    }
  });
};
