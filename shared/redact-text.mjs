// The masking itself, in plain JavaScript: describing a failure
// (request-listener.mjs) needs it in the desktop shell too, which cannot
// import TypeScript. redact.ts is where everyone else takes it from.
import { KEY_PREFIXES, BEARER, BASIC, PEM_BLOCK, PEM_OPEN, AWS_SECRET, KEY_VALUE, KEY_SUFFIX_ASSIGNMENT, SECRET_FLAG, URL_USERINFO } from "./credential-formats.mjs";

/** Keep repeated redaction byte-for-byte stable. Persisted payloads can pass
 * through both a content scrub and the store-wide scrub; re-masking our own
 * marker would change its reported length (and any hash over the payload). */
const REDACTION_MARKER = /^«redacted \d+ chars»$/;

export const mask = (value) => (REDACTION_MARKER.test(value) ? value : `«redacted ${value.length} chars»`);

export function redactSecretsInText(text) {
  if (!text || text.length < 8) return text;
  let out = text;
  out = out.replace(PEM_BLOCK, (_m, open, body, close) => `${open}\n${mask(body.trim())}\n${close}`);
  out = out.replace(PEM_OPEN, (_m, open, body) => `${open}${mask(body)}`);
  out = out.replace(AWS_SECRET, (_m, lead, value) => `${lead}${mask(value)}`);
  for (const re of KEY_PREFIXES) out = out.replace(re, (m) => mask(m));
  out = out.replace(BEARER, (_m, lead, tok) => `${lead}${mask(tok)}`);
  out = out.replace(BASIC, (_m, lead, value) => `${lead}${mask(value)}`);
  out = out.replace(KEY_VALUE, (_m, key, sep, quote, value) => `${key}${sep}${quote}${mask(value)}${quote}`);
  out = out.replace(KEY_SUFFIX_ASSIGNMENT, (_m, key, sep, quote, value) => `${key}${sep}${quote}${mask(value)}${quote}`);
  out = out.replace(SECRET_FLAG, (_m, flag, quote, value) => `${flag}${quote}${mask(value)}${quote}`);
  out = out.replace(URL_USERINFO, (_m, lead, secret, at) => `${lead}${mask(secret)}${at}`);
  return out;
}
