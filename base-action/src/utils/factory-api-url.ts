/**
 * Environment variables the Droid CLI reads as the Factory API host. Whatever
 * they name receives FACTORY_API_KEY, and a workflow can set them at job
 * level, so a value outside Factory's hosts would hand the key to that host.
 */
export const FACTORY_API_HOST_ENV_NAMES = [
  "FACTORY_API_BASE_URL",
  "FACTORY_API_BASE_URL_EU",
] as const;

/**
 * Returns `raw` when it is an https URL on factory.ai or one of its
 * subdomains, and throws otherwise.
 */
export function assertFactoryApiBaseUrl(raw: string, name: string): string {
  let url: URL | undefined;
  try {
    url = new URL(raw);
  } catch {
    // Not echoed: it may not be a URL at all.
  }
  const host = url?.hostname;
  if (
    url?.protocol !== "https:" ||
    (host !== "factory.ai" && !host?.endsWith(".factory.ai"))
  ) {
    throw new Error(
      `Refusing to send the Factory API key to ${
        url ? url.origin : "a value that is not a URL"
      }: ${name} must be https on factory.ai or a subdomain of it.`,
    );
  }
  return raw;
}

/**
 * Throws before Droid Exec starts when any Factory API host variable in `env`
 * points outside Factory. Unset and empty values are allowed: the CLI then
 * uses its built-in Factory host.
 */
export function assertFactoryApiHosts(env: NodeJS.ProcessEnv): void {
  for (const name of FACTORY_API_HOST_ENV_NAMES) {
    const value = env[name];
    if (value) assertFactoryApiBaseUrl(value, name);
  }
}
