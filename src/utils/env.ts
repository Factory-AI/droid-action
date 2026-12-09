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
