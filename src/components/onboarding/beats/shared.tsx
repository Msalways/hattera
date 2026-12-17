// Small pieces every beat of the welcome flow shares, so the beats read as
// one surface: the same title row, the same input, the same primary button.
import type { CSSProperties, ReactNode } from "react";
import { MausAvatar } from "@/components/Avatar";
import { brand } from "@/lib/brand";
import { cn } from "@/lib/cn";

/** What a beat can do to the flow around it. Every beat can move on or be
 * skipped. */
export interface BeatProps {
  onNext: () => void;
  /** Same destination as onNext; separate so analytics can tell them apart. */
  onSkip: () => void;
}

/** A beat's title, beside the app's mark (the brand's logo, else the guide).
 * Each beat names itself: the providers beat's title follows what it found. */
export function BeatTitle({ children }: { children: ReactNode }) {
  const logo = brand().logo;
  return (
    <div className="flex items-center gap-2.5 pe-20">
      {logo ? (
        <img src={logo} alt="" width={26} height={26} className="size-[26px] shrink-0 object-contain" />
      ) : (
        <MausAvatar color="green" state="happy" size={26} label={brand().name} />
      )}
      <h1 className="text-[17px] font-semibold text-ink">{children}</h1>
    </div>
  );
}

/** The line under a beat's title. */
export function BeatBody({ children }: { children: ReactNode }) {
  return <p className="mt-1.5 text-[13.5px] leading-relaxed text-ink-secondary">{children}</p>;
}

/** A field's label, above it. */
export function FieldLabel({ htmlFor, children }: { htmlFor?: string; children: ReactNode }) {
  return <label htmlFor={htmlFor} className="mb-1 block text-[12px] font-semibold text-ink-secondary">{children}</label>;
}

export const inputClass =
  "w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2.5 text-[15px] text-ink placeholder:text-ink-secondary focus:outline-none";

/** Index for the `.stagger` utility; each sibling arrives 40ms after the last. */
export function staggerIndex(i: number): CSSProperties {
  return { "--i": i } as CSSProperties;
}

export function PrimaryButton({
  children,
  className,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      data-primary=""
      {...rest}
      className={cn(
        "w-full shrink-0 rounded-lg bg-accent py-2.5 text-[15px] font-medium text-white transition-[transform,opacity] duration-150 active:scale-[0.98] disabled:opacity-40",
        className,
      )}
    >
      {children}
    </button>
  );
}

export function QuietButton({
  children,
  className,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      {...rest}
      className={cn("text-[12px] text-ink-secondary transition-colors hover:text-ink", className)}
    >
      {children}
    </button>
  );
}

