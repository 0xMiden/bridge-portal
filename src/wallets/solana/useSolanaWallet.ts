"use client";

import { useAppKitAccount, useAppKitProvider, useWalletInfo } from "@reown/appkit/react";
import { useAppKitConnection } from "@reown/appkit-adapter-solana/react";
import { solana } from "@reown/appkit/networks";
import { appKit } from "../AppKitProvider";
import { hasSolanaAccount, solanaPaymentMethod, type SolanaProvider } from "./solana-wallet";

export function useSolanaWallet(requirePayment: boolean) {
  const account = useAppKitAccount({ namespace: "solana" });
  const { walletProvider: provider } = useAppKitProvider<SolanaProvider>("solana");
  const { walletInfo: info } = useWalletInfo("solana");
  const { connection } = useAppKitConnection();
  const address = account.isConnected ? account.address ?? "" : "";
  const onMainnet = account.caipAddress === `${solana.caipNetworkId}:${address}` && hasSolanaAccount(provider, address);
  const valid = onMainnet && (!requirePayment || Boolean(connection && solanaPaymentMethod(provider)));
  const warning = !account.isConnected || valid ? "" : onMainnet
    ? "Connect a Solana wallet that supports payments." : "Connect a Solana mainnet account.";

  function assertAccount(reviewed: string) {
    const current = appKit.getAccount("solana");
    if (!current?.isConnected || current.caipAddress !== `${solana.caipNetworkId}:${reviewed}` ||
        appKit.getProvider("solana") !== provider || !hasSolanaAccount(provider, reviewed)) {
      throw new Error("Your Solana wallet changed. Connect the reviewed mainnet account and review again.");
    }
  }
  return { connected: account.isConnected, address, balanceAddress: onMainnet ? address : "", provider, connection, info, valid, warning, assertAccount };
}
