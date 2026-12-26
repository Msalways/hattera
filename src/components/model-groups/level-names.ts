import type { LocaleKey } from "@/locales";
import type { Level } from "../../../shared/routing";

/** What a person calls each level. */
export const LEVEL_NAMES: Record<Level, LocaleKey> = {
  extra_hard: "settings.routing.models.level.extra_hard",
  hard: "settings.routing.models.level.hard",
  normal: "settings.routing.models.level.normal",
  easy: "settings.routing.models.level.easy",
  very_easy: "settings.routing.models.level.very_easy",
};
