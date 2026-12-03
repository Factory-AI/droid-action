import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  pinnedKeys,
  readPin,
  targetOf,
  writePin,
} from "../../scripts/bump-droid-cli";

const installer = path.resolve(import.meta.dir, "../../lib/install-droid.sh");
const PINNED = "1.26.0";
const TOOLS = [
  "sh",
  "awk",
  "grep",
  "tr",
  "mktemp",
  "mkdir",
  "cp",
  "chmod",
  "mv",
  "rm",
  "cat",
  "perl",
];

let dir: string;
let bin: string;
let server: string;
let script: string;

function sha(algorithm: "sha256" | "sha512", data: string) {
  return createHash(algorithm).update(data).digest("hex");
}

// Puts a tool on the installer's PATH. Where GNU sha256sum or sha512sum is
// missing (stock macOS), an equivalent shasum wrapper stands in for it.
async function link(...tools: string[]) {
  for (const tool of tools) {
    const target = Bun.which(tool);
    if (target) {
      await fs.symlink(target, path.join(bin, tool));
      continue;
    }
    const bits = tool.match(/^sha(256|512)sum$/)?.[1];
    const shasum = Bun.which("shasum");
    if (!bits || !shasum) throw new Error(`${tool} is not installed`);
    await fs.writeFile(
      path.join(bin, tool),
      `#!/bin/sh\nexec ${shasum} -a ${bits} "$@"\n`,
      { mode: 0o755 },
    );
  }
}

async function serve(urlPath: string, body: string) {
  const file = path.join(server, urlPath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, body);
}

function binaryFor(target: string, version = PINNED) {
  return `droid ${version} for ${target}\n`;
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "install-droid-"));
  bin = path.join(dir, "bin");
  server = path.join(dir, "server");
  await fs.mkdir(bin);
  await fs.mkdir(server);
  await link(...TOOLS);
  // Serves https://downloads.factory.ai/<path> from $FAKE_SERVER/<path> and
  // records every URL it was asked for.
  await fs.writeFile(
    path.join(bin, "curl"),
    `#!/bin/sh
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift ;;
    https://*) url="$1" ;;
  esac
  shift
done
echo "$url" >>"$CURL_LOG"
file="$FAKE_SERVER/\${url#https://downloads.factory.ai/}"
[ -f "$file" ] || exit 22
cp "$file" "$out"
`,
    { mode: 0o755 },
  );
  await fs.writeFile(
    path.join(bin, "uname"),
    `#!/bin/sh\ncase "$1" in -s) echo "$FAKE_OS" ;; -m) echo "$FAKE_ARCH" ;; *) echo "$FAKE_OS $FAKE_ARCH" ;; esac\n`,
    { mode: 0o755 },
  );
  await fs.writeFile(
    path.join(bin, "sysctl"),
    `#!/bin/sh\n[ -n "$FAKE_AVX2" ] && echo "machdep.cpu.leaf7_features: AVX2"\nexit 0\n`,
    { mode: 0o755 },
  );

  // The installer under test, pinned to the fake builds served above.
  const source = await fs.readFile(installer, "utf8");
  const sha512: Record<string, string> = {};
  for (const key of pinnedKeys(source)) {
    const target = targetOf(key);
    sha512[key] = sha("sha512", binaryFor(target));
    await serve(
      `factory-cli/releases/${PINNED}/${target}/droid`,
      binaryFor(target),
    );
  }
  script = path.join(dir, "install-droid.sh");
  await fs.writeFile(script, writePin(source, { version: PINNED, sha512 }));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

async function install(
  options: {
    os?: string;
    arch?: string;
    version?: string;
    avx2?: boolean;
  } = {},
) {
  const dest = path.join(dir, "dest");
  const log = path.join(dir, "curl.log");
  await fs.writeFile(log, "");
  const child = Bun.spawn(
    ["sh", script, dest, ...(options.version ? [options.version] : [])],
    {
      cwd: dir,
      env: {
        PATH: bin,
        HOME: dir,
        TMPDIR: dir,
        GITHUB_ACTIONS: "true",
        CURL_LOG: log,
        FAKE_SERVER: server,
        FAKE_OS: options.os ?? "Linux",
        FAKE_ARCH: options.arch ?? "aarch64",
        ...(options.avx2 ? { FAKE_AVX2: "1" } : {}),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const installed = await fs
    .readFile(path.join(dest, "droid"), "utf8")
    .catch(() => undefined);
  const urls = (await fs.readFile(log, "utf8")).split("\n").filter(Boolean);
  return { stdout, stderr, exitCode, installed, urls };
}

describe("install-droid.sh", () => {
  it("installs the pinned build straight from the release bucket", async () => {
    await link("sha512sum");
    const result = await install();
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.urls).toEqual([
      `https://downloads.factory.ai/factory-cli/releases/${PINNED}/linux/arm64/droid`,
    ]);
    expect(result.installed).toBe(binaryFor("linux/arm64"));
    expect(result.stdout).not.toContain("::warning");
  });

  it("accepts the pinned version when it is named explicitly", async () => {
    await link("sha512sum");
    const result = await install({ version: PINNED });
    expect(result.exitCode).toBe(0);
    expect(result.installed).toBe(binaryFor("linux/arm64"));
  });

  it("refuses a build whose SHA-512 differs from the pin", async () => {
    await link("sha512sum");
    await serve(
      `factory-cli/releases/${PINNED}/linux/arm64/droid`,
      "tampered\n",
    );
    const result = await install();
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("SHA-512 mismatch");
    expect(result.installed).toBeUndefined();
  });

  it("falls back to shasum when sha512sum is missing", async () => {
    await link("shasum");
    const result = await install();
    expect(result.exitCode).toBe(0);
    expect(result.installed).toBe(binaryFor("linux/arm64"));
  });

  it("fails closed before downloading when no SHA-512 tool exists", async () => {
    const result = await install();
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("neither sha512sum nor shasum");
    expect(result.urls).toEqual([]);
    expect(result.installed).toBeUndefined();
  });

  it.each([
    [{ os: "Darwin", arch: "x86_64" }, "darwin/x64-baseline"],
    [{ os: "Darwin", arch: "x86_64", avx2: true }, "darwin/x64"],
    [{ os: "Darwin", arch: "arm64" }, "darwin/arm64"],
  ])("installs the pinned %o build as %s", async (platform, target) => {
    await link("shasum");
    const result = await install(platform);
    expect(result.exitCode).toBe(0);
    expect(result.urls).toEqual([
      `https://downloads.factory.ai/factory-cli/releases/${PINNED}/${target}/droid`,
    ]);
    expect(result.installed).toBe(binaryFor(target));
  });

  it("fails on a platform with no pinned build", async () => {
    await link("sha512sum");
    const result = await install({ os: "MINGW64_NT-10.0", arch: "x86_64" });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("path_to_droid_executable");
    expect(result.urls).toEqual([]);
  });

  it("refuses a version that has no pinned SHA-512", async () => {
    await link("sha512sum");
    const result = await install({ version: "1.25.0" });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(
      "droid_version '1.25.0' has no pinned SHA-512",
    );
    expect(result.urls).toEqual([]);
    expect(result.installed).toBeUndefined();
  });

  describe("droid_version latest", () => {
    const latest = "9.9.9";
    const url = `factory-cli/releases/${latest}/linux/arm64/droid`;

    beforeEach(async () => {
      await link("sha256sum");
      await serve("factory-cli/LATEST", `${latest}\n`);
      await serve(url, binaryFor("linux/arm64", latest));
    });

    it("installs the newest release with a warning that it is unpinned", async () => {
      await serve(
        `${url}.sha256`,
        `${sha("sha256", binaryFor("linux/arm64", latest))}\n`,
      );
      const result = await install({ version: "latest" });
      expect(result.exitCode).toBe(0);
      expect(result.installed).toBe(binaryFor("linux/arm64", latest));
      expect(result.stdout).toContain("::warning title=Unpinned droid CLI::");
      expect(result.urls).toEqual([
        "https://downloads.factory.ai/factory-cli/LATEST",
        `https://downloads.factory.ai/${url}`,
        `https://downloads.factory.ai/${url}.sha256`,
      ]);
    });

    it.each([
      ["a mismatched checksum", sha("sha256", "something else")],
      ["an empty checksum", ""],
    ])("refuses %s", async (_, published) => {
      await serve(`${url}.sha256`, published);
      const result = await install({ version: "latest" });
      expect(result.exitCode).not.toBe(0);
      expect(result.installed).toBeUndefined();
    });

    it("refuses a LATEST that is not a release version", async () => {
      await serve("factory-cli/LATEST", "../../evil\n");
      const result = await install({ version: "latest" });
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("not a release version");
      expect(result.urls).toEqual([
        "https://downloads.factory.ai/factory-cli/LATEST",
      ]);
    });
  });
});

describe("droid CLI pin", () => {
  it("pins a SHA-512 for every build the installer can select", async () => {
    const pin = readPin(await fs.readFile(installer, "utf8"));
    expect(Object.keys(pin.sha512).map(targetOf).sort()).toEqual([
      "darwin/arm64",
      "darwin/x64",
      "darwin/x64-baseline",
      "linux/arm64",
      "linux/x64",
      "linux/x64-baseline",
    ]);
  });

  it("rewrites every pinned line in place", async () => {
    const source = await fs.readFile(installer, "utf8");
    const next = {
      version: "9.8.7",
      sha512: Object.fromEntries(
        pinnedKeys(source).map((key) => [key, sha("sha512", key)]),
      ),
    };
    const rewritten = writePin(source, next);
    expect(readPin(rewritten)).toEqual(next);
    expect(rewritten.split("\n").length).toBe(source.split("\n").length);
  });

  it("refuses to write a pin without every build's SHA-512", async () => {
    const source = await fs.readFile(installer, "utf8");
    const { LINUX_ARM64: _, ...partial } = readPin(source).sha512;
    expect(() =>
      writePin(source, { version: "9.8.7", sha512: partial }),
    ).toThrow("linux/arm64");
  });

  it("refuses a SHA-512 for a build the installer does not pin", async () => {
    const source = await fs.readFile(installer, "utf8");
    const pin = readPin(source);
    expect(() =>
      writePin(source, {
        version: pin.version,
        sha512: { ...pin.sha512, WINDOWS_X64: sha("sha512", "exe") },
      }),
    ).toThrow("WINDOWS_X64");
  });
});
