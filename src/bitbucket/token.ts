import type { BitbucketAuth } from "./api/http";
import { secretValuesFromEnv } from "../utils/redact-credentials";

/** Environment variables that hold Bitbucket credentials. */
export const BITBUCKET_CREDENTIAL_ENV_VARS = [
  "DROID_BITBUCKET_TOKEN",
  "DROID_BITBUCKET_USERNAME",
  "DROID_BITBUCKET_API_TOKEN",
  // Pipelines exposes this when a step sets `oidc: true`.
  "BITBUCKET_STEP_OIDC_TOKEN",
] as const;

export class MissingBitbucketCredentialsError extends Error {
  constructor() {
    super(
      "Missing Bitbucket credentials. Set DROID_BITBUCKET_TOKEN (Bitbucket Cloud repository/project/workspace " +
        "access token, or Data Center HTTP access token; sent as Bearer) or DROID_BITBUCKET_USERNAME + " +
        "DROID_BITBUCKET_API_TOKEN (Bitbucket Cloud API token, with your Atlassian account email as the " +
        "username; sent as Basic) as secured CI variables. Bitbucket Cloud app passwords no longer work.",
    );
    this.name = "MissingBitbucketCredentialsError";
  }
}

export class UnexpandedBitbucketTokenError extends Error {
  constructor(name: string, value: string) {
    super(
      `${name} was passed through as the literal string "${value}" instead of a credential. ` +
        "The CI system did not expand the variable reference; make sure the secret exists and is " +
        "available to this build (secured variables are withheld from fork pull requests).",
    );
    this.name = "UnexpandedBitbucketTokenError";
  }
}

/**
 * A variable reference the CI passed through literally: `$NAME`, `${NAME}`,
 * Bamboo's `${bamboo.NAME}`, or Azure-style `$(NAME)`.
 */
const UNEXPANDED =
  /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_.]*\}|\([A-Za-z_][A-Za-z0-9_.]*\))$/;

export function isUnexpandedReference(value: string): boolean {
  return UNEXPANDED.test(value.trim());
}

function read(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name]?.trim();
  if (!value) return null;
  if (isUnexpandedReference(value))
    throw new UnexpandedBitbucketTokenError(name, value);
  return value;
}

/**
 * Bearer wins when both are configured: an access token is the narrower,
 * recommended credential.
 */
export function resolveBitbucketAuth(
  env: NodeJS.ProcessEnv = process.env,
): BitbucketAuth {
  const token = read(env, "DROID_BITBUCKET_TOKEN");
  if (token) {
    return { header: `Bearer ${token}` };
  }
  const username = read(env, "DROID_BITBUCKET_USERNAME");
  const apiToken = read(env, "DROID_BITBUCKET_API_TOKEN");
  if (username && apiToken) {
    const encoded = Buffer.from(`${username}:${apiToken}`).toString("base64");
    return { header: `Basic ${encoded}` };
  }
  throw new MissingBitbucketCredentialsError();
}

/**
 * Environment that makes git send the API credential to `serverUrl` and to
 * no other host. Passed through the environment so it never appears in argv,
 * and appended after any `GIT_CONFIG_*` entries already set.
 */
export function bitbucketGitAuthEnv(
  serverUrl: string,
  auth: BitbucketAuth,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const existing = Number(env.GIT_CONFIG_COUNT);
  const index = Number.isInteger(existing) && existing > 0 ? existing : 0;
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: `http.${serverUrl.replace(/\/+$/, "")}/.extraHeader`,
    [`GIT_CONFIG_VALUE_${index}`]: `Authorization: ${auth.header}`,
  };
}

/**
 * Every credential value the job holds, for redaction. With an API token the
 * request carries `Basic base64(username:token)`, which a tool can print and
 * which is as reusable as the token itself, so that form is redacted too.
 * Longest first, so no secret is left partly redacted by a shorter one.
 */
export function bitbucketSecretValues(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const values = new Set(secretValuesFromEnv(undefined, env));
  const username = env.DROID_BITBUCKET_USERNAME?.trim();
  const apiToken = env.DROID_BITBUCKET_API_TOKEN?.trim();
  if (username && apiToken) {
    values.add(Buffer.from(`${username}:${apiToken}`).toString("base64"));
  }
  return [...values].sort((a, b) => b.length - a.length);
}

/** Variables whose value is a secret (the username is not). */
const SECRET_ENV_VARS = [
  "DROID_BITBUCKET_TOKEN",
  "DROID_BITBUCKET_API_TOKEN",
  "BITBUCKET_STEP_OIDC_TOKEN",
] as const;

const GIT_CONFIG_ENV = /^GIT_CONFIG_(COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/;

/**
 * Copy of `env` without any Bitbucket credential, for `droid exec`. CI
 * systems often keep the original secret under another name (Bamboo's
 * `bamboo_..._SECRET` that the template copies into DROID_BITBUCKET_TOKEN),
 * so any variable holding the same value goes too. `dropGitConfig` also
 * removes git configuration passed in the environment, which can carry an
 * auth header.
 */
export function withoutBitbucketCredentials(
  env: NodeJS.ProcessEnv,
  options: { dropGitConfig?: boolean } = {},
): NodeJS.ProcessEnv {
  const secrets = new Set(
    SECRET_ENV_VARS.map((name) => env[name]?.trim()).filter((v): v is string =>
      Boolean(v),
    ),
  );
  const out = { ...env };
  for (const name of BITBUCKET_CREDENTIAL_ENV_VARS) delete out[name];
  for (const [name, value] of Object.entries(out)) {
    if (
      (options.dropGitConfig && GIT_CONFIG_ENV.test(name)) ||
      (value !== undefined && secrets.has(value.trim()))
    )
      delete out[name];
  }
  return out;
}
