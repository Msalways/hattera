// Beat 2, the AI providers (UI-53). With one or more ready, "You are ready"
// lists only those, plus one "Add more providers" link to Settings: no wall
// of rows. With none ready, "Connect one provider" offers the three with
// the least left to do, the rest behind "See all providers"; Continue opens
// once one is ready, and "Skip for now" moves on without one.
//
// With model routing on, "You are ready" also asks the one question about
// money (AccountQuestions), for an account that charges per use or whose
// billing nobody knows. Nothing else has to be set up: every other model
// works as it is.
//
// Every name, mark and order comes from GET /api/instances (the server's
// catalog of providers on this computer); nothing here names a provider.
// The "quickest" order is read from each provider's own setup data
// (providerChoices in lib/onboarding.ts), never from its name.
import { useCallback, useEffect, useRef, useState } from "react";
import { EngineSetup } from "@/components/EngineSetup";
import { engineReady, needsConfiguredRoute } from "@/components/EngineLibrary";
import { InstanceProviderMark } from "@/components/ProviderIcons";
import { brand } from "@/lib/brand";
import { t } from "@/lib/i18n";
import { organisationSignIn, providerChoices, setupEffort } from "@/lib/onboarding";
import type { InstanceInfo } from "@/state/store";
import { request } from "@/lib/api";
import { instanceRoutes } from "../../../../shared/api/instances";
import { BringSetupFirst, useSetupToBring } from "@/components/bring-setup/BringSetup";
import { OrganisationRow } from "./OrganisationRow";
import { BeatBody, BeatTitle, PrimaryButton, QuietButton, type BeatProps } from "./shared";
import { useAppSelector, shallowEqual, useStoreActions } from "@/state/app-store";
import { AccountQuestions, AccountsAllowed } from "@/components/model-groups/AccountSpending";
import { errorText } from "@/lib/routing-errors";
import { routingSpineRunning } from "@/lib/feature-flags";
import { useRoutingPool } from "@/state/routing-reads";
import { routingRoutes } from "../../../../shared/api/routing";
import type { PoolAccount } from "../../../../shared/routing";

/** What a ready row says under its name: how it is connected. */
function readyDetail(instance: InstanceInfo): string {
  if (instance.managed) return t("onboarding.providers.fromOrganisation", { organization: instance.managed.organizationName });
  if (instance.access === "api" || instance.snapshot.account?.method === "api-key") return t("onboarding.providers.withKey");
  return t("onboarding.providers.signedIn");
}

/** What a row that is not ready says: what is left to do. */
function setupDetail(instance: InstanceInfo): string {
  switch (setupEffort(instance)) {
    case 0:
      return t("onboarding.providers.signInOnly");
    case 1:
      return t("onboarding.providers.appInstalls", { app: brand().name });
    case 2:
      return t("onboarding.providers.addKey");
    default:
      return t("onboarding.providers.install");
  }
}

function Row({ instance, detail, children }: { instance: InstanceInfo; detail: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3 px-3.5 py-2.5" data-provider-row={instance.instanceId}>
      <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-inset">
        <InstanceProviderMark instance={instance} size={16} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13.5px] font-medium text-ink">{instance.displayName}</span>
        <span className="block truncate text-[12px] text-ink-secondary">{detail}</span>
      </span>
      {children}
    </div>
  );
}

function ReadyPill() {
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-[12px] font-semibold text-success">
      <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
      {t("onboarding.engines.ready")}
    </span>
  );
}

/** Whether Hattera may spend money, for each account that needs the answer.
 * Nothing when none does. */
function SpendingStep({ instances }: { instances: InstanceInfo[] }) {
  const poolRead = useRoutingPool();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // A provider may still be listing its models when this opens: read the
  // pool again (the server syncs it) when a ready provider's list changes.
  const listed = instances.map((instance) => `${instance.instanceId}:${instance.models.options.length}`).join(",");
  const seen = useRef(listed);
  const { refetch } = poolRead;
  useEffect(() => {
    if (seen.current === listed) return;
    seen.current = listed;
    void refetch();
  }, [listed, refetch]);
  const pool = poolRead.data;
  if (!pool) return null;
  const accountName = (instanceId: string) => instances.find((instance) => instance.instanceId === instanceId)?.displayName ?? instanceId;
  const answer = async (account: PoolAccount, yes: boolean) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      poolRead.set(await request(routingRoutes.patchPool, { body: { accountYes: { instanceId: account.instanceId, yes } } }));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  const props = { pool, busy, accountName, onAnswer: (account: PoolAccount, yes: boolean) => void answer(account, yes) };
  return (
    <div data-spending-step className="mt-4 space-y-2 empty:hidden">
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
      <AccountQuestions {...props} />
      <AccountsAllowed {...props} />
    </div>
  );
}

export function ProvidersBeat({
  onNext,
  onSkip,
  hosted = false,
  onOpenProviders,
  onOpenOrganisation,
}: BeatProps & {
  hosted?: boolean;
  /** "Add more providers": Settings, Model providers; the flow resumes here. */
  onOpenProviders?: () => void;
  /** The organisation row's Settings link; the flow resumes here. */
  onOpenOrganisation?: () => void;
}) {
  const state = useAppSelector((store) => ({ instances: store.instances, config: store.config }), shallowEqual);
  const { dispatch } = useStoreActions();
  const organisation = organisationSignIn(window.ogb, { hosted });
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const latestRequest = useRef(0);
  // EngineSetup updates the shared inventory after a sign-in; read that, so
  // a provider set up here turns the screen into "You are ready" at once
  const instances = loaded || state.instances.length ? state.instances : null;
  const [open, setOpen] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const setup = useSetupToBring(!hosted);
  const [bringing, setBringing] = useState<"not-yet" | "open" | "done">("not-yet");

  const refresh = useCallback(async () => {
    const asked = ++latestRequest.current;
    setFailed(false);
    try {
      const d = await request(instanceRoutes.list, { timeoutMs: 10_000 });
      if (asked !== latestRequest.current) return;
      dispatch({ type: "instances", instances: d.instances ?? [] });
      setLoaded(true);
    } catch {
      if (asked === latestRequest.current) setFailed(true);
    }
  }, [dispatch]);

  useEffect(() => {
    void refresh();
    return () => {
      latestRequest.current++;
    };
  }, [refresh]);

  const openProviders = () => (onOpenProviders ? onOpenProviders() : dispatch({ type: "toggleAppSettings", open: true, section: "engines" }));

  if (instances === null) {
    return (
      <div className="flex flex-col">
        <BeatTitle>{t("onboarding.providers.checkingTitle")}</BeatTitle>
        {failed ? (
          <p role="alert" className="mt-3 text-[13px] text-danger">{t("onboarding.engines.error")}</p>
        ) : (
          <BeatBody>{t("common.checking")}</BeatBody>
        )}
        <div className="mt-4 divide-y divide-hairline/40 rounded-xl border border-hairline/40" aria-hidden={!failed}>
          {failed ? (
            <button type="button" onClick={() => void refresh()} className="w-full px-3.5 py-2.5 text-left text-[13px] text-ink-secondary hover:text-ink">
              {t("common.checkAgain")}
            </button>
          ) : (
            [0, 1].map((i) => (
              <div key={i} className="flex items-center gap-3 px-3.5 py-3">
                <span className="size-6 rounded-md bg-raised" />
                <span className="h-3 w-32 rounded bg-raised" />
              </div>
            ))
          )}
        </div>
        <PrimaryButton disabled className="mt-4">{t("onboarding.continue")}</PrimaryButton>
        <QuietButton onClick={onSkip} className="mt-3 self-center">{t("onboarding.providers.skip")}</QuietButton>
      </div>
    );
  }

  const choices = providerChoices(instances, engineReady);

  if (bringing === "open" && setup) {
    return (
      <div className="flex flex-col">
        <BeatTitle>{t("bringSetup.title")}</BeatTitle>
        <BringSetupFirst found={setup} onDone={(kept) => setBringing(kept ? "done" : "not-yet")} />
      </div>
    );
  }

  if (choices.ready.length > 0) {
    return (
      <div className="flex flex-col">
        <BeatTitle>{t("onboarding.providers.readyTitle")}</BeatTitle>
        <BeatBody>
          {t(choices.ready.length === 1 ? "onboarding.providers.readyBodyOne" : "onboarding.providers.readyBody", { app: brand().name, count: choices.ready.length })}
        </BeatBody>
        <div className="mt-4 max-h-[240px] divide-y divide-hairline/40 overflow-y-auto rounded-xl border border-hairline/40 [scrollbar-width:thin]">
          {choices.ready.map((instance) => (
            <Row key={instance.instanceId} instance={instance} detail={readyDetail(instance)}>
              <ReadyPill />
            </Row>
          ))}
        </div>
        <p className="mt-3 text-[12.5px] text-ink-secondary">
          <button type="button" onClick={openProviders} className="font-medium text-accent hover:underline">
            {t("onboarding.providers.addMore")}
          </button>{" "}
          {t("onboarding.providers.addMoreWhen")}
        </p>
        {routingSpineRunning(state.config) && <SpendingStep instances={instances} />}
        {setup && bringing === "not-yet" && (
          <p data-setup-offer className="mt-4 rounded-xl border border-hairline/40 px-3.5 py-2.5 text-[13px] leading-relaxed text-ink">
            {t("bringSetup.firstOffer", { app: brand().name, tools: setup.tools.map((tool) => tool.label).join(", ") })}{" "}
            <button type="button" onClick={() => setBringing("open")} className="font-medium text-accent hover:underline">{t("bringSetup.firstOpen")}</button>
          </p>
        )}
        <PrimaryButton onClick={onNext} className="mt-4">{t("onboarding.continue")}</PrimaryButton>
      </div>
    );
  }

  const rows = showAll ? [...choices.quickest, ...choices.rest] : choices.quickest;
  return (
    <div className="flex flex-col">
      <BeatTitle>{t("onboarding.providers.connectTitle")}</BeatTitle>
      <BeatBody>{t(choices.quickest.length >= 3 ? "onboarding.providers.connectBody" : "onboarding.providers.connectBodyFew")}</BeatBody>
      {(rows.length > 0 || (showAll && organisation)) && <div className="mt-4 max-h-[300px] divide-y divide-hairline/40 overflow-y-auto rounded-xl border border-hairline/40 [scrollbar-width:thin]">
        {rows.map((instance) => (
          <div key={instance.instanceId}>
            <Row instance={instance} detail={setupDetail(instance)}>
              <button
                type="button"
                aria-expanded={open === instance.instanceId}
                onClick={() => setOpen(open === instance.instanceId ? null : instance.instanceId)}
                className="shrink-0 rounded-md bg-control px-2.5 py-1 text-[12px] text-ink hover:bg-raised-hover"
              >
                {t("onboarding.providers.setUp")}
              </button>
            </Row>
            {open === instance.instanceId && (
              <EngineSetup
                instance={instance}
                intent={needsConfiguredRoute(instance) ? "cloud" : instance.access === "custom" ? "inject" : "cloud"}
                className="mx-3.5 mb-3.5 border-0 bg-inset"
              />
            )}
          </div>
        ))}
        {showAll && organisation && (
          <OrganisationRow
            bridge={organisation}
            onOpenSettings={() => (onOpenOrganisation ? onOpenOrganisation() : dispatch({ type: "toggleAppSettings", open: true, section: "organization" }))}
            onConnected={() => void refresh()}
          />
        )}
      </div>}
      {(choices.rest.length > 0 || organisation) && (
        <p className="mt-3 text-[12.5px]">
          <button type="button" aria-expanded={showAll} onClick={() => setShowAll((shown) => !shown)} className="font-medium text-accent hover:underline">
            {showAll ? t("onboarding.engines.fewer") : t("onboarding.providers.seeAll")}
          </button>
        </p>
      )}
      <PrimaryButton disabled className="mt-4">{t("onboarding.continue")}</PrimaryButton>
      <QuietButton onClick={onSkip} className="mt-3 self-center">{t("onboarding.providers.skip")}</QuietButton>
    </div>
  );
}
