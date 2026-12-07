import { sameTransferAccounts } from "../../bridge/core/accounts";
import { validateBridgeWallet } from "../../wallets/bridge-wallet";
import { configKey } from "../../config/bridge-config";
import { assertMidenAccountNetwork } from "../../wallets/miden/network";
import { validateTransferAmount } from "../../bridge/core/rules";
import { isQuoteReviewable } from "../../bridge/core/quote";
import { findBridgeRoute, routeEnvironment } from "../../bridge/core/routes";
import type { Activity, BridgeProvider } from "../../bridge/core/models";
import type { TransferSubmission, SubmissionEffects } from "../../bridge/core/submission";
import { bridgeProviders, directionFor } from "../../bridge/providers/registry";
import { createActivity } from "./bridge-presentation";
import { errorMessage } from "./wallet-errors";

const preloaded = new Map<BridgeProvider, Promise<unknown>>();

export function preloadBridgeSubmission(provider: BridgeProvider) {
  if (!preloaded.has(provider)) {
    preloaded.set(
      provider,
      bridgeProviders[provider].load().catch(() => {
        preloaded.delete(provider);
      }),
    );
  }
}

export type { TransferSubmission, SubmissionEffects } from "../../bridge/core/submission";

/** Wallet lifecycle, receipt publication and errors are identical for all adapters. */
export async function submitBridgeTransfer(
  input: TransferSubmission,
  effects: SubmissionEffects,
): Promise<void> {
  const route = findBridgeRoute(input.routeId);
  if (!route || route.disabled || routeEnvironment(route) !== (input.environment ?? "testnet")) {
    effects.onError("This route isn't available in this build.");
    return;
  }
  try {
    validateTransferAmount(route, input.amount);
    assertMidenAccountNetwork(input.midenAccount, routeEnvironment(route));
  } catch (error) {
    effects.onError(errorMessage(error));
    return;
  }
  if (input.insufficientBalance) {
    effects.onError(
      `Not enough ${route.source.symbol} — this wallet holds ${input.sourceBalance}. Lower the amount.`,
    );
    return;
  }
  if (!input.midenWallet.connected || !input.midenWallet.address) {
    effects.onError("Connect your Bread wallet before transferring.");
    return;
  }

  let recorded: Activity | undefined;
  let receiptNavigation: Promise<void> | undefined;
  const update = (patch: Partial<Activity>) => {
    if (!recorded) return;
    recorded = effects.activities.patch(recorded.id, patch) ?? recorded;
  };
  const nearFundingAccount = route.source.kind === "nep141" ? input.externalAddress : undefined;
  async function saveReceipt(id: string) {
    const saved = await effects.activities.sync?.(id, nearFundingAccount);
    const receipt = effects.activities.get?.(id);
    if (!saved || !receipt || receipt.unsavedChanges) throw new Error("Save this receipt before opening the wallet. Storage is unavailable.");
    return receipt.activity;
  }
  effects.onSubmittingChange(true);
  try {
    if (!validateBridgeWallet(route, input)) {
      await effects.openExternalWallet();
      return;
    }
    if (input.midenAccount !== input.midenWallet.address) {
      throw new Error("Your connected wallet changed. Review the transfer again.");
    }
    const { flows } = await bridgeProviders[route.provider].load();
    const requiresQuote = directionFor(route).fees(route).requiresQuote;
    if (requiresQuote) {
      const quote = input.quote;
      if (
        !isQuoteReviewable(quote) ||
        quote.request.routeId !== route.id ||
        configKey(quote.request.recovery) !== configKey(route.recovery) ||
        quote.request.amount !== input.amount ||
        !sameTransferAccounts(route, quote.request, input)
      ) {
        throw new Error("Refresh and review the quote before sending.");
      }
    }
    if (route.mode === "receive") {
      if (!effects.verifyBalanceCap) {
        throw new Error("Unable to verify the $1,232.462 balance limit. Refresh the page and try again.");
      }
      await effects.verifyBalanceCap(route, input.amount, input.midenAccount);
    }
    // Account and price reads can outlast a reviewed quote's validity window.
    if (requiresQuote && !isQuoteReviewable(input.quote)) {
      throw new Error("Refresh and review the quote before sending.");
    }
    await flows[route.mode].submit({
      input,
      route,
      phase: effects.onPhaseChange,
      update,
      findActivity: async id => {
        const complete = await effects.activities.sync?.(id, nearFundingAccount);
        const known = effects.activities.get?.(id)?.activity;
        if (!complete && (!known?.near || known.near.submission === "prepared")) {
          throw new Error("Storage is unavailable. The existing receipt could not be checked.");
        }
        return known;
      },
      findActivities: async id => {
        if (!effects.activities.sync || !effects.activities.getSnapshot || !await effects.activities.sync(id, nearFundingAccount)) {
          throw new Error("Storage is unavailable. Existing NEAR receipts could not be checked.");
        }
        return effects.activities.getSnapshot().receipts.map(receipt => receipt.activity);
      },
      persist: async patch => {
        if (!effects.activities.get || !effects.activities.sync) throw new Error("Receipt storage is unavailable. Do not submit this transfer.");
        const firstSave = !recorded;
        if (!recorded) recorded = (await effects.activities.record(createActivity(route, input.amount, patch))).activity;
        else update(patch);
        recorded = await saveReceipt(recorded.id);
        if (firstSave) effects.navigate(`/activity/${recorded.id}`);
        return recorded;
      },
      persistActivity: async (id, patch) => {
        effects.activities.patch(id, patch);
        return saveReceipt(id);
      },
      record: (patch) => {
        if (recorded) {
          update(patch);
          return;
        }
        recorded = createActivity(route, input.amount, patch);
        // Wallet and solver callbacks can be synchronous. Open the receipt after
        // its write settles, while the provider can continue observing the transfer.
        receiptNavigation = effects.activities.record(recorded).then(({ activity, unsavedChanges }) => {
          if (unsavedChanges) effects.showUnsavedReceipt(activity.id);
          else effects.navigate(`/activity/${activity.id}`);
        });
      },
    });
  } catch (error) {
    // An RPC/solver outage after broadcast is not proof that the transfer failed.
    effects.onError(
      recorded?.near?.submission === "declined" ? "Cancelled in your wallet."
        : recorded?.near?.submission === "not_sent" ? errorMessage(error)
        : recorded?.near?.submission === "prepared" ? `Transfer was not sent. Keep its prepared receipt. ${errorMessage(error)}`
        : recorded?.near?.submission === "attempted" ? `Check the wallet request and keep its receipt. Do not submit again. ${errorMessage(error)}` : recorded
        ? `Transfer submitted. Keep its receipt; do not submit again. ${errorMessage(error)}`
        : errorMessage(error),
    );
  } finally {
    await receiptNavigation;
    effects.onSubmittingChange(false);
    effects.onPhaseChange("");
  }
}
