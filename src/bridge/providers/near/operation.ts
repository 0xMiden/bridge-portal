import type { NearOperation, NearStatus } from "./schema";
import type { Activity, BridgeActivity } from "../../core/models";
import { isEvmAsset } from "../../core/assets";
import { shortAddress } from "../../../wallets/identity";
import { formatUnits } from "viem";

const submissionOrder = { prepared: 0, awaiting_deposit: 1, attempted: 1, not_sent: 2, declined: 2, accepted: 3, confirmed: 4 };
const statusOrder = { PENDING_DEPOSIT: 0, KNOWN_DEPOSIT_TX: 1, INCOMPLETE_DEPOSIT: 2, PROCESSING: 3, SUCCESS: 4, REFUNDED: 4, FAILED: 4 };

export function awaitsNearDeposit(status: NearStatus) {
  return status === "PENDING_DEPOSIT" || status === "KNOWN_DEPOSIT_TX";
}

export function needsNearSourceOutcome({ mode, near, routeSnapshot, sourceTxHash }: BridgeActivity) {
  return mode === "receive" && routeSnapshot?.source.kind === "nep141" && Boolean(sourceTxHash) &&
    near?.submission !== "not_sent" && near?.submission !== "declined" &&
    near?.sourceOutcome?.hash !== sourceTxHash;
}

/** A finalized NEAR deposit identifies which leg failed even if 1Click was unavailable. */
export function nearSourceFailureLeg({ near, sourceTxHash, routeSnapshot }:
  Pick<BridgeActivity, "near" | "sourceTxHash" | "routeSnapshot">) {
  if (routeSnapshot?.source.kind !== "nep141" || near?.status !== "FAILED" ||
      !sourceTxHash || near.sourceOutcome?.hash !== sourceTxHash) return;
  if (near.sourceOutcome.status === "confirmed") return "destination";
  if (near.sourceOutcome.status === "failed") return "source";
}

export function isNearEvmDeposit({ mode, routeSnapshot }: BridgeActivity) {
  return mode === "receive" && isEvmAsset(routeSnapshot?.source);
}

function sameEvmHash(left?: string, right?: string) {
  return typeof left === "string" && typeof right === "string" && left.toLowerCase() === right.toLowerCase();
}

/** Equal hashes share a nonce. So do the original wallet hash and its verified fee bumps. */
export function sharesNearEvmNonce(left: string | undefined, right: string | undefined, verified: (string | undefined)[]) {
  return sameEvmHash(left, right) || [left, right].every(hash => verified.some(linked => sameEvmHash(linked, hash)));
}

export function hasFinalizedNearEvmSource({ near, sourceTxHash }: BridgeActivity) {
  return sameEvmHash(near?.finalizedEvmTxHash, sourceTxHash);
}

export function needsNearEvmSourceOutcome(activity: BridgeActivity, status = activity.near?.status) {
  const { near, sourceTxHash } = activity;
  return Boolean(isNearEvmDeposit(activity) && typeof sourceTxHash === "string" && sourceTxHash && near &&
    near.submission !== "not_sent" && near.submission !== "declined" &&
    near.status !== "SUCCESS" && near.status !== "REFUNDED" && !hasFinalizedNearEvmSource(activity) &&
    (near.status === "FAILED" || status === "FAILED" || (status && awaitsNearDeposit(status) && awaitsNearDeposit(near.status))));
}

export function hasUnconfirmedNearBroadcast(activity: BridgeActivity) {
  const { near } = activity;
  // A saved hash can still be unknown on NEAR when 1Click reports a terminal failure.
  return Boolean(near && needsNearSourceOutcome(activity) &&
    (near.submission === "attempted" || near.status === "FAILED"));
}

export function missingNearSettlement(activity: BridgeActivity) {
  return activity.near?.status === "SUCCESS" && (activity.receivedAmount === undefined || !activity.destinationTxHash);
}

export function nearExpectedAmount(operation: NearOperation, decimals: number) {
  return formatUnits(BigInt(operation.quote.quote.amountOut), decimals);
}

function latestEvmCredit({ creditedEvmSource: current }: NearOperation, { creditedEvmSource: incoming }: NearOperation) {
  if (!current || !incoming) return current ?? incoming;
  const timeDifference = Date.parse(incoming.statusUpdatedAt) - Date.parse(current.statusUpdatedAt);
  return timeDifference > 0 || (timeDifference === 0 && incoming.hash.toLowerCase() < current.hash.toLowerCase())
    ? incoming : current;
}

function nearStatusTime({ statusUpdatedAt }: NearOperation) {
  return statusUpdatedAt ? Date.parse(statusUpdatedAt) : -Infinity;
}

function mergeNearEvmSource(activity: Activity, patch: Partial<Activity>, current: NearOperation, incoming: NearOperation, stale: boolean) {
  const currentHash = activity.sourceTxHash;
  const original = activity.sourceOriginalTxHash;
  const delivered = current.status === "SUCCESS" || current.status === "REFUNDED";
  const incomingDelivered = incoming.status === "SUCCESS" || incoming.status === "REFUNDED";
  const incomingFailed = incoming.finalizedEvmSourceFailed ?? patch.failureLeg === "source";
  // A delivered observation can still carry the failed finality of the receipt it polled.
  const incomingFinalHash = incomingDelivered && incomingFailed ? undefined : incoming.finalizedEvmTxHash;
  const incomingParent = incoming.finalizedEvmParentTxHash ?? patch.sourceTransaction?.hash;
  const incomingHash = patch.sourceTxHash ?? incomingFinalHash;
  const creditedEvmSource = latestEvmCredit(current, incoming);
  const currentFinal = hasFinalizedNearEvmSource(activity);
  const incomingFinal = sameEvmHash(incomingHash, incoming.finalizedEvmTxHash);
  const sourceFailed = incomingFinal && (incoming.finalizedEvmSourceFailed ?? patch.failureLeg === "source");
  const currentFailed = current.finalizedEvmSourceFailed ?? activity.failureLeg === "source";
  const creditHash = creditedEvmSource?.hash;
  const walletOriginal = original ?? patch.sourceOriginalTxHash;
  const links = [incoming.verifiedEvmReplacementTxHash, current.verifiedEvmReplacementTxHash];
  const sharesNonce = (left?: string, right?: string) => sharesNearEvmNonce(left, right, [walletOriginal, ...links]);
  // If 1Click credited the replacement itself, only that transaction's direct receipt can prove it failed.
  const ownsCredit = (hash?: string, parent?: string) => !creditHash || (sameEvmHash(hash, creditHash)
    ? !parent || sameEvmHash(parent, creditHash) : sharesNonce(hash, creditHash) || sharesNonce(parent, creditHash));
  const currentOwned = ownsCredit(current.finalizedEvmTxHash, current.finalizedEvmParentTxHash);
  const incomingOwned = ownsCredit(incomingFinalHash, incomingParent);
  const displacedFailure = currentFinal && currentFailed && (!currentOwned || delivered || incomingDelivered);
  const activeCurrentFinal = currentFinal && !displacedFailure;
  const replacement = sameEvmHash(patch.sourceOriginalTxHash, original ?? currentHash);
  const followsCurrent = sameEvmHash(patch.sourceOriginalTxHash, currentHash) || sameEvmHash(patch.sourceTransaction?.hash, currentHash);
  const linkedReplacement = sharesNonce(incomingHash, currentHash) || sharesNonce(incomingParent, currentHash);
  const detected = !stale && !original && !patch.sourceOriginalTxHash && !incomingFinal &&
    (incoming.status === "PROCESSING" || incoming.status === "SUCCESS");
  const repriced = current.status !== "FAILED" && incoming.status !== "FAILED" && replacement && followsCurrent;
  // Bind replacements to the saved payment, even if their provider status is older.
  const acceptsHash = !(delivered && sourceFailed) && (!currentHash || !incomingHash || sameEvmHash(currentHash, incomingHash) ||
    (!activeCurrentFinal && (incomingFinal ? replacement || sameEvmHash(incomingHash, original) || linkedReplacement || Boolean(creditedEvmSource)
      : creditedEvmSource ? sameEvmHash(incomingHash, creditedEvmSource.hash) : repriced || detected)));
  const acceptsFinal = incomingFinal && acceptsHash && !activeCurrentFinal && (!sourceFailed || incomingOwned);
  // A credited deposit outranks provisional hashes. Only finality linked to that deposit can outrank it.
  const credited = activeCurrentFinal || acceptsFinal ? undefined : creditHash;
  const sourceTxHash = credited ?? (acceptsHash ? incomingHash ?? currentHash : currentHash);
  const changedHash = Boolean(sourceTxHash && !sameEvmHash(sourceTxHash, currentHash));
  const walletHash = !acceptsHash && incoming.submission === "accepted" && incoming.status === "PENDING_DEPOSIT" &&
    !incoming.statusUpdatedAt && !patch.sourceOriginalTxHash ? incomingHash : undefined;
  const finalizedEvmTxHash = activeCurrentFinal ? current.finalizedEvmTxHash : acceptsFinal ? incoming.finalizedEvmTxHash : undefined;
  const finalizedEvmSourceFailed = activeCurrentFinal ? currentFailed : acceptsFinal ? sourceFailed : undefined;
  const finalizedEvmParentTxHash = activeCurrentFinal ? current.finalizedEvmParentTxHash
    : acceptsFinal ? incomingParent : undefined;
  // Finality can be saved before its credit. Keep the link while any of these hashes uses the wallet nonce.
  const nonceHashes = [sourceTxHash, creditHash, finalizedEvmParentTxHash];
  const verifiedEvmReplacementTxHash = nonceHashes.map(hash => links.find(link => sameEvmHash(link, hash))).find(Boolean) ??
    (nonceHashes.some(hash => sameEvmHash(hash, walletOriginal)) ? links.find(Boolean) : undefined);
  // Without one credited deposit, newer processing may be funded by a payment other than the failed one.
  const reopens = !delivered && (incomingDelivered || (currentFinal && currentFailed && (displacedFailure || !creditHash) &&
    incoming.status === "PROCESSING" && nearStatusTime(incoming) > nearStatusTime(current)));
  return {
    sourceTxHash,
    sourceTxAt: changedHash && sameEvmHash(sourceTxHash, incomingHash) ? patch.sourceTxAt ?? activity.sourceTxAt : activity.sourceTxAt,
    txHash: changedHash && sourceTxHash ? shortAddress(sourceTxHash) : activity.txHash,
    sourceOriginalTxHash: original ?? (acceptsHash ? patch.sourceOriginalTxHash : undefined) ??
      walletHash ?? (changedHash ? currentHash : undefined),
    finalizedEvmTxHash,
    finalizedEvmSourceFailed,
    finalizedEvmParentTxHash,
    verifiedEvmReplacementTxHash,
    creditedEvmSource,
    reopens,
    rejectedFailure: sourceFailed && !acceptsFinal && !creditedEvmSource && !(currentFinal && acceptsHash && currentFailed),
    failed: activeCurrentFinal ? currentFailed : acceptsFinal && sourceFailed,
  };
}

/** Wallet callbacks and polls can finish out of order; neither may erase accepted evidence. */
export function mergeNearActivityPatch(activity: Activity, patch: Partial<Activity>): Partial<Activity> {
  const current = activity.near;
  const incoming = patch.near;
  if (!current || !incoming) return patch;
  const order = statusOrder[current.status];
  const olderEvmStatus = isNearEvmDeposit(activity) && nearStatusTime(incoming) < nearStatusTime(current);
  const staleStatus = olderEvmStatus || order > statusOrder[incoming.status] || (order === 4 && current.status !== incoming.status) ||
    (current.status === incoming.status && current.statusUpdatedAt &&
      (!incoming.statusUpdatedAt || Date.parse(incoming.statusUpdatedAt) < Date.parse(current.statusUpdatedAt)));
  const evm = isNearEvmDeposit(activity) ? mergeNearEvmSource(activity, patch, current, incoming, Boolean(staleStatus)) : undefined;
  // A finalized failure of the credited payment is terminal, but the later provider status still dates the receipt.
  const failedCredit = evm?.failed && evm.creditedEvmSource;
  const failsDeposit = evm?.failed && incoming.status === "FAILED" && awaitsNearDeposit(current.status);
  const stale = failedCredit ? nearStatusTime(incoming) < nearStatusTime(current)
    : (staleStatus && !evm?.reopens && !failsDeposit) || evm?.rejectedFailure;
  const observation = stale ? current : incoming;
  const sourceHash = stale && activity.sourceTxHash ? activity.sourceTxHash : patch.sourceTxHash ?? activity.sourceTxHash;
  const pastOutcome = current.sourceOutcome?.hash === sourceHash ? current.sourceOutcome : undefined;
  const nextOutcome = incoming.sourceOutcome?.hash === sourceHash ? incoming.sourceOutcome : undefined;
  const sourceOutcome = nextOutcome?.status === "expired" ? pastOutcome ?? nextOutcome : nextOutcome ?? pastOutcome;
  let submission = submissionOrder[current.submission] > submissionOrder[incoming.submission] ? current.submission : incoming.submission;
  if (evm?.finalizedEvmTxHash) {
    if (!evm.failed) submission = "confirmed";
    else if (submission === "confirmed") submission = "accepted";
  }
  const near: NearOperation = { ...current, ...observation, quote: current.quote,
    status: failedCredit ? "FAILED" : observation.status,
    signedAttempt: incoming.signedAttempt?.hash === sourceHash ? incoming.signedAttempt
      : current.signedAttempt?.hash === sourceHash ? current.signedAttempt : undefined,
    sourceOutcome,
    submission: sourceOutcome?.status === "expired" ? "not_sent" : submission,
    fundingIssue: incoming.fundingIssue ?? current.fundingIssue,
    notification: current.notification === "sent" ? "sent" : incoming.notification,
    notificationRetryAt: current.notificationRetryAt === null || incoming.notificationRetryAt === null
      ? null : current.notificationRetryAt ?? incoming.notificationRetryAt,
    finalizedEvmTxHash: evm ? evm.finalizedEvmTxHash : observation.finalizedEvmTxHash ?? current.finalizedEvmTxHash,
    finalizedEvmSourceFailed: evm?.finalizedEvmSourceFailed,
    finalizedEvmParentTxHash: evm?.finalizedEvmParentTxHash,
    verifiedEvmReplacementTxHash: evm?.verifiedEvmReplacementTxHash,
    creditedEvmSource: evm?.creditedEvmSource,
    originTxHashes: observation.originTxHashes?.length ? observation.originTxHashes : current.originTxHashes,
    destinationTxHashes: observation.destinationTxHashes?.length ? observation.destinationTxHashes : current.destinationTxHashes,
    refundedAmount: observation.refundedAmount ?? current.refundedAmount,
    refundReason: observation.refundReason ?? current.refundReason,
  };
  const evmSource = evm && {
    sourceTxHash: evm.sourceTxHash, sourceOriginalTxHash: evm.sourceOriginalTxHash, sourceTxAt: evm.sourceTxAt, txHash: evm.txHash,
    failureLeg: near.status === "FAILED" && (evm.finalizedEvmTxHash || evm.creditedEvmSource)
      ? evm.failed ? "source" : "destination" : evm.reopens ? undefined : activity.failureLeg,
  } as const;
  const nearLeg = nearSourceFailureLeg({ ...activity, near, sourceTxHash: sourceHash });
  const sourceNetwork = activity.routeSnapshot?.source.network;
  const replacement = patch.sourceTxHash && activity.sourceTxHash && (sourceNetwork === "solana" || sourceNetwork === "near"
    ? patch.sourceTxHash !== activity.sourceTxHash : patch.sourceTxHash.toLowerCase() !== activity.sourceTxHash.toLowerCase());
  if (stale) {
    // A late wallet callback may identify the original of an already settled replacement.
    return { ...patch, near,
      sourceTxHash: activity.sourceTxHash ?? patch.sourceTxHash,
      txHash: activity.sourceTxHash ? activity.txHash : patch.txHash,
      sourceOriginalTxHash: activity.sourceOriginalTxHash ?? patch.sourceOriginalTxHash ?? (replacement && incoming.submission === "accepted" ? patch.sourceTxHash : undefined),
      destinationTxHash: activity.destinationTxHash ?? patch.destinationTxHash,
      midenTxId: activity.midenTxId ?? patch.midenTxId,
      receivedAmount: activity.receivedAmount ?? (near.status === "SUCCESS" ? patch.receivedAmount : undefined),
      ...evmSource, ...(nearLeg ? { failureLeg: nearLeg } : {}),
    };
  }
  return { ...patch, near, sourceOriginalTxHash: activity.sourceOriginalTxHash ?? patch.sourceOriginalTxHash ?? (replacement ? activity.sourceTxHash : undefined),
    ...evmSource, ...(nearLeg ? { failureLeg: nearLeg } : {}) };
}
