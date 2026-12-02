import { base58, base64 } from "@scure/base";
import { sha256 } from "@noble/hashes/sha256";
import { actions, PublicKey, SignedTransaction, Transaction } from "near-api-js";
import { z } from "zod";
import { nearAccessKey, nearRpc, nearStorageDeposit, nearTokenBalance } from "../../near/rpc";
import type { BridgeAsset } from "../../core/assets";
import type { TransferSubmission } from "../../core/submission";
import { nearChainId } from "../../../wallets/near/network";
import { nearPermissions, nearSigningAccount, nearSigningMethod } from "../../../wallets/near/wallet";
import { validateNearDeposit } from "./quote";
import type { NearQuoteResponse } from "./schema";

const gas = 30_000_000_000_000n;
const byteArray = z.array(z.int().min(0).max(255)).min(1).max(16_384);

function signedBytes(response: unknown): Uint8Array {
  if (response instanceof Uint8Array) return response;
  if (typeof response === "string" && response.length <= 24_000) return base64.decode(response);
  if (Array.isArray(response)) return Uint8Array.from(byteArray.parse(response));
  const buffer = z.object({ type: z.literal("Buffer"), data: byteArray }).safeParse(response);
  if (buffer.success) return Uint8Array.from(buffer.data.data);
  // Some WalletConnect clients JSON-serialize Uint8Array as an object with numeric keys.
  const entries = Object.entries(z.record(z.string(), z.int().min(0).max(255)).parse(response));
  if (!entries.length || entries.length > 16_384 || !entries.every(([key], i) => key === String(i))) throw new Error("Invalid NEAR wallet response.");
  return Uint8Array.from(entries.map(([, value]) => value));
}

function sameBytes(left: Uint8Array, right: Uint8Array) {
  return left.length === right.length && left.every((value, i) => value === right[i]);
}

function verifiedPayment(transaction: Transaction, response: unknown) {
  const bytes = signedBytes(response);
  const signed = SignedTransaction.decode(bytes);
  const unsigned = transaction.encode();
  const digest = sha256(unsigned);
  if (!sameBytes(signed.transaction.encode(), unsigned) || !sameBytes(signed.encode(), bytes) ||
      signed.signature.signatureType !== transaction.publicKey.keyType || !transaction.publicKey.verify(digest, signed.signature.data)) {
    throw new Error("The NEAR wallet signature does not match the reviewed transfer.");
  }
  return {
    hash: base58.encode(digest),
    broadcast: () => nearRpc("send_tx", { signed_tx_base64: base64.encode(bytes), wait_until: "INCLUDED" }),
  };
}

export function prepareNep141Deposit(input: TransferSubmission, token: Extract<BridgeAsset, { kind: "nep141" }>, quote: NearQuoteResponse) {
  const { externalWallet: wallet, quote: reviewed } = input;
  if (wallet.family !== "near" || !wallet.provider || reviewed?.kind !== "near") {
    throw new Error("Connect a NEAR mainnet wallet and review this transfer.");
  }
  const provider = wallet.provider;
  const { assertAccount } = wallet;
  const recipient = validateNearDeposit(quote);
  const sender = quote.quoteRequest.refundTo;
  const amount = quote.quote.amountIn;
  function assertWallet() {
    assertAccount(sender);
    const method = nearSigningMethod(nearPermissions(provider, sender));
    if (!method) throw new Error("Enable transaction signing in your NEAR wallet.");
    return method;
  }

  return {
    assertWallet, networkFee: "Paid in NEAR", prompt: "Confirm the token transfer in your NEAR wallet…",
    prepareSend: async () => {
      assertWallet();
      const [account, storage, balance] = await Promise.all([
        nearSigningAccount(provider, sender), nearStorageDeposit(token.contractId, recipient), nearTokenBalance(token.contractId, sender),
      ]);
      if (balance < BigInt(amount)) throw new Error(`Insufficient ${token.symbol} in your NEAR account.`);
      if (BigInt(storage ?? 0) > BigInt(reviewed.storageDeposit ?? 0)) throw new Error("The token storage cost increased. Review a new quote.");
      const key = await nearAccessKey(sender, account.publicKey);
      const calls = storage === undefined ? [] : [actions.functionCall("storage_deposit", { account_id: recipient, registration_only: true }, gas, BigInt(storage))];
      calls.push(actions.functionCall("ft_transfer", { receiver_id: recipient, amount }, gas, 1n));
      const transaction = new Transaction({ signerId: sender, publicKey: PublicKey.fromString(account.publicKey), receiverId: token.contractId,
        nonce: BigInt(key.nonce) + 1n, blockHash: base58.decode(key.block_hash), actions: calls });
      return async () => {
        const method = assertWallet();
        // Reown documents Buffer's JSON representation for encoded Borsh transactions.
        const encoded = { type: "Buffer", data: Array.from(transaction.encode()) };
        const batch = method === "near_signTransactions";
        const result = await provider.request({ method, params: batch ? { transactions: [encoded] } : { transaction: encoded } }, nearChainId);
        const response = batch ? z.tuple([z.unknown()]).parse(result)[0] : result;
        return verifiedPayment(transaction, response);
      };
    },
  };
}
