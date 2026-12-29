import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { isQuoteReviewable, type TransferQuote } from "../../../bridge/core/quote";
import type { BridgeRoute } from "../../../bridge/core/routes";
import { sameTransferAccounts } from "../../../bridge/core/accounts";
import { validateTransferAmount } from "../../../bridge/core/rules";
import { isCircleSepoliaWithdrawal } from "../../../bridge/providers/xreserve/withdrawal";
import type { BridgeEnvironment } from "../../../config/environment";
import { deriveCtaState } from "../../lib/bridge-presentation";
import { preloadBridgeSubmission, submitBridgeTransfer } from "../../lib/bridge-submission";
import { errorMessage } from "../../lib/wallet-errors";
import { useActivityStore } from "../ActivityProvider";
import { useLockNetworkSelection } from "../NetworkProvider";
import { useBridgeQuote } from "./use-bridge-quote";
import type { BridgeWallets } from "./use-bridge-wallets";
import { useFastWithdrawal } from "./use-fast-withdrawal";

export interface ReviewedTransfer {
  route: BridgeRoute;
  amount: string;
  accounts: BridgeWallets["accounts"];
  quote?: TransferQuote;
}

type TransferState =
  | { status: "editing"; error: string }
  | { status: "preparing"; review: ReviewedTransfer; error: string }
  | { status: "reviewing"; review: ReviewedTransfer; error: string }
  | { status: "submitting"; review: ReviewedTransfer; phase: string; error: string };

/** Review and submission share one snapshot; cancelling discards only that snapshot. */
export function useBridgeTransfer(draft: { route: BridgeRoute; amount: string }, wallets: BridgeWallets,
  environment: BridgeEnvironment, showUnsavedReceipt: (id: string) => void) {
  const router = useRouter();
  const activities = useActivityStore();
  const lockNetworkSelection = useLockNetworkSelection();
  const [state, setState] = useState<TransferState>({ status: "editing", error: "" });
  const pending = useRef<AbortController | null>(null);
  const review = state.status === "editing" ? undefined : state.review;
  const { route, amount } = draft;
  const quote = useBridgeQuote(route, amount, wallets, review);
  const withdrawal = useFastWithdrawal(route, wallets);
  const isSubmitting = state.status === "submitting" || state.status === "preparing" || withdrawal.pending;
  const { midenAccount, externalAddress } = wallets.accounts;
  const walletsChanged = Boolean(review && !sameTransferAccounts(route, review.accounts, wallets.accounts));
  const action = deriveCtaState({
    mode: route.mode, amount, sourceTokenSymbol: route.source.symbol,
    sourceConnected: Boolean(route.mode === "receive" ? externalAddress : midenAccount),
    destinationConnected: Boolean(route.mode === "receive" ? midenAccount : externalAddress),
    insufficientBalance: quote.insufficientBalance,
    quoteLoading: quote.providers.loading && !quote.live,
    isSubmitting, submitPhase: state.status === "submitting" ? state.phase : state.status === "preparing" ? "Preparing quote…" : "", externalNetworkLabel: wallets.external.networkLabel,
  });
  const cta = action.action === "review" ? {
    ...action,
    label: quote.live ? "Review transfer" : "No quotes available",
    disabled: !quote.live || withdrawal.blocked,
    opensReview: Boolean(quote.live),
  } : action;

  useEffect(() => {
    if (Number(amount) > 0) preloadBridgeSubmission(route.provider);
  }, [amount, route.provider]);

  // Invalidate a pending confirmation even if the user later restores the old values.
  useLayoutEffect(() => () => { pending.current?.abort(); },
    [environment, route.id, amount, midenAccount, externalAddress]);

  function setError(error: string) {
    setState(current => ({ ...current, error }));
  }

  async function openReview() {
    if (state.status !== "editing" || pending.current || withdrawal.blocked) return;
    try { validateTransferAmount(route, amount); }
    catch (error) { setError(errorMessage(error)); return; }
    if (quote.capBlocked) {
      setError(quote.balanceCap.checking ? "" : quote.balanceCap.error);
      return;
    }
    if (!isQuoteReviewable(quote.live)) {
      setError("Refresh the quote before reviewing.");
      void quote.providers.refetch();
      return;
    }
    if (route.provider === "near") {
      const controller = new AbortController();
      pending.current = controller;
      const accounts = { ...wallets.accounts };
      setState({ status: "preparing", review: { route, amount, accounts }, error: "" });
      try {
        const { prepareNearTransfer } = await import("../../../bridge/providers/near/client");
        const prepared = await prepareNearTransfer({ route, amount, ...accounts }, controller.signal);
        controller.signal.throwIfAborted();
        setState({ status: "reviewing", review: { route, amount, accounts, quote: prepared }, error: "" });
      } catch (error) {
        setState({ status: "editing", error: controller.signal.aborted ? "Transfer details changed. Review again." : errorMessage(error) });
      } finally { pending.current = null; }
      return;
    }
    setState({
      status: "reviewing", error: "",
      review: { route, amount, accounts: wallets.accounts, quote: quote.live },
    });
  }

  function cancelReview() {
    setState(current => current.status === "reviewing" ? { status: "editing", error: "" } : current);
  }

  async function confirmReview() {
    if (state.status !== "reviewing" || pending.current) return;
    if (walletsChanged || quote.capBlocked || state.review.route.id !== route.id || state.review.amount !== amount || !isQuoteReviewable(state.review.quote)) {
      setState({ status: "editing", error: walletsChanged
        ? "Your connected wallet changed. Review the transfer again."
        : quote.capBlocked ? (quote.balanceCap.checking ? "" : quote.balanceCap.error) : "Transfer details changed or the quote expired. Review again." });
      return;
    }
    const reviewed = state.review;
    const confirmation = isCircleSepoliaWithdrawal(reviewed.route) ? new AbortController() : null;
    pending.current = confirmation;
    setState({ status: "submitting", review: reviewed, phase: "Checking withdrawal status…", error: "" });
    wallets.setError("");
    const midenAsset = wallets.miden.balance.balance;
    const unlockNetworkSelection = lockNetworkSelection();
    try {
      await withdrawal.verify();
      await submitBridgeTransfer({
        routeId: reviewed.route.id, environment, amount: reviewed.amount, quote: reviewed.quote,
        ...reviewed.accounts, reviewSignal: confirmation?.signal,
        insufficientBalance: quote.insufficientBalance, sourceBalance: wallets.external.balanceText,
        externalWallet: wallets.external,
        midenWallet: wallets.miden,
        midenAsset: midenAsset && midenAsset.amountRaw > 0n ? midenAsset : null,
      }, {
        openExternalWallet: wallets.openExternalWallet,
        verifyBalanceCap: quote.balanceCap.verifyBalanceCap,
        onError: setError,
        onSubmittingChange: submitting => setState(current => submitting
          ? { status: "submitting", review: reviewed, phase: "", error: current.error }
          : { status: "editing", error: current.error }),
        onPhaseChange: phase => setState(current => current.status === "submitting" ? { ...current, phase } : current),
        activities, showUnsavedReceipt, navigate: path => router.push(path),
      });
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setState(current => current.status === "submitting" ? { status: "editing", error: current.error } : current);
      pending.current = null;
      unlockNetworkSelection();
    }
  }

  async function retryBalanceCap() {
    setError("");
    try { await quote.balanceCap.refresh(); }
    catch (error) { setError(errorMessage(error)); }
  }

  async function disableWithdrawal() {
    if (!await withdrawal.disable()) return;
    setState({ status: "editing", error: "" });
    await quote.providers.refetch();
  }

  return {
    quote, cta, error: state.error, isSubmitting, walletsChanged, withdrawal, disableWithdrawal,
    review: state.status === "reviewing" ? state.review : undefined,
    openReview, cancelReview, confirmReview, retryBalanceCap, clearError: () => setError(""),
  };
}

export type BridgeTransfer = ReturnType<typeof useBridgeTransfer>;
