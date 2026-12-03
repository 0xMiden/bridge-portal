"use client";

import { FaucetMenu } from "./FaucetMenu";
import { useBridgeEnvironment, useNetworkSelectionLocked } from "./NetworkProvider";
import { NetworkSelect } from "./NetworkSelect";
import { ThemeToggle } from "./ThemeToggle";
import { HEADER_WALLET_SLOT_ID, PageHeader } from "./ui/PageLayout";

export function AppHeader() {
  const environment = useBridgeEnvironment();
  const networkDisabled = useNetworkSelectionLocked();
  return (
    <PageHeader compactLogo={environment === "testnet"}>
      <NetworkSelect disabled={networkDisabled} />
      {environment === "testnet" ? <FaucetMenu /> : null}
      {/* Testnet adds the faucet button, so on phones the Bread label shortens to "Connect". */}
      <div id={HEADER_WALLET_SLOT_ID} className="group/hw min-w-0 empty:hidden" data-compact={environment === "testnet" ? "" : undefined} />
      <ThemeToggle />
    </PageHeader>
  );
}
