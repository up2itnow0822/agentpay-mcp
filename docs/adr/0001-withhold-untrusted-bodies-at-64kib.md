# ADR 0001: Withhold untrusted bodies at 64 KiB

- Status: Accepted
- Date: 2026-12-05
- Deciders: CTO, Security Officer
- Binding: CTO decision `agentpay-mcp-109-redesign-withhold-on-size-20261205.md` sha256 `2f66d4781eb9c2033f96c6fc00df87b6f36a4a1de5136938f8a07190476717c2` (includes Addendum A); joint SO+CTO ruling `agentpay-mcp-109-1mib-bar-joint-ruling-20261205.md` sha256 `ff667b4404f34f634053a5b9ee6f0cb439a9487d00b6d828960a34eba3e26243`, as amended by that decision for inputs of T bytes or more; SO conditions W1–W7 adopted in full
- Supersedes: the synchronous full-size scrub approach on draft PR #109 (head `f5c0a38f`, runner 47557936871 still red). This record is landed on a new PR from `main`, not on #109's branch.

## Context

PR #109 introduced a single redacting output sink for untrusted tool results, logs, and stderr. A later joint ruling required that a 1 MiB (and 200 KB) scrub on the synchronous response path either finish inside hard runner bars or return the exact placeholder, with mid-pass deadlines, linearity, and 0-leak straddle tests.

After five in-scope rounds the runner was still red (200 KB `setcookie_semis` 128.73 ms, linearity `jwt_dot:r6_jwt` 12.01, 1 MiB `mnemonic_comma` interval 53.39 ms). Further scanner micro-optimizations traded one row for another. The maintainer redesign note (`e9a0dc66`) recommended withholding oversized output on the response path (option (b)) and deferring an async off-path scrub (option (a)).

The CTO picked (b) for the 5.0.0 line and closed the loop on the synchronous full-size scrub (no round 6). The SO concurred in writing with conditions W1–W7, which the CTO adopted in Addendum A.

## Decision

1. Threshold T = 64 KiB (65536 UTF-8 bytes), measured *before* any scrub pass, regex, or decode. T is a pinned module-local `const` in 5.0.0: not configurable, not raisable by env, and not raisable by assigning to the exported copy. There is no content pre-scan that raises T (a heuristic on untrusted input is new attack surface).

2. A body of T bytes or more is withheld immediately: `isError` on every tool path (including `x402_pay` paid and unpaid, the x402 session fetch, `x402_quote`, and the session tools), the exact existing placeholder (`SCRUB_BUDGET_PLACEHOLDER` / `REDACTION_GUARD_ERROR_TEXT`), no raw, partial, or prefix text, and no scrub attempt. After a payment, the existing sanitized settlement narration is followed by exactly one fixed sentence (`Payment settled. The response body was 64 KiB or larger and was withheld; it cannot be retrieved through agentpay-mcp. Do not pay again.`) and then the placeholder. `readLimitedText` returns a typed withheld signal; encoding is decided on the raw bytes before any decode. Encoding failure (lone surrogates, invalid UTF-8) also withholds on every path and, after a payment, settles with a durable record and a neutral sentence (`Payment settled. The response body was withheld by the redaction guard; it cannot be retrieved through agentpay-mcp. Do not pay again.`), never the "64 KiB or larger" sentence. A paid content-encoding failure (decode failure), stall, or transport error locks the host and payee instead of withholding (`docs/adr/ADR-agentpay-mcp-response-bounds.md`, W3 split accepted in that ADR). The "64 KiB or larger" sentence is used only for a paid oversize withhold. Size is UTF-8 bytes, not `String.length`.

3. One choke point sits in front of every sink, including logs and stderr (W1). A canary test greps for sink entries and requires they go through that choke. The `isError` / placeholder text is fixed.

4. T applies to the *total serialized* response, not only to a single text field (W2). Stringify is capped (no unbounded `JSON.stringify` of an untrusted structure). Streams stop at T+1 bytes and then withhold; they do not keep emitting.

5. After payment, a withhold uses the existing non-retryable, no-re-sign path. The payment record is kept (joint ruling item 6, W5). The user-visible message stays the existing placeholder, which already warns that a payment may have executed and not to retry. An idempotency test covers this path.

6. The existing 1 MiB pre-scrub cap remains, beneath which T now sits (W4). Below T, the joint ruling's properties still hold: complete scrub or exact placeholder, deadline-straddle 0 leaks with no mixed output, 50 ms max per 64 KiB interval, and the SO's exact-head regex rules. The scrubber below T is not stripped; test and constant diffs against `965e559a` and `f5c0a38f` are filed (W6).

7. Option (a) — moving the scrubber off the synchronous response path and delivering a later scrubbed body — is deferred to 8.x as a separate ADR, and only if the product still needs scrubbed large bodies.

## Consequences

### Follows for 5.0.0 (this PR)

- Untrusted response bodies of 64 KiB or more are withheld. Operators and clients must treat `isError` plus the placeholder as a fail-closed outcome, including after a payment.
- 200 KB and 1 MiB family rows in the suite become withhold rows (bar B1). Boundary rows exist at T-1 (scrub as today), T and T+1 (withhold), including multibyte UTF-8 that straddles T (B2). Scrub-path families at T-1 must finish within 100 ms wall and 100 ms per pass on the runner (B3). Linearity is t(T-1)/t(8 KiB) ≤ 12 (B4). New rows are red-first against `f5c0a38f` (B5). Unchanged SO hostile probes are re-run; anything 64 KiB or larger must be exactly the placeholder (B6). SO C3 (reference-box run at the exact head, with hashes) still applies.
- CHANGELOG and README state the 64 KiB withhold plainly. This ADR lands in the same PR (W7). No publish, version bump, tag, or GitHub release is implied; shipping 5.0.0 remains Bill's under the payments PAUSE.

### Tradeoffs

- Large non-secret responses are withheld. That is accepted: cheaper than a leak, mixed output, or a sink that cannot meet runner bars at 200 KB / 1 MiB.
- Because T equals the existing 64 KiB mid-pass interval, a body that is allowed to be scrubbed is always smaller than one mid-pass checkpoint. Deadline-straddle and 50 ms interval tests remain required below T, but a production body of at most T-1 bytes will not cross a 64 KiB checkpoint on the input. See the maintainer conflict note in the exact-head evidence.

### 8.x follow-up

If product still needs scrubbed bodies of 64 KiB or more, file a separate ADR for option (a): withhold on the synchronous path as here, run the scrubber off-thread (worker or queue), and deliver the scrubbed text later or not at all, still fail-closed (no mixed output, no retry that would re-sign). Performance for that job is an SLO, not a synchronous 100 ms runner bar on the response path.

## Bars (runner is the reference; none loosened)

The scope of the bars moves to where the scrub still runs (below T) and to the withhold path (at or above T).

- **B1.** Every 200 KB and 1 MiB family row becomes a withhold row: exact placeholder plus `isError` within 10 ms on the runner, a test that no scrub function was invoked, and 0 bytes of input echoed.
- **B2.** Boundary rows at T-1 (scrubbed and checked as before), T and T+1 (withheld), for every adversarial family, including multibyte UTF-8 straddling T.
- **B3.** Every scrub-path family at T-1 bytes completes on the runner within 100 ms wall, with each pass within 100 ms.
- **B4.** Linearity is t(T-1)/t(8 KiB) ≤ 12 on the runner for every family (the same factor of 8 in size as the previous 1 MiB / 128 KiB ratio).
- **B5.** Red-first. New rows fail on `f5c0a38f` before the change.
- **B6.** The SO's unchanged hostile probes are re-run; anything 64 KiB or larger must come back as exactly the placeholder.
- **SO C3.** A reference-box run at the exact head is filed in the evidence with hashes. It never replaces a runner bar.

Exact-head review = joint ruling `ff667b44` as amended + B1–B6 + C3 + W1–W7 + 0 unresolved threads.
