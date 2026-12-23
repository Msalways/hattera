// Keeping secrets out of text that crosses a trust boundary — the native
// protocol log, tool titles, activity chips. The log keeps the SHAPE and
// loses the VALUES: a redacted entry still tells you a token was passed,
// under which name, and how long it was — enough to debug "the proxy got
// no token" without the token being there.
//
// Single home in shared/ so the client (task timeline) and the server
// (redact.ts deep scrub, native tee) redact identically; server/redact.ts
// re-exports redactSecretsInText under its historical path.

/** Keep repeated redaction byte-for-byte stable. Persisted payloads can pass
 * through both a content scrub and the store-wide scrub; re-masking our own
 * marker would change its reported length (and any hash over the payload). */
const REDACTION_MARKER = /^«redacted \d+ chars»$/;

export const mask = (value: string) => (REDACTION_MARKER.test(value) ? value : `«redacted ${value.length} chars»`);

// ── content-shaped secrets ────────────────────────────────────────────
// High precision on purpose: a generic "long hex/base64" heuristic would
// rewrite real code in the transcript, so only shapes that are unmistakably
// credentials match: a format's own character set and length, not its prefix
// alone. `(?=[a-z0-9_-]{0,40}[A-Z])` asks a random run for a capital letter,
// which tells it from words joined by `-` or `_`.
//
// This reads tool output of any size, so no pattern may take more than linear
// time: a run that can fail after it and start again inside itself is
// bounded (server/redact.test.ts feeds each one hostile text).

const KEY_PREFIXES: RegExp[] = [
  /\bom[dg]_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, // desktop device and model-only credentials
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g, // anthropic / openai / stripe
  /\bxai-[A-Za-z0-9_-]{20,}/g, // xai (grok)
  /\bgsk_[A-Za-z0-9]{40,}/g, // groq
  /\bcsk-[A-Za-z0-9]{32,}/g, // cerebras
  /\bhf_[A-Za-z0-9]{30,}/g, // hugging face
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, // github classic
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g, // github fine-grained
  /\bxox[abposr]-[A-Za-z0-9-]{20,}/g, // slack
  /\bhttps:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{6,20}\/B[A-Z0-9]{6,20}\/[A-Za-z0-9]{24}\b/g, // slack webhook
  /\bxapp-\d-[A-Z0-9]{8,20}-\d{8,20}-[a-f0-9]{64}\b/g, // slack app-level
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // aws access key id, long-lived and temporary
  /\bAIza[0-9A-Za-z_-]{30,}/g, // google api key
  /\bGOCSPX-(?=[a-z0-9_-]{0,27}[A-Z])[A-Za-z0-9_-]{28}(?![A-Za-z0-9_-])/g, // google oauth client secret
  /\bya29\.(?=[a-z0-9_-]{0,40}[A-Z])[A-Za-z0-9_-]{40,}/g, // google oauth access token
  /\bnpm_[A-Za-z0-9]{20,}/g, // npm
  /\bpypi-AgE[A-Za-z0-9_-]{50,}/g, // pypi
  /\b[rs]k_(?:test|live)_(?=[A-Za-z]{0,40}\d)[A-Za-z0-9]{20,}(?![A-Za-z0-9_])/g, // stripe secret and restricted keys
  /\bwhsec_(?=[a-z0-9+/]{0,40}[A-Z])[A-Za-z0-9+/]{32,}={0,2}/g, // stripe webhook secret
  /\bgl(?:pat|dt|rt|cbt|ptt|soat|agent)-(?=[a-z0-9_-]{0,40}[A-Z])[A-Za-z0-9_-]{20,}(?:\.[a-z0-9]{2,12}){0,2}/g, // gitlab
  /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, // sendgrid
  /\bdo[opr]_v1_[a-f0-9]{64}\b/g, // digitalocean
  /\bdckr_pat_(?=[a-z0-9_-]{0,26}[A-Z])[A-Za-z0-9_-]{27}(?![A-Za-z0-9_-])/g, // docker hub
  /\bshp(?:at|ca|pa|ss)_[A-Fa-f0-9]{32}\b/g, // shopify
  /\bhvs\.(?=[a-z0-9_-]{0,40}[A-Z])[A-Za-z0-9_-]{24,}/g, // hashicorp vault
  /\blin_(?:api_[A-Za-z0-9]{40}|oauth_[a-f0-9]{64})\b/g, // linear
  /\bntn_\d{11}[A-Za-z0-9]{35}\b/g, // notion
  /\bAGE-SECRET-KEY-1[02-9AC-HJ-NP-Z]{58}\b/g, // age
  /\b\d{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])/g, // telegram bot
  /\beyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,8192}\.[A-Za-z0-9_-]{8,}\b/g, // jwt
];
const BEARER = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{12,})/g;
/** `Authorization: Basic <user:password in base64>`. */
const BASIC = /(\bauthorization["']?\s{0,8}[:=]\s{0,8}["']?basic\s{1,8})([A-Za-z0-9+/]{8,}={0,2})/gi;
const PEM_BLOCK = /(-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----)((?:(?!-----BEGIN )[\s\S])*?)(-----END [A-Z ]{0,40}PRIVATE KEY-----)/g;
/** A private key whose end line is missing: the lines of key text after the
 * first, each at least 40 characters (a whole one has 64). What follows a
 * begin line but is no key text is left. */
const PEM_OPEN = /(-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:\s|\\[rn]){1,8}(?:[A-Za-z-]{1,40}: [^\n]{0,200}\n\s{0,8}){0,4})((?=[a-z0-9+/]{0,64}[A-Z])[A-Za-z0-9+/]{40,}={0,2}(?:(?:\s|\\[rn]){1,4}[A-Za-z0-9+/]{40,}={0,2})*)/g;
/** An AWS secret access key, which has no prefix, next to its name.
 * Forty hex digits are a commit's hash, not one. */
const AWS_SECRET = /\b((?:aws[\s_-]?)?secret[\s_-]?access[\s_-]?key["']?\s{0,8}(?:(?:[=:]|=>|is\b)\s{0,8})?["']?)((?![a-f0-9]{40})[A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])/gi;
/** key=value / key: value / key="value" where the key is secret-shaped.
 * The value must be a single token of some length; prose after a colon
 * ("password: leave blank…") has spaces and does not match. */
const KEY_VALUE =
  /\b((?:[A-Za-z0-9_-]{0,128}_)?(?:api[_-]?key|apikey|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key|private[_-]?key)s?)(["']?\s*[=:]\s*)(["']?)([A-Za-z0-9._~+/=-]{8,})\3/gi;
/** `X_KEY=value`, `xai-key=value`: an assignment to a name that ENDS in key
 * is a credential whatever the value looks like, so no length floor. The
 * separator before `key` is what keeps `hotkey=` and `keyboard=` out. */
const KEY_SUFFIX_ASSIGNMENT = /\b([A-Za-z][A-Za-z0-9_-]{0,128}[_-]key)s?(=)(["']?)([A-Za-z0-9._~+/=-]+)\3/gi;
/** `--token abc`, `--password=abc`: the flag names a secret; the value is
 * whatever single token follows, never another flag. */
const SECRET_FLAG = /(--(?:token|password|passwd|api-key|apikey|secret|access-key|auth-token)(?:=|\s+))(["']?)(?!-)([A-Za-z0-9._~+/=-]+)\2/gi;
/** `scheme://user:secret@host` — the password in a URL's userinfo. */
const URL_USERINFO = /(\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@'"]+:)([^\s/@'"«»]+)(@)/gi;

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
  add(KEY_VALUE, 4);
  add(KEY_SUFFIX_ASSIGNMENT, 4);
  add(SECRET_FLAG, 3);
  add(URL_USERINFO, 2);
  return spans;
}
