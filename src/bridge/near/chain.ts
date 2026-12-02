import { base58 } from "@scure/base";
import { z } from "zod";

export const nearRpcUrl = "https://rpc.mainnet.fastnear.com";
export const nearExplorer = { name: "NearBlocks", url: "https://nearblocks.io" };
export const nearAccountId = z.string().min(2).max(64).regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/);
export const nearTransactionHash = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/)
  .pipe(z.string().refine(value => base58.decode(value).length === 32, "Invalid NEAR transaction hash"));
