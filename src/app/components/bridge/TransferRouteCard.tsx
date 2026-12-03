import { Card } from "../ui/Card";
import { Button } from "../ui/Button";
import { RefreshCcw } from "lucide-react";
import type { ReactNode } from "react";
import type { BridgeDraft } from "./use-bridge-draft";
import type { BridgeTransfer } from "./use-bridge-transfer";

export function TransferRouteCard({ draft, transfer, onPrimaryAction, children }: {
  draft: BridgeDraft;
  transfer: Pick<BridgeTransfer, "quote" | "cta" | "isSubmitting">;
  onPrimaryAction: () => void;
  children?: ReactNode;
}) {
  const { route } = draft;
  const { quote, cta, isSubmitting } = transfer;
  const rowClasses = "flex items-baseline justify-between gap-3 py-3 mobile:py-2";
  const valueClasses = "min-w-0 text-right font-medium tabular-nums wrap-anywhere";

  return (
    <Card plain className="transfer-route-card" data-provider={route.provider} data-has-amount={quote.validation.valid} aria-label="Transfer route">
      <div className="transfer-route-details rounded-[30px] bg-field px-6 py-2 mobile:rounded-[22px] mobile:px-4 mobile:py-1" hidden={!quote.validation.valid || !quote.live}>
        <dl className="quote-summary text-base mobile:text-sm" aria-label="Route quote">
          <div className={rowClasses}>
            <dt className="shrink-0 font-medium text-muted-foreground">You send</dt>
            <dd className={valueClasses}>{draft.amount} {route.source.symbol}</dd>
          </div>
          <div className={rowClasses}>
            <dt className="shrink-0 font-medium text-muted-foreground">Network fee</dt>
            <dd className={valueClasses}>{quote.networkFee}</dd>
          </div>
          <div className={`${rowClasses} mt-1 border-t border-border pt-3.5 text-lg font-semibold mobile:text-[15px]`}>
            <dt className="shrink-0">You receive</dt>
            <dd className="min-w-0 text-right tabular-nums wrap-anywhere">{quote.received} {route.destination.symbol}</dd>
          </div>
        </dl>
      </div>
      <div className="primary-action-dock mt-4 mobile:mt-3 mobile:sticky mobile:top-[calc(100dvh-132px-env(safe-area-inset-bottom))] mobile:z-3">
        <Button variant="bridge" className="primary-button" type="button" onClick={onPrimaryAction}
          disabled={cta.disabled || Boolean(quote.validation.error) || (cta.action === "review" && quote.capBlocked)}>
          {cta.label}
          {isSubmitting ? <RefreshCcw size={18} className="animate-spin" aria-hidden="true" /> : null}
        </Button>
      </div>
      {children}
    </Card>
  );
}
