#!/usr/bin/env bun
// Moves the droid CLI pin in lib/install-droid.sh to a release: downloads
// every pinned build, hashes it with SHA-512 here, and writes the digests.
// The published .sha256 comes from the same origin as the binary, so it is
// only a consistency check against a broken upload, never the trusted value.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export const RELEASES_URL = "https://downloads.factory.ai/factory-cli";
export const PIN_FILE = path.resolve(
  import.meta.dir,
  "../lib/install-droid.sh",
);

export const TARGETS = {
  LINUX_X64: "linux/x64",
  LINUX_X64_BASELINE: "linux/x64-baseline",
  LINUX_ARM64: "linux/arm64",
  DARWIN_X64: "darwin/x64",
  DARWIN_X64_BASELINE: "darwin/x64-baseline",
  DARWIN_ARM64: "darwin/arm64",
} as const;

export type TargetKey = keyof typeof TARGETS;
export type Pin = { version: string; sha512: Record<TargetKey, string> };

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const SHA512_PATTERN = /^[0-9a-f]{128}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export function validateVersion(version: string): string {
  if (!VERSION_PATTERN.test(version))
    throw new Error(`Not a release version: ${JSON.stringify(version)}`);
  return version;
}

function pinLine(name: string) {
  return new RegExp(`^${name}=(\\S*)$`, "m");
}

export function readPin(source: string): Pin {
  const version = source.match(pinLine("DROID_CLI_VERSION"))?.[1];
  if (!version) throw new Error("DROID_CLI_VERSION is missing from the pin");
  const sha512 = {} as Record<TargetKey, string>;
  for (const key of Object.keys(TARGETS) as TargetKey[]) {
    const sum = source.match(pinLine(`DROID_CLI_SHA512_${key}`))?.[1];
    if (!sum || !SHA512_PATTERN.test(sum))
      throw new Error(`DROID_CLI_SHA512_${key} is missing or not a SHA-512`);
    sha512[key] = sum;
  }
  return { version: validateVersion(version), sha512 };
}

export function writePin(source: string, pin: Pin): string {
  const entries: [string, string][] = [
    ["DROID_CLI_VERSION", validateVersion(pin.version)],
    ...(Object.keys(TARGETS) as TargetKey[]).map((key): [string, string] => {
      const sum = pin.sha512[key];
      if (!SHA512_PATTERN.test(sum ?? ""))
        throw new Error(`No SHA-512 for ${TARGETS[key]}`);
      return [`DROID_CLI_SHA512_${key}`, sum];
    }),
  ];
  let next = source;
  for (const [name, value] of entries) {
    if (!pinLine(name).test(next))
      throw new Error(`${name} is missing from the pin`);
    next = next.replace(pinLine(name), `${name}=${value}`);
  }
  return next;
}

async function fetchOk(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`GET ${url} returned ${response.status}`);
  return response;
}

async function hashRelease(version: string, target: string) {
  const url = `${RELEASES_URL}/releases/${version}/${target}/droid`;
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
  const requested = process.argv[2]?.trim();
  const version = validateVersion(
    requested ||
      (await (await fetchOk(`${RELEASES_URL}/LATEST`)).text()).trim(),
  );
  const source = await readFile(PIN_FILE, "utf8");
  const previous = source.match(pinLine("DROID_CLI_VERSION"))?.[1] ?? "";
  const sha512 = {} as Record<TargetKey, string>;
  for (const key of Object.keys(TARGETS) as TargetKey[]) {
    const { sha512: sum, bytes } = await hashRelease(version, TARGETS[key]);
    sha512[key] = sum;
    console.log(`${TARGETS[key]}  ${bytes} bytes  sha512 ${sum}`);
  }
  const next = writePin(source, { version, sha512 });
  const changed = next !== source;
  if (changed) await writeFile(PIN_FILE, next);
  console.log(
    changed
      ? `Pinned droid CLI ${previous} -> ${version}`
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
