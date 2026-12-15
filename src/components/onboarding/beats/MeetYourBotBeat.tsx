// The exit beat: the seeded bot gets a name, a color, and one standing
// instruction. This is the first touch of bot settings, so every field is
// optional with a sensible default and Finish always works, even when the
// save fails (the bot can be edited later from its settings).
//
// F15: the fields show the bot as it is (they follow it when the roster
// arrives after the beat opened, instead of staying empty), and the button
// names the bot the person will chat with, so an untouched beat says what
// it does. With no bot at all the beat makes one, and needs its name.
//
// F13: the guided tour is offered here, not started: "Start chatting"
// finishes, "Show me around first" finishes and starts the tour.
import { useEffect, useState } from "react";
import { MausAvatar } from "@/components/Avatar";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { MAUS_COLOR_NAMES, MAUS_COLORS, type MausColor } from "@/lib/mascot";
import { api, type Bot } from "@/state/store";
import { inputClass, PrimaryButton, QuietButton, staggerIndex, type BeatProps } from "./shared";

const SOUL_LINE_LIMIT = 200;

/** The instruction line joins whatever SOUL the bot already has rather than
 * replacing it; a bot imported from a team keeps its playbook. */
function soulWithLine(existing: string | undefined, line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  const current = existing?.trimEnd() ?? "";
  return current ? `${current}\n\n${trimmed}` : trimmed;
}

export function MeetYourBotBeat({
  bot,
  onFinish,
  setMascot,
  bump,
}: Pick<BeatProps, "setMascot" | "bump"> & {
  bot: Bot | null;
  onFinish: (options: { tour: boolean }) => void;
}) {
  // null until the person edits a field: until then it shows the bot's own
  // value, whenever that arrives
  const [typedName, setName] = useState<string | null>(null);
  const [chosenColor, setColor] = useState<MausColor | null>(null);
  const name = typedName ?? bot?.name ?? "";
  const color = chosenColor ?? bot?.color ?? "green";
  const [line, setLine] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [tour, setTour] = useState(false);
  // the name the person will chat with: what they typed, else the bot's own
  const chatName = name.trim() || bot?.name || "";

  useEffect(() => {
    setMascot("celebrate");
    bump("celebrate");
    const settle = setTimeout(() => setMascot("happy"), 1600);
    return () => clearTimeout(settle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const save = async (withTour: boolean) => {
    if (saving || !chatName) return;
    setTour(withTour);
    const finish = () => onFinish({ tour: withTour });
    const trimmedName = name.trim();
    let request: { path: string; method: "POST" | "PATCH"; body: Record<string, unknown> } | null;
    if (!bot) {
      const soul = soulWithLine(undefined, line);
      request = { path: "/api/bots", method: "POST", body: { name: trimmedName, color, ...(soul ? { soul } : {}) } };
    } else {
      const patch: Record<string, unknown> = {};
      if (trimmedName && trimmedName !== bot.name) patch.name = trimmedName;
      if (color !== bot.color) patch.color = color;
      const soul = soulWithLine(bot.soul, line);
      if (soul !== undefined) patch.soul = soul;
      request = Object.keys(patch).length ? { path: `/api/bots/${encodeURIComponent(bot.id)}`, method: "PATCH", body: patch } : null;
    }
    if (!request) {
      finish();
      return;
    }
    setSaving(true);
    setFailed(false);
    try {
      await api(request.path, { method: request.method, body: JSON.stringify(request.body) });
      finish();
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="stagger flex flex-col">
      <p className="animate-rise mt-1 text-[13.5px] leading-relaxed text-ink-secondary" style={staggerIndex(0)}>
        {bot ? t("onboarding.bot.introExisting", { name: bot.name }) : t("onboarding.bot.introNew")}
      </p>

      <div className="animate-rise mt-5 flex items-center gap-4" style={staggerIndex(1)}>
        {/* the bot itself, in its chosen color, next to the guide */}
        <MausAvatar color={color} state="happy" size={64} label={name || bot?.name} />
        <div className="min-w-0 flex-1">
          <label className="text-[11.5px] font-medium uppercase tracking-wide text-ink-secondary" htmlFor="welcome-bot-name">
            {t("onboarding.bot.name")}
          </label>
          <input
            id="welcome-bot-name"
            autoFocus
            type="text"
            value={name}
            maxLength={100}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void save(false)}
            placeholder={bot?.name ?? t("onboarding.bot.namePlaceholder")}
            aria-required={bot ? undefined : true}
            className={`mt-1 ${inputClass}`}
          />
        </div>
      </div>

      <div className="animate-rise mt-4" style={staggerIndex(2)}>
        <div className="text-[11.5px] font-medium uppercase tracking-wide text-ink-secondary">{t("onboarding.bot.color")}</div>
        <div role="radiogroup" aria-label={t("onboarding.bot.color")} className="mt-2 flex flex-wrap gap-2">
          {MAUS_COLOR_NAMES.map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={c === color}
              aria-label={t("onboarding.bot.colorAria", { color: c })}
              onClick={() => {
                setColor(c);
                bump("customize");
              }}
              className={cn(
                "size-7 rounded-full border-2 transition-transform duration-150 hover:scale-110 active:scale-95",
                c === color ? "border-ink" : "border-transparent",
              )}
              style={{ backgroundColor: MAUS_COLORS[c] }}
            />
          ))}
        </div>
      </div>

      <div className="animate-rise mt-4" style={staggerIndex(3)}>
        <label className="text-[11.5px] font-medium uppercase tracking-wide text-ink-secondary" htmlFor="welcome-bot-soul">
          {t("onboarding.bot.soul")}
        </label>
        <input
          id="welcome-bot-soul"
          type="text"
          value={line}
          maxLength={SOUL_LINE_LIMIT}
          onChange={(e) => setLine(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void save(false)}
          placeholder={t("onboarding.bot.soulPlaceholder")}
          className={`mt-1 ${inputClass}`}
        />
      </div>

      {failed && (
        <div className="animate-rise mt-4 rounded-lg border border-danger/25 bg-danger/10 px-3 py-2 text-[13px] text-danger" role="alert">
          {t("onboarding.bot.error")}
        </div>
      )}

      <PrimaryButton onClick={() => void save(false)} disabled={saving || !chatName} className="animate-rise mt-5" style={staggerIndex(4)}>
        {saving && !tour ? t("onboarding.bot.saving") : chatName ? t("onboarding.bot.chatWith", { name: chatName }) : t("onboarding.bot.nameFirst")}
      </PrimaryButton>
      {failed ? (
        <QuietButton onClick={() => onFinish({ tour })} className="mt-3 self-center">
          {t("onboarding.bot.finishAnyway")}
        </QuietButton>
      ) : (
        <QuietButton onClick={() => void save(true)} disabled={saving || !chatName} className="animate-rise mt-3 self-center" style={staggerIndex(5)}>
          {saving && tour ? t("onboarding.bot.saving") : t("onboarding.bot.showAround")}
        </QuietButton>
      )}
    </div>
  );
}
