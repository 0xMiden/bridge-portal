import { currentBridgeConfig } from "../../../config/bridge-config";
import type { BridgeEnvironment } from "../../../config/environment";
import type { ActivityMonitor } from "../../core/provider";
import { activityRoute } from "../../core/routes";
import {
  circleWithdrawalSchema, hasWithdrawalLocator, isStaleWithdrawalLookup, mergeWithdrawalAttempt, withdrawalLookupSchema, type WithdrawalAttempt,
} from "./withdrawal-attempt";

async function getWithdrawalJson(url: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    credentials: "omit", cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
  });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`Withdrawal lookup returned HTTP ${response.status}.`);
  return response.json();
}

async function lookupWithdrawal(environment: BridgeEnvironment, noteId: string, signal: AbortSignal): Promise<WithdrawalAttempt | undefined> {
  const url = `/api/xreserve/withdrawal-id?network=${environment}&burnNoteId=${noteId.toLowerCase()}`;
  const body = await getWithdrawalJson(url, signal);
  if (body === undefined) return;
  const { withdrawal_id, revision } = withdrawalLookupSchema.parse(body);
  return { id: withdrawal_id, revision };
}

async function readCircleStatus(api: string, id: string, signal: AbortSignal) {
  const body = await getWithdrawalJson(`${api}/v1/withdrawal/${id}`, signal);
  if (body === undefined) return;
  const { withdrawalId, status, transactionHash } = circleWithdrawalSchema.parse(body);
  if (withdrawalId && withdrawalId !== id) throw new Error("Withdrawal ID mismatch.");
  if (transactionHash && (status === "confirmed" || status === "finalized")) return { status, transactionHash };
  return { status };
}

export const withdrawalMonitor: ActivityMonitor = {
  canPoll: activity => activity.status !== "complete" && activity.status !== "failed" && hasWithdrawalLocator(activity),
  async observe(activity, signal) {
    if (!hasWithdrawalLocator(activity)) return { patch: {} };
    const recovery = activityRoute(activity)?.recovery ?? currentBridgeConfig(activity.environment);
    let attempt;
    try {
      attempt = await lookupWithdrawal(recovery.environment, activity.xreserveNoteId, signal);
    } catch {
      return { patch: {}, warning: "Miden withdrawal lookup is unavailable. Tracking will retry." };
    }
    if (!attempt || isStaleWithdrawalLookup(activity.xreserveWithdrawal, attempt)) return { patch: {} };
    let warning;
    if (attempt.id && !signal.aborted) {
      try {
        const api = recovery.document["bridge-providers"].usdcx.attestationUrl;
        attempt = { ...attempt, ...await readCircleStatus(api, attempt.id, signal) };
      } catch {
        // Keep the new Miden mapping even if Circle is unavailable.
        warning = "Circle withdrawal status is unavailable. Tracking will retry.";
      }
    }
    return { patch: { xreserveWithdrawal: mergeWithdrawalAttempt(activity.xreserveWithdrawal, attempt) }, warning };
  },
};
