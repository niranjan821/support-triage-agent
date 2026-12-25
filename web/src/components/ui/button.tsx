import type { ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/utils";

const VARIANTS = {
  /** The page's one accent: a person's decision. */
  approve: "bg-human text-[#1A1305] font-semibold hover:bg-human-bright",
  danger: "bg-bad text-[#1C0A0B] font-semibold hover:bg-[#FB8E8E]",
  outline: "border border-edge text-ink hover:bg-raised",
  ghost: "text-ink-2 hover:bg-raised hover:text-ink",
} as const;

export function Button({
  variant = "outline",
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: keyof typeof VARIANTS }) {
  return (
    <button
      type="button"
      className={cn(
        "inline-flex h-9 items-center justify-center gap-2 rounded-lg px-3 text-[13px] transition-colors",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-human",
        "disabled:cursor-not-allowed disabled:opacity-50",
        VARIANTS[variant],
        className,
      )}
      {...props}
    />
  );
}
