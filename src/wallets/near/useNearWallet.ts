"use client";

import { useEffect, useReducer } from "react";
import { useAppKitAccount, useAppKitProvider, useWalletInfo } from "@reown/appkit/react";
import { appKit } from "../AppKitProvider";
import { nearChainId, nearNamespace } from "./network";
import { nearPermissions, nearSigningMethod, type NearWalletProvider } from "./wallet";

export function useNearWallet(requireSigning: boolean) {
  const account = useAppKitAccount({ namespace: nearNamespace });
  const { walletProvider: provider } = useAppKitProvider<NearWalletProvider>(nearNamespace);
  const { walletInfo: info } = useWalletInfo(nearNamespace);
  const [, refresh] = useReducer(value => value + 1, 0);
  useEffect(() => {
    const events = ["session_update", "session_delete", "accountsChanged", "chainChanged"];
    events.forEach(event => provider?.on(event, refresh));
    // UniversalProvider can throw before forwarding a chain-scoped update. SignClient has already saved the new session.
    let active = true;
    const onClientUpdate = ({ topic }: { topic: string }) => {
      if (topic !== provider?.session?.topic) return;
      queueMicrotask(() => { if (active) refresh(); });
    };
    provider?.client?.events.prependListener("session_update", onClientUpdate);
    return () => {
      active = false;
      events.forEach(event => provider?.removeListener(event, refresh));
      provider?.client?.events.removeListener("session_update", onClientUpdate);
    };
  }, [provider]);

  const address = account.isConnected ? account.address ?? "" : "";
  const methods = nearPermissions(provider, address);
  const onMainnet = Boolean(methods && account.caipAddress === `${nearChainId}:${address}`);
  const valid = onMainnet && (!requireSigning || Boolean(nearSigningMethod(methods)));
  const warning = !account.isConnected || valid ? "" : onMainnet
    ? "Connect a NEAR wallet with transaction signing enabled." : "Connect a NEAR mainnet account.";
  const topic = provider?.session?.topic;
  function assertAccount(reviewed: string) {
    const current = appKit.getAccount(nearNamespace);
    if (!current?.isConnected || current.caipAddress !== `${nearChainId}:${reviewed}` ||
        appKit.getProvider(nearNamespace) !== provider || provider?.session?.topic !== topic || !nearPermissions(provider, reviewed)) {
      throw new Error("Your NEAR wallet changed. Reconnect and review the transfer again.");
    }
  }
  return { connected: account.isConnected, address, balanceAddress: onMainnet ? address : "", provider, info, valid, warning, assertAccount };
}
