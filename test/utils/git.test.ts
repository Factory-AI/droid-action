import { expect, it } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createGitRunner } from "../../src/utils/git";

it("reports the signal that killed git", () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "git-signal-"));
  fs.writeFileSync(
    path.join(bin, "git"),
    "#!/bin/sh\necho partial >&2\nkill -TERM $$\n",
    { mode: 0o755 },
  );
  try {
    const result = createGitRunner(bin, { env: { PATH: bin } })(["status"]);
    expect(result).toMatchObject({
      status: 1,
      signal: "SIGTERM",
      stderr: "partial\n",
    });
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
});
