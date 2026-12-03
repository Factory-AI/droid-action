#!/usr/bin/env bun
// Moves the droid CLI pin in lib/install-droid.sh to a release: downloads
// every build the installer pins, hashes it with SHA-512 here, and writes the
// digests. The published .sha256 comes from the same origin as the binary, so
// it is only a consistency check against a broken upload, never the trusted
// value. The installer is the only list of builds and the only release origin.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export const PIN_FILE = path.resolve(
  import.meta.dir,
  "../lib/install-droid.sh",
);

export type Pin = {
  version: string;
  // Keyed by the installer's variable suffix, such as LINUX_X64_BASELINE.
  sha512: Record<string, string>;
};

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const SHA512_PATTERN = /^[0-9a-f]{128}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const DIGEST_LINE = /^DROID_CLI_SHA512_([A-Z0-9_]+)=(\S*)$/gm;

export function validateVersion(version: string): string {
  if (!VERSION_PATTERN.test(version))
    throw new Error(`Not a release version: ${JSON.stringify(version)}`);
  return version;
}

// LINUX_X64_BASELINE -> linux/x64-baseline, the release path of that build.
export function targetOf(key: string): string {
  const [os, ...arch] = key.toLowerCase().split("_");
  return `${os}/${arch.join("-")}`;
}

function pinLine(name: string) {
  return new RegExp(`^${name}=(\\S*)$`, "m");
}

export function releasesUrl(source: string): string {
  const url = source.match(pinLine("RELEASES"))?.[1];
  if (!url?.startsWith("https://"))
    throw new Error("RELEASES is missing from the installer");
  return url;
}

export function readPin(source: string): Pin {
  const version = source.match(pinLine("DROID_CLI_VERSION"))?.[1];
  if (!version) throw new Error("DROID_CLI_VERSION is missing from the pin");
  const sha512: Record<string, string> = {};
  for (const [, key, sum] of source.matchAll(DIGEST_LINE)) {
    if (!SHA512_PATTERN.test(sum ?? ""))
      throw new Error(`DROID_CLI_SHA512_${key} is not a SHA-512`);
    sha512[key!] = sum!;
  }
  if (Object.keys(sha512).length === 0)
    throw new Error("The installer pins no builds");
  return { version: validateVersion(version), sha512 };
}

// The installer's build keys, read without validating their current digests,
// so a bump can repair a malformed one.
export function pinnedKeys(source: string): string[] {
  return [...source.matchAll(DIGEST_LINE)].map(([, key]) => key!);
}

export function writePin(source: string, pin: Pin): string {
  const keys = pinnedKeys(source);
  const extra = Object.keys(pin.sha512).filter((key) => !keys.includes(key));
  if (extra.length)
    throw new Error(`The installer pins no ${extra.join(", ")}`);
  let next = source.replace(
    pinLine("DROID_CLI_VERSION"),
    `DROID_CLI_VERSION=${validateVersion(pin.version)}`,
  );
  for (const key of keys) {
    const sum = pin.sha512[key];
    if (!sum || !SHA512_PATTERN.test(sum))
      throw new Error(`No SHA-512 for ${targetOf(key)}`);
    next = next.replace(
      pinLine(`DROID_CLI_SHA512_${key}`),
      `DROID_CLI_SHA512_${key}=${sum}`,
    );
  }
  return next;
}

async function fetchOk(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`GET ${url} returned ${response.status}`);
  return response;
}

async function hashRelease(releases: string, version: string, target: string) {
  const url = `${releases}/releases/${version}/${target}/droid`;
  const response = await fetchOk(url);
  if (!response.body) throw new Error(`GET ${url} returned no body`);
  const sha512 = createHash("sha512");
  const sha256 = createHash("sha256");
  let bytes = 0;
  for await (const chunk of response.body) {
    sha512.update(chunk);
    sha256.update(chunk);
    bytes += chunk.byteLength;
  }
  const published = (await (await fetchOk(`${url}.sha256`)).text())
    .trim()
    .split(/\s+/)[0]
    ?.toLowerCase();
  const actual256 = sha256.digest("hex");
  if (!published || !SHA256_PATTERN.test(published) || published !== actual256)
    throw new Error(
      `${target}: published .sha256 ${JSON.stringify(published)} does not match the downloaded binary (${actual256})`,
    );
  return { sha512: sha512.digest("hex"), bytes };
}

async function main() {
  const source = await readFile(PIN_FILE, "utf8");
  const releases = releasesUrl(source);
  const previous = source.match(pinLine("DROID_CLI_VERSION"))?.[1] ?? "";
  const requested = process.argv[2]?.trim();
  const version = validateVersion(
    requested || (await (await fetchOk(`${releases}/LATEST`)).text()).trim(),
  );
  const sha512: Record<string, string> = {};
  for (const key of pinnedKeys(source)) {
    const target = targetOf(key);
    const { sha512: sum, bytes } = await hashRelease(releases, version, target);
    sha512[key] = sum;
    console.log(`${target}  ${bytes} bytes  sha512 ${sum}`);
  }
  const next = writePin(source, { version, sha512 });
  readPin(next);
  const changed = next !== source;
  if (changed) await writeFile(PIN_FILE, next);
  console.log(
    changed
      ? `Pinned droid CLI ${version} (was ${previous})`
      : `droid CLI ${version} is already pinned`,
  );
  if (process.env.GITHUB_OUTPUT)
    await writeFile(
      process.env.GITHUB_OUTPUT,
      `version=${version}\nprevious=${previous}\nchanged=${changed}\n`,
      { flag: "a" },
    );
}

if (import.meta.main) await main();
