// A kept setup said clearer by a model the person picks: what it takes is
// told first, old and new stand side by side, and nothing changes until they
// take it. Their own words can be put back at any time.
import { useCallback, useEffect, useRef, useState } from "react";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { bringSetupRoutes } from "../../../shared/api/bring-setup";
import type { RewriteAmount, RewriteModel, RewriteOffer, RewriteRun, SetupKeptPiece, SetupState } from "../../../shared/bring-setup";
import { Choice } from "./FoundSetup";

const keyOf = (model: { instanceId: string; model: string }) => `${model.instanceId}\n${model.model}`;
const nameOf = (model: RewriteModel) => model.label ? `${model.engine} · ${model.label}` : model.engine;
const number = (value: number) => value.toLocaleString();
const dollars = (amount: RewriteAmount, price: NonNullable<RewriteModel["price"]>) => (amount.input * price.input + amount.output * price.output) / 1_000_000;

/** What the two models cost together. Which share each takes is not known
 * before, so the range runs from the cheaper to the dearer one. */
function costOf(models: readonly RewriteModel[], least: RewriteAmount, most: RewriteAmount): string[] {
  const plans = [...new Set(models.filter((model) => model.paid === "plan").map((model) => model.engine))].map((engine) => t("bringSetup.cost.plan", { engine }));
  const paid = models.filter((model) => model.paid !== "plan");
  if (!paid.length) return plans;
  const prices = paid.map((model) => model.price);
  if (prices.some((price) => price === null)) return [...plans, t("bringSetup.cost.unknown")];
  const sums = (amount: RewriteAmount) => prices.map((price) => dollars(amount, price!));
  return [...plans, t("bringSetup.cost.use", { least: plans.length ? "0.00" : Math.min(...sums(least)).toFixed(2), most: Math.max(...sums(most)).toFixed(2) })];
}

const select = "w-full rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-[13px] text-ink";

function Start({ importId, busy, onStart }: { importId: string; busy: boolean; onStart: (write: RewriteModel, check: RewriteModel, descriptions: boolean) => void }) {
  const [offer, setOffer] = useState<RewriteOffer | null>(null);
  const [error, setError] = useState("");
  const [write, setWrite] = useState("");
  const [check, setCheck] = useState("");
  const [descriptions, setDescriptions] = useState(false);
  useEffect(() => {
    let left = false;
    request(bringSetupRoutes.offer, { params: { id: importId } }).then((made) => { if (!left) setOffer(made); }, (cause: unknown) => { if (!left) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { left = true; };
  }, [importId]);
  if (error) return <p role="alert" className="text-[13px] text-danger">{error}</p>;
  if (!offer) return <p className="text-[13px] text-ink-secondary">{t("common.checking")}</p>;
  if (!offer.models.length) return <p className="text-[13px] text-ink-secondary">{t("bringSetup.noModel")}</p>;
  const writer = offer.models.find((model) => keyOf(model) === write);
  const checker = offer.models.find((model) => keyOf(model) === check) ?? writer;
  const size = descriptions ? offer.all : offer.rules;
  const options = offer.models.map((model) => <option key={keyOf(model)} value={keyOf(model)}>{nameOf(model)}</option>);
  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-[12px] text-ink-secondary">{t("bringSetup.writer")}
          <select className={select} value={write} onChange={(event) => setWrite(event.target.value)}><option value="">{t("bringSetup.pickModel")}</option>{options}</select>
        </label>
        <label className="text-[12px] text-ink-secondary">{t("bringSetup.checker")}
          <select className={select} value={check} onChange={(event) => setCheck(event.target.value)}><option value="">{t("bringSetup.sameModel")}</option>{options}</select>
        </label>
      </div>
      {offer.all.pieces > offer.rules.pieces && (
        <label className="flex cursor-pointer items-start gap-2.5 text-[13px] text-ink">
          <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-accent" checked={descriptions} onChange={() => setDescriptions((on) => !on)} />
          {t("bringSetup.alsoSkills", { count: offer.all.pieces - offer.rules.pieces })}
        </label>
      )}
      {writer && checker && size.pieces > 0 && (
        <div className="text-[12px] leading-relaxed text-ink-secondary" data-rewrite-cost>
          <p>{t("bringSetup.takes", { least: number(size.least.calls), most: number(size.most.calls), tokens: number(size.most.input + size.most.output) })}</p>
          {costOf([writer, checker], size.least, size.most).map((line) => <p key={line}>{line}</p>)}
          <p>{writer.instanceId === checker.instanceId ? t("bringSetup.goesTo", { engine: writer.engine }) : t("bringSetup.goesToBoth", { one: writer.engine, other: checker.engine })}</p>
        </div>
      )}
      <div>
        <button type="button" className="ui-button ui-button-primary" disabled={busy || !writer || !checker || size.pieces === 0} onClick={() => writer && checker && onStart(writer, checker, descriptions)}>{t("bringSetup.start")}</button>
      </div>
    </div>
  );
}

const ANSWERS = [["first", "bringSetup.keepFirst"], ["second", "bringSetup.keepSecond"], ["both", "bringSetup.keepBoth"]] as const;

function Results({ run, pieces, busy, onWords }: { run: RewriteRun; pieces: readonly SetupKeptPiece[]; busy: boolean; onWords: (changes: { id: string; text: string | null }[]) => void }) {
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const [both, setBoth] = useState<ReadonlySet<string>>(new Set());
  const now = new Map(pieces.map((piece) => [piece.id, piece.now]));
  const result = run.result!;
  // Taken, put back or changed since: not offered twice.
  const offered = result.rewordings.filter((one) => now.get(one.id) === one.before);
  const taken = offered.filter((one) => !off.has(one.id));
  const pairs = result.pairs.filter((pair) => !both.has(pair.id) && pair.between.every((id) => (now.get(id) ?? null) !== null));
  const count = (why: string) => result.kept.filter((one) => one.why === why).length;
  return (
    <div className="flex flex-col gap-3">
      {pairs.length > 0 && <h4 className="text-[13px] font-medium text-ink">{t("bringSetup.questions")}</h4>}
      {pairs.map((pair) => (
        <Choice key={pair.id} texts={pair.texts} hint={pair.kind === "same" ? t("bringSetup.saySame") : t("bringSetup.clashWhen", { when: pair.when })}>
          {ANSWERS.map(([answer, label]) => (
            <button key={answer} type="button" className="ui-button ui-button-sm" disabled={busy}
              onClick={() => answer === "both" ? setBoth((held) => new Set([...held, pair.id])) : onWords([{ id: pair.between[answer === "first" ? 1 : 0], text: null }])}>{t(label)}</button>
          ))}
        </Choice>
      ))}
      {offered.length > 0 && <h4 className="text-[13px] font-medium text-ink">{t("bringSetup.newWords", { count: offered.length })}</h4>}
      {offered.map((one) => (
        <label key={one.id} className="flex cursor-pointer items-start gap-2.5 rounded-lg bg-inset p-3">
          <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-accent" checked={!off.has(one.id)}
            onChange={() => setOff((held) => { const next = new Set(held); if (!next.delete(one.id)) next.add(one.id); return next; })} />
          <span className="min-w-0 flex-1">
            <span className="grid gap-2 sm:grid-cols-2">
              {([["bringSetup.before", one.before], ["bringSetup.after", one.after]] as const).map(([label, text]) => (
                <span key={label} className="block min-w-0">
                  <span className="block text-[12px] text-ink-secondary">{t(label)}</span>
                  <span className="block whitespace-pre-wrap break-words text-[13px] text-ink">{text}</span>
                </span>
              ))}
            </span>
            <span className="mt-1 block text-[12px] text-ink-secondary">{one.defects.map((defect) => t(`bringSetup.defect.${defect}`)).join(", ")}</span>
          </span>
        </label>
      ))}
      {offered.length > 0 && <div><button type="button" className="ui-button ui-button-primary" disabled={busy || !taken.length} onClick={() => onWords(taken.map((one) => ({ id: one.id, text: one.after })))}>{t("bringSetup.useWords", { count: taken.length })}</button></div>}
      <p className="text-[12px] leading-relaxed text-ink-secondary">
        {t("bringSetup.keptFine", { count: count("fine") })}
        {count("not-proven") > 0 && <> {t("bringSetup.keptDoubt", { count: count("not-proven") })}</>}
        {count("no-answer") > 0 && <> {t("bringSetup.keptNoAnswer", { count: count("no-answer") })}</>}
      </p>
    </div>
  );
}

/** Everything about one import's words: start, watch, take, put back. */
export function Rewording({ importId, state, onState }: { importId: string; state: SetupState; onState: (state: SetupState) => void }) {
  const [pieces, setPieces] = useState<SetupKeptPiece[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [again, setAgain] = useState(false);
  const run = state.run?.importId === importId ? state.run : null;
  const running = run?.state === "running";
  const onStateRef = useRef(onState);
  onStateRef.current = onState;
  const refresh = useCallback(async () => {
    const [made, next] = await Promise.all([request(bringSetupRoutes.pieces, { params: { id: importId } }), request(bringSetupRoutes.state)]);
    setPieces(made.pieces);
    onStateRef.current(next);
  }, [importId]);
  const act = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    let left = false;
    const ask = () => { refresh().catch((cause: unknown) => { if (!left) setError(cause instanceof Error ? cause.message : String(cause)); }); };
    ask();
    const timer = running ? setInterval(ask, 2_000) : undefined;
    return () => { left = true; clearInterval(timer); };
  }, [refresh, running]);
  const words = (changes: { id: string; text: string | null }[]) => void act(async () => {
    const made = await request(bringSetupRoutes.words, { params: { id: importId }, body: { changes } });
    await refresh();
    if (made.failed.length) setError(made.failed.map((one) => `${one.title}: ${one.why}`).join("\n"));
  });
  const changed = pieces.filter((piece) => piece.now !== piece.text);
  return (
    <div className="flex flex-col gap-3">
      <p className="text-[13px] leading-relaxed text-ink-secondary">{t("bringSetup.clearerBody")}</p>
      {running ? (
        <div className="flex items-center gap-3">
          <p role="status" className="text-[13px] text-ink">{t("bringSetup.running", { calls: run.calls, most: run.most })}</p>
          <button type="button" className="ui-button ui-button-md" disabled={busy} onClick={() => void act(async () => onState(await request(bringSetupRoutes.stop)))}>{t("bringSetup.stop")}</button>
        </div>
      ) : (<>
        {run?.state === "failed" && <p role="alert" className="whitespace-pre-wrap text-[13px] text-danger">{t("bringSetup.failed", { why: run.why ?? "" })}</p>}
        {run?.state === "stopped" && <p className="text-[13px] text-ink-secondary">{t("bringSetup.stopped")}</p>}
        {run?.state === "done" && run.result && pieces.length > 0 && <Results key={run.startedAt} run={run} pieces={pieces} busy={busy} onWords={words} />}
        {run?.state === "done" && !again
          ? <div><button type="button" className="ui-button ui-button-md" onClick={() => setAgain(true)}>{t("bringSetup.again")}</button></div>
          : <Start importId={importId} busy={busy} onStart={(write, check, descriptions) => void act(async () => {
            const choice = ({ instanceId, model }: RewriteModel) => ({ instanceId, model });
            onState(await request(bringSetupRoutes.rewrite, { params: { id: importId }, body: { write: choice(write), check: choice(check), descriptions } }));
            setAgain(false);
          })} />}
      </>)}
      {error && <p role="alert" className="whitespace-pre-wrap text-[13px] text-danger">{error}</p>}
      {changed.length > 0 && !running && (
        <details>
          <summary className="cursor-pointer text-[13px] text-ink-secondary hover:text-ink">{t("bringSetup.changed", { count: changed.length })}</summary>
          <ul className="mt-1 divide-y divide-hairline/40">
            {changed.map((piece) => (
              <li key={piece.id} className="flex items-start gap-3 py-2">
                <span className="min-w-0 flex-1 text-[13px]">
                  <span className="block whitespace-pre-wrap break-words text-ink">{piece.now ?? t("bringSetup.takenOut")}</span>
                  <span className="block whitespace-pre-wrap break-words text-ink-secondary">{t("bringSetup.yours", { text: piece.text })}</span>
                </span>
                <button type="button" className="ui-button ui-button-sm shrink-0" disabled={busy} onClick={() => words([{ id: piece.id, text: piece.text }])}>{t("bringSetup.putBack")}</button>
              </li>
            ))}
          </ul>
          <button type="button" className="ui-button ui-button-md" disabled={busy} onClick={() => words(changed.map((piece) => ({ id: piece.id, text: piece.text })))}>{t("bringSetup.putAllBack")}</button>
        </details>
      )}
    </div>
  );
}
