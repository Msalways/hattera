import { t } from "@/lib/i18n";

/** What a failed routing request says to a person. */
export function errorText(cause: unknown): string {
  return cause instanceof Error && cause.message ? cause.message : t("settings.routing.saveError");
}
