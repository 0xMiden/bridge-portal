import type { CaipNetwork } from "@reown/appkit";
import { nearExplorer, nearRpcUrl } from "../../bridge/near/chain";

// AppKit 1.8 accepts custom CAIP namespaces at runtime. Its default type lists its bundled chains.
export const nearNamespace = "near" as CaipNetwork["chainNamespace"];
export const nearChainId = "near:mainnet";
export const nearMainnet: CaipNetwork = {
  id: "mainnet", name: "NEAR", chainNamespace: nearNamespace, caipNetworkId: `${nearNamespace}:mainnet`,
  nativeCurrency: { name: "NEAR", symbol: "NEAR", decimals: 24 },
  rpcUrls: { default: { http: [nearRpcUrl] } }, blockExplorers: { default: nearExplorer },
};

export const nearWalletMethods = ["near_getAccounts", "near_signTransaction", "near_signTransactions"];
