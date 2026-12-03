import { formatDuration } from "@/lib/display-format";

/** Elapsed wall-clock as the shared compact duration: 42 sec, 1 min 5 sec, 1 hr 5 min. */
export function formatElapsed(ms: number): string {
  return formatDuration(ms);
}
