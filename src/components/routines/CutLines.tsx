import { cn } from "@/lib/cn";
import { cutLine } from "@/lib/routine-words";
import type { ReadCut } from "../../../shared/routine-reads";

/** What a run did not get whole, above its report. Hattera says it, not the
 * bot, so that half a review never looks like a whole one. */
export function CutLines({ cuts, className }: { cuts?: readonly ReadCut[]; className?: string }) {
  return cuts?.length ? <>{cuts.map((cut, at) => <p key={at} className={cn("text-[11.5px] leading-relaxed text-warning", className)}>{cutLine(cut)}</p>)}</> : null;
}
