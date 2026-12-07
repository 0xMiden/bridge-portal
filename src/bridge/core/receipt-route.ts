import { z } from "zod";
import { isEvmAsset, sameAsset } from "./assets";
import { bitcoinAssetFields, bridgeConfigSchema, nearTokenFields, solanaNativeFields, splAssetFields } from "../../config/wallet-config/schema";
import { matchesMainnetEpochPair, tokenLogoSchema } from "../../config/wallet-config/token-connections";
import { evmAddressSchema } from "../evm/evm-schema";

const network = z.enum(["sepolia", "arc-testnet", "base-sepolia", "arbitrum-sepolia", "ethereum", "arc", "base", "arbitrum", "polygon", "robinhood"]);
const metadata = { symbol: z.string().min(1).max(11), name: z.string().max(100).optional(), logo: tokenLogoSchema.optional(), decimals: z.int().min(0).max(18) };
const asset = z.union([
  z.object({ ...metadata, ...nearTokenFields }),
  z.object({ ...metadata, ...bitcoinAssetFields }),
  z.object({ ...metadata, ...solanaNativeFields }),
  z.object({ ...metadata, ...splAssetFields }),
  z.object({ ...metadata, kind: z.literal("native"), network }),
  z.object({ ...metadata, decimals: z.int().min(0).max(255), kind: z.literal("erc20"), network, address: evmAddressSchema }),
  z.object({ ...metadata, kind: z.literal("miden"), network: z.enum(["miden-testnet", "miden-mainnet"]), faucetId: z.string().regex(/^0x[\da-f]{30}$/i) }),
]);
/** Receipts are self-contained. Route names and current token lists may change. */
export const receiptRouteSchema = z.object({
  id: z.string().min(1).max(200), provider: z.enum(["epoch", "agglayer", "xreserve", "near"]), mode: z.enum(["send", "receive"]),
  source: asset, destination: asset, recovery: bridgeConfigSchema, disabled: z.boolean().optional(),
}).refine(route => {
  const miden = route.mode === "receive" ? route.destination : route.source;
  const external = route.mode === "receive" ? route.source : route.destination;
  if (miden.kind !== "miden" || miden.network !== `miden-${route.recovery.environment}`) return false;
  const derived = route.recovery.derived;
  if (route.provider === "near") {
    const pair = route.recovery.near?.routes.find(pair => (route.mode === "send" ? pair.id : pair.receiveId) === route.id);
    if (!pair) return false;
    return sameAsset(miden, pair.source) && miden.decimals === pair.source.decimals &&
      sameAsset(external, pair.destination) && external.decimals === pair.destination.decimals;
  }
  const evm = external;
  if (!isEvmAsset(evm)) return false;
  const bridge = route.recovery.document.supportedEvmChains[evm.network]?.bridges;
  if (route.provider === "epoch") {
    if (!bridge?.epoch) return false;
    if (route.recovery.environment === "testnet") return evm.kind === "erc20";
    return matchesMainnetEpochPair(route.recovery, evm, miden);
  }
  if (route.provider === "xreserve") return evm.kind === "erc20" &&
    evm.address.toLowerCase() === bridge?.usdcx?.tokens?.USDC?.contractAddress.toLowerCase() &&
    miden.faucetId === derived.usdcxFaucetId && miden.decimals === 6 && evm.decimals === 6;
  if (!bridge?.agglayer) return false;
  if (evm.kind === "native") return miden.faucetId === derived.eth.faucetId && miden.decimals === derived.eth.decimals && evm.decimals === 18;
  return derived.agglayerTokens?.some(token => token.address.toLowerCase() === evm.address.toLowerCase() &&
    token.faucetId === miden.faucetId && token.decimals === evm.decimals && token.midenDecimals === miden.decimals) ?? false;
});
