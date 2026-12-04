import { WagmiAdapter } from "@reown/appkit-adapter-wagmi";
import { UniversalAdapter } from "@reown/appkit";
import { nearMainnet, nearNamespace } from "./near/network";
import { BitcoinAdapter } from "@reown/appkit-adapter-bitcoin";
import { SolanaAdapter } from "@reown/appkit-adapter-solana";
import { sepolia, baseSepolia, arbitrumSepolia, mainnet, base, arbitrum, polygon, robinhood, bitcoin, solana } from "@reown/appkit/networks";
import type { AppKitNetwork } from "@reown/appkit/networks";
import { arcTestnet, arcMainnet } from "../config/arc";
import { evmReadTransport } from "../bridge/evm/transport";
import { SITE_DESCRIPTION, SITE_NAME } from "../config/site";

export const projectId = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID!;

const evmNetworks: [AppKitNetwork, ...AppKitNetwork[]] = [sepolia, arcTestnet, baseSepolia, arbitrumSepolia, mainnet, arcMainnet, base, arbitrum, polygon, robinhood];
export const networks: [AppKitNetwork, ...AppKitNetwork[]] = [...evmNetworks, bitcoin, solana, nearMainnet];
export const nearAdapter = new UniversalAdapter({ namespace: nearNamespace, networks: [nearMainnet], adapterType: "universal" });
export const bitcoinAdapter = new BitcoinAdapter({ projectId });
export const solanaAdapter = new SolanaAdapter();

export const wagmiAdapter = new WagmiAdapter({
  networks: evmNetworks,
  projectId,
  ssr: true,
  transports: {
    [robinhood.id]: evmReadTransport("robinhood"),
    [polygon.id]: evmReadTransport("polygon"),
    [mainnet.id]: evmReadTransport("ethereum"),
    [arcMainnet.id]: evmReadTransport("arc"),
    [base.id]: evmReadTransport("base"),
    [arbitrum.id]: evmReadTransport("arbitrum"),
    [sepolia.id]: evmReadTransport("sepolia"),
    [arcTestnet.id]: evmReadTransport("arc-testnet"),
    [baseSepolia.id]: evmReadTransport("base-sepolia"),
    [arbitrumSepolia.id]: evmReadTransport("arbitrum-sepolia"),
  },
});

// Use the real page origin in the browser (where createAppKit consumes this),
// so the WalletConnect metadata.url matches the actual host on any deploy —
// no per-env config and no "metadata.url differs from page url" warning.
// Falls back to NEXT_PUBLIC_APP_URL during SSR (where window is undefined).
const appUrl =
  typeof window !== "undefined"
    ? window.location.origin
    : process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

export const metadata = {
  name: SITE_NAME,
  description: SITE_DESCRIPTION,
  url: appUrl,
  icons: [`${appUrl}/wallet-icon.png`],
};
