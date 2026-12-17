// Beat 1, the welcome (UI-53): what bots do here, and one optional field,
// the name bots call the person by. No email: the release-news opt-in lives
// in Settings, General. Continue and Enter save the name when there is one
// (the workspace profile; the sidebar footer and the bots read it back) and
// move on; an empty field just moves on.
//
// A hosted team workspace asks for nothing: its profile is shared by
// everyone who signs in there. It only says what the workspace is.
import { useRef, useState } from "react";
import { brand } from "@/lib/brand";
import { t } from "@/lib/i18n";
import { api } from "@/state/store";
import { BeatBody, BeatTitle, FieldLabel, inputClass, PrimaryButton, type BeatProps } from "./shared";
import { useStoreActions } from "@/state/app-store";

export function HelloBeat({ onNext, hosted = false }: BeatProps & { hosted?: boolean }) {
  const { dispatch } = useStoreActions();
  const [name, setName] = useState("");
  const pending = useRef(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  const next = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      onNext();
      return;
    }
    if (pending.current) return;
    pending.current = true;
    setSaving(true);
    setFailed(false);
    try {
      const config = await api("/api/config", {
        method: "PUT",
        body: JSON.stringify({ profile: { name: trimmed } }),
        signal: AbortSignal.timeout(10_000),
      });
      dispatch({ type: "configStatus", config });
      onNext();
    } catch {
      setFailed(true);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  const title = <BeatTitle>{t("onboarding.welcome", { app: brand().name })}</BeatTitle>;

  if (hosted) {
    return (
      <div className="flex flex-col">
        {title}
        <BeatBody>{t("onboarding.hosted.intro")}</BeatBody>
        <PrimaryButton onClick={onNext} className="mt-5">
          {t("onboarding.continue")}
        </PrimaryButton>
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      {title}
      <BeatBody>{t("onboarding.hello.body")}</BeatBody>
      <div className="mt-4">
        <FieldLabel htmlFor="welcome-your-name">{t("onboarding.hello.nameLabel")}</FieldLabel>
        <input
          id="welcome-your-name"
          autoFocus
          type="text"
          autoComplete="name"
          maxLength={100}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setFailed(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void next();
            }
          }}
          placeholder={t("onboarding.hello.namePlaceholder")}
          className={inputClass}
        />
      </div>
      {failed && (
        <p role="alert" className="mt-3 text-[13px] text-danger">
          {t("onboarding.hello.saveError")}
        </p>
      )}
      <PrimaryButton onClick={() => void next()} disabled={saving} className="mt-4">
        {t("onboarding.continue")}
      </PrimaryButton>
      {/* the name is optional: a failed save never holds the person here */}
      {failed && (
        <button type="button" onClick={onNext} className="mt-3 self-center text-[12.5px] text-ink-secondary hover:text-ink">
          {t("onboarding.hello.continueWithout")}
        </button>
      )}
    </div>
  );
}
