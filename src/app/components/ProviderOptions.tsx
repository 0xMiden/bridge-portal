import { LoaderCircle } from "lucide-react";
import { useId } from "react";
import type { BridgeRoute } from "../../bridge/core/routes";
import type { TransferQuote } from "../../bridge/core/quote";
import { bridgeProviders, directionFor } from "../../bridge/providers/registry";
import { selectedProviderQuote, type ProviderQuote } from "../lib/provider-quotes";
import { ProviderLogo } from "./ProviderLogo";
import { InfoTip } from "./InfoTip";
import { Card } from "./ui/Card";

export function ProviderOptions({ route, offers, ready, loading, onRetry, onSelect }: {
  route: BridgeRoute;
  offers: ProviderQuote[];
  ready: boolean;
  loading: boolean;
  onRetry: () => void;
  onSelect: (route: BridgeRoute) => void;
}) {
  const groupId = useId();
  const selectedOffer = ready ? selectedProviderQuote(route, offers) : undefined;
  const selectedRoute = selectedOffer?.route ?? route;
  const selectedPolicy = directionFor(selectedRoute).fees(selectedRoute);
  const selectable = ready && offers.length > 1;
  // Two routes sit side by side; three sit three across and scroll sideways on a phone.
  const columns = !ready || offers.length < 2 ? "" : offers.length === 2 ? "grid-cols-2"
    : "grid-cols-3 mobile:snap-x mobile:snap-mandatory mobile:grid-cols-[repeat(3,62%)] mobile:overflow-x-auto [&>*]:snap-start";

  return (
    <Card plain className="provider-card" aria-labelledby={`${groupId}-label`} aria-busy={loading}>
      <div className="mx-1.5 mb-3 flex items-center justify-between gap-3 mobile:mx-1 mobile:mb-2">
        <h2 id={`${groupId}-label`} className="text-base font-medium text-foreground">Choose your route</h2>
        <span className="flex items-center gap-2">
          {loading ? <LoaderCircle size={16} className="animate-spin text-muted-foreground" role="status" aria-label="Fetching quotes" /> : null}
          {selectedOffer || !ready ? <InfoTip label={selectedPolicy.warning} /> : null}
        </span>
      </div>
      {ready && !offers.length ? (
        <div className="flex min-h-16 items-center justify-between gap-3 rounded-3xl bg-field px-5 text-sm">
          <span role="status" className="text-muted-foreground">{loading ? "Fetching quotes…" : "No quotes available"}</span>
          {!loading ? <button type="button" className="min-h-11 font-semibold text-accent-foreground underline underline-offset-3" onClick={onRetry}>Retry</button> : null}
        </div>
      ) : (
        <fieldset className={`grid gap-3 mobile:gap-2 ${columns}`} aria-label="Compatible providers">
          {ready ? offers.map(offer => (
            <ProviderRouteOption key={offer.route.id} route={offer.route} quote={offer.quote}
              selected={offer.route.id === selectedRoute.id} selectable={selectable} groupId={groupId} onSelect={onSelect} />
          )) : <ProviderRouteOption route={route} selected={false} selectable={false} groupId={groupId} onSelect={onSelect} />}
        </fieldset>
      )}
    </Card>
  );
}

function ProviderRouteOption({ route, quote, selected, selectable, groupId, onSelect }: {
  route: BridgeRoute;
  quote?: TransferQuote;
  selected: boolean;
  selectable: boolean;
  groupId: string;
  onSelect: (route: BridgeRoute) => void;
}) {
  const policy = directionFor(route).fees(route);
  const provider = bridgeProviders[route.provider];
  const detailsId = `${groupId}-${route.id}`;
  const Option = selectable ? "label" : "div";

  return (
    <Option className={`provider-option relative min-w-0 ${selectable ? "cursor-pointer" : ""}`}>
      {selectable ? <input type="radio" className="peer sr-only" name={groupId} value={route.id}
        checked={selected} aria-label={provider.label} aria-describedby={detailsId}
        onChange={() => onSelect(route)} /> : null}
      <span className={`flex h-full flex-col rounded-3xl p-5 transition-colors mobile:rounded-[18px] mobile:px-3.5 mobile:py-3
        peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent-foreground
        ${selected ? "bg-surface shadow-[inset_0_0_0_1.5px_var(--accent)]" : "bg-field"}
        ${selectable && !selected ? "hover:bg-surface-muted" : ""}`}>
        <span id={detailsId} className="grid min-w-0 gap-3.5 mobile:gap-2">
          <span className="flex min-w-0 items-center gap-2.5">
            <ProviderLogo provider={route.provider} />
            <strong className={`${selected || !quote ? "selected-provider " : ""}min-w-0 flex-1 truncate text-base font-medium`}>{provider.label}</strong>
            {selected || selectable ? <span className={`size-5 shrink-0 rounded-full mobile:size-4.5
              ${selected ? "bg-accent" : "shadow-[inset_0_0_0_1.5px_var(--border-strong)]"}`} aria-hidden="true" /> : null}
          </span>
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
            {quote ? <span className="sr-only">You receive</span> : null}
            <span className={`provider-amount min-w-0 text-[28px]/[1.1] font-semibold tracking-[-0.03em] tabular-nums wrap-anywhere mobile:text-[22px]/[1.1] ${quote ? "" : "text-muted-foreground"}`}>{quote?.received ?? "—"}</span>
            <span className="text-sm font-medium text-muted-foreground">{route.destination.symbol}</span>
          </span>
          <span className={`provider-eta inline-flex h-6 items-center justify-self-start rounded-md bg-surface-strong px-2 text-[13px] font-medium whitespace-nowrap tabular-nums mobile:h-5.5 mobile:px-1.5 mobile:text-xs text-muted-foreground`}>
            <span className="sr-only">Estimated time: </span>{policy.showEta ? policy.eta : "Varies"}
          </span>
        </span>
      </span>
    </Option>
  );
}
