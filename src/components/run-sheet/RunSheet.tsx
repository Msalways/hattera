// The run sheet (UI-17, ui-plan 3.1): "Why this model", opened from the model
// sheet. What was asked for and what the engine says it ran (flagged when
// they differ), who chose it, why routing chose it (its candidates in rank
// order and what it left out), and the conversation's tokens and cost, or
// "Price unknown". Every model name comes from the record and the engines'
// catalogs; none is written here.
import { AlertTriangle, LoaderCircle } from "lucide-react";
import type { WhyModelSelection, WhyModelSource, WhyThisModel } from "../../../shared/api/why-model";
import { nameModel, type NameSources } from "@/lib/model-name";
import { useModelNames } from "@/state/model-names";
import { useWhyModel } from "@/state/why-model";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { SideSheet } from "../SideSheet";
import { LevelInWords } from "../WorkLevel";

const SOURCE: Record<WhyModelSource, LocaleKey> = {
  router: "runSheet.source.router",
  person: "runSheet.source.person",
  run: "runSheet.source.run",
  bot: "runSheet.source.bot",
};

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3 py-1.5 text-[13px]">
      <dt className="w-24 shrink-0 text-ink-secondary">{label}</dt>
      <dd className="min-w-0 flex-1 text-ink">{children}</dd>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl bg-panel p-3">
      <h3 className="mb-1 text-[12px] font-medium text-ink-secondary">{title}</h3>
      {children}
    </section>
  );
}

function formatUsd(usd: number): string {
  return `$${usd < 0.01 && usd > 0 ? usd.toFixed(4) : usd.toFixed(2)}`;
}

export function RunSheetBody({ why, sources }: { why: WhyThisModel; sources: NameSources }) {
  const nameOf = (selection: Pick<WhyModelSelection, "instanceId" | "model">) => nameModel(sources, { instanceId: selection.instanceId, model: selection.model });
  const asked = nameOf(why.requested);
  const decision = why.decision;
  return (
    <div className="flex flex-col gap-3" data-run-sheet-body>
      <Section title={t("runSheet.model")}>
        <dl>
          <Row label={t("runSheet.asked")}>
            <span data-run-asked>{asked.model}</span>
            <span className="text-ink-secondary">{t("model.name.program", { program: asked.program })}</span>
            {why.requested.variant && <span className="text-ink-secondary"> · {why.requested.variant}</span>}
            {why.requested.effort && <span className="text-ink-secondary"> · {t("runSheet.effort", { level: why.requested.effort })}</span>}
          </Row>
          <Row label={t("runSheet.ran")}>
            {why.actual === null ? (
              <span className="text-ink-secondary" data-run-actual="">{t("runSheet.notReported")}</span>
            ) : (
              <span data-run-actual={why.actual}>{nameOf({ instanceId: why.requested.instanceId, model: why.actual }).model}</span>
            )}
            {why.differs && (
              <p role="note" data-run-differs className="mt-1 flex items-start gap-1.5 rounded-lg bg-warning/10 px-2 py-1.5 text-[12px] text-ink">
                <AlertTriangle size={13} aria-hidden="true" className="mt-0.5 shrink-0 text-warning" />
                {t("runSheet.differs")}
              </p>
            )}
          </Row>
          <Row label={t("runSheet.chosenBy")}><span data-run-source={why.source}>{t(SOURCE[why.source])}</span></Row>
        </dl>
      </Section>

      {decision && (
        <Section title={t("runSheet.why")}>
          {decision.level && <p className="mb-1 text-[13px]"><LevelInWords level={decision.level} said={null} reason={decision.levelReason} /></p>}
          <p className="text-[13px] text-ink" data-run-reason>
            {decision.why ?? decision.reason ?? t(decision.chosenBy === "lead-override" ? "runSheet.chosenBy.lead" : "runSheet.chosenBy.top")}
          </p>
          <p className="mt-1 text-[12px] text-ink-secondary" data-run-kind>{t("runSheet.kind", { kind: decision.roleId })}</p>
          {decision.candidates.length > 0 && (
            <>
              <h4 className="mt-3 text-[12px] font-medium text-ink-secondary">{t("runSheet.candidates")}</h4>
              <ol className="mt-1 flex flex-col gap-1">
                {[...decision.candidates].sort((a, b) => a.rank - b.rank).map((candidate) => {
                  const name = nameOf(candidate);
                  const chosen = candidate.instanceId === why.requested.instanceId && candidate.model === why.requested.model;
                  return (
                    <li key={`${candidate.instanceId}:${candidate.model}:${candidate.variant}`} data-run-candidate={candidate.rank} data-chosen={chosen ? "" : undefined}
                      className={cn("rounded-lg px-2 py-1.5 text-[12.5px]", chosen ? "bg-accent/10" : "")}>
                      <div className="flex items-baseline gap-2">
                        <span className="w-4 shrink-0 tabular-nums text-ink-tertiary">{candidate.rank}</span>
                        <span className="min-w-0 flex-1 truncate text-ink">{name.model}<span className="text-ink-secondary">{t("model.name.program", { program: name.program })}</span></span>
                      </div>
                      {candidate.reasons.length > 0 && <p className="ms-6 text-[11.5px] text-ink-secondary">{candidate.reasons.join("; ")}</p>}
                    </li>
                  );
                })}
              </ol>
            </>
          )}
          {decision.excluded.length > 0 && (
            <>
              <h4 className="mt-3 text-[12px] font-medium text-ink-secondary">{t("runSheet.excluded")}</h4>
              <ul className="mt-1 flex flex-col gap-1">
                {decision.excluded.map((excluded) => {
                  const name = nameOf(excluded);
                  return (
                    <li key={`${excluded.instanceId}:${excluded.model}:${excluded.variant}`} data-run-excluded className="px-2 text-[12.5px]">
                      <span className="text-ink">{name.model}</span>
                      <span className="text-ink-secondary">: {excluded.detail}</span>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </Section>
      )}

      <Section title={t("runSheet.use")}>
        <dl>
          <Row label={t("runSheet.tokens")}>
            <span data-run-tokens>{why.tokens ? t("runSheet.tokensValue", { input: why.tokens.input.toLocaleString(), output: why.tokens.output.toLocaleString() }) : t("runSheet.noTokens")}</span>
          </Row>
          <Row label={t("runSheet.cost")}>
            <span data-run-cost>
              {why.cost
                ? t(why.cost.source === "reported" ? "runSheet.costReported" : "runSheet.costEstimated", { cost: formatUsd(why.cost.usd) })
                : t("runSheet.priceUnknown")}
            </span>
          </Row>
        </dl>
      </Section>
    </div>
  );
}

export function RunSheet({ threadId, botId, onClose }: { threadId: string; botId: string; onClose: () => void }) {
  const { sources } = useModelNames();
  const { state, reload } = useWhyModel(threadId, botId, true);
  return (
    <SideSheet title={t("runSheet.title")} onClose={onClose} testId="run-sheet">
      {state.status === "ready" ? (
        <RunSheetBody why={state.why} sources={sources} />
      ) : state.status === "forbidden" ? (
        <p className="text-[13px] text-ink-secondary">{t("runSheet.ownerOnly")}</p>
      ) : state.status === "failed" ? (
        <p role="alert" className="text-[13px] text-ink-secondary">
          {t("runSheet.failed")}{" "}
          <button type="button" onClick={reload} className="font-medium text-accent-text hover:underline">{t("chat.retry")}</button>
        </p>
      ) : (
        <div role="status" className="flex justify-center p-6 text-ink-secondary"><LoaderCircle size={16} className="animate-spin" aria-label={t("runSheet.loading")} /></div>
      )}
    </SideSheet>
  );
}
