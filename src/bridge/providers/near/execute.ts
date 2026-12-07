import { quoteHash, type QuoteResponse } from "@defuse-protocol/one-click-sdk-typescript";
import { formatUnits } from "viem";
import { isEvmAsset } from "../../core/assets";
import type { SubmissionContext } from "../../core/submission";
import { assertRecipientAccount } from "../../../wallets/bridge-wallet";
import { isUserRejection } from "../../../wallets/errors";
import { prepareBitcoinDeposit } from "./bitcoin-deposit";
import { normalizeMidenAccountHex } from "../../miden-address";
import { getMidenBlockInfo } from "../../miden-rpc";
import type { NearSignedAttempt } from "../../near/chain";
import { NearBroadcastRejected } from "../../near/rpc";
import { nearInput, nearPair, nearQuoteExpiry, nearQuoteTimeRemaining, validateNearDeposit, validateNearTxHash, verifyNearQuote } from "./quote";
import { nearPost, notifyNearDeposit } from "./client";
import type { NearInput, NearOperation, NearQuoteResponse } from "./schema";
import { observeNearSource } from "./tracking";

async function checkBalance(context: SubmissionContext, units: bigint) {
  const { route, input } = context;
  const pair = nearPair(route.id);
  if (!input.midenWallet.requestAssets) throw new Error("Reconnect Bread to verify your source and fee balances.");
  const [assets, { blockNumber, verificationBaseFee }] = await Promise.all([
    input.midenWallet.requestAssets(), getMidenBlockInfo(route.recovery),
  ]);
  const balance = (faucet: string) => assets.reduce((total, asset) =>
    normalizeMidenAccountHex(asset.faucetId) === normalizeMidenAccountHex(faucet) ? total + BigInt(asset.amount) : total, 0n);
  const fee = BigInt(verificationBaseFee) * 30n;
  const feeFaucet = route.recovery.derived.usdcxFaucetId;
  const reserve = pair.source.faucetId === feeFaucet ? fee : 0n;
  if (balance(pair.source.faucetId) < units + reserve || balance(feeFaucet) < fee) {
    throw new Error("Not enough source tokens or USDCx for the Miden network fee.");
  }
  return { blockNumber, networkFee: `${formatUnits(fee, 6)} USDCx` };
}

async function saveDepositReceipt(context: SubmissionContext, id: string, quote: NearQuoteResponse, networkFee: string, midenNoteId?: string) {
  const { input, route } = context;
  const operation: NearOperation = { quote, networkFee, submission: "prepared", status: "PENDING_DEPOSIT", notification: "pending" };
  await context.persist({
    id, near: operation, midenNoteId, eta: `About ${quote.quote.timeEstimate} seconds`,
    destination: quote.quoteRequest.recipient, midenAccount: input.midenAccount,
    evmAddress: input.externalWallet.family === "evm" ? input.externalAddress : undefined,
    midenAccountHex: route.mode === "receive" ? normalizeMidenAccountHex(input.midenAccount) : undefined,
  });
  // Sign-only NEAR wallets leave broadcasting to the app, which claims the attempt with the verified hash.
  if (route.source.kind !== "nep141") await context.persist({ near: { ...operation, submission: "attempted" } });
  return operation;
}

function assertBreadAccount({ input }: SubmissionContext) {
  if (!input.midenWallet.assertAccount) throw new Error("Reconnect Bread to verify your account.");
  input.midenWallet.assertAccount(input.midenAccount);
}

type WalletRequest<T> = (assertCurrent: () => void, markNotDispatched?: () => void) => Promise<T>;

function assertFundingCurrent(context: SubmissionContext, operation: NearOperation) {
  assertBreadAccount(context);
  nearQuoteTimeRemaining(nearQuoteExpiry(operation.quote));
}

async function requestFunding<T>(context: SubmissionContext, operation: NearOperation, prepareRequest: () => Promise<WalletRequest<T>>) {
  const assertCurrent = () => assertFundingCurrent(context, operation);
  let notDispatched = false;
  const markNotDispatched = () => { notDispatched = true; };
  let send: WalletRequest<T>;
  try {
    // Saving the claim can wait behind another tab's storage lock.
    send = await prepareRequest();
    assertFundingCurrent(context, operation);
  } catch (error) {
    const leatherAccount = error instanceof Error && "code" in error && error.code === "LEATHER_SIGNING_ACCOUNT";
    await context.persist({ near: { ...operation, submission: "not_sent",
      fundingIssue: leatherAccount ? "leather_signing_account" : undefined } });
    throw error;
  }
  try { return await send(assertCurrent, markNotDispatched); }
  catch (error) {
    // Only the original wallet request can prove the payment was declined.
    // A lost response or an error while waiting for confirmation stays trackable.
    if (notDispatched) await context.persist({ near: { ...operation, submission: "not_sent" } });
    else if (isUserRejection(error)) await context.persist({ near: { ...operation, submission: "declined" } });
    else if (context.route.source.kind === "nep141") await context.persist({ near: { ...operation, submission: "not_sent" } });
    throw error;
  }
}

function fundedOperation(operation: NearOperation, submission: "accepted" | "confirmed") {
  // Save the retry time with the wallet hash so receipt polling cannot race the first notification.
  return { ...operation, submission, notificationRetryAt: Date.now() + 30_000 };
}

async function notifyDeposit(context: SubmissionContext, operation: ReturnType<typeof fundedOperation>, txHash: string) {
  const result = await notifyNearDeposit({ routeId: context.route.id, quote: operation.quote, txHash }, operation.notificationRetryAt);
  context.update({ near: { ...operation, ...result } });
}

async function prepareExternalDeposit(context: SubmissionContext, quote: NearQuoteResponse) {
  const source = context.route.source;
  if (source.kind === "nep141") {
    const { prepareNep141Deposit } = await import("./nep141-deposit");
    return prepareNep141Deposit(context.input, source, quote);
  }
  if (source.network === "bitcoin") return prepareBitcoinDeposit(context.input, quote);
  if (source.network === "solana") {
    const { prepareSolanaDeposit } = await import("./solana-deposit");
    return prepareSolanaDeposit(context, quote);
  }
  if (isEvmAsset(source)) {
    const { prepareEvmDeposit } = await import("./evm-deposit");
    return prepareEvmDeposit(context, quote);
  }
  throw new Error("This network does not support external deposits.");
}

async function submitExternalDeposit(context: SubmissionContext, binding: NearInput, quote: NearQuoteResponse, id: string) {
  const deposit = await prepareExternalDeposit(context, quote);
  await nearPost("prepare", { ...binding, quote });
  await deposit.assertWallet();
  assertBreadAccount(context);
  verifyNearQuote(quote, binding, false);
  const operation = await saveDepositReceipt(context, id, quote, deposit.networkFee);
  context.phase(deposit.prompt);
  const payment = await requestFunding<string | { hash: string; signedAttempt: NearSignedAttempt; broadcast: () => Promise<unknown> }>(
    context, operation, deposit.prepareSend,
  );
  const hash = typeof payment === "string" ? payment : payment.hash;
  const sourceTxHash = validateNearTxHash(context.route.source, hash);
  if (typeof payment !== "string") {
    await context.persist({ sourceTxHash, near: { ...operation, submission: "attempted",
      signedAttempt: payment.signedAttempt, notificationRetryAt: Date.now() + 30_000 } });
    try {
      await deposit.assertWallet();
      assertFundingCurrent(context, operation);
    } catch (error) {
      await context.persist({ near: { ...operation, submission: "not_sent" } });
      throw error;
    }
    try { await payment.broadcast(); }
    catch (error) {
      // A lost or ambiguous response can follow inclusion. Keep tracking by hash in that case.
      if (error instanceof NearBroadcastRejected) await context.persist({ near: { ...operation, submission: "not_sent" } });
      throw error;
    }
  }
  const accepted = fundedOperation(operation, "accepted");
  await context.persist({ sourceTxHash, near: accepted });
  const source = context.route.source;
  async function saveEvmIdentity() {
    if (!isEvmAsset(source)) return;
    const { captureSourceTransaction } = await import("../../evm/source-transaction");
    const sourceTransaction = await captureSourceTransaction(source.network, sourceTxHash).catch(() => undefined);
    if (sourceTransaction) context.update({ sourceTransaction });
  }
  await Promise.all([saveEvmIdentity(), notifyDeposit(context, accepted, sourceTxHash)]);
}

async function submitMidenDeposit(context: SubmissionContext, binding: NearInput, quote: NearQuoteResponse, id: string) {
  const { input, route } = context;
  context.phase("Checking Miden balance and fee…");
  const { blockNumber, networkFee } = await checkBalance(context, BigInt(quote.quote.amountIn));
  await nearPost("prepare", { ...binding, quote });
  const { buildNearDeposit } = await import("./funding");
  const deposit = buildNearDeposit(quote, binding, route.recovery, blockNumber);
  await assertRecipientAccount(input);
  assertBreadAccount(context);
  verifyNearQuote(quote, binding, false);
  if (!input.midenWallet.requestTransaction || !input.midenWallet.waitForTransaction) throw new Error("Reconnect Bread before transferring.");
  const operation = await saveDepositReceipt(context, id, quote, networkFee, deposit.noteId);
  context.phase("Confirm the public deposit in Bread…");
  const requestId = await requestFunding(context, operation, async () => {
    await assertRecipientAccount(input);
    return () => input.midenWallet.requestTransaction!(deposit.transaction);
  });
  context.update({ midenWalletRequestId: requestId, near: { ...operation, submission: "accepted" } });
  const confirmed = await input.midenWallet.waitForTransaction(requestId);
  if (!confirmed.outputNotes?.some(note => note.id().toString() === deposit.noteId) || !/^0x[\da-f]{64}$/i.test(confirmed.txHash)) {
    throw new Error("The wallet response could not confirm this deposit. Keep the receipt and check its status.");
  }
  const funded = fundedOperation(operation, "confirmed");
  context.update({ sourceTxHash: confirmed.txHash, midenTxId: confirmed.txHash, near: funded });
  // 1Click indexes Miden deposits by public note ID. Bread's transaction ID is the explorer reference.
  await notifyDeposit(context, funded, deposit.noteId);
}

async function assertNoPendingNearAccountTransfer(context: SubmissionContext, account: string, id: string) {
  const activities = await context.findActivities(id);
  for (const activity of activities) {
    const source = activity.routeSnapshot?.source;
    const operation = activity.near;
    if (activity.id === id || activity.provider !== "near" || activity.mode !== "receive" || source?.kind !== "nep141" ||
        operation?.quote.quoteRequest.refundTo !== account ||
        !["attempted", "accepted", "confirmed"].includes(operation.submission)) continue;
    const hash = activity.sourceTxHash;
    if (hash && operation.sourceOutcome?.hash === hash) continue;
    const { patch } = await observeNearSource(activity, new AbortController().signal);
    if (patch.near?.sourceOutcome) {
      const saved = await context.persistActivity(activity.id, patch);
      if (saved.sourceTxHash && saved.near?.sourceOutcome?.hash === saved.sourceTxHash) continue;
    }
    throw new Error("A NEAR transfer from this account is still pending. Check its receipt before starting another.");
  }
}

/** Once a funding attempt is durably claimed, only tracking may resume it. */
export async function submitNearTransfer(context: SubmissionContext) {
  const { input, route } = context;
  if (route.provider !== "near") throw new Error("Invalid NEAR transfer route.");
  if (input.quote?.kind !== "near") throw new Error("Review an executable NEAR quote before sending.");
  const binding = nearInput({ route, ...input });
  const quote = verifyNearQuote(input.quote.authorization, binding, false);
  validateNearDeposit(quote);
  const id = `act-near-${quoteHash(quote as unknown as QuoteResponse)}`;
  if (!globalThis.navigator?.locks) throw new Error("Browser locks are required before sending.");
  await navigator.locks.request(id, async () => {
    const existing = await context.findActivity(id);
    if (existing?.near && existing.near.submission !== "prepared") {
      context.record(existing);
      return;
    }
    if (route.mode === "send") return submitMidenDeposit(context, binding, quote, id);
    // Keep an uncertain account payment reserved across quotes and tabs until its saved hash resolves.
    if (route.source.kind === "nep141") return navigator.locks.request(`near:mainnet:${binding.externalAddress}`, async () => {
      await assertNoPendingNearAccountTransfer(context, binding.externalAddress, id);
      return submitExternalDeposit(context, binding, quote, id);
    });
    return submitExternalDeposit(context, binding, quote, id);
  });
}
