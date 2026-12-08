import { base64 } from "@scure/base";
import { z } from "zod";
import { nearArchivalRpcUrl, nearRpcUrl, nearTransactionHash, type NearSignedAttempt } from "./chain";

const units = z.string().regex(/^(0|[1-9]\d{0,38})$/);
const bytes = z.array(z.int().min(0).max(255)).max(32_768);
const rpcId = "bridge-portal";
const rpcErrorResponse = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.literal(rpcId),
  result: z.undefined().optional(),
});
const invalidTransactionResponse = rpcErrorResponse.extend({
  error: z.object({ name: z.literal("HANDLER_ERROR"), cause: z.object({ name: z.literal("INVALID_TRANSACTION") }) }),
});
const unknownTransactionResponse = rpcErrorResponse.extend({
  error: z.object({ name: z.literal("HANDLER_ERROR"), cause: z.object({
    name: z.literal("UNKNOWN_TRANSACTION"), info: z.object({ requested_transaction_hash: nearTransactionHash.optional() }).optional(),
  }) }),
});
const accessKeySchema = z.object({
  nonce: z.int().nonnegative(), block_hash: nearTransactionHash, block_height: z.int().nonnegative(), permission: z.unknown(),
});

export class NearBroadcastRejected extends Error {}
class NearUnknownTransaction extends Error {}

/** Talk to the pinned NEAR mainnet RPC. In particular, never retry a broadcast here. */
export function nearRpc(method: string, params: object, signal?: AbortSignal) {
  return requestNearRpc(nearRpcUrl, method, params, signal);
}

async function requestNearRpc(url: string, method: string, params: object, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new Error("NEAR mainnet RPC is unavailable.");
  const payload = await response.json();
  if (method === "send_tx" && invalidTransactionResponse.safeParse(payload).success) {
    throw new NearBroadcastRejected("NEAR rejected the transaction.");
  }
  if (method === "tx" && "tx_hash" in params) {
    const unknown = unknownTransactionResponse.safeParse(payload);
    if (unknown.success && (unknown.data.error.cause.info?.requested_transaction_hash ?? params.tx_hash) === params.tx_hash) {
      throw new NearUnknownTransaction();
    }
  }
  if (payload.error || payload.result === undefined) throw new Error("NEAR mainnet could not confirm the request.");
  if (method === "send_tx" && !z.object({
    final_execution_status: z.enum(["INCLUDED", "EXECUTED_OPTIMISTIC", "INCLUDED_FINAL", "EXECUTED", "FINAL"]),
  }).safeParse(payload.result).success) {
    throw new Error("NEAR mainnet could not confirm the request.");
  }
  return payload.result;
}

async function tokenView(contract: string, method: string, args: object, signal?: AbortSignal) {
  const view = await nearRpc("query", {
    request_type: "call_function", finality: "final", account_id: contract, method_name: method,
    args_base64: base64.encode(new TextEncoder().encode(JSON.stringify(args))),
  }, signal);
  const result = z.object({ result: bytes }).parse(view);
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(result.result))) as unknown;
}

/** An unregistered recipient may require a storage_deposit even when the minimum is zero. */
export async function nearStorageDeposit(contract: string, recipient: string, signal?: AbortSignal): Promise<string | undefined> {
  const balance = z.object({ total: units }).nullable().parse(await tokenView(contract, "storage_balance_of", { account_id: recipient }, signal));
  if (balance) return;
  return z.object({ min: units }).parse(await tokenView(contract, "storage_balance_bounds", {}, signal)).min;
}

export async function nearTokenBalance(contract: string, account: string, signal?: AbortSignal) {
  return BigInt(units.parse(await tokenView(contract, "ft_balance_of", { account_id: account }, signal)));
}

async function readAccessKey(account: string, publicKey: string, finality: "optimistic" | "final", signal?: AbortSignal) {
  const result = await nearRpc("query", { request_type: "view_access_key", finality, account_id: account, public_key: publicKey }, signal);
  return accessKeySchema.parse(result);
}

export async function nearAccessKey(account: string, publicKey: string) {
  const key = await readAccessKey(account, publicKey, "optimistic");
  if (key.permission !== "FullAccess") throw new Error("Connect a full-access NEAR key to fund this transfer.");
  return key;
}

async function nearTransactionStatus(hash: string, sender: string, signal: AbortSignal) {
  const params = { tx_hash: hash, sender_account_id: sender, wait_until: "NONE" };
  try {
    return await nearRpc("tx", params, signal);
  } catch (error) {
    if (!(error instanceof NearUnknownTransaction)) throw error;
    return requestNearRpc(nearArchivalRpcUrl, "tx", params, signal);
  }
}

async function hasExpiredUnusedNonce(sender: string, attempt: NearSignedAttempt, signal: AbortSignal) {
  const key = await readAccessKey(sender, attempt.publicKey, "final", signal);
  if (key.permission !== "FullAccess" || BigInt(key.nonce) >= BigInt(attempt.nonce)) return false;
  const config = await nearRpc("EXPERIMENTAL_protocol_config", { block_id: key.block_hash }, signal);
  const { transaction_validity_period: validity } = z.object({ transaction_validity_period: z.int().positive() }).parse(config);
  return key.block_height - attempt.blockHeight > validity;
}

/** A lost broadcast reply can still be resolved by the saved hash and signer. */
export async function nearDepositOutcome(hash: string, sender: string, contract: string, signal: AbortSignal, attempt?: NearSignedAttempt) {
  let response;
  try {
    response = await nearTransactionStatus(hash, sender, signal);
  } catch (error) {
    if (!(error instanceof NearUnknownTransaction)) throw error;
    // Both RPCs returned an explicit miss. Finalized state must also rule out execution and future inclusion.
    if (attempt?.hash === hash && await hasExpiredUnusedNonce(sender, attempt, signal)) return "expired";
    return;
  }
  const final = z.object({
    final_execution_status: z.literal("FINAL"),
    transaction: z.object({ hash: z.literal(hash), signer_id: z.literal(sender), receiver_id: z.literal(contract) }),
    status: z.union([z.object({ SuccessValue: z.string() }), z.object({ Failure: z.record(z.string(), z.unknown()) })]),
  }).safeParse(response);
  if (final.success) return "Failure" in final.data.status ? "failed" : "confirmed";
}
