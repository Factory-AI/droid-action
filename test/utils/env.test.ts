import { describe, expect, it } from "bun:test";
import { pickEnv } from "../../src/utils/env";

describe("pickEnv", () => {
  it("keeps only the named variables that are set", () => {
    expect(
      pickEnv({ PATH: "/bin", HOME: "", GITHUB_TOKEN: "secret", LANG: "C" }, [
        "PATH",
        "HOME",
        "TMPDIR",
        "LANG",
      ]),
    ).toEqual({ PATH: "/bin", LANG: "C" });
  });
});
