import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Octokit } from "@octokit/rest";
import {
  createOctokit,
  withRequestRedaction,
} from "../../../src/github/api/client";
import {
  redactCredentialPatterns,
  redactCredentials,
  redactSecrets,
  stringifyRedactedJson,
} from "../../../src/utils/redact-credentials";

const TOKEN = `ghs_${"B".repeat(36)}`;
// Matches no token format, so only exact-value redaction can catch it.
const FACTORY_KEY = "factory-key-value-abcdefghijklmnop";
const OTHER_PAT = `ghp_${"C".repeat(36)}`;
const LEAKY_TEXT = `token ${TOKEN} key ${FACTORY_KEY} pat ${OTHER_PAT}`;

type CapturedRequest = {
  method: string;
  url: string;
  body: string;
  headers: Record<string, string>;
};

describe("canonical credential quote preservation", () => {
  const secret = "fixture-sensitive-value";
  for (const scheme of ["Basic", "Bearer"]) {
    for (const quote of ["'", '"']) {
      test(`${scheme}: preserves outer shell and value quote delimiters ${quote}`, () => {
        const cases = [
          [
            `curl -H ${quote}Authorization: ${scheme} ${secret}${quote}`,
            `curl -H ${quote}Authorization: ${scheme} [REDACTED]${quote}`,
          ],
          [
            `Authorization: ${scheme} ${quote}${secret}${quote}`,
            `Authorization: ${scheme} ${quote}[REDACTED]${quote}`,
          ],
          [
            `Authorization: ${quote}${scheme} ${secret}${quote}`,
            `Authorization: ${quote}${scheme} [REDACTED]${quote}`,
          ],
          [
            `Authorization: ${quote}${scheme} ${secret} with spaces${quote}`,
            `Authorization: ${quote}${scheme} [REDACTED]${quote}`,
          ],
          [
            `Authorization: ${quote}${scheme} ${secret}`,
            `Authorization: ${quote}${scheme} [REDACTED]`,
          ],
        ];
        for (const [raw, expected] of cases) {
          const actual = redactCredentialPatterns(raw!);
          expect(actual).toBe(expected!);
          expect(actual).not.toContain(secret);
          expect(redactCredentialPatterns(actual)).toBe(actual);
        }
      });
    }
  }
  for (const name of [
    "FACTORY_API_KEY",
    "APP_PRIVATE_KEY",
    "password",
    "secret",
  ]) {
    for (const quote of ["'", '"']) {
      test(`${name}: preserves quoted assignment delimiters ${quote}`, () => {
        for (const [raw, expected] of [
          [
            `${name}=${quote}${secret}${quote}`,
            `${name}=${quote}[REDACTED]${quote}`,
          ],
          [
            `${name}=${quote}${secret} with spaces${quote}`,
            `${name}=${quote}[REDACTED]${quote}`,
          ],
          [`${name}=${quote}${secret}`, `${name}=${quote}[REDACTED]`],
          [`'${name}=${secret}'`, `'${name}=[REDACTED]'`],
        ]) {
          const actual = redactCredentialPatterns(raw!);
          expect(actual).toBe(expected!);
          expect(actual).not.toContain(secret);
          expect(redactCredentialPatterns(actual)).toBe(actual);
        }
      });
    }
  }
  for (const quote of ["'", '"']) {
    for (const prefix of [
      "password=",
      "Authorization: Basic ",
      "Authorization: ",
    ]) {
      for (const slashes of [1, 2, 3, 4]) {
        test(`escape-aware quoted ${prefix} delimiter ${quote}, backslashes=${slashes}`, () => {
          const scheme = prefix === "Authorization: " ? "Bearer " : "";
          const credential =
            slashes % 2
              ? `alpha${"\\".repeat(slashes)}${quote}omega`
              : `alpha${"\\".repeat(slashes)}`;
          const suffix = ', "safe": "visible"';
          const raw = `${prefix}${quote}${scheme}${credential}${quote}${suffix}`;
          const actual = redactCredentialPatterns(raw);
          expect(actual).toBe(
            `${prefix}${quote}${scheme}[REDACTED]${quote}${suffix}`,
          );
          expect(actual).not.toContain("alpha");
          expect(actual).not.toContain("omega");
          expect(redactCredentialPatterns(actual)).toBe(actual);
        });
      }
      test(`masks an unclosed quoted ${prefix} value ending in a backslash ${quote}`, () => {
        const scheme = prefix === "Authorization: " ? "Bearer " : "";
        const raw = `${prefix}${quote}${scheme}alpha\\\nnext_safe_field=visible`;
        const actual = redactCredentialPatterns(raw);
        expect(actual).toBe(
          `${prefix}${quote}${scheme}[REDACTED]\nnext_safe_field=visible`,
        );
        expect(actual).not.toContain("alpha");
        expect(redactCredentialPatterns(actual)).toBe(actual);
      });
    }
  }
  test("keeps exact-secret-first redaction and canonical token placeholders idempotent", () => {
    const raw = `curl -H 'Authorization: Basic ${secret}'`;
    expect(redactSecrets(raw, [secret])).toBe(
      "curl -H 'Authorization: Basic [REDACTED]'",
    );
    expect(
      redactCredentials(`APP_PRIVATE_KEY="${secret}"`, {
        APP_PRIVATE_KEY: secret,
      }),
    ).toBe('APP_PRIVATE_KEY="[REDACTED]"');
    const token = `ghs_${"Z".repeat(36)}`;
    expect(redactCredentialPatterns(token)).toBe("[REDACTED_GITHUB_TOKEN]");
    expect(redactCredentialPatterns(redactCredentialPatterns(token))).toBe(
      "[REDACTED_GITHUB_TOKEN]",
    );
  });
});

describe("canonical JSON-encoded credential quote preservation", () => {
  const secret = "fixture-sensitive-left with spaces fixture-sensitive-right";
  const metadata = {
    keep: true,
    count: 2,
    values: ["ordinary quoted prose", String.raw`safe\backslashes`, null],
  };
  const encode = (
    record: Record<string, unknown>,
    unicodeQuotes: boolean,
    unicodeBackslashes = false,
  ) => {
    const serialized = unicodeBackslashes
      ? JSON.stringify(record).replaceAll(String.raw`\\`, String.raw`\u005c`)
      : JSON.stringify(record);
    return unicodeQuotes
      ? serialized.replaceAll(String.raw`\"`, String.raw`\u0022`)
      : serialized;
  };

  for (const [prefix, scheme] of [
    ["password=", ""],
    ["APP_PRIVATE_KEY=", ""],
    ["FACTORY_API_KEY\t=\t", ""],
    ["Authorization: Bearer ", ""],
    ["Authorization: ", "Bearer "],
    ["Authorization:\t", "Basic\t"],
  ]) {
    for (const unicodeQuotes of [false, true]) {
      test(`preserves JSON shape and quoted ${prefix} ${scheme}, unicode=${unicodeQuotes}`, () => {
        const record = {
          id: 7,
          output: `${prefix}"${scheme}${secret}" tail=SAFE`,
          metadata,
        };
        const expected = {
          ...record,
          output: `${prefix}"${scheme}[REDACTED]" tail=SAFE`,
        };
        const input = encode(record, unicodeQuotes);
        for (const actual of [
          redactCredentialPatterns(input),
          redactSecrets(input, []),
        ]) {
          expect(JSON.parse(actual)).toEqual(expected);
          expect(actual).toBe(encode(expected, unicodeQuotes));
          expect(actual).not.toContain("fixture-sensitive-left");
          expect(actual).not.toContain("fixture-sensitive-right");
          expect(redactCredentialPatterns(actual)).toBe(actual);
        }
      });
    }
  }

  for (const [prefix, scheme] of [
    ["password=", ""],
    ["Authorization: Basic ", ""],
    ["Authorization: ", "Bearer "],
  ]) {
    for (const slashes of [0, 1, 2, 3, 4, 5]) {
      test(`preserves native and JSON inner-quote parity: ${prefix} backslashes=${slashes}`, () => {
        const output = `${prefix}"${scheme}fixture-left${"\\".repeat(slashes)}"fixture-right" tail=SAFE`;
        const expected = `${prefix}"${scheme}[REDACTED]"${slashes % 2 ? "" : 'fixture-right"'} tail=SAFE`;
        expect(redactCredentialPatterns(output)).toBe(expected);
        for (const unicodeQuotes of [false, true]) {
          for (const unicodeBackslashes of [false, true]) {
            const record = { id: 8, output, metadata };
            const expectedRecord = { ...record, output: expected };
            const actual = redactSecrets(
              encode(record, unicodeQuotes, unicodeBackslashes),
              [],
            );
            expect(JSON.parse(actual)).toEqual(expectedRecord);
            expect(actual).toBe(
              encode(expectedRecord, unicodeQuotes, unicodeBackslashes),
            );
            expect(actual).not.toContain("fixture-left");
            expect(actual.includes("fixture-right")).toBe(slashes % 2 === 0);
            expect(redactCredentialPatterns(actual)).toBe(actual);
          }
        }
      });
    }
  }

  for (const space of [
    "\t",
    "\v",
    "\f",
    " ",
    "\u00a0",
    "\u1680",
    "\u2000",
    "\u2001",
    "\u2002",
    "\u2003",
    "\u2004",
    "\u2005",
    "\u2006",
    "\u2007",
    "\u2008",
    "\u2009",
    "\u200a",
    "\u2028",
    "\u2029",
    "\u202f",
    "\u205f",
    "\u3000",
    "\ufeff",
  ]) {
    const code = space.charCodeAt(0);
    test(`preserves every JSON spelling of horizontal whitespace U+${code.toString(16)}`, () => {
      const nativeSpelling = JSON.stringify(space).slice(1, -1);
      const hex = code.toString(16).padStart(4, "0");
      const spellings = new Set([
        nativeSpelling,
        String.raw`\u${hex}`,
        String.raw`\u${hex.toUpperCase()}`,
      ]);
      for (const [prefix, scheme] of [
        [`Authorization:${space}`, ""],
        [`Authorization:${space}Bearer${space}`, ""],
        [`Authorization:${space}`, `Basic${space}`],
        [`password${space}=${space}`, ""],
      ]) {
        const output = `${prefix}"${scheme}${secret}" tail=SAFE`;
        const expectedOutput = `${prefix}"${scheme}[REDACTED]" tail=SAFE`;
        expect(redactCredentialPatterns(output)).toBe(expectedOutput);
        const record = { output, keep: true, metadata: { space, ...metadata } };
        const expectedRecord = { ...record, output: expectedOutput };
        for (const spelling of spellings) {
          const input = JSON.stringify(record).replaceAll(
            nativeSpelling,
            spelling,
          );
          const actual = redactSecrets(input, []);
          expect(JSON.parse(actual)).toEqual(expectedRecord);
          expect(actual).toBe(
            JSON.stringify(expectedRecord).replaceAll(nativeSpelling, spelling),
          );
          expect(actual).not.toContain("fixture-sensitive-left");
          expect(actual).not.toContain("fixture-sensitive-right");
          expect(redactCredentialPatterns(actual)).toBe(actual);
        }
      }
    });
  }

  for (const prefix of [
    "prefix password=",
    "prefix Authorization: Basic ",
    "prefix Authorization: ",
  ]) {
    for (const slashes of [0, 1, 2, 3, 4, 5, 64, 65]) {
      test(`masks truncated encoded quotes at EOF: ${prefix} backslashes=${slashes}`, () => {
        const opening = String.raw`\"`;
        const input = `${prefix}${opening}${"\\".repeat(slashes)}`;
        const actual = redactCredentialPatterns(input);
        expect(actual).toBe(`${prefix}${opening}[REDACTED]`);
        expect(redactCredentialPatterns(actual)).toBe(actual);
      });
    }
  }

  test("preserves unrelated identifiers and native authorization line boundaries", () => {
    const safe = {
      output:
        'xauthorization="fixture-public-value" notpassword="fixture-public-value"',
      metadata,
    };
    expect(redactCredentialPatterns(JSON.stringify(safe))).toBe(
      JSON.stringify(safe),
    );
    expect(redactCredentialPatterns("Authorization:\nSAFE_NEXT")).toBe(
      "Authorization:\nSAFE_NEXT",
    );
    const jwt = "eyJhbGciOiJub25lIn0.eyJmaXh0dXJlIjp0cnVlfQ.fixture_signature";
    expect(
      redactCredentialPatterns(`Authorization: Bearer ${jwt}\nSAFE_NEXT`),
    ).toBe("Authorization: Bearer [REDACTED]\nSAFE_NEXT");
  });
});

describe("canonical credential JSONL separator preservation", () => {
  test("keeps adjacent exact-redacted assignments and JSONL formatting byte-for-byte", () => {
    const raw =
      '{"output":"GITHUB_TOKEN=unknownAlpha\\nFACTORY_API_KEY=unknownOmega"}\n';
    expect(redactSecrets(raw, ["unknownAlpha", "unknownOmega"])).toBe(
      '{"output":"GITHUB_TOKEN=[REDACTED]\\nFACTORY_API_KEY=[REDACTED]"}\n',
    );
  });
  for (const separator of [
    String.raw`\n`,
    String.raw`\r`,
    String.raw`\t`,
    String.raw`\r\n`,
  ]) {
    for (const [first, second] of [
      ["GITHUB_TOKEN=", "FACTORY_API_KEY="],
      ["Authorization: Basic ", "password="],
      ["password=", "Authorization: Bearer "],
      ["Authorization: Bearer ", "Authorization: Basic "],
    ]) {
      test(`masks both unknown fields without exact secrets across ${separator}: ${first} then ${second}`, () => {
        const raw = `{"output":"${first}unknownAlpha${separator}${second}unknownOmega"}\n`;
        const expected = `{"output":"${first}[REDACTED]${separator}${second}[REDACTED]"}\n`;
        const actual = redactSecrets(raw, []);
        expect(actual).toBe(expected);
        expect(actual).not.toContain("unknownAlpha");
        expect(actual).not.toContain("unknownOmega");
        expect(redactCredentialPatterns(actual)).toBe(actual);
      });
    }
  }
  for (const separatorEnd of ["n", "r", "t", String.raw`r\n`]) {
    for (const slashes of [1, 2, 3, 4]) {
      test(`keeps auth-to-auth continuation masked with ${slashes} backslashes before ${separatorEnd}`, () => {
        const raw = `Authorization: Basic unknownAlpha${"\\".repeat(slashes)}${separatorEnd}Authorization: Bearer unknownOmega`;
        const retainedSeparator =
          slashes % 2
            ? `\\${separatorEnd}`
            : separatorEnd === String.raw`r\n`
              ? String.raw`\n`
              : "";
        const expected = retainedSeparator
          ? `Authorization: Basic [REDACTED]${retainedSeparator}Authorization: Bearer [REDACTED]`
          : "Authorization: Basic [REDACTED]";
        const actual = redactSecrets(raw, []);
        expect(actual).toBe(expected);
        expect(actual).not.toContain("unknownAlpha");
        expect(actual).not.toContain("unknownOmega");
        expect(redactCredentialPatterns(actual)).toBe(actual);
      });
    }
  }
  for (const quote of ["'", '"']) {
    for (const continuation of [
      `Authorization: ${quote}Bearer unknownOmega`,
      `Authorization: Basic ${quote}unknownOmega`,
      `password = ${quote}unknownOmega`,
    ]) {
      test(`masks unclosed even-run quoted continuation through line end: ${continuation}`, () => {
        const raw = `password=unknownAlpha\\\\n${continuation}\\\nnext_safe_field=visible`;
        const actual = redactSecrets(raw, []);
        expect(actual).toBe("password=[REDACTED]\nnext_safe_field=visible");
        expect(actual).not.toContain("unknownAlpha");
        expect(actual).not.toContain("unknownOmega");
        expect(redactCredentialPatterns(actual)).toBe(actual);
      });
    }
    for (const continuation of [
      `Authorization: ${quote}Bearer unknownOmega${quote}`,
      `Authorization: Basic ${quote}unknownOmega${quote}`,
      `password = ${quote}unknownOmega${quote}`,
      "password = unknownOmega",
    ]) {
      test(`masks even-run recognized continuation and leaves safe adjacent fields: ${continuation}`, () => {
        const suffix = ", safe=visible";
        const raw = `password=unknownAlpha\\\\n${continuation}${suffix}`;
        const actual = redactSecrets(raw, []);
        expect(actual).toBe(`password=[REDACTED]${suffix}`);
        expect(actual).not.toContain("unknownAlpha");
        expect(actual).not.toContain("unknownOmega");
        expect(redactCredentialPatterns(actual)).toBe(actual);
      });
    }
  }
  test("does not cross an actual line break when masking an embedded field prefix", () => {
    const raw =
      "password=unknownAlpha\\\\nAuthorization:\nnext_safe_field=visible";
    expect(redactCredentialPatterns(raw)).toBe(
      "password=[REDACTED]\nnext_safe_field=visible",
    );
  });
  for (const newline of ["\n", "\r\n"]) {
    test(`preserves safe fields after an empty authorization header across ${JSON.stringify(newline)}`, () => {
      const raw = `Authorization:${newline}next_safe_field=visible`;
      expect(redactCredentialPatterns(raw)).toBe(raw);
      const embedded = `password=unknownAlpha\\\\nAuthorization:${newline}next_safe_field=visible`;
      expect(redactCredentialPatterns(embedded)).toBe(
        `password=[REDACTED]${newline}next_safe_field=visible`,
      );
    });
    test(`does not extend a quoted authorization scheme over ${JSON.stringify(newline)}`, () => {
      const raw = `Authorization: "Bearer${newline}next_safe_field=visible`;
      const actual = redactCredentialPatterns(raw);
      expect(actual).toBe(
        `Authorization: "[REDACTED]${newline}next_safe_field=visible`,
      );
      expect(redactCredentialPatterns(actual)).toBe(actual);
    });
  }
  for (const first of ["password=", "Authorization: Basic "]) {
    for (const slashes of [1, 2, 3, 4]) {
      test(`retains even backslash pairs inside unknown ${first} values, slashes=${slashes}`, () => {
        const separator = `${"\\".repeat(slashes)}n`;
        const raw = `${first}unknownAlpha${separator}FACTORY_API_KEY=unknownOmega`;
        const actual = redactCredentialPatterns(raw);
        expect(actual).toBe(
          slashes % 2
            ? `${first}[REDACTED]\\nFACTORY_API_KEY=[REDACTED]`
            : `${first}[REDACTED]`,
        );
        expect(actual).not.toContain("unknownAlpha");
        expect(actual).not.toContain("unknownOmega");
        expect(redactCredentialPatterns(actual)).toBe(actual);
      });
    }
    for (const suffix of [
      String.raw`alpha\omega`,
      String.raw`alpha\nordinarySuffix`,
      String.raw`alpha\runknown_field=omega`,
      String.raw`alpha\\nFACTORY_API_KEY=omega`,
      "alpha\\",
    ]) {
      test(`does not expose arbitrary backslash credential suffixes: ${first}${suffix}`, () => {
        const actual = redactCredentialPatterns(`${first}${suffix}`);
        expect(actual).toBe(`${first}[REDACTED]`);
        expect(actual).not.toContain("alpha");
        expect(actual).not.toContain("omega");
        expect(redactCredentialPatterns(actual)).toBe(actual);
      });
    }
  }
});

describe("GitHub client request redaction", () => {
  let requests: CapturedRequest[];
  let fetchSpy: ReturnType<typeof spyOn>;
  const originalKey = process.env.FACTORY_API_KEY;

  beforeEach(() => {
    requests = [];
    process.env.FACTORY_API_KEY = FACTORY_KEY;
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: unknown,
      init?: RequestInit,
    ) => {
      requests.push({
        method: init?.method ?? "GET",
        url: String(input),
        body: typeof init?.body === "string" ? init.body : "",
        headers: Object.fromEntries(
          new Headers(
            init?.headers as ConstructorParameters<typeof Headers>[0],
          ).entries(),
        ),
      });
      return new Response(JSON.stringify({ id: 1, data: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    if (originalKey === undefined) delete process.env.FACTORY_API_KEY;
    else process.env.FACTORY_API_KEY = originalKey;
  });

  function expectRedacted(body: string) {
    expect(body).toContain("[REDACTED");
    for (const secret of [TOKEN, FACTORY_KEY, OTHER_PAT]) {
      expect(body).not.toContain(secret);
    }
  }

  test("redacts comment bodies", async () => {
    const { rest } = createOctokit(TOKEN);
    await rest.issues.createComment({
      owner: "o",
      repo: "r",
      issue_number: 1,
      body: LEAKY_TEXT,
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("POST");
    expectRedacted(requests[0]!.body);
    // The credential the request authenticates with is left intact.
    expect(requests[0]!.headers.authorization).toContain(TOKEN);
  });

  test("redacts review comments nested in arrays", async () => {
    const { rest } = createOctokit(TOKEN);
    await rest.pulls.createReview({
      owner: "o",
      repo: "r",
      pull_number: 1,
      event: "COMMENT",
      body: "summary",
      comments: [{ path: "a.ts", line: 1, body: LEAKY_TEXT }],
    });

    expectRedacted(requests[0]!.body);
    expect(JSON.parse(requests[0]!.body).comments[0].path).toBe("a.ts");
  });

  test("redacts updates to PR descriptions and comments", async () => {
    const { rest } = createOctokit(TOKEN);
    await rest.pulls.update({
      owner: "o",
      repo: "r",
      pull_number: 1,
      body: LEAKY_TEXT,
    });
    await rest.issues.updateComment({
      owner: "o",
      repo: "r",
      comment_id: 2,
      body: LEAKY_TEXT,
    });

    expect(requests.map((r) => r.method)).toEqual(["PATCH", "PATCH"]);
    for (const request of requests) expectRedacted(request.body);
  });

  test("redacts GraphQL variables", async () => {
    const { graphql } = createOctokit(TOKEN);
    await graphql(
      `
        mutation ($threadId: ID!, $body: String!) {
          addPullRequestReviewThreadReply(
            input: { pullRequestReviewThreadId: $threadId, body: $body }
          ) {
            clientMutationId
          }
        }
      `,
      { threadId: "T_1", body: LEAKY_TEXT },
    );

    expectRedacted(requests[0]!.body);
    expect(JSON.parse(requests[0]!.body).variables.threadId).toBe("T_1");
    expect(requests[0]!.headers.authorization).toContain(TOKEN);
  });

  test("covers a standalone Octokit, its GraphQL client included", async () => {
    const octokit = withRequestRedaction(new Octokit({ auth: TOKEN }), TOKEN);
    await octokit.rest.issues.createComment({
      owner: "o",
      repo: "r",
      issue_number: 1,
      body: LEAKY_TEXT,
    });
    await octokit.graphql(`mutation ($body: String!) { x(body: $body) }`, {
      body: LEAKY_TEXT,
    });

    expect(requests).toHaveLength(2);
    for (const request of requests) expectRedacted(request.body);
  });
});

describe("stringifyRedactedJson", () => {
  test("preserves valid JSON and redacts credential-shaped strings, multiline env secrets, and nested dynamic keys", () => {
    const multilineKey = "synthetic-pem-line-one\nsynthetic-pem-line-two";
    const envSecret = "synthetic-env-token-placeholder";
    const secondSecret = "synthetic-second-env-secret";
    const env = {
      APP_PRIVATE_KEY: multilineKey,
      GITHUB_TOKEN: envSecret,
      FACTORY_API_KEY: secondSecret,
    };
    const payload = {
      trailingLabel: "Missing required password:",
      queryUrl:
        "See https://example.invalid/callback?token=synthetic_query_token_123",
      bareWithQuote: 'Avoid logging secret: synthetic_val"quoted_tail',
      truncatedPem:
        "Example:\n-----BEGIN RSA PRIVATE KEY-----\nsynthetic_truncated_material",
      multilineEnv: `Loaded ${multilineKey} and ${envSecret}`,
      nested: {
        "[REDACTED]": "existing-unredacted",
        "[REDACTED]#2": "existing-numbered",
        [envSecret]: "first-secret-key",
        [secondSecret]: "second-secret-key",
      },
    };
    const before = JSON.stringify(payload);

    const serialized = stringifyRedactedJson(payload, 2, env);
    const parsed = JSON.parse(serialized);
    expect(parsed).toEqual({
      trailingLabel: "Missing required password:",
      queryUrl: "See https://example.invalid/callback?token=[REDACTED]",
      bareWithQuote: 'Avoid logging secret: [REDACTED]"quoted_tail',
      truncatedPem: "Example:\n[REDACTED_PRIVATE_KEY]",
      multilineEnv: "Loaded [REDACTED] and [REDACTED]",
      nested: {
        "[REDACTED]": "existing-unredacted",
        "[REDACTED]#2": "existing-numbered",
        "[REDACTED]#3": "first-secret-key",
        "[REDACTED]#4": "second-secret-key",
      },
    });
    for (const leaked of [
      "synthetic_query_token_123",
      "synthetic_val",
      "synthetic_truncated_material",
      "synthetic-pem-line-one",
      "synthetic-pem-line-two",
      envSecret,
      secondSecret,
    ]) {
      expect(serialized).not.toContain(leaked);
    }
    expect(JSON.stringify(payload)).toBe(before);
    // Key memoization is strictly per-call and never leaks across calls.
    expect(
      JSON.parse(stringifyRedactedJson({ [envSecret]: "plain" }, 0, {})),
    ).toEqual({
      [envSecret]: "plain",
    });
  });

  test("preserves native JSON semantics for toJSON(key), boxed primitives, __proto__ data, DAGs, and cycles", () => {
    const envSecret = "synthetic-proto-env-secret";
    const env = { GITHUB_TOKEN: envSecret };
    const seenToJsonKeys: string[] = [];
    const withProto = JSON.parse(
      `{"__proto__":{"note":"password=synthetic_proto_pw"},"${envSecret}":"secret-sibling"}`,
    ) as Record<string, unknown>;
    const shared = { [envSecret]: "password=synthetic_shared_pw" };
    const payload = {
      customToJson: {
        toJSON(key: string) {
          seenToJsonKeys.push(key);
          return `from:${key} password=synthetic_tojson_pw`;
        },
      },
      [envSecret]: {
        toJSON(key: string) {
          seenToJsonKeys.push(key);
          return `redacted-parent:${key}`;
        },
      },
      boxedString: new String("password=synthetic_boxed_pw"),
      boxedNumber: new Number(42),
      boxedBoolean: new Boolean(false),
      when: new Date("2026-01-02T03:04:05.000Z"),
      dropped: undefined,
      fn: () => "ignored",
      arr: [1, undefined, "ok"],
      withProto,
      dagA: shared,
      dagB: shared,
    };

    const serialized = stringifyRedactedJson(payload, 0, env);
    expect(seenToJsonKeys).toEqual(["customToJson", "[REDACTED]"]);
    expect(serialized).not.toContain("synthetic_");
    expect(serialized).not.toContain(envSecret);
    expect(serialized).toContain('"__proto__":{"note":"password=[REDACTED]"}');

    const parsed = JSON.parse(serialized);
    expect(parsed.customToJson).toBe("from:customToJson password=[REDACTED]");
    expect(parsed["[REDACTED]"]).toBe("redacted-parent:[REDACTED]");
    expect(parsed.boxedString).toBe("password=[REDACTED]");
    expect(parsed.boxedNumber).toBe(42);
    expect(parsed.boxedBoolean).toBe(false);
    expect(parsed.when).toBe("2026-01-02T03:04:05.000Z");
    expect("dropped" in parsed).toBe(false);
    expect("fn" in parsed).toBe(false);
    expect(parsed.arr).toEqual([1, null, "ok"]);
    expect(parsed.dagA).toEqual({ "[REDACTED]": "password=[REDACTED]" });
    expect(parsed.dagB).toEqual({ "[REDACTED]": "password=[REDACTED]" });
    expect(
      Object.getOwnPropertyDescriptor(parsed.withProto, "__proto__")?.value,
    ).toEqual({
      note: "password=[REDACTED]",
    });

    const plainCycle: Record<string, unknown> = { ok: true };
    plainCycle.self = plainCycle;
    expect(() => stringifyRedactedJson(plainCycle, 0, env)).toThrow(TypeError);

    const secretKeyCycle: Record<string, unknown> = { [envSecret]: "v" };
    secretKeyCycle.self = secretKeyCycle;
    expect(() => stringifyRedactedJson(secretKeyCycle, 0, env)).toThrow(
      TypeError,
    );
  });
});
