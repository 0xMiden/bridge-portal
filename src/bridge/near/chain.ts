import { base58 } from "@scure/base";
import { z } from "zod";

export const nearRpcUrl = "https://rpc.mainnet.fastnear.com";
export const nearArchivalRpcUrl = "https://archival-rpc.mainnet.fastnear.com";
export const nearExplorer = { name: "NearBlocks", url: "https://nearblocks.io" };
export const nearAccountId = z.string().min(2).max(64).regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/);
export const nearTransactionHash = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/)
  .pipe(z.string().refine(value => base58.decode(value).length === 32, "Invalid NEAR transaction hash"));

export const nearSignedAttemptSchema = z.object({
  hash: nearTransactionHash,
  publicKey: z.string().regex(/^(ed25519|secp256k1):[1-9A-HJ-NP-Za-km-z]{32,88}$/),
  nonce: z.string().regex(/^[1-9]\d{0,19}$/).pipe(z.string().refine(value => BigInt(value) <= (1n << 64n) - 1n)),
  blockHeight: z.int().nonnegative(),
});
export type NearSignedAttempt = z.infer<typeof nearSignedAttemptSchema>;
