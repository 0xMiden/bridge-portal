import { assertConfigNetwork, configKey, configMidenNetwork, currentBridgeConfig, type BridgeConfig } from "../../../config/bridge-config";
import { isEvmNetwork } from "../../../config/evm-networks";
import { assertMidenAccountNetwork } from "../../../wallets/miden/network";
import { findBridgeRoute } from "../../core/routes";
import type { MidenFiWalletContextState } from "@miden-sdk/miden-wallet-adapter-react";
import type { BridgeNetwork } from "../../core/assets";
import { arcConfig } from "./config";
import { assertUnchangedPayout, isCircleSepoliaWithdrawal, validateWithdrawal, withdrawalDomain, withdrawalPayload } from "./withdrawal";
import { parseWithdrawalQuoteRequest, validateWithdrawalQuote, type WithdrawalQuote, type WithdrawalQuoteRequest } from "./withdrawal-quote";

type WithdrawalTerms = {
  reviewed: WithdrawalQuote;
  fresh: WithdrawalQuote;
  signal?: AbortSignal;
  assertRecipient: () => Promise<unknown>;
};

function sepoliaDeadline(request: WithdrawalQuoteRequest, terms?: WithdrawalTerms): number {
  const route = findBridgeRoute("xreserve-usdc-to-sepolia");
  if (!route || route.disabled || !isCircleSepoliaWithdrawal(route) || configKey(route.recovery) !== configKey(request.recovery)) {
    throw new Error("The withdrawal configuration changed. Review the route again.");
  }
  if (!terms?.reviewed || !terms.fresh || typeof terms.assertRecipient !== "function") {
    throw new Error("Refresh and review the withdrawal estimate before sending.");
  }
  const expected = parseWithdrawalQuoteRequest(request);
  const reviewed = validateWithdrawalQuote(terms.reviewed, expected);
  const fresh = validateWithdrawalQuote(terms.fresh, expected);
  assertMidenAccountNetwork(reviewed.sender, "testnet");
  assertMidenAccountNetwork(fresh.sender, "testnet");
  assertUnchangedPayout(reviewed.received, fresh.received);
  return Math.min(reviewed.expiresAt, fresh.expiresAt);
}

function checkReview(deadline: number | undefined, signal?: AbortSignal) {
  if (signal?.aborted) throw new Error("Transfer details changed. Review again.");
  if (deadline !== undefined && deadline <= Date.now()) {
    throw new Error("The withdrawal estimate expired. Please review it again.");
  }
}

/** Matches 0xMiden/wallet's v0.17.1 XReserveBurnNote construction. Browser only. */
export async function withdrawUsdcx(input: {
  amount: string;
  network: BridgeNetwork;
  destination: string;
  sender: string;
  terms?: WithdrawalTerms;
  requestTransaction: NonNullable<MidenFiWalletContextState["requestTransaction"]>;
  waitForTransaction: NonNullable<MidenFiWalletContextState["waitForTransaction"]>;
  onSubmitted: (noteId: string, requestId: string) => void;
}, recovery: BridgeConfig = currentBridgeConfig("testnet")): Promise<{ noteId: string; txHash: string }> {
  const { network, destination, sender: account } = input;
  const terms = network === "sepolia" ? input.terms : undefined;
  if (!isEvmNetwork(network)) throw new Error("Unsupported withdrawal network.");
  // Ethereum and Sepolia both use domain 0. Check the deployment before encoding it.
  assertConfigNetwork(recovery, network);
  if (network === "ethereum" && recovery.environment !== "mainnet") {
    throw new Error("Ethereum withdrawals require the mainnet configuration.");
  }
  const amount = validateWithdrawal(input.amount, network);
  const payload = withdrawalPayload(destination, withdrawalDomain(network));
  const deadline = network === "sepolia" ? sepoliaDeadline({
    network, recovery, amount: input.amount, sender: account, recipient: destination,
  }, terms) : undefined;
  checkReview(deadline, terms?.signal);
  const ARC = arcConfig(recovery);
  const { createFeeConversionSalt } = await import("../../../wallets/miden/miden-transaction");
  const sdk = await import("@miden-sdk/miden-sdk");
  const { parseMidenAccountId } = await import("../../miden-address-sdk");
  const { Transaction } = await import("@miden-sdk/miden-wallet-adapter-base");
  const faucet = sdk.AccountId.fromHex(ARC.faucetId);
  const rpc = new sdk.RpcClient(new sdk.Endpoint(configMidenNetwork(recovery).rpcUrl));
  try {
    // Only request the burn-policy entry. Fetching the full faucet account fails
    // once its unrelated used_nonces map exceeds the node's response limit.
    const slot = "miden::standards::auth::network_account::allowed_note_scripts";
    const script = sdk.NoteScript.burn();
    const root = script.root();
    const rootHex = root.toHex();
    script.free();
    const requirements = sdk.AccountStorageRequirements.fromSlotAndKeysArray([
      new sdk.SlotAndKeys(slot, [root]),
    ]);
    // The SDK consumes requirements (and its keys) when constructing the request.
    const proof = await rpc.getAccountProof(faucet, requirements);
    try {
      const minimum = proof.getStorageSlotValue("miden::standards::faucets::policies::burn::min_burn_amount::min_burn_amount");
      const entries = proof.getStorageMapEntries(slot) ?? [];
      let allowed = false;
      try {
        for (const entry of entries) {
          const key = entry.key();
          const value = entry.value();
          try {
            if (key.toHex() === rootHex && value.toU64s()[0] === 1n) allowed = true;
          } finally { key.free(); value.free(); }
        }
        if (!allowed) throw new Error("The USDCx faucet does not currently accept this burn script.");
        const floor = minimum?.toU64s()[0];
        if (floor === undefined) throw new Error("Unable to verify the faucet's minimum withdrawal. Try again later.");
        if (amount < floor) throw new Error(`The faucet requires at least ${Number(floor) / 1e6} USDCx per withdrawal.`);
      } finally { minimum?.free(); entries.forEach(entry => entry.free()); }
    } finally { proof.free(); }
  } finally { rpc.free(); }
  checkReview(deadline, terms?.signal);
  const asset = new sdk.FungibleAsset(faucet, amount);
  const storage = new sdk.NoteStorage(new sdk.FeltArray([...asset.vaultKey().toFelts(), ...asset.intoWord().toFelts()]));
  const recipient = sdk.NoteRecipient.fromScript(sdk.NoteScript.burn(), storage);
  const sender = parseMidenAccountId(account);
  const metadata = new sdk.NoteMetadata(sender, sdk.NoteType.Public, new sdk.NoteTag(0x4255524e));
  const words = [0, 4, 8].map(i => new sdk.Word(new BigUint64Array(payload.slice(i, i + 4))));
  const withdrawal = sdk.NoteAttachment.fromWords(new sdk.NoteAttachmentScheme(5), words);
  const routing = new sdk.NetworkAccountTarget(faucet, sdk.NoteExecutionHint.always()).toAttachment();
  const note = sdk.Note.withAttachments(new sdk.NoteAssets([asset]), metadata, recipient, [routing, withdrawal]);
  const noteId = note.id().toString();
  const request = new sdk.TransactionRequestBuilder()
    .withFeeConversionSalt(createFeeConversionSalt())
    .withOwnOutputNotes(new sdk.NoteArray([note])).build();
  const transaction = Transaction.createCustomTransaction(account, account, request);
  // The EVM read can outlast the review or race another draft edit.
  if (terms) await terms.assertRecipient();
  checkReview(deadline, terms?.signal);
  const requestId = await input.requestTransaction(transaction);
  input.onSubmitted(noteId, requestId);
  const output = await input.waitForTransaction(requestId);
  return { noteId, txHash: output.txHash };
}
