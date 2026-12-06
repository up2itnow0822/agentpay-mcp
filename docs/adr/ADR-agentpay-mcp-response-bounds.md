# ADR (draft): One response-bounds module for agentpay-mcp's withhold path

- Status: Proposed, Revision 3, pending the SO's diff re-check (against 35a22e92). Not yet binding.
- Revision 3 (2026-12-05, about 8:35 PM CT, America/Chicago): folds in the SO's CONDITIONAL re-check of Revision 2 at `35a22e92` (`reviews/agentpay-mcp-response-bounds-adr-35a22e9.md`, sha256 `b31b94b0…`; probes `reviews/probes-adr-bounds/`, SUMS `a21eabcd…`). The CTO accepted everything. The pre-revision text is saved as `ADR-agentpay-mcp-response-bounds-draft.35a22e92.md` (sha256 `35a22e92…`) for rollback. Change list at the end.
- Revision 2 (2026-12-05, about 8:00 PM CT, America/Chicago): folds in the SO's CONDITIONAL review of this draft at `bc775d8e` (`reviews/agentpay-mcp-response-bounds-adr-bc775d8.md`, sha256 `9556f07d…`; probes `reviews/probes-adr-bounds/`, SUMS `f87657c0…`). The CTO accepted every condition. The pre-revision text is saved as `ADR-agentpay-mcp-response-bounds-draft.bc775d8e.md` (sha256 `bc775d8e…`) for rollback. Change list at the end.
- Date: 2026-12-05 (America/Chicago)
- Deciders: CTO (owner), Security Officer (joint, required). Maintainer builds it.
- Governs: the stacked Sev3 PR, which now carries everything #116 did not land.
- Code baseline: up2itnow0822/agentpay-mcp at `af0a0010cb1b742a2f26130340356bd5ff56de0a` (#116 closed, branch kept). All `file:line` refs are at this head.
- Binding inputs: CTO decision file `decisions/agentpay-mcp-116-item2-keys-in-20261205.md` sha256 `258ae289…` (amendments 1–8b); SO ruling `agentpay-mcp-116-ruling-f233b3a-20261205.md` (addenda 1–7); SO review `agentpay-mcp-pr116-78be251.md` + addendum 1 (`9e5c02e4`); second-model raws round 1 `79ec9b0c`, round 2 `fdcfab13`, round 3 `bdeb916f` (all VERDICT: FAIL); repo `docs/adr/0001-withhold-untrusted-bodies-at-64kib.md` (ADR 0001, amended here); CoS D-20261205-17.
- SO review of `bc775d8e`: rulings Q2, Q3, Q4 and conditions C-1 to C-12 (all adopted below); new findings N6 and N7; severities and exposure.
- Evidence I produced for this draft (box, read-only on GitHub): `/workspace/cto/adr/evidence/` (real `nodeHttpConnector` probes at af0a001, raw-socket Node probes).

## Context

#116 closed after three second-model FAILs on the same path. Each round's patch added a new defect next to the one it fixed: round 2's null-body peek threw `Z_BUF_ERROR` on empty compressed HEAD/304; round 3's fix for that mapped every decode error to an ordinary size withhold. The bounds logic is spread over four places that each make part of the decision:

- `src/utils/safe-fetch.ts` — header check (388–393), decoder choice (313–328), a heuristic decode-error classifier on codes *and message text* (330–345), null-body peek (411–464, symbol at 218–225), decoded-only cap with no backpressure (`capStream` 295–311), and the body reader `readLimitedText` (503–562).
- `src/utils/scrub-bounds.ts` — T (100), byte gate `enforceWithholdOnSize` (144–190), JSON walker `jsonByteLengthCapped` (193–277), and a second, older stream reader `readUntrustedStream` (283–310).
- `src/utils/format.ts` — the paid sentence that always says "64 KiB or larger" (574–575) whenever *any* withhold happens on a paid path (591–599).
- Tool handlers — `src/tools/x402.ts` (pay 512–535, 642–653; quote 774–798; session-use 398–418) and `src/tools/session.ts` (404–430, 517–521) — decide lock vs. settle from a single boolean `withheld`.

Defects this ADR must close (all verified at af0a001 unless noted):

| # | Defect | Where | Proof |
|---|---|---|---|
| R3-1 | Decode failure → ordinary withhold. A **paid** 200 with truncated gzip settles as "withheld" (no host+payee lock; session_start can create a session) and claims "64 KiB or larger". | safe-fetch.ts:540–546 returns `bytes: T, withheld: true`; x402.ts:642–646; session.ts:517–521; format.ts:574 | round 3 `bdeb916f` item 1; my probe: truncated gzip → `{withheld:true, bytes:65536}` |
| R3-2 | Real-socket 204 row proves nothing: Node's `ServerResponse` never writes a 204 body. | tests/cto-116-r3-sm-findings.test.ts:219–258 | round 3 item 2. My raw `net` probe: a 204 + 70 KiB on the wire reaches JS as 0 bytes, then a parse error. The whole peek/`LIMITED_TEXT_WITHHELD` branch can't be reached through the real connector. |
| F1 | Exact-64 KiB stall waited for EOF/timeout (on the paid path, that's a lock). | fixed in readLimitedText (safe-fetch.ts:530) but **still present** in `readUntrustedStream` (scrub-bounds.ts:295, `>= remaining` with stopAt T+1) | SO sm1; code read |
| F2 | Non-402 statuses dropped the withheld flag. | fixed at x402.ts:784–787 | SO sm1 |
| F3 | Walker allocated the full string before rejecting. | lower-bound reject at scrub-bounds.ts:207 (fixed); `toJSON()` still materializes first (scrub-bounds.ts:248–249, tool-guard.ts:46–47) | SO f3-walker-mem |
| R2-2 | Empty compressed HEAD/304 → `Z_BUF_ERROR`. | fixed by skipping decoder (safe-fetch.ts:411–423) | round 2 item 2 |
| R2-3 | JSON short escapes charged 6 bytes. | fixed (scrub-bounds.ts:215–219), accepted by round 3 | round 2 item 3 |
| N1 (new) | HEAD or 304 carrying `Content-Length` > 2 MiB is rejected as `ResponseTooLargeError`. For a bodyless response, that header describes the representation, not a body. | safe-fetch.ts:388–392 runs before the null-body test at 411 | my probe: both throw `ResponseTooLargeError` |
| N2 (new) | False size claim on every paid non-size withhold (invalid UTF-8, lone surrogate, scrub deadline/cap, decode). | format.ts:591–599 adds PAID_BODY_WITHHELD_SENTENCE for any withhold | code read |
| N3 (new) | The 2 MiB transport cap counts **decoded** bytes only. A compressed body that decodes to little is read without a wire limit until the timeout. | safe-fetch.ts:415–424 (cap after `res.pipe(decoder)`) | my probe: 3,145,740 wire bytes of empty gzip members → `200`, clean, 0 bytes |
| N4 (new) | `capStream` pushes without backpressure, so up to 2 MiB is buffered after the reader stops at T+1. | safe-fetch.ts:295–311 | code read |
| N5 (test) | The global test setup swaps the production connector for `globalThis.fetch` (undici). Handler rows not clearing it never touch `nodeHttpConnector`. | tests/setup/test-env.ts:20–25 | my first probe run returned undici behaviour |
| N6 (new, SO) | A close-delimited identity body (no Content-Length, not chunked) that stalls past the client timeout returns a **clean 200 with a partial body**. No `stall`, so on a paid call it settles with no lock. Controls with Content-Length or chunked correctly throw `aborted`. | main safe-fetch.ts:361–392 and af0a001 safe-fetch.ts:388–464 (end of body is treated as complete; `signal.aborted` is never checked) | SO probe `id-partial-stall`: clean 200, 20,000 bytes, `truncated:false`, at 3,005 ms (both heads). Paid path by code read: main x402.ts:525, session.ts:405. The `stall` outcome in D1 was unreachable for this shape. |
| N7 (info, SO) | At af0a001 a gzip body that stalls partway settles as a withhold, not a lock; corrupt brotli (code `ERR__ERROR_FORMAT_PADDING_2`) is not recognised as a decode error, so it is thrown on the unpaid path and locks on the paid one. Same root cause as R3-1. | af0a001 safe-fetch.ts:330–345, 540–546 | SO probes `gz-partial-stall`, corrupt-br row. Main throws `Z_BUF_ERROR` and the paid path locks. |
| N8 (new, SO) | A 101 Switching Protocols to a non-upgrade request leaves the connector promise unsettled even with `AbortSignal.timeout`, so a call can hang forever. On a paid retry the payment has already settled, the spend intent stays in flight, later x402 payments to that host are blocked (fail closed), and a restart is needed. Cause: Node's `http` silently closes the request on `'upgrade'` with no `'upgrade'` listener, and no `'response'` or `'error'`; the connector has no `'upgrade'` or `'close'` handler. | main and af0a001 `nodeHttpConnector` (no `'upgrade'`/`'close'` handler) | SO probes `probe101-af0a001.jsonl`, `probe101-main.jsonl`. A 100 or 103 then close is `ECONNRESET` (bounded). A 103 then stall times out. A 103 then 200 is a clean 200. Not in published 4.x (global fetch). |

### Severity and exposure (SO, Revision 2)

| # | Severity | af0a001 | main 00a5ed8 | Published 4.x |
|---|---|---|---|---|
| N1 | Sev4 | yes | yes | no |
| N2 | Sev4 | yes | no (no withhold path) | no |
| N3 | Sev3 | yes | yes | no |
| N4 | Sev4 | yes | yes | no |
| N5 | Sev4 at runtime, but blocks evidence (voids any "real socket" claim that did not clear the override) | yes | yes (same tests/setup) | n/a (tests) |
| N6 | Sev3 | yes | yes | no |
| N7 | info (folded into R3-1, Sev3) | yes | no (main throws, paid locks) | no |
| N8 | Sev3 | yes | yes | no |

Impact note. Main `00a5ed8` is exposed on N1, N3, N4, N6 and N8 at runtime (N5 is a test-assurance defect that applies there too; N2 and N7 do not). The SDK 402-challenge read (Q6 / C-14) is a Sev4 on main: today's bound is the 2 MiB transport cap, pre-settlement. Published 4.x (all 18 tarballs, 4.0.0 to 4.3.0) has none of the N items, including N8: it has no safe-fetch, no `capStream`, no zlib decoder, no Content-Length pre-check and no hanging-connector shape (SO `published-4x-scan.txt`; 4.3.0 uses global fetch). So the escalation rule (released code and Sev2 or higher) is not triggered. Separate from the N items: published 4.3.0 reads paid and unpaid bodies with global `fetch` and an uncapped `await response.text()` (dist/tools/x402.js:258,347; session.js:217,458). That is the already documented unbounded-buffering class, ranked Sev3 by the SO, fixed only on unpublished main. Whether 4.3.0 stays "latest" is Bill's call.

## Decision

### D1. One module: `src/utils/response-bounds.ts`
It owns every byte decision for a remote response body. Nothing else reads a body stream. It absorbs `capStream`, `decoderFor`, decode classification, the null-body rule and `readLimitedText` from safe-fetch.ts, plus `readUntrustedStream` and the byte branch of `enforceWithholdOnSize` from scrub-bounds.ts. `readUntrustedStream` is deleted. Its one test (tests/sink-withhold-on-size.test.ts:182) is re-pointed, not weakened. T stays defined at scrub-bounds.ts:100 and is imported (W4/F5 unchanged). safe-fetch.ts keeps destination validation, pinning and the request. `nodeHttpConnector` hands the raw `IncomingMessage` plus headers to the module and no longer decodes, peeks or caps itself.

It measures two counters:
- **wire bytes**: before any decoder, capped at `MAX_RESPONSE_BYTES` = 2 MiB (safe-fetch.ts:60). This closes N3.
- **decoded bytes**: the bytes that would be rendered, stopped at T+1. Reaching T ends the read at once, with no further `read()` (F1). Pull-based reading with the source paused means buffered data is at most T + one chunk (N4).

It returns exactly one typed outcome:

```ts
type BodyOutcome =
  | { kind: 'ok'; text: string; bytes: number; completeness: 'proven' | 'unproven' }  // decoded < T, valid UTF-8, no lone surrogate; completeness is an internal tag (R-2)
  | { kind: 'bodyless' }                                          // HEAD, 204, 205, 304: no reader, no decoder (1xx is never bodyless; see D3.1 / C-13)
  | { kind: 'oversize'; source: 'measured' | 'declared' }          // decoded >= T, or identity Content-Length >= T (source is internal, never printed)
  | { kind: 'unrenderable'; reason: 'invalid_utf8' | 'lone_surrogate' }
  | { kind: 'decode_failure'; encoding: 'gzip' | 'deflate' | 'br' }
  | { kind: 'stall' }                                             // abort/deadline while reading the body
  | { kind: 'transport_error'; reason: 'wire_cap' | 'declared_cap' | 'reset' | 'parse' | 'unsupported_encoding' }
```

No outcome carries a byte count beyond `ok`, so no caller can print a size it didn't measure. (Revision 2, C-2) The union is closed: every caller consumes it through one exhaustive `switch` with a `never` check that fails `tsc`; no outcome carries body bytes except `ok`; tool-facing text is derived only from `kind` plus fixed reason strings.

**(Revision 2, C-1, blocking) `ok` requires a provably complete body.** One of: the declared Content-Length was satisfied; the chunked terminator was seen; or, for a close-delimited body, EOF arrived with the request signal **not** aborted and no socket error (check `signal.aborted`, `res.complete` and `'aborted'` after `end`). A body whose end coincides with an abort is `stall`, never `ok`. This is what makes `stall` reachable for N6. The abort check closes only the client-timeout case (N6), not a server or on-path FIN.

**Revision 3: early clean FIN residual (Flag 4), accepted as Sev4, conditions R-1 to R-6 (SO text).** Evidence: HTTP/1.1 close-delimited, HTTP/1.0 with `Connection: close`, and HTTP/1.0 with no headers, each 20,000 bytes then FIN, all return a clean 200 of 20,000 bytes, complete. Node's `http` does not distinguish them. Over TLS, Node's `https` client also cannot tell a `close_notify` end from a raw TCP close (both `'end'`, `complete: true`). So the residual is wider than Revision 2 said: not only an honest server that dies, but also an on-path party that can cut a TCP stream can truncate an identity close-delimited paid body; TLS still prevents alteration. Impact: integrity (truncated paid data) with no leak and no fund loss; paid settles once, never re-pays. Compressed bodies are **not** in the residual: a gzip/deflate/br stream cut before its trailer or end marker is a `decode_failure` (lock); at af0a001 the probe `gz-partial-fin` settles as a withhold, which is the R3-1/N7 defect that RB-1/ST-3 close.
- **R-1 Scope.** Residual applies only to identity-encoded (or `Content-Encoding: identity`), 2xx, GET/POST, no Content-Length, not chunked. Everything else must be proven complete or fail typed. A compressed body is complete only on a clean decoder end (gzip trailer, deflate end, br last metablock).
- **R-2 Record.** The durable receipt carries completeness: `'proven'` | `'unproven'` (closed set, a tag, no number). A close-delimited identity body that ended cleanly is `'unproven'`; Content-Length satisfied, chunked terminator seen, or a clean compressed end is `'proven'`. Replay returns the same tag.
- **R-3 Agent output.** On the paid path an `ok` result with `'unproven'` appends one fixed trusted sentence after the settlement narration (outside the untrusted fence): "Note: the server did not state the response length, so this body may be incomplete." Not isError, no lock, no size. The sentence must be absent for `'proven'`. On unpaid paths the sentence is optional (the SO prefers it, not a condition).
- **R-4 Register.** The residual register gets one entry: reason (TCP FIN and TLS `close_notify` indistinguishable in Node; probe names), scope (R-1), severity Sev4, owner CTO, compensating controls (R-2, R-3, abort check, lock on stall), and a review trigger (any Node change that exposes `close_notify`, or any paid host seen sending unframed bodies).
- **R-5 HTTP/1.0 vs 1.1.** Do not rely on the version for security. Close-delimited is the normal framing for 1.0, legal in 1.1, and both behave the same in Node. No lock and no refusal for either (that would lock honest legacy hosts after payment). The version is not recorded (C-11 closed set). A later hardening option (not required): refuse to pay a host whose probe (402) response was unframed; that is a separate ADR.
- **R-6 Rows** (red at af0a001 where marked): paid early-FIN identity on 1.1 and on 1.0 → settles, receipt tag `'unproven'`, R-3 sentence present; the same with Content-Length satisfied → `'proven'`, sentence absent; gzip valid prefix then FIN → `decode_failure`, paid lock (red at af0a001); replay returns the same tag and text and never re-pays.

**(Revision 2, C-3) Origin tagging.** Socket errors are not forwarded into the decoder (today's `res.on('error', e => decoder.destroy(e))` at af0a001 safe-fetch.ts:417 makes a reset look like a decoder error). Each error is tagged at its source: decoder `'error'` → `decode_failure`; socket error → `transport_error/reset`; signal abort → `stall`. On a socket error the module destroys the decoder explicitly so nothing hangs to the timeout. **(Revision 3, C-13)** The connector also settles on every request ending: `'upgrade'` → destroy the socket, `transport_error/parse`; `'close'` without a response → `transport_error/reset`. No path may leave the promise pending (closes N8).

**(Revision 3, C-14)** The `Response` body stream returned by `createSafeTransport` for any status is itself bounded by the module: capped at T decoded bytes (64 KiB, the same T) and the 2 MiB wire cap. Past the cap the stream errors (never a clean end), so the SDK's `response.clone().json()` rejects, `parse402Response` returns null, no payment is attempted, and our handler reports the `oversize` or `transport_error` outcome. A stream whose end coincides with an abort or an unframed early end must error too where C-1 says `stall` (a stalled partial JSON must reject by stall, not by syntax). This bound is in `src/`; an SDK issue for the unbounded `clone().json()` is defence in depth, not a gate, and filing it is a GitHub write that needs the user's approval. `decode_failure` is decided by **where** the error came from (the decoder stream object's `'error'`), not by matching codes or message text (this replaces safe-fetch.ts:330–345). Formatting outcomes (scrub deadline or cap in format.ts:603–614) map to `unrenderable`-class handling with reason `scrub_budget`.

### D2. Caller result per outcome (all tools)
Placeholder = `SCRUB_BUDGET_PLACEHOLDER` (scrub-bounds.ts:24–25, unchanged; it makes no size claim). "Lock" = `PostSettlementSpendError` → host+payee lock (x402.ts:563–568, 671–690; session.ts:417–419). "Durable record" = settlement receipt kept and idempotent replay, never a re-pay (ADR 0001 §5 / W5; durability scope per D1-a below).

| Outcome | Unpaid (quote, pay-no-payment, session_fetch, session use) | Paid (`x402_pay`, `x402_session_start`) |
|---|---|---|
| ok | not isError; fenced scrubbed body (R-3 sentence optional if `'unproven'`) | settle + receipt; no lock; if completeness is `'unproven'`, the R-3 sentence is appended after the settlement narration, outside the untrusted fence; `'proven'` has no sentence |
| bodyless | not isError; "(no response body)"; **no placeholder, no withheld path** | settle + receipt (2xx); non-2xx keeps the existing lock (x402.ts:517–524) |
| oversize (measured or declared) | isError; placeholder | isError; settlement narration + `PAID_BODY_WITHHELD_SENTENCE` (text unchanged, now **only** here) + placeholder; durable record; no lock; session_start may grant the session as today |
| unrenderable / scrub_budget | isError; placeholder | isError; narration + new fixed sentence `Payment settled. The response body was withheld by the redaction guard; it cannot be retrieved through agentpay-mcp. Do not pay again.` + placeholder; durable record holding the reason only; no lock; replay returns the same text and never re-pays (SO Q2 ruling: settle, not lock) |
| decode_failure | isError; placeholder | **Lock**: thrown as a typed `BodyReadError` inside the `runClassifiedSpend` callback, so x402.ts:536–568 classifies it post-settlement; fixed cause text `The paid response body could not be decoded (<encoding>).`; no body bytes, no size claim; session_start creates **no** session |
| stall | isError; existing timeout text (x402.ts:691–700) | **Lock** (as today via AbortError); fixed cause `The paid response body stalled before completion.` |
| transport_error | isError; existing error text | **Lock**; fixed cause naming the reason, no body bytes |

Rule: a paid call whose body was **delivered and measured** (`oversize`, `unrenderable`) settles with a durable record. **(E-6)** Measured `oversize` requires at least T decoded bytes actually counted; declared `oversize` needs no body byte and is only for identity bodies. A paid call whose body was **not delivered intact** (`decode_failure`, `stall`, `transport_error`) locks. That rule is what closes R3-1.

**Revision 2: Q2 ruling (SO), settle, don't lock, for paid `unrenderable`** (invalid UTF-8, lone surrogate, scrub deadline, scrub cap). Reasons: the bytes were delivered intact and the failure is our renderer; locking would lock every host that sells binary content after one honest sale; a scrub-deadline overrun is runner timing and a lock must never depend on timing (safeText at T−1 measured 1.5–9.3 ms against 250 ms); a hostile server gains nothing it could not get by sending T junk bytes. Conditions:
- **Q2-a ordering.** `decode_failure`, `stall` and `transport_error` are decided **before** the UTF-8 check. A truncated or stalled compressed body that also decodes to invalid UTF-8 locks; it never settles as `unrenderable`. (D3 step 4 runs only on a body that C-1 has proven complete.)
- **Q2-b record.** The durable record stores a reason in `{invalid_utf8, lone_surrogate, scrub_deadline, scrub_cap}`: no body bytes, no size. `scrub_deadline` and `scrub_cap` also emit the existing `scrub_budget_exceeded` event.
- **Q2-c text.** The neutral sentence above, exactly; `isError` true; the placeholder; "Do not pay again". Idempotent replay returns the same text and never re-pays (row).
- **Q2-d session.** `x402_session_start` on paid `unrenderable` behaves like `oversize` (it may grant the session), and the PR says so.

**Revision 2: W3 changes on paid calls, and the PR must say so.** ADR 0001 W3 ("encoding failure withholds, isError on every path") is split. Invalid UTF-8 and lone surrogates still withhold and settle (above). A **content-encoding failure** (decode failure, and the stall and transport errors in the table) changes on paid calls from *withhold-and-settle* to *lock*. That is stricter, adds no body bytes, and the PR description and the amendment to ADR 0001 §2 (RB-12) must state it. The SO accepted this in review.

**Revision 2: Q4 effect on the table.** An `oversize` with source `declared` settles on a paid call like a measured one. A declared identity Content-Length above 2 MiB keeps today's `transport_error/declared_cap` **lock** (SO Q4-e; no existing lock is relaxed here).

### D3. Where each check runs (nothing allocates past its cap)
1. **Headers** (before any read): `bodyless` is decided first (method HEAD, or status 204, 205 or 304). 1xx is never bodyless. **Revision 3 (Confirmation 1, correcting Revision 2):** a 100 or 103 followed by a close is `socket hang up` (`ECONNRESET`) → `transport_error/reset`, and a paid call locks. An interim 103 followed by a 200 is a clean 200 (Node ignores the interim). A 103 then stall is an `AbortError` at the timeout (bounded). A 101 to a non-upgrade request is N8: today the connector promise never settles, even with `AbortSignal.timeout`. **C-13:** the connector must settle on every request ending — handle `'upgrade'` (destroy the socket, `transport_error/parse`) and `'close'` without a response (`transport_error/reset`) — so no path leaves the promise pending. The sentence "a final 1xx is `transport_error/parse`" is true only for 101 (and any other upgrade-style hang). Its `Content-Length` and `Content-Encoding` are ignored on bodyless statuses, which closes N1 and R2-2. A trailing body on the wire never turns an already-resolved bodyless result into a throw (C-7). Otherwise: declared `Content-Length` > 2 MiB → `transport_error/declared_cap` (unchanged behaviour; this check runs first, so for identity bodies a declared size above 2 MiB locks and one from T to 2 MiB settles). Identity encoding with declared `Content-Length` ≥ T → `oversize` (source `declared`) without reading. An unsupported encoding → `transport_error/unsupported_encoding`.

   **Revision 2: Q4 ruling (SO).** (a) The declared-length shortcut applies to **identity bodies only** (no `Content-Encoding`, or exactly `identity`). For any compressed body Content-Length is a wire size: it is used only for `declared_cap` (> 2 MiB) and never for `oversize`; decoded size comes from the decoded counter alone. (b) HEAD, 1xx, 204, 205 and 304 ignore Content-Length and Content-Encoding entirely (closes N1); paid 304 still locks as non-2xx. (c) Only a single all-digit Content-Length that Node accepts counts; Node already rejects duplicates and Content-Length with Transfer-Encoding, and anything it rejects never reaches the module. (d) On a hit, destroy the socket without reading a byte; record `oversize` with internal `source: 'declared'` (a tag only, not printed, no number) so reconciliation can tell declared from measured. The declared Content-Length **value** is never stored or logged (C-11 allows no header values except status and the Content-Encoding token). (e) Paid: settles like measured oversize; declared > 2 MiB keeps the lock. (f) Rows: CL = T−1 identity with T−1 bytes → `ok`; CL = T → `oversize` with the wire counter at 0; CL = T on gzip with a small body → not `oversize` by Content-Length; CL lies short and long; CL 5,000,000 on HEAD/304 → `bodyless`; a paid CL = 70,000 declared-oversize case asserts the journal and logs contain no `70000`.
2. **Wire counter** (before decoder): > 2 MiB → `transport_error/wire_cap`, source destroyed.
3. **Decoder** (gzip/deflate/br only, never for bodyless): its errors → `decode_failure`. Decoded counter at T → `oversize` immediately, then cancel. This also bounds bombs at T, not 2 MiB.

   **Revision 3 (Flag 5):** the Q3 bars are never raised. The PR's br row must include an lgwin-24 (16 MiB window) case now. Measured at af0a001, br external+arrayBuffers is 1.5–2.1 MB (the 4 MiB bar is not the binding one for brotli), but a br bomb with lgwin 24 costs RSS +22.6 / +23.2 MB against the 24 MiB bar (about 1 MiB of headroom; lgwin 22, the Node default, costs +10.4 MB). If that row goes red, the pre-agreed remedy is a header-level bound in the module, not a higher bar: peek the first byte of a br stream, read WBITS, and treat a window above 22 bits as `transport_error/unsupported_encoding` (paid lock). Legitimate br from a server that was asked for identity uses the default lgwin 22. Alternative D (refuse br) remains the fallback. Rows: lgwin 22 passes the bars; lgwin 24 either passes or is refused typed. A failure of the lgwin-24 row under this remedy still parks the PR only if the typed refusal itself fails a bar or a review; discovering the window cost does not spend the Q5 round.
4. **UTF-8** (only on a body C-1 has proven complete, and only after any `decode_failure`, `stall` or `transport_error` has been ruled out: Q2-a) on the < T decoded buffer, using `TextDecoder('utf-8', {fatal:true})` plus the lone-surrogate check (replaces the 3-copy check at scrub-bounds.ts:129–136).
5. **Render**: the 1 MiB pre-scrub cap (scrub-bounds.ts:7) and 250 ms deadline stay at the scrub entry for every non-body string. Bodies reach it only below T.
6. **Tool-result walker** (scrub-bounds.ts:193–277): the lower-bound reject stays. `toJSON()` output is snapshotted once and walked lazily, with no full materialization before the cap (carried minor item 1).

Peak per-call body memory target: T + one chunk + decoder window. The bars for the 1 MiB / 16 MiB rows are the SO's Q3 bars, recorded verbatim under RB-9 (Revision 2).

### D4. Real-socket test harness and red-first
`tests/helpers/real-socket.ts`:
- A raw `net.Server` scripted responder that writes exact bytes, not `http.Server`, so illegal wire shapes really reach the client. Scripts: chunk schedule `[bytes, delayMs]`, stall-after-N, reset-after-N, truncated/corrupt gzip/deflate/br, empty-gzip-member flood, bodyless status with trailing bytes, declared `Content-Length` lies.
- Every bounds row calls `_clearSafeTransportTestOverrides()` and asserts `activeConnector() === nodeHttpConnector` (safe-fetch.ts:119–121) at its start (N5).
- A paid driver: an SDK mock whose `settle402AndRetry` calls `createSafeTransport()` against the raw server **and fires `onPaymentComplete`** (x402.ts:475–483) first, so `paymentMade` is really true. The round-3 truncated-gzip row (r3 test 192–209) never set it, which is why R3-1 slipped through.
- The handler is called through the real entry points (`handleX402Pay`, `handleX402Quote`, session tools, `guardToolCall`). Canary + secret-shaped synthetic values are checked in every output.

**(Revision 2, C-9) N5 gate.** Every bounds row asserts `activeConnector() === nodeHttpConnector`, and one canary row **fails** if it runs under the default undici override, so a missing clear cannot pass silently. A row that uses `http.createServer` may not be called "real socket" in PR text. **(C-12) Re-labelling.** SO `zz-so-sm1-f12` is a real-connector row on legal wire shapes only (its 204 rows prove only that Node does not deliver a 204 body). SO `zz-so-sm1-f1paid` and the so116 tests never touched a connector: they are `readLimitedText` and handler proofs, not socket proofs, and the PR evidence must label them so.

Red-first: each row runs first on untouched af0a001 and the transcript goes in `PROOF.txt` with a sha256. A row that already passes at af0a001 is labelled **lock** (regression guard), not red-first, and the PR says which is which.

**Bodyless placeholder proof, honestly:** Node can't deliver a body for these statuses, so the test doesn't fake one. It proves three things: (a) structurally, `bodyless` has no withheld field, the `LIMITED_TEXT_WITHHELD` symbol and peek are deleted, and a type-level exhaustiveness test fails to compile if a withheld branch is added for `bodyless`; (b) at the raw socket, a 204/205/304/HEAD with 70 KiB of canary bytes on the wire returns `bodyless`, not isError, no placeholder, no canary, and the connector's later parse error doesn't turn a resolved result into a throw; (c) a 200 with the same bytes returns `oversize` + placeholder, so the canary detector is shown to work.

### D5. Invariants (unchanged unless a scope row below says so)
- T = 65536 UTF-8 bytes, inclusive (≥ T withholds), pinned at scrub-bounds.ts:100, not env-configurable.
- Placeholder text (scrub-bounds.ts:24–25) and `PAID_BODY_WITHHELD_SENTENCE` text (format.ts:574–575). The only change is *when* the sentence is used (oversize only).
- `MAX_RESPONSE_BYTES` 2 MiB, `DEFAULT_SCRUB_CAP_BYTES` 1 MiB, the scrub deadline of 250 ms, request `accept-encoding: identity` (safe-fetch.ts:356).
- Redaction regexes and constants, except the additive 7 keys and single-quoted token under C1–C4 (rows K1–K3).
- R7 design: median of 5 after warm-up, 500 ms median bar, 750 ms per run, M1–M10. The only changes are the ones D1-d authorizes. No bar is raised, and no test is weakened (C4).
- Lock semantics for non-2xx after payment (x402.ts:517–524; session.ts:424–430), and the existing `declared_cap` lock (Q4-e).

### D6. Sev3 PR scope and acceptance rows
Bounds (this ADR):

| Row | Acceptance |
|---|---|
| RB-1 | Paid 200 truncated gzip / deflate / br at raw socket → isError, lock message, no "64 KiB", no placeholder-with-sentence; then a new `x402_pay` to the same host (other path) **and** to the same payee (other host) is refused. Same for session_start, and no session is created. Red at af0a001. |
| RB-2 | Unpaid truncated gzip/deflate/br → isError + placeholder, no throw, no zlib text. |
| RB-3 | Paid and unpaid invalid UTF-8 / lone surrogate / scrub deadline (injected clock) → placeholder; paid uses the neutral sentence, never "64 KiB". Red at af0a001 (N2). |
| RB-4 | Stall right after exactly 65,536 decoded bytes (1 chunk, 16 KiB chunks, 1-byte chunks) → `oversize` in < 100 ms, no lock (paid). Stall after 65,535 → `stall`, lock (paid) at timeout. |
| RB-5 | Boundaries at T−1 (ok), T, T+1 (oversize), including a multibyte char straddling T, for identity and gzip. |
| RB-6 | HEAD/204/205/304 × gzip/br/deflate/none, empty body → `bodyless`, clean, not isError. Plus `Content-Length: 5000000` on HEAD and 304 → `bodyless` (red at af0a001, N1). |
| RB-7 | Bodyless + 70 KiB canary on the raw wire → per D4 (a)–(c). |
| RB-8 | Empty-gzip-member flood > 2 MiB wire → `transport_error/wire_cap` (red at af0a001, N3). A gzip bomb (16 MiB decoded) → `oversize` at T. |
| RB-9 | The SO's Q3 bars, verbatim: **each row runs in a fresh process against a raw server with a pre-built body; external+arrayBuffers <= 4 MiB, RSS <= 24 MiB, wire <= 2 MiB+64 KiB, decoded <= T+64 KiB, median of 5 <= 250 ms with every run <= 500 ms; a crash, a missing sample or a 10 s harness timeout counts as red.** Cases: 1 MiB and 16 MiB, identity and each of gzip, deflate and br; the 1 GiB gzip bomb; the 3 MiB empty-member flood (expect `transport_error/wire_cap`). Harness details (Q3-1 to Q3-6): `--expose-gc` and a gc before baseline; the raw `net` server in a **separate** process with the body generated before `listen`; sampling at most 2 ms apart plus `resourceUsage().maxRSS`; time measured from the first response byte after 1 warm-up. No bar is raised later without a joint written ruling. The br cases include lgwin 22 and lgwin 24 (Flag 5); the bars stay exactly these numbers. |
| RB-10 | Walker: 1/4/16 MiB `"` and U+0001 strings and a 2 MiB Buffer via `toJSON` → overflow with no stringify or materialization longer than the cap (spy). 11,000 LFs ok; LF-heavy T−1 ok, T and T+1 overflow (keeps R2-3). |
| RB-11 | `readUntrustedStream` removed and no second body reader in `src/` (grep canary like W1's); every sink still goes through the one choke point. |
| RB-12 | ADR 0001 §2 amended (sentence scope), this ADR landed as `docs/adr/0002-…`, `docs/security-remediation-2026-10.md:14` matches D3. |
| RB-13 (C-5) | F2 at every status: `oversize` and `unrenderable` on 200, 404 and 500 (and a paid 402-retry 200) through `x402_quote`, `x402_pay`, session fetch and session use → isError + placeholder. |

SO conditions C-1 to C-14 (C-1 to C-12 from Revision 2, C-13 and C-14 from Revision 3). Each needs a row, red-first at af0a001 wherever it fails there. Rows are named by the SO's condition.

| Row | Acceptance |
|---|---|
| C-1 (blocking) | `ok` requires a provably complete body (D1). Rows: `id-partial-stall` (20,000 bytes then stall, no Content-Length, not chunked) → `stall`, not a clean 200; a gzip empty-member drip to the timeout → `stall` or `wire_cap`, never a clean 0 bytes; the same two on a paid call → lock. Red at af0a001 and main. |
| C-2 | Closed union and exhaustive `switch` with a `never` check in each caller; `oversize.source`; text derived from `kind` only (D1). A compile-fail fixture proves a new kind breaks `tsc`. |
| C-3 | Origin-tagged errors (D1). Rows: reset mid-gzip → `transport_error/reset` (paid lock); corrupt br, truncated deflate, gzip trailer CRC mismatch, `Content-Encoding: gzip, gzip`, `GZIP`, `x-gzip` and an unknown token each map as typed. |
| C-4 | Paid lock rows through the real entry points with `paymentMade` really true, for every non-delivered outcome: `decode_failure` (gzip, deflate, br), `stall` (identity Content-Length, chunked, close-delimited, compressed), `transport_error` (wire_cap, declared_cap, reset, parse, unsupported_encoding). Each asserts a follow-up `x402_pay` to the same host (other path) **and** the same payee (other host) is refused, and `session_start` creates no session. |
| C-5 | = RB-13 above. |
| C-6 | Parser edges at the raw socket: 101 to a non-upgrade request; 103 then 200; HTTP/1.0 close-delimited; headers split across many writes; Content-Length with `+` or spaces; chunk-size overflow → no hang beyond the timeout, a typed `transport_error`, paid lock. **Revision 3 clarification (the original list is kept):** those outcomes apply per case, not as one basket. 101 is C-13 (`transport_error/parse` or a hang-closed reset, paid lock). 103 then 200 is a clean 200 (Confirmation 1), not an error and not a lock. HTTP/1.0 close-delimited that ends cleanly is `ok` with `'unproven'` and settles (R-5), not a lock. Content-Length with `+` or spaces, and chunk-size overflow, remain typed `transport_error` and paid lock. Headers split across many writes must still parse or fail typed, with no hang. |
| C-7 | Bodyless with trailing bytes: the resolved result never flips to a throw on the later parse error (af0a001 throws `HPE_CLOSED_CONNECTION` for 204 + 70 KB; main returns a clean 204). Paid 2xx bodyless settles; paid 304 locks (non-2xx, unchanged). |
| C-8 | Choke-point grep gate (extends RB-11): fails on `.text()`, `.json()`, `.arrayBuffer()`, `.blob()`, `getReader(`, `for await` over a response body, or `pipe(` of an `IncomingMessage` outside `response-bounds.ts`. The allow-list is **empty**. At af0a001 this also catches `src/utils/session-fetch.ts:159` (`response.arrayBuffer()` as an unbounded drain fallback), which is **removed** (not allow-listed) and goes through the module. The SDK's own `clone().json()` is outside `src/` and is bounded by C-14, not by an allow-list entry. |
| C-9 | N5 gate and canary row (D4). |
| C-10 | The Q3 bars exactly as RB-9; the Q2 and Q4 conditions as written in D2 and D3. |
| C-11 | The durable record and logs carry outcome kind and reason only: no body bytes, no header values except the status and a `Content-Encoding` token drawn from the closed set `gzip`, `deflate`, `br`. Completeness and declared-size `source` are tags only (no numbers). Canary and synthetic secret-shaped values are checked in every output, log line and journal entry. A row asserts that a declared Content-Length of 70,000 produces no `70000` in the journal or logs. |
| C-12 | C3 re-runs unchanged (sm1, so116, hostile, token-intake 61) with no new LEAK and no newly passing deferred row; `f1paid` re-labelled a handler proof (D4). |
| C-13 | The connector settles on every request ending, including a 101 and a close with no response (D1, D3.1, N8). Rows: 101 closing, 101 holding, 100 close, 103 close, 103 stall, 103 then 200. **Clarification of the SO's "each unpaid → typed error; paid → lock" list:** that expected result applies to 101 closing, 101 holding, 100 close, 103 close and 103 stall. 103 then 200 is a clean 200 (Confirmation 1; Node ignores the interim), not an error and not a lock. Red at af0a001 for 101. |
| C-14 | The body stream `createSafeTransport` returns is capped at 64 KiB decoded plus the 2 MiB wire cap; past the cap the stream errors, so there is no challenge and no pay (D1). Real-socket rows through the production connector and `res.clone().json()`: a 2 MiB−64 B JSON array rejects, under the Q3 bars (external+arrayBuffers <= 4 MiB, RSS <= 24 MiB); a gzip array bomb rejects at T; a stall is `stall` (not a SyntaxError); a 63 KiB valid challenge still parses and still pays. The SDK issue is defence in depth, not a gate. |

SO additional security rows (ST-1 to ST-13), all required:

| Row | Acceptance |
|---|---|
| ST-1 | close-delimited identity body (no Content-Length, not chunked) stalls after 20,000 bytes, paid → lock. (Content-Length and chunked stalls are separate rows; they already lock.) |
| ST-2 | empty-member drip to timeout → never clean |
| ST-3 | gzip valid prefix then stall, paid → lock (red at af0a001) |
| ST-4 | reset mid-gzip → `transport_error/reset` |
| ST-5 | corrupt br, paid → lock with the `decode_failure (br)` text; unpaid → placeholder |
| ST-6 | 1 GiB gzip and 16 MiB br bombs → `oversize` within the Q3 bars. The br cases include lgwin 22 (must pass) and lgwin 24 (16 MiB window: either passes the 24 MiB RSS bar or is refused as `transport_error/unsupported_encoding`). The bars are never raised. |
| ST-7 | Content-Length lies (Q4-f) |
| ST-8 | 101 and 103 (C-6) |
| ST-9 | 204, 205, 304 and HEAD with a 70 KB canary (RB-7): paid 2xx settles, paid 304 locks |
| ST-10 | invalid UTF-8 inside a truncated gzip → lock (Q2-a) |
| ST-11 | a 4-byte character straddling T inside gzip at 1-byte chunks |
| ST-12 | two concurrent paid calls to the same host both hitting a stall → one lock scope, no double pay |
| ST-13 | the N5 canary row |

Carried obligations:

| Row | Acceptance |
|---|---|
| D1-a | `durable` only when `idempotencyKey` is non-empty or the paid body was withheld (oversize/unrenderable). x402.ts:649 `durable: true` replaced. Keyless non-withheld calls get the 5-minute window back. Tests at 5 min, 24 h, > 1024 entries, restart with `AGENTPAY_STATE_DIR`. |
| D1-b | The keyless refusal text names the cause ("use a new key" / "retry without an idempotencyKey"). |
| D1-c | A row proving no replay across different caller headers. |
| D1-d (= R7 headroom) | 2 warm-ups (or a capped warm-up + explicit timeout). Ratio cap 250 → about 50 (tests/r7-bounded-timing.ts:12). 500 and 750 not raised. |
| D1-e | CHANGELOG carries the one-time, no-precedent R7 note (M10). |
| D1-f | A real slow-shape red-first row (not an injected busy-wait). |
| K1 | Keys `key=`, `auth=`, `signature=`, `sig=`, `session=`, `pin=` and the `X402_SESSION` env name: exact, anchored, in the existing scanner (src/utils/sink-sensitive-text.ts set at 30–47) in every quoting form the token form handles. No new pass, no substring match (C1). |
| K2 | Single-quoted `'token': 'V'` masked under C1. |
| K3 | C2 over-redaction rows per key (masking wins, no ERC-20 carve-out). C3: the SO's token-intake set (61) re-runs with 0 LEAK, plus ReDoS timing probes (200 KB–1 MiB near-matches). C4: no regex or constant removed, no test weakened. R7 green at 500 ms. |
| B4 | Linearity `t(T−1)/t(8 KiB) ≤ 12` measured like R7 (warm-up + median of 5). Bar 12 not raised. |
| EV | Evidence text: remove the "#109 remains an OPEN draft" lines and fix the stale W1/W5 bullets. |
| MIN-1 | Snapshot each tool-result text block once (getter/toJSON TOCTOU, tool-guard.ts:40–51, 70–95). |
| MIN-2 | Replace the `void enforceWithholdOnSize('x'.repeat(T))` flag hack (tool-guard.ts:82). Includes the console-shim object-prefix edge. |
| R3-2 | Retire the 204 "no leak" row (r3 test 212–258) in favour of RB-7. |

## Alternatives considered
- **A. Patch in place (a 4th round on the af0a001 structure).** Smallest diff. But three rounds show each local fix breaks a neighbour, because the outcome is a single boolean shared by four files. Rejected.
- **B. One bounds module with typed outcomes (this ADR).** Bigger diff (one new module, 4 call sites, a new harness). Every outcome is distinct, so lock vs. settle is decided once, and each check has one owner. **Recommended.**
- **C. Buffer the whole body up to 2 MiB, then classify.** Simple, but allocates 2 MiB per call and breaks W2's stop-at-T+1. Rejected.
- **D. Refuse any compressed response** (we already ask for identity): `Content-Encoding` ≠ identity → `transport_error`. Removes the decode-failure class and bombs entirely. But it breaks non-compliant paid servers, and every such paid call would lock after paying. Kept as the **fallback** if B's decoder rows fail review.
- **E. Async off-path scrub (ADR 0001 option a).** Out of scope; still deferred to 8.x.

## Consequences
- The paid UX is more precise: only real size withholds say "64 KiB". Delivery failures lock and point to reconciliation.
- **Behaviour change the PR must state (Revision 2):** W3 on paid calls changes from withhold to lock for content-encoding failures, and a paid close-delimited stall now locks instead of settling a partial body (N6). Declared-length oversize settles; a declared size over 2 MiB keeps its lock.
- Bodyless responses stop failing on representation headers.
- Tests that relied on the undici override for bounds behaviour move to the harness.
- More review surface in one PR. Mitigation: the bounds module lands as its own commit, with red-first proof before the fix commit.

## Rollback
Main is unpublished (payments PAUSE; publish is Bill's), so rollback has no user impact. Use a normal revert of the merge commit (no force-push, no history rewrite), restoring main's pre-merge behaviour. There's no feature flag on a security path.

## Merge conditions
- Rule A (D-20261114-02): one team yes (SO, Ops COO or CTO), 100% green on the exact head **with the Security step actually run** (a skip is red), 0 unresolved threads, a 180 s live re-check, merge commit only.
- SO exact-head review YES, including C3 re-runs (sm1, so116, hostile, token-intake: no new LEAK, no newly passing deferred row) and the reference-box run.
- A fresh second-model round on the exact head ending in a real `VERDICT: PASS`. A FAIL is never a pass.
- The PR description states the W3 paid-path change and the N6 behaviour change, and its evidence labels each row as real-socket, handler-only or unit (C-9, C-12).
- The SO's re-check of Revision 3 is a text diff against `35a22e92` only (no new probes). After that YES on the ADR text, Status can leave Proposed and Maintainer lands it in the repo as `docs/adr/0002-…`. That YES is on the design only; the PR still needs its own exact-head YES, second-model PASS and CI.
- A CTO approval file under `/workspace/cto/approvals/` for that head. Any head move voids all yeses.
- It merges before any 5.0.0 publish ask, and the publish itself stays Bill's.
- Stop rule: red CI or a second-model FAIL → stop, park, joint CTO+SO call. No self-started further round (charter; amendment 8b C1 spirit).

## Open questions
- Q1 (CTO) **[DECIDED 7:40 PM CT, see below]**: base of the Sev3 PR. #116 is closed and unmerged, so main lacks the whole withhold-on-size line (e26b395…af0a001). Proposal: a new PR from the kept #116 branch at af0a001 targeting main, reviewed as the full diff vs main.
- Q2 (SO) **[RESOLVED, Revision 2: settle, don't lock; see D2]**: paid `unrenderable` (invalid UTF-8 / scrub budget). D2 settles it with a durable record and no lock, on the grounds that the body was delivered. Does the SO want a lock instead?
- Q3 (SO) **[RESOLVED, Revision 2: bars recorded verbatim under RB-9]**: the numeric RSS/time bar for RB-9.
- Q4 (SO) **[RESOLVED, Revision 2: yes with limits; see D3 step 1]**: for D3.1, is `oversize` from a declared identity `Content-Length` ≥ T (without reading) acceptable, given a lying server only makes us withhold sooner?
- Q5 (CTO+SO) **[DECIDED 7:40 PM CT, see below]**: the round budget for the Sev3 PR (one round then a joint call, as written, or a CoS-recorded N).

## CTO decisions on open questions (2026-12-05 7:40 PM CT)
- Q1: the Sev3 PR is a new draft PR from the kept #116 branch at af0a0010, targeting main, reviewed as its full diff against main. #116 stays closed.
- Q5: the Sev3 PR gets one fix round after its first second-model FAIL. A second FAIL or any red CI parks it for a joint CTO+SO call, which the CoS records. No open-ended loop.
- Q2-Q4 are for the SO. Status stays Proposed until the SO rules on them and reviews this ADR; after that, Maintainer lands it in the repo.
- **Status line, updated in Revision 2 (8:00 PM CT):** Proposed, SO conditions folded in, pending the SO's re-check. The SO has ruled on Q2, Q3 and Q4 (settle, bars, declared-length with limits) and the CTO accepted C-1 to C-12 in full; Status leaves Proposed only after the SO re-verifies this text, and Maintainer lands it afterwards.
- **Status line, updated in Revision 3 (about 8:35 PM CT):** Proposed, Revision 3, pending the SO's diff re-check (against `35a22e92`). The SO's re-check of Revision 2 added C-13, C-14, R-1 to R-6, N8 and E-1 to E-6, all folded in below; Status leaves Proposed only after the SO's YES on this text.
- Q6 (new, Revision 2, SO or Maintainer) **[RESOLVED, Revision 3: C-14]**: the SDK's own 402-challenge body read happens inside `agentwallet-sdk` 7.0.0 (`settle402AndRetry`, called at src/utils/x402-client.ts:199 with our transport). Bound in `src/` by C-14 (T decoded + 2 MiB wire; stream errors past the cap; a 63 KiB valid challenge still pays). C-8 stays a `src/` grep with an empty allow-list. An SDK issue is defence in depth, not a gate, and is not filed here.

## Revision 2 (SO conditions): change list (2026-12-05, about 8:00 PM CT, America/Chicago)
Basis: SO review `agentpay-mcp-response-bounds-adr-bc775d8.md` (sha256 `9556f07d…`), verdict CONDITIONAL, probes SUMS `f87657c0…`. Pre-revision file: `ADR-agentpay-mcp-response-bounds-draft.bc775d8e.md`, sha256 `bc775d8e4494ab1e62374de4eed9dfb24fe8e203454733de4cbe2b40e4130a27`. Nothing was deleted; changed lines are edits in place and every earlier line can be recovered from that file.
- Header: Status changed to "Proposed, SO conditions folded in (Revision 2), pending the SO's re-check"; Revision 2 line and the SO review added to the binding inputs.
- Context: rows N6 and N7 added to the defect table; new "Severity and exposure" table (N1 Sev4, N2 Sev4, N3 Sev3, N4 Sev4, N5 Sev4 runtime and evidence-blocking, N6 Sev3, N7 info); impact note (main exposed on N1, N3, N4, N6; no N item in published 4.x; 4.3.0 has the separate uncapped `response.text()` class, Sev3).
- D1: `oversize` carries an internal `source`; C-1 (provably complete body), C-2 (closed union, exhaustive switch) and C-3 (origin-tagged errors, no socket-to-decoder forwarding) added.
- D2: Q2 ruling (settle, not lock) with Q2-a to Q2-d; ordering before the UTF-8 check; durable record holds the reason only; the W3 change from withhold to lock on paid content-encoding failures stated; Q4 effect on the table.
- D3: step 1 gets the Q4 ruling (identity only, bodyless ignores Content-Length, single Node-accepted value, close the socket unread, declared recorded as a source tag, paid settles, declared > 2 MiB keeps the lock) and the final-1xx clarification; step 4 gated on completeness and Q2-a; memory-bar reference points to RB-9.
- D4: C-9 (N5 gate and canary) and C-12 (f12 and f1paid re-labelling) added.
- D5: the `declared_cap` lock added to the fixed invariants.
- D6: RB-9 replaced with the SO's Q3 bars verbatim; RB-13 (C-5) added; C-1 to C-12 and ST-1 to ST-13 added as acceptance rows; C-8 note on `session-fetch.ts:159`.
- Consequences and Merge conditions: the behaviour changes the PR must state; the SO's re-verification before Status leaves Proposed.
- Open questions: Q1 to Q5 annotated as decided or resolved; Q6 added.
- CTO decisions section: status line updated.

## CTO rulings on the Revision 2 flags (2026-12-05 8:00 PM CT)
1. 1xx: confirmed. A final 1xx is transport_error/parse (a paid call locks); an interim 103 followed by a 200 is handled by Node. **Revision 3: that reading was wrong.** A 100 or 103 followed by a close is `transport_error/reset` and locks. A 101 to a non-upgrade request is N8 (the connector promise never settles, even with the timeout; on a paid retry the payment has already settled). C-13: the connector settles on every request end, including a 101 and a close with no response. An interim 103 followed by a 200 remains a clean 200.
2. The Q4-e asymmetry stays as the SO chose, since it relaxes no existing lock. I'll look at it again in a later ADR.
3. Declared size: confirmed. The record carries a source:'declared' tag only, with no numeric size (C-11 and Q2-b win over my Q4-d wording). **Revision 3:** a row asserts the Content-Length value never appears in the journal or logs (a paid CL = 70,000 case contains no `70000`).
4. The C-1 residual (an early clean FIN on a close-delimited body) is accepted risk only if the SO agrees, since it's left over from a blocking condition. **Revision 3:** the SO accepted it as a Sev4 residual under R-1 to R-6, exactly as its file states, including that Node TLS cannot tell a clean close from a TCP cut, so an on-path party can truncate. Conditions R-1 to R-6 are in D1.
5. The brotli memory bar stays unchanged. The PR measures br at 16 MiB under the new module; if it fails the bar, the PR parks for a joint ruling. No bar is raised in advance. **Revision 3:** bars are never raised. A 16 MiB brotli-window (lgwin 24) RSS row is added now. The pre-agreed remedy if it goes red is to refuse windows above 22 bits (`transport_error/unsupported_encoding`, paid lock), not to raise the bar and not to spend the Q5 round discovering it.
6. C-3: confirmed. The module destroys the decoder on a socket error.
7. C-8: the session-fetch.ts:159 arrayBuffer() fallback is removed and goes through the module (no allow-list entry). Q6: the agentwallet-sdk 402-challenge read is outside the grep; the PR adds a real-socket bounded-read row on that path, and if it's unbounded it gets its own SDK issue. The SO rules whether that's enough. **Revision 3:** Q6 is C-14. `createSafeTransport` hands the SDK a body capped at 64 KiB decoded plus the 2 MiB wire cap; past the cap the stream errors, giving no challenge and no pay. Real-socket rows show a 63 KiB valid challenge still pays. C-8 is removed-only with an empty allow-list. The SDK issue is defence in depth, not a gate, and is not filed here.
8. Q1 and Q5 stand as decided at 7:40 PM.

## Revision 3 (SO re-check): change list (2026-12-05, about 8:35 PM CT, America/Chicago)
Basis: SO review `agentpay-mcp-response-bounds-adr-35a22e9.md` (sha256 `b31b94b0…`), verdict CONDITIONAL, probes SUMS `a21eabcd…`. Pre-revision file: `ADR-agentpay-mcp-response-bounds-draft.35a22e92.md`, sha256 `35a22e92bef91ca576ca37c864f16d18825ba7e8c31135ee569fc8dd20220e9e`. Nothing was deleted; changed lines are edits in place and every earlier line can be recovered from that file. The Revision 2 change list and the original wording of the CTO rulings (items 1–8) stay in this file, with Revision 3 corrections appended to items 1, 3, 4, 5 and 7.
- Header: Status changed to "Proposed, Revision 3, pending the SO's diff re-check (against 35a22e92)"; Revision 3 line added above the Revision 2 line.
- Context: N8 added to the defect table and the severity table (Sev3, main and af0a001, not in published 4.x). Impact note now lists N8 and the Sev4 SDK-challenge bound on main.
- D1, E-1: `bodyless` comment no longer lists 1xx. `ok` carries a `completeness` tag (`'proven'` | `'unproven'`).
- D1, E-2: the C-1 residual sentence ("closed by the abort check") is replaced by the SO's R-1 to R-6 text, including that Node TLS cannot tell a clean close from a TCP cut, so an on-path party can truncate. Flag 4 accepted as Sev4.
- D1: C-13 (connector settles on every request end) and C-14 (transport body stream capped at T decoded + 2 MiB wire) added.
- D2, E-6: measured `oversize` requires at least T decoded bytes actually counted; declared `oversize` needs no body byte and is only for identity bodies. The `ok` paid row gets the R-3 sentence when `'unproven'`.
- D3.1, E-5: 1xx wording corrected. A 100 or 103 followed by a close is `transport_error/reset` and locks. A 101 is N8, closed by C-13.
- D3 Q4-d: declared-size record is a tag only; a row asserts a Content-Length of 70,000 never appears in the journal or logs.
- D3 step 3 / Flag 5: bars never raised; lgwin-24 RSS row added now; pre-agreed remedy if red is to refuse windows above 22 bits.
- D6: C-8 is removed-only with an empty allow-list (`session-fetch.ts:159` is removed, not allow-listed). C-11 row asserts no `70000`. C-13 and C-14 added as acceptance rows. ST-1 wording fixed (E-4). ST-6 includes the lgwin-24 case. C-6 and C-13 lists are clarified so 103-then-200 is a clean 200 and a complete HTTP/1.0 close-delimited body settles as `'unproven'` (R-5), rather than inheriting a blanket paid lock.
- Q6 marked resolved (C-14). Merge conditions: the SO's next re-check is a diff against `35a22e92`.
- CTO rulings items 1, 3, 4, 5 and 7: original sentences kept; Revision 3 corrections appended (item 1 corrected, item 7 replaced by C-14 as specified).
- Status line in the CTO decisions section updated.

## Revision 4 (2026-12-05 8:12 PM CT): SO E-7
Binding on C-6, C-13 and D3.1, overriding any broader reading in those sections: the 103 carve-out covers only the interim 103. The final 200 that follows still goes through the ordinary body rules (C-1, C-4, R-1..R-3). No other 1xx combination is carved out.
New rows:
- E7-1: a 103 followed by a 200 whose framed body is truncated. Paid: host+payee lock. Unpaid: typed error.
- E7-2: a 103 followed by a 101. A C-13 case, never clean: unpaid gives a typed error, paid locks.
Status: Proposed, Revision 4, pending the SO's diff re-check against f594641c.
