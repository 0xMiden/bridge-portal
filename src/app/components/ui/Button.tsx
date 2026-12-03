import Link from "next/link";
import type { ComponentProps } from "react";

const variants = {
  primary: "w-full rounded-md bg-primary px-4 text-primary-foreground hover:not-disabled:brightness-110",
  bridge: "w-full rounded-full bg-brand px-8 text-base text-white hover:not-disabled:bg-brand-hover",
  secondary: "rounded-md bg-field px-3.5 text-foreground hover:shadow-(--shadow-raised)",
  toolbar: "rounded-md bg-surface px-3.5 text-foreground shadow-(--shadow-control) hover:shadow-(--shadow-raised)",
};
type Variant = keyof typeof variants;
type ButtonStyle = { variant?: Variant };

function buttonClassName(variant: Variant, className: string) {
  const height = variant === "bridge" ? "min-h-14 mobile:min-h-12" : variant === "primary" ? "min-h-12" : "min-h-11";
  return `inline-flex items-center justify-center gap-2 transition ${variant === "bridge" ? "font-bold disabled:bg-[#d6d6d6] disabled:text-[#5c5c5c] dark:disabled:bg-[#4a4a50] dark:disabled:text-[#c8c8cc]" : "text-sm font-semibold disabled:opacity-60"}
    ${variants[variant]} ${height} ${className}`;
}

export function Button({ variant = "primary", className = "", ...props }: ComponentProps<"button"> & ButtonStyle) {
  return <button {...props} className={buttonClassName(variant, className)} />;
}

export function ButtonLink({ variant = "primary", className = "", ...props }: ComponentProps<typeof Link> & ButtonStyle) {
  return <Link {...props} className={buttonClassName(variant, className)} />;
}

export function ButtonAnchor({ variant = "primary", className = "", ...props }: ComponentProps<"a"> & ButtonStyle) {
  return <a {...props} className={buttonClassName(variant, className)} />;
}

export function IconButton({ tone = "neutral", className = "", ...props }: ComponentProps<"button"> & { tone?: "neutral" | "accent" }) {
  const color = tone === "accent" ? "hover:text-accent aria-expanded:text-accent" : "hover:text-foreground aria-expanded:text-foreground";
  return <button type="button" {...props} className={`inline-grid size-9.5 flex-none place-items-center rounded-full bg-surface p-0 text-foreground
    shadow-[inset_0_0_0_1.5px_var(--border)] transition mobile:size-10 hover:bg-surface-muted aria-expanded:bg-surface-muted ${color} ${className}`} />;
}
