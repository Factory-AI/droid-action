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

/** Reads the first non-blank env var from canonical, then deprecated aliases in order. */
export function envWithFallback(
  env: NodeJS.ProcessEnv,
  canonical: string,
  deprecated: string,
  ...moreDeprecated: string[]
): string | undefined {
  for (const name of [canonical, deprecated, ...moreDeprecated]) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}
