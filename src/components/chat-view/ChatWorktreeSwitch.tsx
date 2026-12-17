// "Works in its own folder" (ui-plan 8.2 Q2, the server's "Work in its own
// worktree"): the per-chat switch for a new
// chat whose bot works in a registered project. On by default; the owner may
// turn it off before the chat's first turn, after which the server pins the
// folder and the switch is gone (server/routes/workspaces-chat.ts). Shown in
// the empty chat, where that first turn has not happened yet. Nothing shows
// when the bot's folder is no registered project, or the chat has run.
import { GitBranch } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { chatWorktreeRoutes, type ChatWorktreeWire } from "../../../shared/api/workspaces";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { Switch } from "../SettingsPrimitives";

export function ChatWorktreeSwitch({ threadId }: { threadId: string }) {
  const [state, setState] = useState<{ threadId: string; wire: ChatWorktreeWire } | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const labelId = useId();
  const hintId = useId();

  useEffect(() => {
    const controller = new AbortController();
    request(chatWorktreeRoutes.get, { params: { threadId }, signal: controller.signal })
      .then((wire) => setState({ threadId, wire }))
      // No answer (not the owner, no such chat): no switch.
      .catch(() => undefined);
    return () => controller.abort();
  }, [threadId]);

  const wire = state?.threadId === threadId ? state.wire : null;
  if (!wire || !wire.available || wire.started) return null;

  const toggle = async () => {
    setPending(true);
    setFailed(false);
    try {
      setState({ threadId, wire: await request(chatWorktreeRoutes.set, { params: { threadId }, body: { on: !wire.on } }) });
    } catch {
      // Refused (the chat started meanwhile) or failed: read what holds now.
      setFailed(true);
      request(chatWorktreeRoutes.get, { params: { threadId } }).then((next) => setState({ threadId, wire: next })).catch(() => undefined);
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="mt-3 flex w-full max-w-[420px] items-start gap-3 rounded-xl bg-card px-4 py-3 text-start" data-chat-worktree={wire.on ? "on" : "off"}>
      <GitBranch size={16} aria-hidden className="mt-0.5 shrink-0 text-ink-secondary" />
      <div className="min-w-0 flex-1">
        <div id={labelId} className="text-[13px] font-medium text-ink">{t("chat.worktree.label")}</div>
        <p id={hintId} className="mt-0.5 text-[12px] leading-5 text-ink-secondary">{t(wire.on ? "chat.worktree.on" : "chat.worktree.off")}</p>
        {failed && <p role="alert" className="mt-1 text-[12px] text-danger">{t("chat.worktree.failed")}</p>}
      </div>
      <Switch checked={wire.on} disabled={pending} onClick={() => void toggle()} aria-labelledby={labelId} aria-describedby={hintId} data-chat-worktree-switch />
    </div>
  );
}
