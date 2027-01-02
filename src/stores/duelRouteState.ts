import { proxy } from "valtio";

interface DuelRouteState {
  notice?: "WaitRoom:LoadingField" | "Diagnostics:FieldFailed";
}

export const duelRouteState = proxy<DuelRouteState>({});
