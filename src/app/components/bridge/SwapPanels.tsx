import { Card } from "../ui/Card";
import { WalletButton } from "../../../wallets/WalletMenu";
import { FormAlert } from "../ui/Feedback";
import { ArrowDown, RefreshCcw } from "lucide-react";
import dynamic from "next/dynamic";
import { useLayoutEffect, useRef, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { flowModes } from "../../../bridge/core/models";
import { reverseBridgeRoute } from "../../../bridge/core/routes";
import { bridgeProviders } from "../../../bridge/providers/registry";
import { animateWithMotionPreference, standardEase } from "../../lib/motion";
import { ChainSelect } from "../ChainSelect";
import { FiatAmount } from "../FiatAmount";
import { TokenSelect } from "../TokenSelect";
import { HEADER_WALLET_SLOT_ID } from "../ui/PageLayout";
import { EvmWalletControl } from "./EvmWalletControl";
import type { BridgeDraft, DraftAction } from "./use-bridge-draft";
import type { BridgeTransfer } from "./use-bridge-transfer";
import type { BridgeWallets } from "./use-bridge-wallets";

const MidenWalletButton = dynamic(
  () => import("../../../wallets/miden/MidenWalletButton").then(mod => mod.MidenWalletButton),
  {
    ssr: false,
    loading: () => (
      <WalletButton type="button" showChevron={false} disabled>
        <span className="truncate">Loading</span>
      </WalletButton>
    ),
  },
);

export function SwapPanels({ draft, wallets, transfer, panelsRef, onChange }: {
  draft: BridgeDraft;
  wallets: BridgeWallets;
  transfer: Pick<BridgeTransfer, "quote" | "error" | "retryBalanceCap">;
  panelsRef: RefObject<HTMLDivElement | null>;
  onChange: (action: DraftAction) => void;
}) {
  const { route } = draft;
  const { quote } = transfer;
  const reverse = reverseBridgeRoute(route);
  const unavailableReason = bridgeProviders[route.provider].unavailableReason;
  const cardRef = useRef<HTMLElement>(null);
  const previousRoute = useRef(route.id);
  useLayoutEffect(() => {
    if (previousRoute.current === route.id) return;
    previousRoute.current = route.id;
    const root = cardRef.current;
    if (!root) return;
    return animateWithMotionPreference(() => Array.from(root.querySelectorAll(".swap-box > *"), element =>
      element.animate([{ opacity: 0.6 }, { opacity: 1 }], { duration: 360, easing: standardEase }),
    ));
  }, [route.id]);

  return (
    <Card plain className="swap-card" data-provider={route.provider} aria-label="Miden bridge" ref={cardRef}>
      {wallets.error ? <FormAlert compact role="alert">{wallets.error}</FormAlert> : null}
      <div className="mode-switch grid h-14 grid-cols-2 rounded-full bg-field mobile:h-11" role="group" aria-label="Cross-chain direction" data-active={route.mode}>
        {flowModes.map(mode => (
          <button className="rounded-full text-lg/normal font-medium text-muted-foreground transition-colors hover:text-foreground mobile:text-[15px]/normal
            aria-pressed:bg-brand aria-pressed:font-semibold aria-pressed:text-white" key={mode} type="button" aria-pressed={mode === route.mode}
            disabled={mode !== route.mode && !reverse}
            title={mode !== route.mode && !reverse ? unavailableReason : undefined}
            onClick={() => onChange({ type: "mode", mode })}>
            {mode === "receive" ? "Deposit" : "Withdraw"}
          </button>
        ))}
      </div>
      <div className="swap-panels relative mt-6 grid gap-2 mobile:mt-3" ref={panelsRef}>
        {(["source", "destination"] as const).map(side => (
          <TransferPanel key={route[side].kind === "miden" ? "miden" : "evm"} side={side} draft={draft} wallets={wallets} quote={quote} onChange={onChange} />
        ))}
      </div>
      {quote.amountError ? <FormAlert id="amount-error">{quote.amountError}</FormAlert>
        : transfer.error ? <FormAlert role="alert">{transfer.error}</FormAlert> : null}
      {quote.balanceCap.enabled && !quote.balanceCap.checking && quote.balanceCap.status === "unavailable" && quote.validation.valid ? (
        <div id="balance-cap-status" className="mt-4 mx-0.5 text-sm text-muted-foreground wrap-anywhere">
          <button type="button" className="mt-1 block min-h-11 p-0 font-semibold text-foreground underline underline-offset-3 hover:text-accent-foreground" onClick={transfer.retryBalanceCap}>Retry balance check</button>
        </div>
      ) : null}
    </Card>
  );
}

function TransferPanel({ side, draft, wallets, quote, onChange }: {
  side: "source" | "destination";
  draft: BridgeDraft;
  wallets: BridgeWallets;
  quote: BridgeTransfer["quote"];
  onChange: (action: DraftAction) => void;
}) {
  const { route, amount } = draft;
  const isSource = side === "source";
  const isMiden = route[side].kind === "miden";
  const reverse = reverseBridgeRoute(route);
  const unavailableReason = bridgeProviders[route.provider].unavailableReason;
  const selectRoute = (next: BridgeDraft["route"]) => onChange({ type: "route", route: next });
  const amountClasses = "block w-full min-w-0 truncate bg-transparent text-[54px]/none font-semibold tracking-[-0.045em] outline-none focus-visible:outline-none mobile:text-[40px]/[1.1]";
  return (
    <div className="swap-box relative grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-3 rounded-[20px] border border-border bg-surface p-6 shadow-[0_1px_2px_rgba(0,0,0,0.05)] mobile:gap-x-2 mobile:gap-y-0 mobile:rounded-[22px] mobile:px-4 mobile:pt-1.5 mobile:pb-3" data-side={side}>
      <div className="swap-box-head col-start-1 row-start-1 flex min-h-10 min-w-0 flex-wrap items-center gap-2.5 text-base/normal font-semibold text-muted-foreground mobile:min-h-11 mobile:flex-nowrap mobile:gap-2 mobile:text-sm">
        <span>{isSource ? "From" : "To"}</span>
        <span className="h-3.75 w-0.5 rounded-xs bg-accent mobile:h-3" aria-hidden="true" />
        <ChainSelect route={route} side={side} onSelectRoute={selectRoute} />
      </div>
      {isMiden ? <HeaderWallet><MidenWalletButton /></HeaderWallet> : (
        <div className="panel-wallet col-start-2 row-start-1 min-w-0 max-w-43 justify-self-end mobile:[&_.wallet-pill]:min-h-9 mobile:[&_.wallet-pill]:px-2.5 mobile:[&_.wallet-pill>svg:last-child]:hidden" data-wallet="evm">
          <EvmWalletControl wallet={wallets.evm} onConnect={wallets.openEvmWallet} onError={wallets.setError} />
        </div>
      )}
      {isSource ? (
        <label className="col-start-1 row-start-2 min-w-0">
          <input className={amountClasses} aria-label="Amount" aria-invalid={Boolean(quote.amountError)}
            aria-describedby={quote.amountError ? "amount-error" : undefined}
            inputMode="decimal" placeholder="0" value={amount}
            onChange={event => onChange({ type: "amount", amount: event.target.value })} />
        </label>
      ) : (
        <div className="readonly-amount col-start-1 row-start-2 min-w-0" aria-label="Expected received"><strong className={amountClasses}>{quote.received}</strong></div>
      )}
      <div className="col-start-2 row-start-2 min-w-0 justify-self-end">
        <TokenSelect route={route} side={side} onSelectRoute={selectRoute} />
      </div>
      <div className="col-span-2 row-start-3 flex min-h-5 items-center justify-between gap-2 mobile:mt-1">
        <FiatAmount amount={isSource ? amount : quote.received} symbol={route[side].symbol} />
        <small className="balance-line flex min-w-0 max-w-3/4 items-center justify-end gap-1.5 text-base/normal text-muted-foreground mobile:text-sm/normal">{isMiden ? <MidenBalance wallet={wallets.miden} /> : <EvmBalance wallet={wallets.evm} />}</small>
      </div>
      {isSource ? (
        <button className="swap-divider absolute -bottom-6 left-1/2 z-2 grid size-10 -translate-x-1/2 place-items-center rounded-full border border-border bg-surface dark:border-border-strong dark:bg-surface-strong mobile:-bottom-[26px] mobile:size-11
          enabled:hover:border-accent enabled:hover:text-accent-foreground disabled:text-muted-foreground" type="button" aria-label="Reverse transfer direction" disabled={!reverse}
          title={!reverse ? unavailableReason : "Reverse transfer direction"}
          onClick={() => onChange({ type: "mode", mode: route.mode === "receive" ? "send" : "receive" })}>
          <ArrowDown size={20} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

const subscribeNever = () => () => undefined;

/** The Bread wallet button lives in the page header; the slot exists once the header has mounted. */
function HeaderWallet({ children }: { children: ReactNode }) {
  const slot = useSyncExternalStore(subscribeNever, () => document.getElementById(HEADER_WALLET_SLOT_ID), () => null);
  return slot ? createPortal(<div className="panel-wallet min-w-0 max-w-60 [&_.wallet-pill]:min-h-9.5 [&_.wallet-pill]:gap-2 [&_.wallet-pill]:border-[1.5px] [&_.wallet-pill]:px-3.5 [&_.wallet-pill]:text-sm [&_.wallet-pill]:font-semibold mobile:[&_.wallet-pill]:min-h-10 mobile:[&_.wallet-pill]:px-3 mobile:[&_.wallet-pill]:text-[13px] mobile:[&_.wallet-pill>svg:last-child]:hidden" data-wallet="miden">{children}</div>, slot) : null;
}

function EvmBalance({ wallet }: { wallet: BridgeWallets["evm"] }) {
  if (!wallet.connected) return null;
  if (wallet.balance.balance) return <>Available {wallet.balanceText}</>;
  if (wallet.balanceUnavailable) return <>Balance unavailable</>;
  return <><span aria-hidden="true">Available</span><span className="h-3 w-12 rounded bg-border-strong" role="status"><span className="sr-only">Loading {wallet.token?.symbol} balance…</span></span></>;
}

function MidenBalance({ wallet }: { wallet: BridgeWallets["miden"] }) {
  if (!wallet.connected) return null;
  if (wallet.balance.balance) return (
    <>
      Available {wallet.balanceText}
      <button type="button" className="-mx-3 -my-3 grid size-11 shrink-0 place-items-center rounded-md hover:text-foreground" onClick={() => void wallet.balance.refresh().catch(() => {})}
        disabled={wallet.balance.loading} aria-label="Refresh Miden balance" title="Refresh Miden balance">
        <RefreshCcw size={12} aria-hidden="true" />
      </button>
    </>
  );
  if (!wallet.balance.error) return <>Available Syncing…</>;
  return <button type="button" className="min-h-11 rounded-md hover:bg-surface-muted" onClick={() => void wallet.balance.show().catch(() => {})}>Balance unavailable · Retry</button>;
}
