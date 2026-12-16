// The Terminal tab's pure pieces (K4): how a refusal reads and what "Send
// to chat" adds to the message box. The tab itself is
// src/components/right-panel/TerminalTab.tsx.
import { TERMINAL_REFUSALS, type TerminalRefusal } from "../../shared/api/terminal";
import { ApiError } from "./api";
import { t } from "./i18n";

/** The server's refusal code, or "failed" for anything else. */
export function refusalOf(error: unknown): TerminalRefusal | "failed" {
  const code = error instanceof ApiError ? error.body?.code : undefined;
  return typeof code === "string" && (TERMINAL_REFUSALS as readonly string[]).includes(code) ? code as TerminalRefusal : "failed";
}

/** What "Send to chat" adds to the message box: the selection as a block. */
export function terminalExcerpt(selection: string): string {
  const text = selection.replace(/\s+$/, "");
  const fence = text.includes("```") ? "````" : "```";
  return `${t("terminal.excerptLabel")}\n${fence}\n${text}\n${fence}`;
}

