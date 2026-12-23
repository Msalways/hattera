// Keeping secrets out of text that crosses a trust boundary — the native
// protocol log, tool titles, activity chips. The log keeps the SHAPE and
// loses the VALUES: a redacted entry still tells you a token was passed,
// under which name, and how long it was — enough to debug "the proxy got
// no token" without the token being there.
//
// Single home in shared/ so the client (task timeline) and the server
// (redact.ts deep scrub, native tee) redact identically; server/redact.ts
// re-exports redactSecretsInText under its historical path.

import { KEY_PREFIXES, BEARER, BASIC, PEM_BLOCK, PEM_OPEN, AWS_SECRET, KEY_VALUE, KEY_SUFFIX_ASSIGNMENT, SECRET_FLAG, URL_USERINFO } from "./credential-formats.mjs";

/** Keep repeated redaction byte-for-byte stable. Persisted payloads can pass
 * through both a content scrub and the store-wide scrub; re-masking our own
 * marker would change its reported length (and any hash over the payload). */
const REDACTION_MARKER = /^«redacted \d+ chars»$/;

export const mask = (value: string) => (REDACTION_MARKER.test(value) ? value : `«redacted ${value.length} chars»`);

export function redactSecretsInText(text: string): string {
  if (!text || text.length < 8) return text;
  let out = text;
  out = out.replace(PEM_BLOCK, (_m, open: string, body: string, close: string) => `${open}\n${mask(body.trim())}\n${close}`);
  out = out.replace(PEM_OPEN, (_m, open: string, body: string) => `${open}${mask(body)}`);
  out = out.replace(AWS_SECRET, (_m, lead: string, value: string) => `${lead}${mask(value)}`);
  for (const re of KEY_PREFIXES) out = out.replace(re, (m) => mask(m));
  out = out.replace(BEARER, (_m, lead: string, tok: string) => `${lead}${mask(tok)}`);
  out = out.replace(BASIC, (_m, lead: string, value: string) => `${lead}${mask(value)}`);
  out = out.replace(KEY_VALUE, (_m, key: string, sep: string, quote: string, value: string) => `${key}${sep}${quote}${mask(value)}${quote}`);
  out = out.replace(KEY_SUFFIX_ASSIGNMENT, (_m, key: string, sep: string, quote: string, value: string) => `${key}${sep}${quote}${mask(value)}${quote}`);
  out = out.replace(SECRET_FLAG, (_m, flag: string, quote: string, value: string) => `${flag}${quote}${mask(value)}${quote}`);
  out = out.replace(URL_USERINFO, (_m, lead: string, secret: string, at: string) => `${lead}${mask(secret)}${at}`);
  return out;
}


/** Where redactSecretsInText masks a value, as offsets in `text` itself:
 * each pattern's value span, found on the text as given (knowledge's
 * never-save filter, server/knowledge/never-save.ts, merges them with its
 * own). Spans may overlap; a mask marker is never found again. */
export function secretSpans(text: string): { start: number; end: number }[] {
  return spansOf(text, true);
}

/** The same without the values known only by the name before them (`token:
 * value`), which in prose are often words. */
export function knownSecretSpans(text: string): { start: number; end: number }[] {
  return spansOf(text, false);
}

function spansOf(text: string, named: boolean): { start: number; end: number }[] {
  if (!text || text.length < 8) return [];
  const spans: { start: number; end: number }[] = [];
  const add = (re: RegExp, group: number) => {
    for (const match of text.matchAll(new RegExp(re.source, `${re.flags}d`))) {
      const at = match.indices?.[group];
      if (at && at[1] > at[0]) spans.push({ start: at[0], end: at[1] });
    }
  };
  add(PEM_BLOCK, 2);
  add(PEM_OPEN, 2);
  add(AWS_SECRET, 2);
  for (const re of KEY_PREFIXES) add(re, 0);
  add(BEARER, 2);
  add(BASIC, 2);
  if (named) add(KEY_VALUE, 4);
  add(KEY_SUFFIX_ASSIGNMENT, 4);
  add(SECRET_FLAG, 3);
  add(URL_USERINFO, 2);
  return spans;
}
