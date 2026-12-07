import { z } from "zod";
import { receiptRouteSchema } from "../../bridge/core/receipt-route";
import { restoreWithdrawalProgress } from "../../bridge/providers/xreserve/withdrawal-attempt";
import { bridgeProviders } from "../../bridge/providers/registry";
import { applyActivityPatch, normalizeActivityState, type ActivityPersistence } from "../../bridge/activity";
import { activityStartedAt } from "../../bridge/core/rules";
import { routeEnvironment, routesForEnvironment } from "../../bridge/core/routes";
import { isFlowMode, type BridgeProvider, type FlowMode } from "../../bridge/core/models";
import { isBridgeProvider } from "../../bridge/providers/registry";
import { type Activity } from "./bridge-presentation";

import type { BridgeEnvironment } from "../../config/environment";
import { nearMidenAddress, nearOperationSchema, nearQuoteSchema } from "../../bridge/providers/near/schema";
import { nearRouteAssets, nearTrackingInput, verifySignedNearQuote } from "../../bridge/providers/near/quote";
import { nearAccountId } from "../../bridge/near/chain";
import { sameAsset } from "../../bridge/core/assets";
import { normalizeMidenAccountHex } from "../../bridge/miden-address";

export const activityStorageKey = "miden.bridge.ui.activities.v3";
const existingProviderStorageKey = "miden.bridge.ui.activities.v2";

export function isActivityStorageEvent(key: string | null) {
  return key === null || key === activityStorageKey || key === existingProviderStorageKey;
}

// Persist the last-selected route so a refresh returns to it (e.g. Agglayer)
// instead of snapping back to the default every time.
const routeStorageKey = "miden.bridge.ui.route";

export function loadStoredRoute(environment: BridgeEnvironment = "testnet"): BridgeProvider | null {
  try {
    const value = window.localStorage.getItem(`${routeStorageKey}.${environment}`) ?? (environment === "testnet" ? window.localStorage.getItem(routeStorageKey) : null);
    if (isBridgeProvider(value) && !bridgeProviders[value].disabled) return value;
  } catch {
    // ignore storage access failures (SSR / privacy mode)
  }
  return null;
}

export function loadStoredRouteId(environment: BridgeEnvironment = "testnet") {
  try {
    const id = window.localStorage.getItem(`${routeStorageKey}.${environment}.id`) ??
      (environment === "testnet" ? window.localStorage.getItem(`${routeStorageKey}.id`) : null);
    // Older preferences included the revision; token and direction identities are stable.
    const stableId = id?.replace(/^(testnet|mainnet)-[a-f0-9]{40}:/, "$1:");
    return routesForEnvironment(environment).find(route => route.id === stableId);
  } catch {
    return undefined;
  }
}

export function saveStoredRoute(provider: BridgeProvider, routeId?: string, environment: BridgeEnvironment = "testnet") {
  try {
    window.localStorage.setItem(`${routeStorageKey}.${environment}`, provider);
    if (routeId) window.localStorage.setItem(`${routeStorageKey}.${environment}.id`, routeId);
  } catch {
    // ignore storage write failures
  }
}

// Persist the Send/Receive tab so a refresh keeps the current direction instead
// of snapping back to Receive every time.
const modeStorageKey = "miden.bridge.ui.mode";

export function loadStoredMode(environment: BridgeEnvironment = "testnet"): FlowMode | null {
  try {
    const value = window.localStorage.getItem(`${modeStorageKey}.${environment}`) ?? (environment === "testnet" ? window.localStorage.getItem(modeStorageKey) : null);
    return isFlowMode(value) ? value : null;
  } catch {
    // ignore storage access failures (SSR / privacy mode)
  }
  return null;
}

export function saveStoredMode(mode: FlowMode, environment: BridgeEnvironment = "testnet") {
  try {
    window.localStorage.setItem(`${modeStorageKey}.${environment}`, mode);
  } catch {
    // ignore storage write failures
  }
}

function normalizeActivity(activity: Activity): Activity {
  if (activity.provider === "xreserve" && activity.mode === "send") {
    activity = restoreWithdrawalProgress(activity);
  }
  // Address-only matching could pin a previous exit and permanently mark a new
  // withdrawal complete. Discard those unbound observations before the terminal
  // state merger runs; the monitor recovers this transaction's output commitments.
  if (activity.provider === "agglayer" && activity.mode === "send" &&
      activity.agglayerExitHashes === undefined && activity.status !== "failed") {
    activity = {
      ...activity,
      status: activity.status === "signature" ? "signature" : "source_finality",
      eta: "Verifying withdrawal",
      depositCount: undefined,
      destinationTxHash: undefined,
      claimTxHash: undefined,
      destinationTxAt: undefined,
      readyForClaim: undefined,
    };
  }
  return normalizeActivityState(activity);
}

function normalizeStoredActivity(activity: Activity): Activity | undefined {
  if (!activity || !isBridgeProvider(activity.provider) || !isFlowMode(activity.mode)) return;
  const route = receiptRouteSchema.safeParse(activity.routeSnapshot);
  if (!route.success) return;
  const routeSnapshot = route.data;
  if (activity.provider === "near") {
    const operation = nearOperationSchema.safeParse(activity.near);
    if (!operation.success) return;
    const near = operation.data;
    if (routeSnapshot.source.kind === "nep141" &&
        (near.quote.quoteRequest.originAsset !== `nep141:${routeSnapshot.source.contractId}` ||
          !nearAccountId.safeParse(near.quote.quoteRequest.refundTo).success)) return;
    activity = { ...activity, near };
    if (activity.mode === "receive") {
      const recipient = nearMidenAddress.safeParse(operation.data.quote.quoteRequest.recipient);
      if (!recipient.success) return;
      activity = { ...activity, midenAccount: recipient.data, midenAccountHex: normalizeMidenAccountHex(recipient.data) };
    }
  }
  if (routeSnapshot.provider !== activity.provider || routeSnapshot.mode !== activity.mode ||
      activity.asset !== routeSnapshot.source.symbol || typeof activity.updatedAt !== "number" ||
      [activity.id, activity.amount, activity.summary, activity.eta, activity.txHash].some(value => typeof value !== "string")) return;
  const network = routeEnvironment(routeSnapshot);
  return normalizeActivity({ ...activity, environment: network, routeSnapshot });
}

const fundingReceiptSchema = z.object({
  provider: z.literal("near"),
  mode: z.enum(["send", "receive"]),
  routeId: z.string().min(1).max(200),
  routeSnapshot: z.unknown(),
  near: z.object({ quote: z.unknown() }).optional().catch(undefined),
});

function readFundingIdentity(raw: unknown) {
  const parsed = fundingReceiptSchema.safeParse(raw);
  if (!parsed.success) return;
  const { provider, mode, routeId, routeSnapshot, near } = parsed.data;
  const snapshot = receiptRouteSchema.safeParse(routeSnapshot);
  if (snapshot.success && (snapshot.data.provider !== provider || snapshot.data.id !== routeId || snapshot.data.mode !== mode)) return;
  const quote = nearQuoteSchema.safeParse(near?.quote);
  if (!quote.success) {
    // A validated route can identify a withdrawal even when its quote is unreadable.
    if (snapshot.success && snapshot.data.source.kind !== "nep141") return { nearAccount: null };
    return;
  }
  try {
    const pair = nearRouteAssets(routeId);
    if (pair.mode !== mode || (snapshot.success && !sameAsset(snapshot.data.source, pair.source))) return;
    const binding = nearTrackingInput(routeId, quote.data, pair);
    verifySignedNearQuote(quote.data, binding, false, false);
    return { nearAccount: pair.source.kind === "nep141" ? binding.externalAddress : null };
  } catch { /* Leave a claim with an ambiguous funding identity guarded. */ }
}

type UnreadableClaim = { id?: string; raw: unknown };

function readRows(key: string) {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? "[]");
    if (!Array.isArray(parsed)) return;
    const activities: Activity[] = [];
    const claims: UnreadableClaim[] = [];
    for (const row of parsed) {
      const mayHaveFundedNear = row?.provider === "near" || row?.near ||
        (typeof row?.id === "string" && row.id.startsWith("act-near-"));
      // Only the other providers shipped with the v2 activity store.
      if (key === existingProviderStorageKey && mayHaveFundedNear) continue;
      let activity: Activity | undefined;
      try { activity = normalizeStoredActivity(row); }
      catch { /* Isolate malformed data so other receipts can still be restored. */ }
      if (activity) activities.push(activity);
      else if (mayHaveFundedNear) {
        // Even an unrenderable receipt can record a wallet payment for this quote.
        const id = typeof row.id === "string" && /^act-near-[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(row.id) ? row.id : undefined;
        claims.push({ id, raw: row });
      }
    }
    return { activities, claims };
  } catch { /* An unreadable generation cannot rule out an earlier funding claim. */ }
}

export function saveActivities(activities: Activity[], preserved: unknown[] = []) {
  window.localStorage.setItem(activityStorageKey, JSON.stringify([...activities, ...preserved]));
}

function readHistory() {
  const currentRows = readRows(activityStorageKey);
  const otherProviders = readRows(existingProviderStorageKey);
  const saved = new Map(currentRows?.activities.map(activity => [activity.id, activity]));
  const existing = new Map<string, Activity>();
  // A tab on the deployed portal can still add or update non-NEAR transfers.
  for (const activity of otherProviders?.activities ?? []) {
    const current = saved.get(activity.id);
    if (!current) existing.set(activity.id, activity);
    else if (activity.updatedAt > current.updatedAt && activity.provider === current.provider &&
        activity.mode === current.mode && activity.routeId === current.routeId) {
      saved.set(activity.id, applyActivityPatch(current, activity, activity.updatedAt));
    }
  }
  const claims = currentRows?.claims ?? [];
  return {
    activities: [...saved.values(), ...existing.values()],
    complete: Boolean(currentRows && otherProviders && !claims.length),
    canFund: (id: string, nearAccount?: string) => Boolean(currentRows && claims.every(claim => {
      if (claim.id === id) return false;
      if (nearAccount === undefined) return Boolean(claim.id);
      const funding = readFundingIdentity(claim.raw);
      return funding && funding.nearAccount !== nearAccount;
    })),
    write(changes: Activity[]) {
      if (!currentRows) throw new Error("Cannot update unreadable receipt storage.");
      for (const activity of changes) saved.set(activity.id, activity);
      saveActivities([...saved.values()], claims.map(claim => claim.raw));
    },
  };
}

/** Restore validated receipts from browser storage. */
export function loadStoredActivities(environment?: BridgeEnvironment): Activity[] {
  return readHistory().activities.filter(activity => !environment || activity.environment === environment)
    .sort((a, b) => activityStartedAt(b) - activityStartedAt(a));
}

export const activityPersistence: ActivityPersistence = {
  read: readHistory,
  withWriteLock: commit => globalThis.navigator?.locks
    ? navigator.locks.request(activityStorageKey, commit).catch(() => false)
    : commit(),
};
