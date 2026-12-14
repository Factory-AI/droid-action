/**
 * The named variables that are set in `source`, and nothing else: the base of
 * an allow-listed environment for a child process.
 */
export function pickEnv(
  source: NodeJS.ProcessEnv,
  names: readonly string[],
): NodeJS.ProcessEnv {
  const picked: NodeJS.ProcessEnv = {};
  for (const name of names) {
    const value = source[name];
    if (value) picked[name] = value;
  }
  return picked;
}

/** Reads a canonical env var, falling back to its deprecated alias when blank. */
export function envWithFallback(
  env: NodeJS.ProcessEnv,
  canonical: string,
  deprecated: string,
): string | undefined {
  const primary = env[canonical]?.trim();
  if (primary) return primary;
  const fallback = env[deprecated]?.trim();
  return fallback || undefined;
}
