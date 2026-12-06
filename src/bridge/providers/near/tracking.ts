import { formatUnits } from "viem";
import type { ActivityMonitor, ActivityObservation } from "../../core/provider";
import type { Activity } from "../../core/models";
import { nearDepositOutcome } from "../../near/rpc";
import { nearPost, notifyNearDeposit } from "./client";
import { nearStatusResponseSchema } from "./schema";
import { nearReceiptAssets, nearTrackingInput, verifySignedNearQuote, validateNearTxHash } from "./quote";
import { observeNearEvmSource } from "./evm-source";
import { awaitsNearDeposit, hasFinalizedNearEvmSource, hasUnconfirmedNearBroadcast, isNearEvmDeposit,
  missingNearSettlement, needsNearEvmSourceOutcome, needsNearSourceOutcome } from "./operation";

export async function observeNearSource(activity: Activity, signal: AbortSignal): Promise<ActivityObservation> {
  const asset = activity.routeSnapshot?.source;
  if (asset?.kind !== "nep141") return observeNearEvmSource(activity, signal);
  const operation = activity.near;
  const hash = activity.sourceTxHash;
  if (!hash || !operation || operation.sourceOutcome?.hash === hash) return { patch: {} };
  try {
    const attempt = operation.originTxHashes?.includes(hash) ? undefined : operation.signedAttempt;
    const status = await nearDepositOutcome(hash, operation.quote.quoteRequest.refundTo, asset.contractId, signal, attempt);
    if (status === "expired") return { patch: { failureLeg: "source", near: { ...operation, submission: "not_sent",
      sourceOutcome: { hash, status } } } };
    if (status === "failed") return { patch: { failureLeg: "source", near: { ...operation, status: "FAILED",
      sourceOutcome: { hash, status } } },
      warning: "The token transfer failed on NEAR. Open the transaction in NearBlocks for details." };
    if (status === "confirmed") return { patch: { near: { ...operation, submission: "confirmed",
      sourceOutcome: { hash, status } } } };
  } catch { signal.throwIfAborted(); }
  return { patch: {} };
}

export const nearMonitor: ActivityMonitor = {
  canPoll: (activity, refresh) => {
    const { near } = activity;
    if (!near || near.submission === "declined" || near.submission === "not_sent") return false;
    if (needsNearSourceOutcome(activity)) return true;
    if (near.status === "SUCCESS") return !near.statusUpdatedAt || Boolean(refresh && missingNearSettlement(activity));
    if (near.status === "FAILED") return needsNearEvmSourceOutcome(activity);
    return near.status !== "REFUNDED";
  },
  observe: async (activity, signal) => {
    if (!activity.near || !activity.routeId) return { patch: {} };
    const operation = activity.near;
    const body = { routeId: activity.routeId, quote: operation.quote };
    try {
      const status = nearStatusResponseSchema.parse(await nearPost("status", body, signal));
      const pair = nearReceiptAssets(body.routeId, body.quote);
      verifySignedNearQuote(status.quoteResponse, nearTrackingInput(body.routeId, body.quote, pair), false, false);
      if (status.quoteResponse.signature !== body.quote.signature) throw new Error("Quote reference mismatch.");
      for (const tx of status.swapDetails.originChainTxHashes) validateNearTxHash(pair.source, tx.hash);
      for (const tx of status.swapDetails.destinationChainTxHashes) validateNearTxHash(pair.destination, tx.hash);
      const waiting = awaitsNearDeposit(status.status);
      // A refund may also appear on the origin chain. Only a single deposit is unambiguous.
      const funded = status.status === "PROCESSING" || status.status === "SUCCESS";
      const singleDeposit = status.status !== "REFUNDED" && status.swapDetails.originChainTxHashes.length === 1;
      // A Miden origin hash in 1Click identifies a note. Only Bread supplies its transaction ID.
      const detected = activity.mode === "receive" && singleDeposit && (!activity.sourceTxHash || funded)
        ? status.swapDetails.originChainTxHashes[0].hash : undefined;
      const sourceActivity = !activity.sourceTxHash && detected ? { ...activity, sourceTxHash: detected } : activity;
      const source = needsNearSourceOutcome(sourceActivity) || needsNearEvmSourceOutcome(sourceActivity, status.status)
        ? await observeNearSource(sourceActivity, signal) : { patch: {} };
      const evmDeposit = isNearEvmDeposit(activity);
      if (source.patch.failureLeg === "source" && !(evmDeposit && status.status === "FAILED")) {
        return { ...source, patch: { sourceTxHash: detected, ...source.patch } };
      }
      // A pending receipt gets one delayed notification retry. Only status establishes delivery.
      const retryAt = operation.notificationRetryAt;
      const sourceHash = source.patch.sourceTxHash ?? activity.sourceTxHash;
      const depositHash = activity.mode === "send" ? activity.midenNoteId : sourceHash;
      const sourceOperation = source.patch.near ?? operation;
      const sourceOutcome = sourceOperation.sourceOutcome;
      const sourceConfirmed = activity.routeSnapshot?.source.kind === "nep141"
        ? sourceOutcome?.status === "confirmed" && sourceOutcome.hash === sourceHash
        : evmDeposit && (source.patch.failureLeg ?? activity.failureLeg) !== "source" &&
          hasFinalizedNearEvmSource({ ...activity, near: sourceOperation, sourceTxHash: sourceHash });
      const sourceReady = activity.routeSnapshot?.source.kind !== "nep141" || operation.submission !== "attempted" ||
        (sourceOutcome?.status === "confirmed" && sourceOutcome.hash === sourceHash);
      // The note ID is saved before the wallet prompt. Wait for the source transaction before notifying.
      const notification = status.status === "PENDING_DEPOSIT" && operation.status === "PENDING_DEPOSIT" && sourceHash && depositHash &&
        sourceReady && operation.notification === "pending" && retryAt !== null && (retryAt ?? 0) <= Date.now()
        ? await notifyNearDeposit({ ...body, txHash: depositHash }, null, signal) : undefined;
      const creditedEvmSource = evmDeposit && funded && singleDeposit
        ? { hash: status.swapDetails.originChainTxHashes[0].hash, statusUpdatedAt: status.updatedAt } : operation.creditedEvmSource;
      const destinationTxHash = status.status === "SUCCESS" ? status.swapDetails.destinationChainTxHashes[0]?.hash : undefined;
      return { warning: source.warning, patch: {
        ...source.patch,
        failureLeg: status.status === "FAILED" && sourceConfirmed ? "destination" : source.patch.failureLeg,
        sourceTxHash: source.patch.sourceTxHash ?? detected,
        destinationTxHash,
        midenTxId: activity.mode === "receive" ? destinationTxHash : undefined,
        receivedAmount: status.status === "SUCCESS" && status.swapDetails.amountOut !== undefined
          ? formatUnits(BigInt(status.swapDetails.amountOut), pair.destination.decimals) : undefined,
        near: { ...sourceOperation, ...notification, status: status.status, statusUpdatedAt: status.updatedAt, creditedEvmSource,
          originTxHashes: status.swapDetails.originChainTxHashes.map(tx => tx.hash),
          destinationTxHashes: status.swapDetails.destinationChainTxHashes.map(tx => tx.hash),
          submission: !waiting && status.status !== "FAILED" ? "confirmed" : sourceOperation.submission,
          refundedAmount: status.swapDetails.refundedAmount
            ? formatUnits(BigInt(status.swapDetails.refundedAmount), pair.source.decimals) : undefined,
          refundReason: status.swapDetails.refundReason },
      } };
    } catch (error) {
      signal.throwIfAborted();
      // Independent chain evidence remains available when 1Click cannot return a valid status.
      const source = needsNearSourceOutcome(activity) || needsNearEvmSourceOutcome(activity)
        ? await observeNearSource(activity, signal) : { patch: {} };
      if (source.patch.failureLeg === "source") return source;
      const statusError = error instanceof Error ? error.message : "NEAR status is unavailable.";
      if (hasUnconfirmedNearBroadcast(activity)) return { patch: source.patch, warning: statusError };
      if (operation.status === "FAILED" && isNearEvmDeposit(activity)) return { patch: source.patch, warning: source.warning ?? statusError };
      return { patch: source.patch,
        warning: operation.status === "SUCCESS" ? "Delivery was confirmed. The settled amount could not be refreshed."
          : `${statusError} Transfer remains pending. Retry here; do not send another deposit.` };
    }
  },
};
