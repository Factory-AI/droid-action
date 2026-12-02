# TASK32 diagnostic observer, review slice v2

Offline-review source only. No commit, push, fixture PR or native model run is
represented by this directory. S1 is conditional, with zero attempts spent.
The approved scope is complete code review, risk separate. No codec, copy hint,
output transformation, treatment or savings claim is implemented.

## Common process boundary

`TASK32_OBSERVER_DIR` opts in to an existing canonical, same-owner mode700
directory. Unset means no observer I/O. `TASK32_*` variables are withheld from
the normal model child environment. This is diagnostic plumbing, not a sandbox;
the model runs as the same user. The existing isolated command profile is not
the S1 entry point and retains its own unchanged environment handling.

The common `runDroidOnce` boundary writes create-only mode600 receipts before
spawn, then records actual spawn, first native session ID, spawn errors and
close code/signal. Every main retry and immediate legacy-alias restart is
separate. Original three-attempt/backoff, policy fallback, max-turn/usage-limit
handling and exit behavior remain. The observer never invents a session for a
failed start. A pre-spawn receipt failure prevents starting that process;
post-spawn recording failures do not change native retry/result behavior.
A mode600 pending marker and its directory entry are flushed before launch.
Only successful event/stdout flushes and descriptor closes allow removing it.
The adapter requires the pending-marker protocol and rejects a remaining
marker, even when an already-written close optimistically says capture_ok.
Orphan markers and unreadable/truncated event records retain opaque incomplete
tombstones. This is conservative crash evidence, not protection from the same
user deliberately removing files.

Receipts bind executable bytes/path, prompt/argument digests, actual cwd/HOME,
and hashes of two explicit settings inputs. These are private local facts,
not proof that configured model/effort/plugins or child inheritance took
effect. No settings contents or environment dump is recorded.

Only validator stdout is recorded locally, capped at16MiB per process.
Candidate stdout is not retained. Overflow makes capture incomplete; it never
changes or repairs the model output. Raw streams and observer events are NOT
bundle members and are never public artifacts.

`action.yml` only adds candidate/validator phase labels and carries the
observer destination/phase through the validator's existing env-i boundary.
It does not change inputs, eligibility, models, effort, tools, caps or retries.
Caller begin/finish/upload wiring is pending outside this slice.

## Explicit inventory and native counters

Run `capture.py begin --state-dir ABS --session-roots ABS...` before any
in-scope work. The existing private state directory must be mode700. Point the
caller observer at its `observer` child. Begin records explicit native
`.settings.json` hashes only, with no HOME/session-root discovery or network.

After native posting/finalization, run `capture.py finish` with identical
roots, `--pins ABS`, and the two explicit candidate/validated JSON paths via
`--private-artifacts`. The adapter strictly parses actual observer receipts,
retains failed/unjoined starts, captures the after inventory and invokes the
strict-JSON collector with the source-v2 snapshot interface. It consumes the
exact persisted after-inventory bytes and records their SHA-256, verifies each
consumed counter file's digest, then compares files AND inventory issues.
The collector is changed from the earlier independently checked offline v2;
do not describe its modified bytes as byte-identical.
Two stable inventories are a race check, NOT proof of terminal model/child
completion.

The collector validates native own/child/inclusive counters and counts each
inclusive root once. It does not invent child starts or double-add child
spend. Missing starts, malformed/duplicate JSON, missing descendants, changed
old records, late/partial counters and failed joins remain UNKNOWN, not zero.
An observed root-graph total alone is not scope, security-child, quality,
publication, runtime-profile or terminal-completion acceptance.

The bounded receipt keeps actual observed executable/prompt/argv and selected
settings-input hashes, retry ordinal/literal reason, opaque joins, record
digests and finite close/cap facts separately from supplied-unverified profile
pins. A wrapper hash identifies the wrapper, not its delegated CLI. A code-0
process stopped by the native turn cap is a failed phase, without changing its
exit/retry policy. Incomplete scope/provenance does not erase safely observed
node counters or the separately labelled observed graph subtotal. Aliased
native parent-reported child-edge counters and consumed record digests allow
independent numeric reconciliation without exporting raw metadata.
An unreadable persisted inventory is guarded like drift: complete totals are
UNKNOWN while the already observed numeric subtotal and start facts survive.
The literal reason `native` can include a policy fallback with changed argv;
it is not proof that no fallback occurred.

## Minimized private inspection

`inspection.py` reads only this observer's validator stdout, not native
transcripts. It retains only recognized Read/Execute/Create/Edit/ApplyPatch
tool-call arguments explicitly mentioning candidate/validated JSON paths.
It omits tool results, assistant prose, session IDs and unrelated calls.
Known auth/environment/network/settings/key-dump patterns are omitted, not
rewritten into a positive strategy claim. Unknown schema, omitted calls and
missing data are explicit limitations. This is data minimization, not a
general-purpose secret detector or proof of complete generation coverage.

The bounded allowlist is `review_candidates.json`, `review_validated.json`,
`receipt.json`, `validator-tools.json`, plus a digest/size manifest.
No native settings, raw streams, session trees, HOME, credentials, headers,
configuration contents or decryption key may be bundled.

`seal.py` uses installed `/usr/bin/openssl cms -encrypt -aes-256-gcm` in binary
DER AuthEnvelopedData form. CI receives only a pinned public certificate.
Plaintext ZIP is bounded to12MiB, created in memory and sent over stdin.
Members have a4MiB reader limit; output is create-only mode600. Certificate,
member and ciphertext hashes bind integrity. Encryption/key/size errors
produce no usable sealed output; caller must never fall back to raw upload.
OpenSSL consumes the exact pinned certificate bytes through a write/grow/shrink
sealed Linux memfd, never a later read of the mutable certificate pathname.
Unavailable immutable transport fails closed.

Synthetic tests create ephemeral LOCAL test keys only. No production key or
certificate has been created for S1. Before launch, the caller must explicitly
gate upload to the expected PRIVATE mono repository, upload ONLY ciphertext
and its safe receipt with one-day retention, bind the actual certificate/
source/runtime/cipher digests and access policy, and keep the ephemeral LOCAL
mode600 decryption key out of CI/GitHub/Shared storage. Decrypt into a private
local directory only after authenticating the ciphertext; failed GCM
decryption may emit unauthenticated partial bytes and those must never be
consumed. No debug/public artifact expansion is allowed.

## Offline validation

Use Bun1.2.11 and existing dependencies. All executables in observer tests are
synthetic, never a Droid or provider invocation. To run the cross-language
observer-to-adapter integration, set `BUN_TEST_EXECUTABLE` to the absolute pinned
Bun executable, then run `python3 -m unittest -v test_capture test_native_usage
test_inspection test_capture_regressions` from this directory. Without that explicit variable one
integration case is skipped, not passed.

Remaining preflight: immutable caller/fixture/common delta and exact code-diff
correspondence, duplicate-model workflow isolation, actual encrypted-upload
gate/wiring, concrete public-certificate digest and private inspection
access/retention, and independent internal clearance. Actual CLI/model/
effort/plugins/security-child/counter/publication acceptance happens after the
single authorized launch, not before evidence exists.
