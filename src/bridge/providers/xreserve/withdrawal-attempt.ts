import { z } from "zod";
import { isBridgeEnvironment, type BridgeEnvironment } from "../../../config/environment";
import type { Activity, BridgeActivity } from "../../core/models";
import { transactionHashSchema } from "../../evm/evm-schema";

const withdrawalId = z.uuid().toLowerCase();
const revision = z.int().nonnegative();
const status = z.enum(["created", "verified", "confirmed", "finalized", "expired", "failed"]);

export const withdrawalLookupSchema = z.object({ withdrawal_id: withdrawalId.nullable(), revision });
export const circleWithdrawalSchema = z.object({
  withdrawalId: withdrawalId.optional(),
  status,
  transactionHash: transactionHashSchema.optional().catch(undefined),
});
const withdrawalAttemptSchema = z.object({
  id: withdrawalId.nullable(), revision,
  status: status.optional(),
  transactionHash: transactionHashSchema.optional(),
}).refine(attempt => attempt.id !== null || (!attempt.status && !attempt.transactionHash));
export type WithdrawalAttempt = z.infer<typeof withdrawalAttemptSchema>;

export function isBurnNoteId(value: unknown): value is string {
  return typeof value === "string" && /^0x[\da-f]{64}$/i.test(value);
}

export function hasWithdrawalLocator(activity: BridgeActivity): activity is BridgeActivity & {
  environment: BridgeEnvironment; xreserveNoteId: string;
} {
  return isBridgeEnvironment(activity.environment) && isBurnNoteId(activity.xreserveNoteId);
}

export function isStaleWithdrawalLookup(saved: WithdrawalAttempt | undefined, incoming: WithdrawalAttempt) {
  if (!saved) return false;
  return incoming.revision < saved.revision || (incoming.revision === saved.revision && incoming.id !== saved.id);
}

const stage = { created: 1, verified: 2, confirmed: 3, finalized: 3, expired: 3, failed: 3 };

export function mergeWithdrawalAttempt(saved: WithdrawalAttempt | undefined, incoming: WithdrawalAttempt): WithdrawalAttempt {
  if (!saved) return incoming;
  if (isStaleWithdrawalLookup(saved, incoming)) return saved;
  if (incoming.id !== saved.id) return incoming;
  const previous = saved.status ? stage[saved.status] : 0;
  const observed = incoming.status ? stage[incoming.status] : 0;
  const finalizesConfirmation = saved.status === "confirmed" && incoming.status === "finalized";
  const canMerge = observed > previous || incoming.status === saved.status || finalizesConfirmation;
  const next = canMerge ? { ...saved, ...incoming } : saved;
  if (saved.revision === incoming.revision && saved.status === next.status && saved.transactionHash === next.transactionHash) return saved;
  return { ...next, revision: incoming.revision };
}

function withdrawalFields(activity: BridgeActivity, attempt?: WithdrawalAttempt): Partial<BridgeActivity> {
  const hash = attempt?.transactionHash;
  const sameTransaction = hash && hash === activity.destinationTxHash && attempt.id === activity.xreserveWithdrawal?.id;
  return { xreserveWithdrawal: attempt, destinationTxHash: hash, destinationTxAt: sameTransaction ? activity.destinationTxAt : undefined };
}

export function restoreWithdrawalProgress(activity: Activity): Activity {
  if (activity.xreserveWithdrawal === undefined) return activity;
  // A damaged saved attempt can be recovered from the original burn note.
  const attempt = hasWithdrawalLocator(activity) ? withdrawalAttemptSchema.safeParse(activity.xreserveWithdrawal).data : undefined;
  return { ...activity, status: "source_finality", ...withdrawalFields(activity, attempt) };
}

/** Reconcile again at write time: another tab may already have seen a replacement. */
export function reconcileWithdrawalProgress(activity: BridgeActivity, patch: Partial<BridgeActivity>): Partial<BridgeActivity> | undefined {
  if (!patch.xreserveWithdrawal || activity.status === "failed") return;
  if (activity.status === "complete" && !activity.xreserveWithdrawal) return;
  const attempt = mergeWithdrawalAttempt(activity.xreserveWithdrawal, patch.xreserveWithdrawal);
  const fields = withdrawalFields(activity, attempt);
  if (attempt.transactionHash && attempt.id === patch.xreserveWithdrawal.id && attempt.transactionHash === patch.destinationTxHash) {
    // Replaying an unsaved observation retains the time its transaction was first seen.
    fields.destinationTxAt ??= patch.destinationTxAt;
  }
  return fields;
}
