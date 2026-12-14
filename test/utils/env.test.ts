import { describe, expect, it } from "bun:test";
import { envWithFallback, pickEnv } from "../../src/utils/env";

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

describe("envWithFallback", () => {
  it("prefers the canonical variable over the deprecated alias and trims values", () => {
    expect(
      envWithFallback(
        {
          AUTOAPPROVE_API_BASE_URL: "  https://app.factory.ai  ",
          RISK_API_BASE_URL: "https://legacy.example",
        },
        "AUTOAPPROVE_API_BASE_URL",
        "RISK_API_BASE_URL",
      ),
    ).toBe("https://app.factory.ai");
  });

  it("falls back to the deprecated alias when the canonical variable is missing or blank", () => {
    expect(
      envWithFallback(
        {
          AUTOAPPROVE_API_BASE_URL: "   ",
          RISK_API_BASE_URL: " https://legacy.example ",
        },
        "AUTOAPPROVE_API_BASE_URL",
        "RISK_API_BASE_URL",
      ),
    ).toBe("https://legacy.example");
    expect(
      envWithFallback(
        { AUTOAPPROVE_API_BASE_URL: "", RISK_API_BASE_URL: "  " },
        "AUTOAPPROVE_API_BASE_URL",
        "RISK_API_BASE_URL",
      ),
    ).toBeUndefined();
  });
});
