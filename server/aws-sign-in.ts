// Requests to an AWS service signed with the AWS sign-in of this computer (a
// profile, single sign-on, or the role a server runs with), for people whose
// company hands out no service key. Signature Version 4 as AWS documents it:
// https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html
import { createHash, createHmac } from "node:crypto";

export interface AwsCredentials { accessKeyId: string; secretAccessKey: string; sessionToken?: string }

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const hmac = (key: string | Buffer, value: string) => createHmac("sha256", key).update(value).digest();
const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

/** The headers that sign one request. Every header given is signed. */
export function signAwsRequest(request: { method: string; url: URL; headers: Readonly<Record<string, string>>; body: string },
  credentials: AwsCredentials, scope: { region: string; service: string }, now = new Date()): Record<string, string> {
  const stamp = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const headers: Record<string, string> = { host: request.url.host, "x-amz-date": stamp,
    ...(credentials.sessionToken ? { "x-amz-security-token": credentials.sessionToken } : {}) };
  for (const [name, value] of Object.entries(request.headers)) headers[name.toLowerCase()] = value.trim().replace(/\s+/g, " ");
  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(";");
  // The path is encoded once more than it is sent, as for every service but S3.
  const path = request.url.pathname.split("/").map(encode).join("/");
  const query = [...request.url.searchParams].map(([name, value]) => `${encode(name)}=${encode(value)}`).sort().join("&");
  const canonical = [request.method, path, query, ...names.map((name) => `${name}:${headers[name]}`), "", signedHeaders, sha256(request.body)].join("\n");
  const day = stamp.slice(0, 8);
  const credentialScope = `${day}/${scope.region}/${scope.service}/aws4_request`;
  const key = hmac(hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, day), scope.region), scope.service), "aws4_request");
  const signature = hmac(key, ["AWS4-HMAC-SHA256", stamp, credentialScope, sha256(canonical)].join("\n")).toString("hex");
  const { host: _host, ...sent } = headers;
  return { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
}

/** The sign-in AWS's own tools would use here: the named profile, or their
 * usual order when none is named. AWS's library refreshes what expires. */
export function awsSignIn(region: string, profile?: string): () => Promise<AwsCredentials> {
  let provider: Promise<() => Promise<AwsCredentials>> | null = null;
  return async () => {
    provider ??= import("@aws-sdk/client-s3").then(({ S3Client }) => {
      const client = new S3Client({ region, ...(profile ? { profile } : {}) });
      return () => client.config.credentials();
    });
    try { return await (await provider)(); }
    catch { throw new Error(`AWS is not signed in on the computer Hattera runs on${profile ? ` for the profile "${profile}"` : ""}. Sign in there (for example with \`aws sso login\`), then try again.`); }
  };
}

/** A fetch whose requests carry the AWS sign-in instead of a key. */
export function awsSignedFetch(scope: { region: string; service: string }, credentials: () => Promise<AwsCredentials>, send: typeof fetch = fetch): typeof fetch {
  return async (address, options) => {
    const url = new URL(String(address));
    const body = String(options?.body ?? "");
    const headers = signAwsRequest({ method: options?.method ?? "GET", url, headers: { "content-type": "application/json" }, body }, await credentials(), scope);
    return send(url, { ...options, body, headers });
  };
}
