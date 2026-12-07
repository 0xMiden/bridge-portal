import { bitcoinTxHashSchema } from "../../bridge/bitcoin/address";
import { solanaSignatureSchema } from "../../bridge/solana/address";
import { nearExplorer, nearTransactionHash } from "../../bridge/near/chain";
import { transactionHashSchema } from "../../bridge/evm/evm-schema";
import { midenNetworks } from "../../config/environment";
import { evmNetworks } from "../../config/evm-networks";
import type { BridgeAsset, BridgeNetwork } from "../../bridge/core/assets";
import { activityRoute, type BridgeRoute } from "../../bridge/core/routes";
import { SEPOLIA_NETWORK } from "../../config/sepolia";
import { arcTestnet } from "../../config/arc";
import { type ActivityStatus } from "../../bridge/core/activity-status";
import type { BridgeActivity, BridgeQuote, FlowMode } from "../../bridge/core/models";
import {
  createActivity as createBridgeActivity,
  deriveTransferAction,
  type TransferAction,
  type TransferInputs,
} from "../../bridge/core/rules";

import { activityState } from "../../bridge/activity";
import { bridgeProviders, directionFor } from "../../bridge/providers/registry";
import type { FeePolicy } from "../../bridge/core/provider";
import type { Activity } from "../../bridge/core/models";
export type { Activity } from "../../bridge/core/models";

export type Quote = BridgeQuote & {
  fees: FeePolicy;
  eta: string;
  networkFee: string;
  bridgeFee: string;
  warning: string;
};

export const modes: Record<
  FlowMode,
  {
    label: string;
    from: string;
    to: string;
  }
> = {
  receive: {
    label: "Receive",
    from: "Sepolia",
    to: "Miden",
  },
  send: {
    label: "Send",
    from: "Miden",
    to: "Sepolia",
  },
};

export const bitcoinExplorer = { name: "mempool.space", url: "https://mempool.space" };
export const solanaExplorer = { name: "Solana Explorer", url: "https://explorer.solana.com" };

export const explorerUrls = {
  sepolia: SEPOLIA_NETWORK.explorerUrl,
  arc: arcTestnet.blockExplorers.default.url,
  miden: "https://testnet.midenscan.com",
};

export const networkLabels: Record<BridgeNetwork, string> = {
  near: "NEAR",
  bitcoin: "Bitcoin",
  solana: "Solana",
  polygon: "Polygon",
  robinhood: "Robinhood",
  ethereum: "Ethereum", arc: "Arc", base: "Base", arbitrum: "Arbitrum", "miden-mainnet": "Miden",
  sepolia: "Sepolia",
  "arc-testnet": "Arc Testnet",
  "base-sepolia": "Base Sepolia",
  "arbitrum-sepolia": "Arbitrum Sepolia",
  "miden-testnet": "Miden",
};

export const tokenNames: Record<string, string> = { USDC: "USD Coin", USDCx: "USDC-backed token", ETH: "Ether" };

export function sourceAssetLabel(asset: BridgeAsset): string {
  return asset.kind === "miden" && asset.symbol === "ETH" ? "Miden ETH" : asset.symbol;
}

export function sourceAccountLabel(asset?: BridgeAsset): string {
  return asset?.network === "bitcoin" ? "Refund to" : "From";
}

export function quoteFor(route: BridgeRoute, amount: string): Quote {
  return quoteFromPolicy(directionFor(route).fees(route), amount, route.destination.symbol);
}

export function destinationAssetSymbol(activity: Activity): string {
  return activityRoute(activity)?.destination.symbol ?? activity.asset;
}

export function quoteForActivity(activity: Activity): Quote {
  const route = activityRoute(activity);
  const quote = quoteFromPolicy(directionFor(activity).fees(route), activity.amount, route?.destination.symbol ?? activity.asset);
  const details = directionFor(activity).activityDetails(activity);
  return { ...quote, expectedReceived: details.received ?? quote.expectedReceived, networkFee: details.networkFee ?? quote.networkFee };
}

export function providerFee(fees: FeePolicy, amount: string, sourceSymbol: string, destinationSymbol: string) {
  const symbol = fees.charging === "deducted" ? destinationSymbol : sourceSymbol;
  return { label: fees.label, value: `${amount} ${symbol}${fees.estimated ? " (estimated)" : ""}` };
}

function quoteFromPolicy(fees: FeePolicy, amount: string, asset: string): Quote {
  const value = /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(amount.trim()) ? amount.trim() : "0";
  return {
    ...fees, fees, asset,
    expectedReceived: fees.output === "exact" ? value : "—",
    minReceived: fees.output === "exact" ? value : "Not quoted",
  };
}

export interface CtaState {
  action: TransferAction;
  label: string;
  disabled: boolean;
  opensReview: boolean;
}

export interface CtaInputs extends TransferInputs {
  mode: FlowMode;
  sourceTokenSymbol: string;
  submitPhase: string;
  externalNetworkLabel: string;
}

/** Add button copy and interaction state to the core transfer decision. */
export function deriveCtaState(input: CtaInputs): CtaState {
  const action = deriveTransferAction(input);
  const labels: Record<TransferAction, string> = {
    submitting: input.submitPhase || "Preparing…",
    "enter-amount": "Enter amount",
    "connect-source": input.mode === "receive" ? `Connect ${input.externalNetworkLabel} wallet` : "Connect Bread wallet",
    "connect-destination": input.mode === "receive" ? "Connect Bread wallet" : `Connect ${input.externalNetworkLabel} wallet`,
    insufficient: `Not enough ${input.sourceTokenSymbol}`,
    "quote-loading": "Fetching quote…",
    review: input.mode === "receive" ? "Review receive" : "Review send",
  };
  return {
    action,
    label: labels[action],
    disabled: action !== "connect-source" && action !== "connect-destination" && action !== "review",
    opensReview: action === "review",
  };
}

export function statusLabel(status: ActivityStatus, activity?: Activity) {
  if (status === "failed" && activity?.near?.submission === "declined") return "Cancelled";
  if (status === "failed" && activity?.near?.submission === "not_sent") return "Not sent";
  if (activity) {
    const direction = directionFor(activity);
    if (direction.usePhaseHeadline || direction.tracking === "manual") return activityState(activity).headline;
  }
  const labels: Record<ActivityStatus, string> = {
    signature: "Needs signature",
    source_finality: "Confirming",
    message_observed: "Message observed",
    claim_available: "Claim funds",
    claim_submitted: "Claim submitted",
    failed: "Needs recovery",
    refunded: "Refunded",
    complete: "Complete",
  };
  return labels[status];
}

export function statusTone(status: ActivityStatus, activity?: Activity) {
  if (activity && directionFor(activity).tracking === "manual" && status !== "complete" && status !== "failed") return "";
  if (status === "complete") return "success";
  if (status === "refunded") return "warning";
  if (status === "failed") return "danger";
  if (status === "claim_available") return "warning";
  return "active";
}

export function createActivity(
  route: BridgeRoute,
  amount: string,
  overrides: Partial<Activity> = {},
): Activity {
  const { mode } = route;
  const activity = createBridgeActivity(route, amount);
  const destination = networkLabels[route.destination.network];
  return {
    ...activity,
    summary: mode === "receive"
      ? `Receive ${activity.amount} ${route.destination.symbol} on ${destination}`
      : `Send ${activity.amount} ${activity.asset} to ${destination}`,
    eta: directionFor(route).fees(route).eta,
    txHash: "0xpending",
    ...overrides,
  };
}

// Only a full, real hash makes a valid `/tx/` deep link. The `txHash` field is
// stored abbreviated (shortAddress) for display and "0xpending" before a tx
// exists — both produce broken explorer URLs, so they must never feed a link.
function fullHash(hash?: string): string | undefined {
  return transactionHashSchema.safeParse(hash).data;
}

export interface ExplorerLink {
  label: string;
  /** Deep link to the actual tx — only set once the tx exists. */
  href?: string;
  /** False until the transaction is created; the UI renders a disabled link. */
  available: boolean;
}

function externalExplorer(asset: BridgeAsset | undefined, hash: string | undefined): ExplorerLink {
  const network = asset && asset.kind !== "miden" ? asset.network : "sepolia";
  if (network === "near") {
    const tx = nearTransactionHash.safeParse(hash).data;
    return { label: `View on ${nearExplorer.name}`, href: tx ? `${nearExplorer.url}/txns/${tx}` : undefined, available: Boolean(tx) };
  }
  const explorer = network === "bitcoin" ? bitcoinExplorer : network === "solana" ? solanaExplorer : evmNetworks[network].blockExplorers.default;
  const tx = network === "bitcoin" ? bitcoinTxHashSchema.safeParse(hash).data
    : network === "solana" ? solanaSignatureSchema.safeParse(hash).data : fullHash(hash);
  return { label: `View on ${explorer.name}`, href: tx ? `${explorer.url}/tx/${tx}` : undefined, available: Boolean(tx) };
}

export function sourceExplorer(activity: BridgeActivity): ExplorerLink {
  if (activity.mode === "receive") {
    return externalExplorer(activityRoute(activity)?.source, directionFor(activity).activityDetails(activity).sourceHash);
  }
  // Send source = the Miden note tx (Epoch's P2IDE collateral note / Agglayer's
  // B2AGG note). Deep-link it like the Sepolia side does.
  const midenTx = fullHash(directionFor(activity).activityDetails(activity).sourceHash);
  return {
    label: "View on Midenscan",
    href: midenTx ? `${midenNetworks[activity.environment ?? "testnet"].explorer}/tx/${midenTx}` : undefined,
    available: !!midenTx,
  };
}

export function destinationExplorer(activity: BridgeActivity): ExplorerLink {
  if (activity.mode === "receive") {
    // Midenscan's /tx/ page errors on a cold load (it only renders after a
    // manual refresh — its own message says so), so a deep link to the Miden
    // note-creation tx reads as broken. Link to the recipient account page
    // instead: it loads reliably first-try, and its Transactions / Notes tabs
    // surface the delivered note. Available once the bridge has delivered (the
    // note exists on Miden — status complete / claim tx captured).
    const account = activity.midenAccountHex;
    const delivered =
      activity.status === "complete" || !!fullHash(activity.midenTxId);
    return {
      label: "View on Midenscan",
      href: account ? `${midenNetworks[activity.environment ?? "testnet"].explorer}/account/${account}` : undefined,
      available: delivered && !!account,
    };
  }
  return externalExplorer(activityRoute(activity)?.destination, directionFor(activity).activityDetails(activity).destinationHash);
}

/**
 * A support-safe snapshot of one activity for a "copy diagnostics" control:
 * local id, route, direction, status, timestamps, the addresses and known tx
 * hashes involved, and the last monitor error. Deliberately excludes anything
 * secret — the Activity model never holds private keys or wallet secrets, only
 * public addresses and on-chain hashes — so the whole object is safe to paste
 * into a support thread.
 */
export function buildDiagnostics(
  activity: Activity,
  extra: { monitorError?: string; lastCheckedAt?: number } = {},
): Record<string, unknown> {
  const prune = <T extends Record<string, unknown>>(obj: T) =>
    Object.fromEntries(
      Object.entries(obj).filter(([, value]) => value !== undefined && value !== ""),
    );
  return {
    tool: "miden-bridge-portal",
    activityId: activity.id,
    environment: activity.environment ?? "testnet",
    recovery: activityRoute(activity)?.recovery,
    route: bridgeProviders[activity.provider].label,
    provider: activity.provider,
    direction: activity.mode,
    status: activity.status,
    statusLabel: statusLabel(activity.status),
    eta: activity.eta,
    amount: `${activity.amount} ${activity.asset}`,
    timestamps: prune({
      updatedAt: activity.updatedAt
        ? new Date(activity.updatedAt).toISOString()
        : undefined,
      lastCheckedAt: extra.lastCheckedAt
        ? new Date(extra.lastCheckedAt).toISOString()
        : undefined,
      capturedAt: new Date().toISOString(),
    }),
    addresses: prune({
      destination: activity.destination,
      bridgeDestinationAddress: activity.bridgeDestinationAddress,
      midenAccountHex: activity.midenAccountHex,
      epochSponsor: activity.epochSponsor,
      evmAddress: activity.evmAddress,
      refundTo: activity.near?.quote.quoteRequest.refundTo,
      midenAccount: activity.midenAccount,
    }),
    transactions: prune({
      sourceTxHash: activity.sourceTxHash,
      midenWalletRequestId: activity.midenWalletRequestId,
      midenNoteId: activity.midenNoteId,
      destinationTxHash: activity.destinationTxHash,
      midenTxId: activity.midenTxId,
      claimTxHash: activity.claimTxHash,
      depositCount: activity.depositCount,
      epochIntentNonce: activity.epochIntentNonce,
      epochDepositId: activity.epochDepositId,
      epochClaimHash: activity.epochClaimHash,
      epochDepositConfirmed: activity.epochDepositConfirmed,
      epochError: activity.epochError,
      epochRecoveryRequired: activity.epochRecoveryRequired,
      epochMidenBlock: activity.epochMidenBlock,
      sourceOriginalTxHash: activity.sourceOriginalTxHash,
      sourceTransaction: activity.sourceTransaction,
      xreserveStatus: activity.xreserveStatus,
      xreserveBurnStatus: activity.xreserveBurnStatus,
      xreserveWithdrawal: activity.xreserveWithdrawal,
      xreserveWalletRequestId: activity.xreserveWalletRequestId,
      xreserveNoteId: activity.xreserveNoteId,
      xreserveArcTxHash: activity.xreserveArcTxHash,
      xreserveFee: activity.xreserveFee,
      xreserveForwarding: activity.xreserveForwarding,
      xreserveMidenBlock: activity.xreserveMidenBlock,
      near: activity.near,
    }),
    lastMonitorError: extra.monitorError || undefined,
  };
}
