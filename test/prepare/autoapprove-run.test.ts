import { describe, expect, it } from "bun:test";
import {
  sessionIsolationFor,
  type AutoapproveRunInputs,
} from "../../src/prepare/autoapprove-run";

describe("sessionIsolationFor", () => {
  const mintsTokens = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example" };
  const inputs = (
    overrides: Partial<AutoapproveRunInputs> = {},
  ): AutoapproveRunInputs => ({
    available: true,
    automaticApprove: true,
    run: { kind: "auto" },
    autoapprovePrNumber: "",
    ...overrides,
  });

  it("requires isolation where autoapprove is on in a job that can mint identity tokens", () => {
    expect(sessionIsolationFor(inputs(), mintsTokens)).toBe("required");
    expect(
      sessionIsolationFor(
        inputs({
          automaticApprove: false,
          run: { kind: "explicit", capabilities: ["autoapprove"], all: false },
        }),
        mintsTokens,
      ),
    ).toBe("required");
  });

  it("leaves the session as it was where there is no approval to report", () => {
    // Autoapprove off, the job cannot mint a token, or an action without
    // autoapprove steps.
    expect(
      sessionIsolationFor(inputs({ automaticApprove: false }), mintsTokens),
    ).toBe("");
    expect(sessionIsolationFor(inputs(), {})).toBe("");
    expect(
      sessionIsolationFor(inputs(), { ACTIONS_ID_TOKEN_REQUEST_URL: " " }),
    ).toBe("");
    expect(sessionIsolationFor(inputs({ available: false }), mintsTokens)).toBe(
      "",
    );
  });
});
