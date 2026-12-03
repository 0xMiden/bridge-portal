"use client";

import { bridgeProviders } from "../../bridge/providers/registry";
import { sameAsset } from "../../bridge/core/assets";
import { routesForEnvironment, routeEnvironment, type BridgeRoute } from "../../bridge/core/routes";
import { networkLabels } from "../lib/bridge-presentation";
import { NetworkLogo } from "./AssetLogo";
import { ListboxSelect } from "./ListboxSelect";

/** Miden stays fixed; the external chain only offers enabled bridge routes. */
export function ChainSelect({
  route,
  side,
  onSelectRoute,
}: {
  route: BridgeRoute;
  side: "source" | "destination";
  onSelectRoute: (route: BridgeRoute) => void;
}) {
  const asset = route[side];
  const routes = routesForEnvironment(routeEnvironment(route)).filter((option) => !option.disabled && option.mode === route.mode && !bridgeProviders[option.provider].disabled);
  const networks = [...new Set(routes.map((option) => option[side].network))];
  const label = networkLabels[asset.network];
  const menuLabel = side === "source" ? "Origin chain" : "Destination chain";

  if (asset.kind === "miden" || networks.length < 2) {
    // A fixed chain reads as the same pill as the selector, without the arrow.
    return <span className="inline-flex min-h-9.5 min-w-0 items-center gap-2 rounded-full bg-surface px-3.5 text-foreground shadow-[inset_0_0_0_1.5px_var(--border)] mobile:min-h-11 mobile:gap-1.5 mobile:bg-transparent mobile:px-0 mobile:shadow-none">
      <NetworkLogo network={asset.network} variant="fixed" />
      <strong className="text-sm/normal font-semibold">{label}</strong>
    </span>;
  }

  return (
    <ListboxSelect
      kind="chain"
      label={menuLabel}
      menuLabel={menuLabel}
      heading="Select network"
      value={asset.network}
      options={networks.map((network) => ({
        value: network,
        label: networkLabels[network],
        content: <><NetworkLogo network={network} variant="option" /><span>{networkLabels[network]}</span></>,
      }))}
      onChange={(network) => {
        const candidates = routes.filter((option) => option[side].network === network);
        const midenSide = side === "source" ? "destination" : "source";
        // Keep the Miden asset when the new chain supports it; otherwise use
        // the matching source symbol, then the chain's first enabled route.
        const next = candidates.find((option) => sameAsset(option[midenSide], route[midenSide]))
          ?? candidates.find((option) => option[side].symbol === asset.symbol)
          ?? candidates[0];
        if (next) onSelectRoute(next);
      }}
    >
      <NetworkLogo network={asset.network} variant="selector" />
      <span className="chain-select-label truncate mobile:whitespace-normal mobile:text-left mobile:text-[13px] mobile:leading-tight" title={label}>{label}</span>
    </ListboxSelect>
  );
}
