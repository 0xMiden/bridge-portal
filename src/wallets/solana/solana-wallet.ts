import type { Provider } from "@reown/appkit-adapter-solana";
import { solana } from "@reown/appkit/networks";

type StandardAccount = { address: string; chains: readonly string[]; features: readonly string[] };
export type SolanaProvider = Pick<Provider, "publicKey" | "signAndSendTransaction" | "sendTransaction" | "type"> & {
  wallet?: { accounts: readonly StandardAccount[]; features: Readonly<Record<string, unknown>> };
  session?: { namespaces: Record<string, { methods: string[]; accounts: string[] }> };
};

export function hasSolanaAccount(provider: SolanaProvider | undefined, address: string) {
  if (!address || provider?.publicKey?.toBase58() !== address) return false;
  if (provider.wallet) return provider.wallet.accounts.some(account =>
    account.address === address && account.chains.includes("solana:mainnet"));
  if (provider.type === "WALLET_CONNECT") return provider.session?.namespaces.solana?.accounts.some(account =>
    account === `${solana.caipNetworkId}:${address}` || account === `${solana.deprecatedCaipNetworkId}:${address}`);
  return true;
}

/** Reown connectors expose both methods even when the underlying wallet supports only one. */
export function solanaPaymentMethod(provider?: SolanaProvider) {
  if (!provider) return;
  const standardAccount = provider.wallet?.accounts.find(account => account.address === provider.publicKey?.toBase58());
  function supports(method: "signAndSendTransaction" | "signTransaction") {
    if (provider?.wallet) {
      const feature = `solana:${method}`;
      return feature in provider.wallet.features && standardAccount?.features.includes(feature);
    }
    if (provider?.type === "WALLET_CONNECT") return provider.session?.namespaces.solana?.methods.includes(`solana_${method}`);
    return true;
  }
  if (typeof provider.signAndSendTransaction === "function" && supports("signAndSendTransaction")) return "signAndSendTransaction";
  if (typeof provider.sendTransaction === "function" && supports("signTransaction")) return "sendTransaction";
}
