// The line an approval card shows about the lead's part in it (SV-12): what
// the lead recommends when it was unsure, why it could not review it, or that
// only the owner may approve this kind of request.
import { t } from "@/lib/i18n";
import type { LeadReviewNote } from "../../shared/lead-review";

export function leadReviewLine(note: LeadReviewNote | undefined): string | null {
  if (!note) return null;
  switch (note.outcome) {
    case "unsure":
      return note.recommendation === "allow"
        ? t("leadReview.unsureAllow", { lead: note.leadName, reason: note.reason })
        : t("leadReview.unsureDeny", { lead: note.leadName, reason: note.reason });
    case "failed":
      return note.failure === "timeout"
        ? t("leadReview.failedTimeout", { lead: note.leadName })
        : note.failure === "malformed"
          ? t("leadReview.failedMalformed", { lead: note.leadName })
          : t("leadReview.failedError", { lead: note.leadName });
    case "hard_stop":
      switch (note.stop) {
        case "money": return t("leadReview.stop.money");
        case "outbound": return t("leadReview.stop.outbound");
        case "destructive": return t("leadReview.stop.destructive");
        case "secrets": return t("leadReview.stop.secrets");
        case "above-level": return t("leadReview.stop.aboveLevel");
        default: return t("leadReview.stop.unclear");
      }
  }
}
