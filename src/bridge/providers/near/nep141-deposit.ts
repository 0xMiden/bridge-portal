import { base58, base64 } from "@scure/base";
import { sha256 } from "@noble/hashes/sha256";
import { actions, PublicKey, SignedTransaction, Transaction } from "near-api-js";
import { z } from "zod";
import type { NearSignedAttempt } from "../../near/chain";
import { nearAccessKey, nearRpc, nearStorageDeposit, nearTokenBalance } from "../../near/rpc";
import type { BridgeAsset } from "../../core/assets";
import type { TransferSubmission } from "../../core/submission";
import { nearChainId } from "../../../wallets/near/network";
import { nearPermissions, nearSigningAccount, nearSigningMethod } from "../../../wallets/near/wallet";
import { nearQuoteExpiredError, nearQuoteExpiry, nearQuoteTimeRemaining, validateNearDeposit } from "./quote";
import type { NearQuoteResponse } from "./schema";

const gas = 30_000_000_000_000n;
const byteArray = z.array(z.int().min(0).max(255)).min(1).max(16_384);

function signedBytes(response: unknown): Uint8Array {
  const maxSignedBytes = 16_384;
  const checkedBytes = (bytes: Uint8Array) => {
    if (!bytes.length || bytes.length > maxSignedBytes) throw new Error("Invalid NEAR wallet response.");
    return bytes;
  };
  if (response instanceof Uint8Array) return checkedBytes(response);
  if (typeof response === "string") {
    if (response.length > Math.ceil(maxSignedBytes / 3) * 4) throw new Error("Invalid NEAR wallet response.");
    return checkedBytes(base64.decode(response));
  }
  if (Array.isArray(response)) {
    if (!response.length || response.length > maxSignedBytes) throw new Error("Invalid NEAR wallet response.");
    return Uint8Array.from(byteArray.parse(response));
  }
  if (!response || typeof response !== "object") throw new Error("Invalid NEAR wallet response.");
  if ("type" in response && response.type === "Buffer") {
    const data = "data" in response ? response.data : undefined;
    if (!Array.isArray(data) || !data.length || data.length > maxSignedBytes) throw new Error("Invalid NEAR wallet response.");
    return Uint8Array.from(byteArray.parse(data));
  }
  // Some WalletConnect clients serialize Uint8Array as an object with numeric keys.
  const keys = Object.keys(response);
  if (!keys.length || keys.length > maxSignedBytes || !keys.every((key, i) => key === String(i))) {
    throw new Error("Invalid NEAR wallet response.");
  }
  return Uint8Array.from(byteArray.parse(keys.map(key => (response as Record<string, unknown>)[key])));
}

function sameBytes(left: Uint8Array, right: Uint8Array) {
  return left.length === right.length && left.every((value, i) => value === right[i]);
}

function verifiedPayment(transaction: Transaction, blockHeight: number, response: unknown) {
  const bytes = signedBytes(response);
  const signed = SignedTransaction.decode(bytes);
  const unsigned = transaction.encode();
  const digest = sha256(unsigned);
  if (!sameBytes(signed.transaction.encode(), unsigned) || !sameBytes(signed.encode(), bytes) ||
      signed.signature.signatureType !== transaction.publicKey.keyType || !transaction.publicKey.verify(digest, signed.signature.data)) {
    throw new Error("The NEAR wallet signature does not match the reviewed transfer.");
  }
  const hash = base58.encode(digest);
  const signedAttempt: NearSignedAttempt = { hash, blockHeight, publicKey: transaction.publicKey.toString(), nonce: transaction.nonce.toString() };
  return {
    hash, signedAttempt,
    broadcast: () => nearRpc("send_tx", { signed_tx_base64: base64.encode(bytes), wait_until: "INCLUDED" }),
  };
}

async function requestSignature(request: () => Promise<unknown>, expiresAt: number) {
  const remaining = nearQuoteTimeRemaining(expiresAt);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(nearQuoteExpiredError()), remaining);
  });
  try {
    return await Promise.race([request(), expiry]);
  } finally {
    clearTimeout(timer);
    // The wallet can settle after the deadline but before a delayed timer fires.
    nearQuoteTimeRemaining(expiresAt);
  }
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
        const request = () => provider.request({ method, params: batch ? { transactions: [encoded] } : { transaction: encoded } }, nearChainId);
        const result = await requestSignature(request, nearQuoteExpiry(quote));
        const response = batch ? z.tuple([z.unknown()]).parse(result)[0] : result;
        return verifiedPayment(transaction, key.block_height, response);
      };
    },
  };
}
