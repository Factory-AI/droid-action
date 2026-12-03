import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const ROOT = path.resolve(import.meta.dir, "../..");
const LIB = path.join(ROOT, "lib/factory-run.sh");
const VERSION = /^BUN_VERSION=(\S+)$/m.exec(fs.readFileSync(LIB, "utf8"))![1]!;
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const UNAME_STUB = `#!/usr/bin/env bash
echo "$STUB_UNAME"
`;

const SYSCTL_STUB = `#!/usr/bin/env bash
case "$*" in
  "-n sysctl.proc_translated") echo "\${STUB_ROSETTA:-0}" ;;
  "-a") [ -n "\${STUB_AVX2:-}" ] && echo "machdep.cpu.leaf7_features: SMEP BMI1 AVX2 BMI2" ;;
esac
`;

// Serves any bun download as a zip holding a stub bun.
const CURL_STUB = `#!/usr/bin/env bash
while [ $# -gt 0 ]; do
  case "$1" in -o) out="$2"; shift ;; https://*) url="$1" ;; esac
  shift
done
echo "$url" >> "$STUB_LOG"
build="\${url##*/bun-}"
python3 - "$out" "bun-\${build%.zip}/bun" <<'PY'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    z.writestr(sys.argv[2], "#!/bin/sh\\necho stub bun\\n")
PY
`;

// Reports every file as having the SHA-512 in STUB_SUM.
const SHASUM_STUB = `#!/usr/bin/env bash
echo "shasum $*" >> "$STUB_LOG"
echo "$STUB_SUM  \${*: -1}"
`;

// The tools install_bun needs, without bun or (unless asked) sha512sum.
function machine({ sha512sum = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "install-bun-"));
  dirs.push(root);
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const tools = ["bash", "id", "grep", "cut", "mkdir", "unzip", "python3"];
  tools.push("chmod", "mv", "rm");
  if (sha512sum) tools.push("sha512sum");
  for (const tool of tools) {
    fs.symlinkSync(Bun.which(tool)!, path.join(bin, tool));
  }
  const stubs = {
    uname: UNAME_STUB,
    sysctl: SYSCTL_STUB,
    curl: CURL_STUB,
    shasum: SHASUM_STUB,
  };
  for (const [name, stub] of Object.entries(stubs)) {
    fs.writeFileSync(path.join(bin, name), stub, { mode: 0o755 });
  }
  const log = path.join(root, "calls.log");
  fs.writeFileSync(log, "");
  const home = path.join(root, "home");
  return {
    home,
    stub(name: string, body: string) {
      fs.rmSync(path.join(bin, name), { force: true });
      fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
    },
    run(env: Record<string, string>) {
      const proc = Bun.spawnSync(
        [
          path.join(bin, "bash"),
          "-c",
          '. "$1" && install_bun "$2"',
          "bash",
          LIB,
          root,
        ],
        {
          env: { PATH: bin, HOME: home, STUB_LOG: log, ...env },
          stderr: "pipe",
        },
      );
      return {
        status: proc.exitCode,
        stderr: proc.stderr.toString(),
        calls: fs.readFileSync(log, "utf8").trim().split("\n"),
        installed: fs.existsSync(path.join(home, ".bun/bin/bun")),
      };
    },
  };
}

const url = (build: string) =>
  `https://github.com/oven-sh/bun/releases/download/bun-v${VERSION}/bun-${build}.zip`;

const hostAvx2 = fs.readFileSync("/proc/cpuinfo", "utf8").includes("avx2");
const hostMusl = fs.existsSync("/etc/alpine-release") ? "-musl" : "";

describe("install_bun", () => {
  it.each([
    ["Darwin arm64", {}, "darwin-aarch64"],
    ["Darwin x86_64", { STUB_AVX2: "1" }, "darwin-x64"],
    ["Darwin x86_64", {}, "darwin-x64-baseline"],
    ["Darwin x86_64", { STUB_ROSETTA: "1" }, "darwin-aarch64"],
    ["Linux aarch64", {}, `linux-aarch64${hostMusl}`],
    ["Linux x86_64", {}, `linux-x64${hostMusl}${hostAvx2 ? "" : "-baseline"}`],
  ])(
    "on %s %o downloads %s and rejects a build that is not the pinned one",
    (uname, env, build) => {
      const m = machine();
      const run = m.run({ STUB_UNAME: uname, ...env });
      expect(run.calls).toEqual([url(build)]);
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain(
        `The bun ${VERSION} download (${build}) does not match its pinned SHA-512`,
      );
      expect(run.installed).toBe(false);
    },
  );

  it("refuses platforms with no pinned build", () => {
    const run = machine().run({ STUB_UNAME: "FreeBSD amd64" });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(
      `No bun build is pinned for FreeBSD amd64; put bun ${VERSION} on PATH.`,
    );
    expect(run.calls).toEqual([""]);
  });

  it("checks with shasum where sha512sum is missing, as on macOS", () => {
    const pinned = /darwin-aarch64\) sum=([0-9a-f]{128})/.exec(
      fs.readFileSync(LIB, "utf8"),
    )![1]!;
    const m = machine({ sha512sum: false });
    const run = m.run({ STUB_UNAME: "Darwin arm64", STUB_SUM: pinned });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.calls[1]).toMatch(/^shasum -a 512 -- \S+\/bun\.zip$/);
    expect(run.installed).toBe(true);
    const bun = path.join(m.home, ".bun/bin/bun");
    expect(fs.statSync(bun).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(bun, "utf8")).toBe("#!/bin/sh\necho stub bun\n");
    expect(fs.readdirSync(path.dirname(bun))).toEqual(["bun"]);
  });

  it("leaves no partly written bun when extraction fails", () => {
    const pinned = /darwin-aarch64\) sum=([0-9a-f]{128})/.exec(
      fs.readFileSync(LIB, "utf8"),
    )![1]!;
    const m = machine({ sha512sum: false });
    const bunBin = path.join(m.home, ".bun/bin");
    // Writes half a binary wherever unzip was told to put it, then fails.
    m.stub(
      "unzip",
      `#!/usr/bin/env bash
dir=""
while [ $# -gt 0 ]; do [ "$1" = -d ] && dir="$2"; shift; done
if [ -n "$dir" ]; then printf partial > "$dir/bun"; else printf partial; fi
exit 9
`,
    );
    const run = m.run({ STUB_UNAME: "Darwin arm64", STUB_SUM: pinned });
    expect(run.status).not.toBe(0);
    expect(run.installed).toBe(false);
    expect(fs.readdirSync(bunBin)).toEqual([]);
  });

  it("pins a 128-character SHA-512 for every build", () => {
    const sums = [
      ...fs.readFileSync(LIB, "utf8").matchAll(/^ +([\w-]+)\) sum=(\w+) ;;$/gm),
    ];
    expect(sums.map((s) => s[1])).toEqual([
      "linux-x64",
      "linux-x64-baseline",
      "linux-aarch64",
      "linux-x64-musl",
      "linux-x64-musl-baseline",
      "linux-aarch64-musl",
      "darwin-x64",
      "darwin-x64-baseline",
      "darwin-aarch64",
    ]);
    for (const s of sums) expect(s[2]).toMatch(/^[0-9a-f]{128}$/);
  });
});

describe("bun installs", () => {
  it("never run bun's install script", () => {
    const run = Bun.spawnSync(
      ["git", "-C", ROOT, "grep", "-l", "bun.sh/install", "--", ":!test/"],
      { stdout: "pipe" },
    );
    expect(run.stdout.toString()).toBe("");
  });
});
