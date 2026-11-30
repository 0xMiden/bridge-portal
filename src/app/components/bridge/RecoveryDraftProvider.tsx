"use client";

import { createContext, useContext, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import type { BridgeDraft } from "./use-bridge-draft";

type RecoveryDraftState = [BridgeDraft | null, Dispatch<SetStateAction<BridgeDraft | null>>];
const RecoveryDraftContext = createContext<RecoveryDraftState | null>(null);

export function RecoveryDraftProvider({ children }: { children: ReactNode }) {
  const state = useState<BridgeDraft | null>(null);
  return <RecoveryDraftContext value={state}>{children}</RecoveryDraftContext>;
}

export function useRecoveryDraft() {
  const state = useContext(RecoveryDraftContext);
  if (!state) throw new Error("Recovery draft requires RecoveryDraftProvider");
  return state;
}
