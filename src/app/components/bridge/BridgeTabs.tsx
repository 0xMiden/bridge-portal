import { Card } from "../ui/Card";
import { ActivityRow, ActivitySection } from "../ActivityRow";
import { Button } from "../ui/Button";
import { ArrowLeftRight, Clock } from "lucide-react";
import { useLayoutEffect, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useSearchParams } from "next/navigation";
import type { BridgeEnvironment } from "../../../config/environment";
import { useActivitySnapshot } from "../ActivityProvider";
import { ActivityStack } from "../ActivityStack";
import { useActivityNavigation } from "../ActivityNavigationProvider";
import { HEADER_TABS_SLOT_ID } from "../ui/PageLayout";

const subscribeNever = () => () => undefined;

/** Keep both panels mounted so switching tabs preserves the transfer draft. */
export function BridgeTabs({ environment, children }: { environment: BridgeEnvironment; children: ReactNode }) {
  const params = useSearchParams();
  const activeTab = params.get("tab") === "activity" ? "activity" : "bridge";
  const { expanded, scrollY, setExpanded, rememberScroll } = useActivityNavigation(environment);
  const { receipts } = useActivitySnapshot();
  const activities = receipts.map(receipt => receipt.activity).filter(activity => activity.environment === environment);
  const inFlight = activities.filter(activity => activity.status !== "complete" && activity.status !== "failed" &&
    !(activity.status === "signature" && !activity.sourceTxHash));
  const past = activities.filter(activity => activity.status === "complete" || activity.status === "failed").slice(0, 12);
  // The tabs live in the page header; the slot only exists once the header has mounted.
  const headerSlot = useSyncExternalStore(subscribeNever, () => document.getElementById(HEADER_TABS_SLOT_ID), () => null);

  useLayoutEffect(() => {
    if (activeTab === "activity" && scrollY !== null) {
      window.scrollTo({ top: scrollY, behavior: "instant" });
    }
  }, [activeTab, environment, scrollY]);

  function selectTab(tab: typeof activeTab) {
    if (activeTab === "activity") rememberScroll();
    const url = new URL(window.location.href);
    if (tab === "activity") url.searchParams.set("tab", tab);
    else url.searchParams.delete("tab");
    // Updating only the URL keeps the form and its draft mounted.
    window.history.replaceState(null, "", url);
  }

  function focusTab(tab: typeof activeTab) {
    selectTab(tab);
    document.getElementById(`${tab}-tab`)?.focus();
  }

  const tabs = (
      <div className="bridge-tabs flex gap-10 mobile:grid mobile:w-full mobile:grid-cols-2 mobile:gap-0" role="tablist" aria-label="Bridge portal">
        {(["bridge", "activity"] as const).map(tab => (
          <button className="relative inline-flex min-h-18 items-center gap-1.75 text-[17px] font-semibold text-muted-foreground hover:text-foreground aria-selected:text-foreground mobile:min-h-16 mobile:flex-col mobile:justify-center mobile:gap-1 mobile:text-xs mobile:aria-selected:after:hidden
            aria-selected:after:absolute aria-selected:after:inset-x-0 aria-selected:after:-bottom-px aria-selected:after:h-[3px] aria-selected:after:rounded-t-[3px] aria-selected:after:bg-accent" key={tab} id={`${tab}-tab`} type="button" role="tab" aria-selected={activeTab === tab}
            aria-controls={`${tab}-panel`} tabIndex={activeTab === tab ? 0 : -1} onClick={() => selectTab(tab)}
            onKeyDown={event => {
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
              event.preventDefault();
              focusTab(event.key === "Home" ? "bridge" : event.key === "End" ? "activity" : tab === "bridge" ? "activity" : "bridge");
            }}>
            {tab === "bridge" ? <ArrowLeftRight className="hidden mobile:block" size={22} aria-hidden="true" /> : <Clock className="hidden mobile:block" size={22} aria-hidden="true" />}
            {tab === "bridge" ? "Bridge" : "Activity"}
            {tab === "activity" && inFlight.length > 0 ? <span className="activity-count inline-grid h-5 min-w-5 place-items-center rounded-full bg-brand px-1.5 text-xs font-bold text-white mobile:absolute mobile:top-1.5 mobile:left-1/2 mobile:ml-1">{inFlight.length}</span> : null}
          </button>
        ))}
      </div>
  );

  return (
    <>
      {headerSlot ? createPortal(tabs, headerSlot) : null}
      <div id="bridge-panel" role="tabpanel" aria-labelledby="bridge-tab" hidden={activeTab !== "bridge"} className="grid w-full grid-cols-1 gap-6 hidden:hidden mobile:gap-3">{children}</div>
      <div id="activity-panel" role="tabpanel" aria-labelledby="activity-tab" hidden={activeTab !== "activity"} className="activity-tab-panel w-full">
        <div className="activity-region grid w-full gap-3">
          {!inFlight.length && !past.length ? (
            <Card variant="empty">
              <h2 className="text-xl">No transfers yet</h2>
              <p className="mt-3 mb-6 text-muted-foreground">Your current and past transfers will appear here.</p>
              <Button variant="secondary" className="secondary-button" type="button" onClick={() => focusTab("bridge")}>Make a transfer</Button>
            </Card>
          ) : null}
          {inFlight.length > 0 ? (
            <ActivitySection title="Current transfer">
              <div className="grid gap-2">
                {inFlight.map(activity => (
                  <ActivityRow activity={activity} key={activity.id} onNavigate={rememberScroll} />
                ))}
              </div>
            </ActivitySection>
          ) : null}
          <ActivityStack activities={past} title="Recent transfers" expanded={expanded} onExpandedChange={setExpanded} onNavigate={rememberScroll} />
        </div>
      </div>
    </>
  );
}
