import { useState } from "react";
import { useAppKit, useAppKitAccount, useAppKitProvider, useWalletInfo } from "@reown/appkit/react";
import { useEvmBalance, useMidenBalance } from "../../../bridge/BalanceProvider";
import { externalAsset, type BridgeRoute } from "../../../bridge/core/routes";
import { isEvmAsset } from "../../../bridge/core/assets";
import { evmNetworks } from "../../../config/evm-networks";
import type { EvmProvider } from "../../../wallets/evm/evm-wallet";
import { useMidenWallet } from "../../../wallets/miden/useMidenWallet";
import { useBitcoinWallet } from "../../../wallets/bitcoin/useBitcoinWallet";
import { useNearWallet } from "../../../wallets/near/useNearWallet";
import { nearNamespace } from "../../../wallets/near/network";
import { nearExplorer } from "../../../bridge/near/chain";
import { useSolanaWallet } from "../../../wallets/solana/useSolanaWallet";
import { bitcoinExplorer, solanaExplorer } from "../../lib/bridge-presentation";
import { errorMessage } from "../../lib/wallet-errors";

function compactTokenAmount(value: string) {
  if (Number(value) > 0 && Number(value) < 0.0001) return "<0.0001";
  const [whole, fraction = ""] = value.split(".");
  const compactFraction = fraction.slice(0, 4).replace(/0+$/, "");
  return compactFraction ? `${whole}.${compactFraction}` : whole;
}

/** Shared wallet accounts and route balances used by the panels and submission. */
export function useBridgeWallets(route: BridgeRoute) {
  const { open } = useAppKit();
  const { address, isConnected } = useAppKitAccount({ namespace: "eip155" });
  const { walletProvider } = useAppKitProvider<EvmProvider>("eip155");
  const { walletInfo } = useWalletInfo("eip155");
  const miden = useMidenWallet();
  const [error, setError] = useState("");
  const bitcoinWallet = useBitcoinWallet(route.source.network === "bitcoin");
  const solanaWallet = useSolanaWallet(route.source.network === "solana");
  const nearWallet = useNearWallet(route.source.network === "near");
  const asset = externalAsset(route);
  const evmAddress = isConnected && address ? address : "";
  const midenAccount = miden.connected ? miden.address : "";
  const midenToken = [route.source, route.destination].find(asset => asset.kind === "miden");
  const evmToken = isEvmAsset(asset) ? asset : undefined;
  const midenBalance = useMidenBalance(midenAccount, midenToken);
  const evmBalance = useEvmBalance(evmAddress, evmToken);
  const evmBalanceLabel = evmBalance.balance
    ? `${compactTokenAmount(evmBalance.balance.balance)} ${evmBalance.balance.symbol}` : "";
  const balanceUnavailable = Boolean(evmBalance.error) && !evmBalance.loading;
  const evmBalanceText = evmAddress ? evmBalanceLabel || (balanceUnavailable ? "Balance unavailable" : "Loading balance…") : "Not connected";

  function externalWallet() {
    const balance = { balance: undefined, balanceText: "", balanceUnavailable: false };
    if (asset.network === "near") return {
      ...nearWallet, ...balance, family: "near" as const, namespace: nearNamespace,
      networkLabel: "NEAR", explorer: nearExplorer,
    };
    if (asset.network === "solana") return {
      ...solanaWallet, ...balance, family: "solana" as const, namespace: "solana" as const,
      networkLabel: "Solana", explorer: solanaExplorer,
    };
    if (asset.network === "bitcoin") return {
      ...bitcoinWallet, ...balance, family: "bitcoin" as const, namespace: "bip122" as const,
      networkLabel: "Bitcoin", explorer: bitcoinExplorer,
    };
    if (!evmToken) throw new Error("Unsupported wallet network.");
    return {
      family: "evm" as const, namespace: "eip155" as const, connected: Boolean(evmAddress), address: evmAddress,
      provider: walletProvider, info: walletInfo, network: evmNetworks[evmToken.network],
      networkLabel: evmNetworks[evmToken.network].name, explorer: evmNetworks[evmToken.network].blockExplorers.default,
      balance: evmBalance, balanceText: evmBalanceText, balanceUnavailable, warning: "",
    };
  }
  const external = externalWallet();

  async function openExternalWallet() {
    setError("");
    try { await open({ view: "Connect", namespace: external.namespace }); }
    catch (cause) { setError(errorMessage(cause)); }
  }

  return {
    external,
    accounts: { midenAccount, externalAddress: external.family !== "evm" && !external.valid ? "" : external.address },
    miden: {
      ...miden, address: midenAccount, balance: midenBalance,
      balanceText: !miden.connected ? "Not connected" : midenBalance.balance && midenToken
        ? `${compactTokenAmount(midenBalance.balance.balance)} ${midenToken.symbol}` : "Syncing…",
    },
    error, setError, openExternalWallet,
  };
}

export type BridgeWallets = ReturnType<typeof useBridgeWallets>;
