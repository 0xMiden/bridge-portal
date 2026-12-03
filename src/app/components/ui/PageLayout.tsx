import Image from "next/image";
import Link from "next/link";
import type { ComponentProps, ReactNode } from "react";

export function PageShell({ className = "", ...props }: ComponentProps<"div">) {
  return <div {...props} className={`relative z-1 mx-auto flex min-h-dvh w-full flex-col px-6 mobile:px-3 ${className}`} />;
}

/** The bridge page renders its Bridge / Activity tabs into this header slot. */
export const HEADER_TABS_SLOT_ID = "header-tabs";
/** The bridge form renders the Bread wallet button into this header slot. */
export const HEADER_WALLET_SLOT_ID = "header-wallet";

/** `compactLogo`: on phones show only the Miden mark, for headers that carry an extra button. */
export function PageHeader({ navigation, children, compactLogo = false }: { navigation?: ReactNode; children: ReactNode; compactLogo?: boolean }) {
  return (
    <header className="topbar relative grid min-h-18 grid-cols-[1fr_auto_1fr] items-center gap-x-4 border-b border-border mobile:min-h-14 mobile:grid-cols-[auto_minmax(0,1fr)] mobile:gap-x-3 mobile:border-b-0">
      <Link className={`flex min-w-0 items-center gap-3 justify-self-start mobile:shrink-0 ${compactLogo ? "mobile:w-5 mobile:overflow-hidden" : ""}`} href="/" aria-label="Miden bridge home">
        <Image className="h-7.5 w-auto min-w-0 dark:hidden mobile:h-6 mobile:min-w-max"
          src="/miden-logo-lockup.svg" alt="Miden" width={96} height={30} priority />
        {/* Dark theme: the same lockup with a white wordmark; the mark keeps its orange. */}
        <Image className="hidden h-7.5 w-auto min-w-0 dark:block mobile:h-6 mobile:min-w-max"
          src="/miden-logo-lockup-dark.svg" alt="" width={96} height={30} priority />
      </Link>
      {/* Centre of the header on desktop; a bar fixed to the bottom of the screen on phones. */}
      <div className="flex justify-center gap-10 self-stretch mobile:fixed mobile:inset-x-0 mobile:bottom-0 mobile:z-10 mobile:gap-0 mobile:border-t mobile:border-border mobile:bg-background mobile:pb-[env(safe-area-inset-bottom)]">
        <div id={HEADER_TABS_SLOT_ID} className="flex empty:hidden mobile:flex-2" />
        {navigation}
      </div>
      <div className="flex min-w-0 items-center gap-2 justify-self-end mobile:justify-end mobile:justify-self-stretch mobile:gap-1.5">
        {children}
      </div>
    </header>
  );
}

/** The product name sits at the foot of the page; the header carries only the Miden logo. */
export function PageFooter() {
  return (
    <footer className="flex h-16 shrink-0 items-center justify-center gap-3 mobile:hidden">
      <Image className="h-4.5 w-auto" src="/bridge-mark.svg" alt="" width={52} height={35} />
      <span className="h-4.5 w-0.5 rounded-xs bg-border-strong" aria-hidden="true" />
      <span className="text-lg/none font-semibold tracking-[-0.03em] text-foreground">Bridge</span>
    </footer>
  );
}
