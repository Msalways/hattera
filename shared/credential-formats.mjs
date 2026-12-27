// The credential formats redaction knows, in plain JavaScript: the desktop
// shell, which cannot import TypeScript, masks its logs with the same list
// (electron/diagnostics.mjs) as the server and the app (redact.ts).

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

/** Credentials known by their own look, with or without a name beside them. */
export const KEY_PREFIXES = [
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
  /\bwhsec_(?=[a-z0-9+/_-]{0,40}[A-Z])[A-Za-z0-9+/_-]{32,}={0,2}/g, // webhook signing secret: Stripe's, and Hattera's own (base64url)
  /\bgl(?:pat|dt|rt|soat)-(?:t\d_)?(?=[a-z0-9_-]{0,19}[A-Z])[A-Za-z0-9_-]{20}(?![A-Za-z0-9_-])/g, // gitlab
  /\bgl(?:pat|rt)-(?:t\d_)?[A-Za-z0-9_-]{27,300}\.[0-9a-z]{2}\.[0-9a-z]{7,9}\b/g, // gitlab, routable
  /\bgl(?:cbt-[0-9a-f]{1,5}_[A-Za-z0-9_-]{20}|ptt-[0-9a-f]{40})(?![A-Za-z0-9_-])/g, // gitlab job and trigger
  /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, // sendgrid
  /\bdo[opr]_v1_[a-f0-9]{64}\b/g, // digitalocean
  /\bdckr_pat_(?=[a-z0-9_-]{0,26}[A-Z])[A-Za-z0-9_-]{27}(?![A-Za-z0-9_-])/g, // docker hub
  /\bshp(?:at|ca|pa|ss)_[A-Fa-f0-9]{32}\b/g, // shopify
  /\bhvs\.(?=[a-z0-9_-]{0,40}[A-Z])[A-Za-z0-9_-]{24,}/g, // hashicorp vault
  /\blin_(?:api_[A-Za-z0-9]{40}|oauth_[a-f0-9]{64})\b/g, // linear
  /\bntn_\d{11}[A-Za-z0-9]{35}\b/g, // notion
  /\bAGE-SECRET-KEY-1[02-9AC-HJ-NP-Z]{58}\b/g, // age
  /\b\d{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])/g, // telegram bot
  // jwt, of any length. It is looked for only from the start of a run of its
  // characters, and only once the run is seen to go on after two dots, so a
  // run is read a few times and not once for each `eyJ` in it.
  /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8})[A-Za-z0-9_-]*?\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];
export const BEARER = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{12,})/g;
/** `Authorization: Basic <user:password in base64>`: whole groups of four,
 * and more than small letters, which a word after "Basic" is not. */
export const BASIC = /(\b(?:[Aa]uthorization|AUTHORIZATION)["']?\s{0,8}[:=]\s{0,8}["']?(?:[Bb]asic|BASIC)\s{1,8})((?=[a-z]{0,200}[A-Z0-9+/=])(?:[A-Za-z0-9+/]{4}){1,2000}(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=))(?![A-Za-z0-9+/=])/g;
export const PEM_BLOCK = /(-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----)((?:(?!-----BEGIN )[\s\S])*?)(-----END [A-Z ]{0,40}PRIVATE KEY-----)/g;
/** A private key whose end line is missing: the lines of key text after the
 * first, each at least 40 characters (a whole one has 64). What follows a
 * begin line but is no key text is left. */
export const PEM_OPEN = /(-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:\s|\\[rn]){1,8}(?:[A-Za-z-]{1,40}: [^\n]{0,200}\n\s{0,8}){0,4})((?=[a-z0-9+/]{0,64}[A-Z])[A-Za-z0-9+/]{40,}={0,2}(?:(?:\s|\\[rn]){1,4}[A-Za-z0-9+/]{40,}={0,2})*)/g;
/** An AWS secret access key, which has no prefix, next to its name.
 * Forty hex digits are a commit's hash, not one. */
export const AWS_SECRET = /\b((?:aws[\s_-]?)?secret[\s_-]?access[\s_-]?key["']?\s{0,8}(?:(?:[=:]|=>|is\b)\s{0,8})?["']?)((?![a-f0-9]{40})[A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])/gi;
/** key=value / key: value / key="value" where the key is secret-shaped.
 * The value must be a single token of some length; prose after a colon
 * ("password: leave blank…") has spaces and does not match. */
export const KEY_VALUE =
  /\b((?:[A-Za-z0-9_-]{0,128}_)?(?:api[_-]?key|apikey|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key|private[_-]?key)s?)(["']?\s*[=:]\s*)(["']?)([A-Za-z0-9._~+/=-]{8,})\3/gi;
/** `X_KEY=value`, `xai-key=value`: an assignment to a name that ENDS in key
 * is a credential whatever the value looks like, so no length floor. The
 * separator before `key` is what keeps `hotkey=` and `keyboard=` out. */
export const KEY_SUFFIX_ASSIGNMENT = /\b([A-Za-z][A-Za-z0-9_-]{0,128}[_-]key)s?(=)(["']?)([A-Za-z0-9._~+/=-]+)\3/gi;
/** `--token abc`, `--password=abc`: the flag names a secret; the value is
 * whatever single token follows, never another flag. */
export const SECRET_FLAG = /(--(?:token|password|passwd|api-key|apikey|secret|access-key|auth-token)(?:=|\s+))(["']?)(?!-)([A-Za-z0-9._~+/=-]+)\2/gi;
/** `scheme://user:secret@host` — the password in a URL's userinfo. */
export const URL_USERINFO = /(\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@'"]+:)([^\s/@'"«»]+)(@)/gi;
