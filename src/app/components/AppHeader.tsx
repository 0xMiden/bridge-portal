"use client";

import { FaucetMenu } from "./FaucetMenu";
import { useBridgeEnvironment, useNetworkSelectionLocked } from "./NetworkProvider";
import { NetworkSelect } from "./NetworkSelect";
import { ThemeToggle } from "./ThemeToggle";
import { HEADER_WALLET_SLOT_ID, PageHeader } from "./ui/PageLayout";
import { LifeBuoy } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";

export function AppHeader() {
  const environment = useBridgeEnvironment();
  const networkDisabled = useNetworkSelectionLocked();
  const pathname = usePathname();
  return (
    <PageHeader compactLogo={environment === "testnet"} navigation={
      <nav className="flex mobile:flex-1" aria-label="Main navigation">
        {/* Reads as a third tab: beside Bridge / Activity on desktop, in the bottom bar on phones. */}
        <Link href="/recovery" aria-current={pathname === "/recovery" ? "page" : undefined}
          className="inline-flex min-h-18 items-center text-[17px] font-semibold text-muted-foreground hover:text-foreground aria-[current=page]:text-foreground mobile:min-h-16 mobile:w-full mobile:flex-col mobile:justify-center mobile:gap-1 mobile:text-xs">
          <LifeBuoy className="hidden mobile:block" size={22} aria-hidden="true" />
          Recovery
        </Link>
      </nav>
    }>
      <NetworkSelect disabled={networkDisabled} />
      {environment === "testnet" ? <FaucetMenu /> : null}
      {/* Testnet adds the faucet button, so on phones the Bread label shortens to "Connect". */}
      <div id={HEADER_WALLET_SLOT_ID} className="group/hw min-w-0 empty:hidden" data-compact={environment === "testnet" ? "" : undefined} />
      <ThemeToggle />
    </PageHeader>
  );
}
