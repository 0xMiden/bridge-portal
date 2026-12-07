"use client";

import { EmptyState, FormAlert } from "./ui/Feedback";

import { useLayoutEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { routesForEnvironment } from "../../bridge/core/routes";
import { bridgeProviders } from "../../bridge/providers/registry";
import type { BridgeEnvironment } from "../../config/environment";
import { errorMessage } from "../lib/wallet-errors";
import { selectedProviderQuote } from "../lib/provider-quotes";
import { useBridgeEnvironment } from "./NetworkProvider";
import { BridgeTabs } from "./bridge/BridgeTabs";
import { SwapPanels } from "./bridge/SwapPanels";
import { TransferReview } from "./bridge/TransferReview";
import { TransferRouteCard } from "./bridge/TransferRouteCard";
import { ProviderOptions } from "./ProviderOptions";
import { useBridgeDraft, type DraftAction } from "./bridge/use-bridge-draft";
import { useBridgeTransfer } from "./bridge/use-bridge-transfer";
import { useBridgeWallets } from "./bridge/use-bridge-wallets";
import { FastWithdrawalNotice } from "./bridge/FastWithdrawalNotice";

const ActivityDetail = dynamic(() => import("./ActivityDetail").then(module => module.ActivityDetail));

export function BridgeExperience() {
  const environment = useBridgeEnvironment();
  const [unsavedReceiptId, setUnsavedReceiptId] = useState<string>();
  if (unsavedReceiptId) return <ActivityDetail id={unsavedReceiptId} onLeave={() => setUnsavedReceiptId(undefined)} />;
  if (!routesForEnvironment(environment).some(route => !route.disabled && !bridgeProviders[route.provider].disabled)) {
    return (
      <EmptyState>
        <h2>No routes available</h2>
        <p>New transfers are currently unavailable on {environment}. Existing receipts remain accessible from their saved links.</p>
      </EmptyState>
    );
  }
  return <BridgeForm key={environment} environment={environment} showUnsavedReceipt={setUnsavedReceiptId} />;
}

function BridgeForm({ environment, showUnsavedReceipt }: { environment: BridgeEnvironment; showUnsavedReceipt: (id: string) => void }) {
  const { draft, dispatch } = useBridgeDraft(environment);
  const wallets = useBridgeWallets(draft.route);
  const transfer = useBridgeTransfer(draft, wallets, environment, showUnsavedReceipt);
  const panelsRef = useRef<HTMLDivElement>(null);
  const quotedRoute = selectedProviderQuote(draft.route, transfer.quote.providers.offers)?.route;
  const selectionLocked = Boolean(transfer.review) || transfer.isSubmitting;

  useLayoutEffect(() => {
    if (selectionLocked || !quotedRoute || quotedRoute.id === draft.route.id) return;
    // Keep the form, fees, review, and submission on the same quoted provider.
    dispatch({ type: "route", route: quotedRoute });
  }, [dispatch, draft.route.id, quotedRoute, selectionLocked]);

  function editDraft(action: DraftAction) {
    dispatch(action);
    transfer.clearError();
  }

  function connectMiden() {
    const button = panelsRef.current?.querySelector<HTMLButtonElement>('[data-wallet="miden"] .wallet-pill');
    button?.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    button?.focus();
    button?.click();
  }

  function handlePrimaryAction() {
    switch (transfer.cta.action) {
      case "connect-source":
        if (draft.route.mode === "receive") void wallets.openExternalWallet();
        else connectMiden();
        break;
      case "connect-destination":
        if (draft.route.mode === "receive") connectMiden();
        else void wallets.openExternalWallet();
        break;
      case "review":
        transfer.openReview();
        break;
    }
  }

  return (
    <>
      {wallets.miden.error ? <FormAlert className="topbar-error mx-auto w-full max-w-137 text-center" role="alert">{errorMessage(wallets.miden.error)}</FormAlert> : null}
      <section className="swap-stage mx-auto mt-6 flex w-full max-w-137 flex-col items-center gap-4 pb-10 mobile:mt-4">
          <h1 className="sr-only">Miden Bridge</h1>
          <BridgeTabs environment={environment}>
            <SwapPanels draft={draft} wallets={wallets} transfer={transfer} panelsRef={panelsRef} onChange={editDraft} />
            <FastWithdrawalNotice key={`${draft.route.id}:${wallets.accounts.externalAddress}`} withdrawal={transfer.withdrawal}
              symbol={draft.route.source.symbol} disabled={selectionLocked} onDisable={transfer.disableWithdrawal} />
            {transfer.quote.validation.valid ? (
              <ProviderOptions route={draft.route} offers={transfer.quote.providers.offers}
                ready={transfer.quote.providers.ready} loading={transfer.quote.providers.loading}
                onRetry={() => { void transfer.quote.providers.refetch(); }}
                onSelect={route => editDraft({ type: "route", route })} />
            ) : null}
            <TransferRouteCard draft={draft} transfer={transfer} onPrimaryAction={handlePrimaryAction}>
              {transfer.review ? (
                <TransferReview review={transfer.review} quote={transfer.quote} walletsChanged={transfer.walletsChanged}
                  onCancel={transfer.cancelReview} onConfirm={transfer.confirmReview} />
              ) : null}
            </TransferRouteCard>
          </BridgeTabs>
      </section>
    </>
  );
}
