import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import { isEvmAsset, type BridgeAsset, type EvmAsset } from "./core/assets";
import { evmRpc } from "./evm/rpc.server";
import { nearTokenBalance } from "./near/rpc";

type ExternalAsset = Exclude<BridgeAsset, { kind: "miden" }>;
type SolanaAsset = Extract<ExternalAsset, { network: "solana" }>;

const bitcoinStats = z.object({ funded_txo_sum: z.int().nonnegative(), spent_txo_sum: z.int().nonnegative() });
const bitcoinBalance = z.object({ chain_stats: bitcoinStats, mempool_stats: bitcoinStats });
const solanaResult = z.object({
  jsonrpc: z.literal("2.0"), id: z.literal(1), error: z.undefined().optional(),
  result: z.object({ value: z.unknown() }),
});
const solanaTokenAccount = z.object({ data: z.object({
  program: z.literal("spl-token"),
  parsed: z.object({
    type: z.literal("account"),
    info: z.object({
      mint: z.string(), owner: z.string(),
      tokenAmount: z.object({
        amount: z.string().regex(/^(0|[1-9]\d{0,19})$/).transform(value => BigInt(value)).pipe(z.uint64()),
        decimals: z.int().nonnegative(),
      }),
    }),
  }),
}) });

async function readEvmBalance(asset: EvmAsset, address: string) {
  const result = asset.kind === "native"
    ? await evmRpc<unknown>(asset.network, "eth_getBalance", [address, "latest"])
    : await evmRpc<unknown>(asset.network, "eth_call", [{
      to: asset.address, data: `0x70a08231${address.slice(2).toLowerCase().padStart(64, "0")}`,
    }, "latest"]);
  if (typeof result !== "string" || !/^0x[\da-f]{1,64}$/i.test(result)) throw new Error("Invalid EVM balance.");
  return BigInt(result);
}

async function readBitcoinBalance(address: string, signal: AbortSignal) {
  const response = await fetch(`https://mempool.space/api/address/${encodeURIComponent(address)}`, {
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
  });
  if (!response.ok) throw new Error("Bitcoin address balance is unavailable.");
  const { chain_stats, mempool_stats } = bitcoinBalance.parse(await response.json());
  const amount = BigInt(chain_stats.funded_txo_sum) - BigInt(chain_stats.spent_txo_sum) +
    BigInt(mempool_stats.funded_txo_sum) - BigInt(mempool_stats.spent_txo_sum);
  if (amount < 0n) throw new Error("Invalid Bitcoin address balance.");
  return amount;
}

async function solanaRpc(method: "getBalance" | "getAccountInfo", params: unknown[], signal: AbortSignal) {
  const response = await fetch("https://solana-rpc.publicnode.com", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
  });
  if (!response.ok) throw new Error("Solana balance is unavailable.");
  // getBalance encodes lamports as a JSON integer. Read its source before Number rounding.
  const payload: unknown = JSON.parse(await response.text(), (key, value: unknown, context?: { source: string }) =>
    key === "value" && typeof value === "number"
      ? BigInt(context?.source ?? z.int().nonnegative().parse(value))
      : value);
  return solanaResult.parse(payload).result.value;
}

async function readSolanaBalance(asset: SolanaAsset, address: string, signal: AbortSignal) {
  if (asset.kind === "native") {
    return z.uint64().parse(await solanaRpc("getBalance", [address, { commitment: "confirmed" }], signal));
  }
  // Use the same associated token account that Solana bridge deposits debit.
  const ata = getAssociatedTokenAddressSync(new PublicKey(asset.mint), new PublicKey(address), true);
  const result = await solanaRpc("getAccountInfo", [ata.toBase58(), { commitment: "confirmed", encoding: "jsonParsed" }], signal);
  if (result === null) return 0n;
  const { mint, owner, tokenAmount } = solanaTokenAccount.parse(result).data.parsed.info;
  if (mint !== asset.mint || owner !== address || tokenAmount.decimals !== asset.decimals)
    throw new Error("Unexpected Solana token account.");
  return tokenAmount.amount;
}

export function readExternalBalance(asset: ExternalAsset, address: string, signal: AbortSignal): Promise<bigint> {
  if (isEvmAsset(asset)) return readEvmBalance(asset, address);
  if (asset.network === "bitcoin") return readBitcoinBalance(address, signal);
  if (asset.network === "near") return nearTokenBalance(asset.contractId, address, signal);
  return readSolanaBalance(asset, address, signal);
}
