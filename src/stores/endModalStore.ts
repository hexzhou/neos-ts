import { proxy } from "valtio/vanilla";

import { createDuelDialog } from "./duelDialogs.ts";

export interface EndModalState {
  isOpen: boolean;
  isWin: boolean | null;
  reason?: string;
  saving?: { games: number; spectatorAdvanced: boolean };
}

const defaultProps: EndModalState = {
  isOpen: false,
  isWin: false,
};

export const endModalStore = proxy<EndModalState>({ ...defaultProps });

const dialog = createDuelDialog(
  () => {
    endModalStore.isOpen = false;
    endModalStore.isWin = false;
    endModalStore.reason = undefined;
    endModalStore.saving = undefined;
  },
  undefined,
  true,
);

export const closeEndModal = () => {
  dialog.finish();
};

// 用户已主动保存时由本次保存结束结算，等待期间仍正常接收录像和下一局数据。
export const advanceSpectatorResult = () => {
  const request = endModalStore.saving;
  if (request) request.spectatorAdvanced = true;
  else closeEndModal();
};

export const displayEndModal = async (
  isWin: boolean | null,
  reason?: string,
) => {
  endModalStore.saving = undefined;
  endModalStore.isWin = isWin;
  endModalStore.reason = reason;
  endModalStore.isOpen = true;
  await dialog.wait();
};
