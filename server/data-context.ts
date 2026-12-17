// The HTTP boundary of a message's context (shared/data-context.ts): a card
// id as the sheet mints them and a bounded draft, or a file open in Changes
// with a line (UI-42), or a 400.
import { z } from "zod";

import type { DataContext } from "../shared/data-context.ts";

export type { DataContext };

/** A draft is one editor's contents; anything larger is not a draft. */
export const DATA_CONTEXT_DRAFT_MAX_BYTES = 100 * 1024;

/** A path as the Changes tab lists it: relative, bounded, one line. */
export const CODE_VIEW_PATH_MAX = 1024;

const dataContextSchema = z.union([
  z.object({
    cardId: z.string().regex(/^c_\d+$/),
    draftSql: z.string().refine((draft) => Buffer.byteLength(draft) <= DATA_CONTEXT_DRAFT_MAX_BYTES, "draftSql is too large").optional(),
  }).strict(),
  // UI-42: the file open in Changes, a reference only.
  z.object({
    file: z.object({
      path: z.string().min(1).max(CODE_VIEW_PATH_MAX).regex(/^[^\n\r\0]+$/),
      line: z.number().int().positive().max(10_000_000).optional(),
    }).strict(),
  }).strict(),
]);

/** Parse an optional `dataContext` from a messages POST body. */
export function parseDataContext(value: unknown): DataContext | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = dataContextSchema.safeParse(value);
  if (!parsed.success) {
    throw Object.assign(new Error("dataContext must name a Data card (c_<n>) with an optional draftSql of at most 100 KB, or a file open in Changes with an optional line"), { status: 400 });
  }
  return parsed.data;
}
