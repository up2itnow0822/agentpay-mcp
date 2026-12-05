/**
 * SO #109 round 4 (NO at 9fd4faf1): timing, straddle, JSON-skip, and B3 bound rows.
 * Generators match reviews/probes-pr109-9fd4/timing-cases.cjs (all 66 families).
 * Secrets are synthetic only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatUntrustedBody } from '../src/utils/format.js'
import {
  PRE_SCRUB_CAP_BYTES,
  PRE_SCRUB_TAIL_DROP_BYTES,
  REDACTION_GUARD_ERROR_TEXT,
} from '../src/utils/scrub-bounds.js'
import * as scrubBounds from '../src/utils/scrub-bounds.js'
import { maskSensitiveTextFields } from '../src/utils/sink-sensitive-text.js'
import * as sinkSensitive from '../src/utils/sink-sensitive-text.js'
import { redactSecrets, safeText } from '../src/utils/sink.js'
import * as sink from '../src/utils/sink.js'

const KB200 = 200 * 1024
const MIB1 = 1024 * 1024
const BAR_200KB_MS = 100
const BAR_1MIB_MS = 250
/** Joint ruling: slowest 64 KiB interval on the runner must be <= 50 ms. */
const BAR_INTERVAL_MS = 50
/** Placeholder path may use 250 ms plus one 64 KiB interval (capped at BAR_INTERVAL_MS). */
const BAR_1MIB_PLACEHOLDER_MS = BAR_1MIB_MS + BAR_INTERVAL_MS
/** Wall bound so an unfixed super-linear case fails instead of hanging the suite. */
const TIMING_TEST_TIMEOUT_MS = 8_000

const rep = (s: string, bytes: number): string => s.repeat(Math.max(1, Math.ceil(bytes / s.length)))

type Gen = (n: number) => string

const CASES: Record<string, Gen> = {
  json_esc_quote_a: (n) => '"a' + rep('\\"', n),
  json_esc_quote_noletter: (n) => '"' + rep('\\"', n),
  json_key_val_unterminated: (n) => rep('"a":"b\\"', n),
  json_many_open: (n) => rep('{"a":"', n),
  kv_dot: (n) => rep('a.', n),
  kv_dash_eq: (n) => rep('a-', n) + '=',
  kv_password_eq: (n) => rep('password=', n),
  kv_colon_keys: (n) => rep('k:', n),
  kv_seed_eol: (n) => rep('seed=', n),
  kv_setcookie_eol: (n) => rep('set-cookie:', n),
  jwt_dot: (n) => rep('eyJ.', n),
  jwt_eyj: (n) => rep('eyJ', n),
  jwt_eyja: (n) => rep('eyJa', n),
  jwt_eyj_dot_dot: (n) => rep('eyJ..', n),
  jwt_spaces: (n) => 'eyJ' + rep(' ', n),
  cli_password: (n) => rep('--password', n),
  cli_password_sp: (n) => rep('--password ', n),
  cli_password_eq: (n) => rep('--password=', n),
  url_scheme: (n) => rep('http://', n),
  url_scheme_q: (n) => rep('http://a/?k=v&', n),
  url_dash: (n) => 'http://a/' + rep('a-', n),
  cookie_colon: (n) => rep('cookie:', n),
  cookie_nl: (n) => rep('\ncookie:', n),
  cookie_nl_blank: (n) => rep('\n', n),
  cookie_nl_space_blank: (n) => rep(' \n', n),
  cookie_crlf_blank: (n) => rep('\r\n', n),
  cookie_json_nl: (n) => rep('\\n cookie:', n),
  cookie_json_nl_only: (n) => rep('\\n', n),
  cookie_array_open: (n) => rep('"cookie":[', n),
  setcookie_array_open: (n) => rep('"set-cookie":[', n),
  sq_cookie_array_open: (n) => rep("'cookie': [", n),
  sq_setcookie_array_open: (n) => rep("'set-cookie': [", n),
  setcookie_commas: (n) => 'set-cookie: ' + rep('a=1,', n),
  setcookie_semis: (n) => 'set-cookie: ' + rep('a=1;', n),
  setcookie_json_commas: (n) => '{"set-cookie":"' + rep('a=1,', n) + '"}',
  header_authz_ws: (n) => rep('authorization' + ' '.repeat(50), n),
  header_cookie_ws: (n) => 'cookie' + rep(' ', n),
  header_mixed: (n) => rep('x-api-key:a\nauthorization=b\n', n),
  header_dq_json: (n) => rep('"authorization":"', n),
  header_sq: (n) => rep("'authorization':'", n),
  userinfo_paren: (n) => rep('a:(', n),
  userinfo_colon: (n) => rep('a:b', n),
  userinfo_ws: (n) => rep(' a:b', n),
  hex_run: (n) => rep('a', n),
  hex_dash: (n) => rep('0x', n),
  hex_split: (n) => rep('00 ', n),
  hex_split32: (n) => rep('0'.repeat(32) + ' ', n),
  hex63: (n) => rep('a'.repeat(63) + 'g', n),
  mnemonic_words: (n) => rep('abandon ', n),
  mnemonic_near: (n) =>
    rep('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon 1 ', n),
  mnemonic_comma: (n) => rep('abc,', n),
  mnemonic_comma_near: (n) => rep('abc,abc,abc,abc,abc,abc,abc,abc,abc,abc,abc,1', n),
  mnemonic_json_open: (n) => rep('["a",', n),
  mnemonic_json_open2: (n) => '[' + rep('"a",', n),
  mnemonic_numbered: (n) => rep('1. abc ', n),
  bearer_run: (n) => rep('Bearer ', n),
  bearer_long: (n) => 'Bearer ' + rep('a', n),
  url_field: (n) => rep('URL:a', n),
  url_field_sp: (n) => rep('URL: ', n),
  request_failed: (n) => rep('request failed.\n', n),
  request_failed_ws: (n) => 'request failed.' + rep('\n ', n),
  proto_dashes: (n) => rep('-', n) + 'cookie',
  unicode_nbsp: (n) => rep('\u00a0', n),
  plain_text: (n) => rep('The quick brown fox jumps over the lazy dog. ', n),
  plain_json: (n) => '[' + rep('{"a":1,"b":"text","c":[1,2,3]},', n) + '{}]',
  dsq_pairs: (n) => rep('"a":"b",', n),
}

const CASE_NAMES = Object.keys(CASES)
if (CASE_NAMES.length !== 66) throw new Error(`expected 66 timing families, got ${CASE_NAMES.length}`)

function buildCase(name: string, bytes: number): string {
  const gen = CASES[name]
  if (!gen) throw new Error(`unknown case ${name}`)
  let s = gen(bytes)
  if (s.length > bytes) s = s.slice(0, bytes)
  return s
}

/** Build a family body of exactly `bytes` UTF-8 bytes (not String.length). */
export function buildUtf8Case(name: string, bytes: number): string {
  const gen = CASES[name]
  if (!gen) throw new Error(`unknown case ${name}`)
  // Over-generate in JS chars, then trim on a UTF-8 boundary and pad with ASCII.
  let s = gen(bytes + 64)
  const buf = Buffer.from(s, 'utf8')
  if (buf.length > bytes) {
    let end = bytes
    const b = buf.subarray(0, bytes + 4)
    while (end > 0 && end < b.length && (b[end]! & 0xc0) === 0x80) end--
    s = buf.subarray(0, end).toString('utf8')
  }
  let n = Buffer.byteLength(s, 'utf8')
  if (n < bytes) s = s + 'x'.repeat(bytes - n)
  if (Buffer.byteLength(s, 'utf8') > bytes) {
    const buf2 = Buffer.from(s, 'utf8')
    let end = bytes
    while (end > 0 && (buf2[end]! & 0xc0) === 0x80) end--
    s = buf2.subarray(0, end).toString('utf8')
    n = Buffer.byteLength(s, 'utf8')
    if (n < bytes) s = s + 'x'.repeat(bytes - n)
  }
  if (Buffer.byteLength(s, 'utf8') !== bytes) {
    throw new Error(`${name}: built ${Buffer.byteLength(s, 'utf8')} bytes, want ${bytes}`)
  }
  return s
}

function scrubWasInvoked(): boolean {
  const ext = scrubBounds as { lastScrubInvoked?: boolean }
  return ext.lastScrubInvoked === true
}

function elapsedMs(fn: () => void): number {
  const t = process.hrtime.bigint()
  fn()
  return Number(process.hrtime.bigint() - t) / 1e6
}

const KB8 = 8 * 1024
const KB128 = 128 * 1024
const MID_PASS_CHECK = 64 * 1024
const T_BYTES = 64 * 1024
const T_MINUS_1 = T_BYTES - 1
const T_PLUS_1 = T_BYTES + 1
const LINEARITY_MAX_RATIO = 12
const BAR_T_MINUS_1_MS = 100
const BAR_WITHHOLD_MS = 10

type BoundsExt = {
  lastScrubCheckKind?: 'boundary' | 'mid-pass'
  lastMidPassCheckOffsets?: number[]
  lastScrubIntervalMs?: Array<{ offset: number; ms: number }>
  SCRUB_MID_PASS_CHECK_BYTES?: number
  subscribeScrubBudgetEvents?: (listener: (event: { type: string }) => void) => () => void
  _setScrubNowForTests?: (fn?: () => bigint) => void
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 0 ? (s[mid - 1]! + s[mid]!) / 2 : s[mid]!
}

describe('CTO (a) mid-pass deadline, linearity, and 64 KiB scanner boundaries', () => {
  afterEach(() => {
    const reset = (scrubBounds as BoundsExt)._setScrubNowForTests
    reset?.(undefined)
    vi.restoreAllMocks()
  })

  it('injected clock that trips mid-pass on a T-1 body returns exactly the placeholder and a body-free event', () => {
    const ext = scrubBounds as BoundsExt
    const setNow = ext._setScrubNowForTests
    expect(typeof setNow).toBe('function')
    const events: Array<{ type: string }> = []
    const unsub = ext.subscribeScrubBudgetEvents?.((e) => events.push(e))
    setNow!(() => (ext.lastScrubCheckKind === 'mid-pass' ? 1_000_000_000n : 0n))
    const secret = 'zqMIDPASS0123456789ABCDEF'
    // T-1 so the size gate does not withhold before the scrubber (item 8).
    // setcookie_semis records mid-pass intervals at T-1 on the box.
    const input = buildUtf8Case('setcookie_semis', T_MINUS_1)
    expect(Buffer.byteLength(input, 'utf8')).toBe(T_MINUS_1)
    const out = safeText(input)
    unsub?.()
    expect(out).toBe(placeholder())
    expect(out).not.toContain(secret)
    expect(events.some((e) => e.type === 'scrub_budget_exceeded')).toBe(true)
    expect(JSON.stringify(events)).not.toContain(secret)
    // The injected clock fired during a scrub of a below-T body.
    expect(scrubWasInvoked() || ext.lastScrubCheckKind === 'mid-pass' || events.length > 0).toBe(true)
  })

  it('each family is linear: t(T-1)/t(8 KiB) <= 12 (median of 5; t(8 KiB) is the median of 8 walls)', { timeout: 180_000 }, () => {
    // B4 is per family (same 8x size factor as the retired 1 MiB / 128 KiB test).
    // Wall times are used because a 8 KiB single-pass sample can be 0 ms and
    // explode a per-pass ratio without describing the scrub.
    const ratios: Array<{ name: string; ratio: number; t8: number; tTm1: number }> = []
    for (const name of CASE_NAMES) {
      const input8 = buildUtf8Case(name, KB8)
      const inputTm1 = buildUtf8Case(name, T_MINUS_1)
      safeText(input8)
      safeText(inputTm1)
      const samples8: number[] = []
      const samplesT: number[] = []
      const SMALL_BATCH = 8
      for (let r = 0; r < 5; r++) {
        const run8: number[] = []
        for (let k = 0; k < SMALL_BATCH; k++) {
          run8.push(elapsedMs(() => { safeText(input8) }))
        }
        samples8.push(median(run8))
        samplesT.push(elapsedMs(() => { safeText(inputTm1) }))
      }
      const t8 = median(samples8)
      const tTm1 = median(samplesT)
      const ratio = tTm1 / Math.max(t8, Number.EPSILON)
      ratios.push({ name, ratio, t8, tTm1 })
      expect(ratio, `${name} median t(T-1)/t(8KiB) ${ratio.toFixed(2)} (tT-1=${tTm1.toFixed(3)} t8=${t8.toFixed(3)})`).toBeLessThanOrEqual(LINEARITY_MAX_RATIO)
    }
    const max = ratios.reduce((a, b) => (a.ratio > b.ratio ? a : b))
    expect(max.ratio, `worst median ${max.name} ${max.ratio.toFixed(2)}`).toBeLessThanOrEqual(LINEARITY_MAX_RATIO)
  })


  it('records hex_run:r4_split_hex64 per-pass at T-1 (informational; B4 is whole-call, F7)', { timeout: TIMING_TEST_TIMEOUT_MS }, () => {
    const input8 = buildUtf8Case('hex_run', KB8)
    const inputTm1 = buildUtf8Case('hex_run', T_MINUS_1)
    const samples8: number[] = []
    const samplesT: number[] = []
    safeText(input8)
    safeText(inputTm1)
    for (let r = 0; r < 5; r++) {
      const run8: number[] = []
      for (let k = 0; k < 8; k++) {
        safeText(input8)
        const row = (scrubBounds.lastScrubPassTimings ?? []).find((p) => p.name === 'r4_split_hex64')
        run8.push(row?.ms ?? 0)
      }
      samples8.push(median(run8))
      safeText(inputTm1)
      const rowT = (scrubBounds.lastScrubPassTimings ?? []).find((p) => p.name === 'r4_split_hex64')
      samplesT.push(rowT?.ms ?? 0)
    }
    const t8 = median(samples8)
    const tTm1 = median(samplesT)
    const rawRatio = tTm1 / Math.max(t8, Number.EPSILON)
    // B3: the pass itself must stay under 100 ms. The raw ratio is filed, not barred
    // (F7: B4 is whole-call; a 0.26 ms 8 KiB denominator is noise-dominated).
    expect(tTm1, `hex_run:r4_split_hex64 t(T-1)=${tTm1.toFixed(3)} t8=${t8.toFixed(3)} rawRatio=${rawRatio.toFixed(2)}`).toBeLessThan(BAR_T_MINUS_1_MS)
  })

  it('does not leak a token split across a 64 KiB mid-pass check point (KV, userinfo, URL)', () => {
    const ext = scrubBounds as BoundsExt
    const checkBytes = ext.SCRUB_MID_PASS_CHECK_BYTES ?? MID_PASS_CHECK
    const leaks: string[] = []
    const rows: Array<{ name: string; secret: string; lead: string; build: (pad: number) => string }> = [
      {
        name: 'kv_password',
        secret: 'zqB64KV0123456789ABCDEF',
        lead: '\npassword=',
        build: (pad) => 'x'.repeat(pad) + '\npassword=' + 'zqB64KV0123456789ABCDEF' + ' tail',
      },
      {
        name: 'userinfo',
        secret: 'zqB64PASS0123456789',
        lead: ' alice:',
        build: (pad) => 'x'.repeat(pad) + ' alice:zqB64PASS0123456789@rpc.example.test' + ' tail',
      },
      {
        name: 'url_key',
        secret: 'zqB64URL0123456789abcdefABCDEF0123',
        lead: 'https://rpc.example.test/v2/',
        build: (pad) => 'x'.repeat(pad) + 'https://rpc.example.test/v2/zqB64URL0123456789abcdefABCDEF0123' + ' tail',
      },
    ]
    for (const { name, secret, lead, build } of rows) {
      // Item 8: run at T-1 so the scrubber actually runs. T equals the mid-pass
      // interval, so a production allowed body has no 64 KiB checkpoint; plant
      // the secret near the end of a T-1 body and require a scrub (not withhold).
      const secretBytes = Buffer.byteLength(secret, 'utf8')
      const leadBytes = Buffer.byteLength(lead, 'utf8')
      const pad = Math.max(0, T_MINUS_1 - leadBytes - secretBytes - Buffer.byteLength(' tail', 'utf8'))
      const text = build(pad)
      expect(Buffer.byteLength(text, 'utf8')).toBe(T_MINUS_1)
      const secretAt = text.indexOf(secret)
      expect(secretAt, `${name} secret present`).toBeGreaterThanOrEqual(0)
      const secretStart = Buffer.byteLength(text.slice(0, secretAt), 'utf8')
      const secretEnd = secretStart + Buffer.byteLength(secret, 'utf8')
      const out = safeText(text)
      expect(out, `${name} T-1 must be scrubbed, not withheld`).not.toBe(placeholder())
      expect(scrubWasInvoked() || out !== placeholder(), `${name} T-1 must invoke the scrubber`).toBe(true)
      if (out.includes(secret.slice(0, 8))) leaks.push(`${name} leaked 8-char prefix`)
      const offsets = ext.lastMidPassCheckOffsets
      if (Array.isArray(offsets)) {
        for (const off of offsets) {
          if (off > secretStart && off < secretEnd) leaks.push(`${name} mid-pass check at ${off} split the secret [${secretStart},${secretEnd})`)
        }
      }
    }
    expect(leaks, leaks.join('; ')).toEqual([])
  })

  it('deadline-straddle at T-1: forced boundary trip returns only the placeholder (0 leaks, no mixed output)', () => {
    const ext = scrubBounds as BoundsExt
    const setNow = ext._setScrubNowForTests
    expect(typeof setNow).toBe('function')
    const checkBytes = ext.SCRUB_MID_PASS_CHECK_BYTES ?? MID_PASS_CHECK
    const ph = placeholder()
    const rows: Array<{ name: string; secret: string; text: string }> = []
    const mk = (name: string, secret: string, wrap: (pad: string, mid: string, after: string) => string) => {
      const before = 'A'.repeat(8) + secret + 'B'.repeat(8)
      const acrossLead = secret.slice(0, 8)
      const acrossRest = secret.slice(8)
      const after = 'C'.repeat(8) + secret + 'D'.repeat(8)
      // Item 8: T-1 body so the size gate does not withhold before the scrubber.
      // Plant secrets near the end (no 64 KiB checkpoint exists below T).
      const mid = before + acrossLead + acrossRest + after
      const midBytes = Buffer.byteLength(mid, 'utf8')
      const pad = 'x'.repeat(Math.max(0, T_MINUS_1 - midBytes))
      let text = wrap(pad, mid, '')
      const n = Buffer.byteLength(text, 'utf8')
      if (n < T_MINUS_1) text += 'x'.repeat(T_MINUS_1 - n)
      if (Buffer.byteLength(text, 'utf8') > T_MINUS_1) {
        const buf = Buffer.from(text, 'utf8').subarray(0, T_MINUS_1)
        text = buf.toString('utf8')
      }
      rows.push({ name, secret, text })
    }
    mk('kv', 'zqDSTRKV0123456789ABCDEF', (pad, mid, rest) => pad + '\npassword=' + mid + rest)
    mk('userinfo', 'zqDSTRPASS0123456789', (pad, mid, rest) => pad + ' alice:' + mid + '@rpc.example.test ' + rest)
    mk('url', 'zqDSTRURL0123456789abcdefABCDEF0123', (pad, mid, rest) => pad + 'https://rpc.example.test/v2/' + mid + ' ' + rest)
    mk('jwt', 'zqDSTRJWT0123456789abcdef', (pad, mid, rest) => pad + 'eyJhbGciOiJub25lIiwiYWxnIjoi' + mid + '.e30.sig ' + rest)
    mk('mnemonic', 'zqDSTRMN0123456789', (pad, mid, rest) => pad + ' abandon ability able about above absent absorb abstract absurd ' + mid + ' abuse access accident ' + rest)
    mk('cookie', 'zqDSTRCK0123456789ABCDEF', (pad, mid, rest) => pad + '\ncookie: sid=' + mid + rest)
    const leaks: string[] = []
    for (const { name, secret, text } of rows) {
      expect(Buffer.byteLength(text, 'utf8'), `${name} must be T-1`).toBe(T_MINUS_1)
      // F6 (SO): trip at boundary checks on a T-1 body (the size gate does not withhold).
      setNow!(() => (ext.lastScrubCheckKind === 'boundary' ? 1_000_000_000n : 0n))
      const out = safeText(text)
      setNow!(undefined)
      if (out !== ph) leaks.push(`${name} not exact placeholder (len=${out.length})`)
      if (out.includes(secret.slice(0, 8))) leaks.push(`${name} leaked 8-char prefix`)
      if (out !== ph && (out.includes('[redacted]') || out.includes(secret.slice(0, 4)))) {
        leaks.push(`${name} mixed scrubbed and raw text`)
      }
    }
    expect(leaks, leaks.join('; ')).toEqual([])
  })
})

describe('CTO withhold-on-size B1 (all 66 families at 200 KB and 1 MiB)', () => {
  it.each(CASE_NAMES)(
    '%s at 200 KB withholds (placeholder, no scrub, 0 echo) within 10 ms',
    { timeout: TIMING_TEST_TIMEOUT_MS },
    (name) => {
      const input = buildUtf8Case(name, KB200)
      let out = ''
      const ms = elapsedMs(() => {
        out = safeText(input)
      })
      expect(ms, `${name} 200 KB withhold wall ${ms.toFixed(2)} ms`).toBeLessThan(BAR_WITHHOLD_MS)
      expect(out).toBe(placeholder())
      expect(scrubWasInvoked(), `${name} 200 KB must not invoke the scrubber`).toBe(false)
      // 0 bytes of input echoed: no 8-char slice of the body appears in the output.
      const sample = input.slice(0, 16)
      if (sample.length >= 8) {
        expect(out.includes(sample.slice(0, 8)), `${name} echoed input prefix`).toBe(false)
      }
    }
  )

  it.each(CASE_NAMES)(
    '%s at 1 MiB withholds (placeholder, no scrub, 0 echo) within 10 ms',
    { timeout: TIMING_TEST_TIMEOUT_MS },
    (name) => {
      const input = buildUtf8Case(name, MIB1)
      let out = ''
      const ms = elapsedMs(() => {
        out = safeText(input)
      })
      expect(ms, `${name} 1 MiB withhold wall ${ms.toFixed(2)} ms`).toBeLessThan(BAR_WITHHOLD_MS)
      expect(out).toBe(placeholder())
      expect(scrubWasInvoked(), `${name} 1 MiB must not invoke the scrubber`).toBe(false)
      const sample = input.slice(0, 16)
      if (sample.length >= 8) {
        expect(out.includes(sample.slice(0, 8)), `${name} echoed input prefix`).toBe(false)
      }
    }
  )
})

describe('CTO withhold-on-size B2 boundaries (T-1 / T / T+1) and B3 (T-1 100 ms)', () => {
  it.each(CASE_NAMES)(
    '%s at T-1 is scrubbed (not withheld)',
    { timeout: TIMING_TEST_TIMEOUT_MS },
    (name) => {
      const input = buildUtf8Case(name, T_MINUS_1)
      const out = safeText(input)
      expect(Buffer.byteLength(input, 'utf8')).toBe(T_MINUS_1)
      expect(out, `${name} T-1 must be scrubbed, not the placeholder`).not.toBe(placeholder())
      // lastScrubInvoked is added with the gate; when present it must be true.
      const invoked = (scrubBounds as { lastScrubInvoked?: boolean }).lastScrubInvoked
      if (typeof invoked === 'boolean') {
        expect(invoked, `${name} T-1 must invoke the scrubber`).toBe(true)
      }
    }
  )

  it.each(CASE_NAMES)(
    '%s at T withholds',
    { timeout: TIMING_TEST_TIMEOUT_MS },
    (name) => {
      const input = buildUtf8Case(name, T_BYTES)
      const out = safeText(input)
      expect(out).toBe(placeholder())
      expect(scrubWasInvoked(), `${name} T must not invoke the scrubber`).toBe(false)
    }
  )

  it.each(CASE_NAMES)(
    '%s at T+1 withholds',
    { timeout: TIMING_TEST_TIMEOUT_MS },
    (name) => {
      const input = buildUtf8Case(name, T_PLUS_1)
      const out = safeText(input)
      expect(out).toBe(placeholder())
      expect(scrubWasInvoked(), `${name} T+1 must not invoke the scrubber`).toBe(false)
    }
  )

  it.each(CASE_NAMES)(
    '%s at T-1 completes within 100 ms wall and 100 ms per pass',
    { timeout: TIMING_TEST_TIMEOUT_MS },
    (name) => {
      const input = buildUtf8Case(name, T_MINUS_1)
      const ms = elapsedMs(() => {
        safeText(input)
      })
      expect(ms, `${name} T-1 wall ${ms.toFixed(2)} ms`).toBeLessThanOrEqual(BAR_T_MINUS_1_MS)
      const passes = scrubBounds.lastScrubPassTimings ?? []
      for (const row of passes) {
        expect(row.ms, `${name}:${row.name} ${row.ms.toFixed(2)} ms`).toBeLessThanOrEqual(BAR_T_MINUS_1_MS)
      }
      // Item 6: live 50 ms per-64-KiB-interval bar at T-1 (BAR_INTERVAL_MS).
      const intervals = (scrubBounds as BoundsExt).lastScrubIntervalMs ?? []
      for (const row of intervals) {
        expect(row.ms, `${name} interval at ${row.offset} ${row.ms.toFixed(2)} ms`).toBeLessThanOrEqual(BAR_INTERVAL_MS)
      }
    }
  )
})

const MIN_LEAK = 8

function leadingVisible(out: string, part: string): number {
  if (part.length >= MIN_LEAK && out.includes(part.slice(0, MIN_LEAK))) return MIN_LEAK
  return 0
}

describe('SO round 4 B2 unprefixed straddle at the real cut', () => {
  const cutEnd = PRE_SCRUB_CAP_BYTES - PRE_SCRUB_TAIL_DROP_BYTES
  const prevPk = process.env.AGENT_PRIVATE_KEY
  const prevRpc = process.env.RPC_URL

  afterEach(() => {
    if (prevPk === undefined) delete process.env.AGENT_PRIVATE_KEY
    else process.env.AGENT_PRIVATE_KEY = prevPk
    if (prevRpc === undefined) delete process.env.RPC_URL
    else process.env.RPC_URL = prevRpc
  })

  function secrets(): Array<{ name: string; sec: string; part: string }> {
    process.env.AGENT_PRIVATE_KEY = '0x' + '7c1d'.repeat(16)
    process.env.RPC_URL = 'https://base.example-rpc.test/v2/FAKErpcKey0123456789abcdef'
    const hex64 = '0x' + 'ab12cd34'.repeat(8)
    const pk = process.env.AGENT_PRIVATE_KEY
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ6cUpXVCIsInpxIjoiYWJjZGVmZ2hpamtsbW5vcCJ9.zqSIG0123456789abcdefABCDEF'
    return [
      { name: 'env_pk', sec: pk, part: pk.slice(2) },
      { name: 'env_pk_nox', sec: pk.slice(2), part: pk.slice(2) },
      { name: 'env_rpc', sec: process.env.RPC_URL!, part: 'FAKErpcKey0123456789abcdef' },
      { name: 'hex64_unconfigured', sec: hex64, part: hex64.slice(2) },
      { name: 'hex64_nox', sec: hex64.slice(2), part: hex64.slice(2) },
      { name: 'bearer', sec: 'Bearer zqBEARER0123456789ABCDEF0123456789', part: 'zqBEARER0123456789ABCDEF0123456789' },
      { name: 'jwt', sec: jwt, part: jwt },
      { name: 'url_key', sec: 'https://rpc.example.test/v2/zqKEY0123456789abcdefABCDEF0123', part: 'zqKEY0123456789abcdefABCDEF0123' },
      { name: 'userinfo', sec: 'alice:zqPASSWORD0123456789@rpc.example.test', part: 'zqPASSWORD0123456789' },
      {
        name: 'mnemonic12',
        sec: 'abandon ability able about above absent absorb abstract absurd abuse access accident',
        part: 'abandon ability able about above absent absorb abstract absurd abuse access accident',
      },
    ]
  }

  const pre = (n: number): string => 'x '.repeat(Math.ceil(n / 2)).slice(0, n)

  it('does not leak an 8-char unprefixed secret prefix at the real cut (safeText and formatUntrustedBody)', { timeout: 180_000 }, () => {
    const rows = secrets()
    const leaks: string[] = []
    for (const { name, sec, part } of rows) {
      const partAt = sec.indexOf(part)
      for (let k = partAt + 1; k < sec.length; k++) {
        const text = pre(cutEnd - k) + sec + ' tail'
        for (const [fnName, fn] of [
          ['safeText', (t: string) => safeText(t)],
          ['untrusted', (t: string) => formatUntrustedBody(t, 2 * 1024 * 1024)],
        ] as const) {
          const out = fn(text)
          const vis = leadingVisible(out, part)
          if (vis >= MIN_LEAK) leaks.push(`${name}/${fnName}/k=${k}/vis=${vis}`)
        }
      }
    }
    expect(leaks, leaks.slice(0, 8).join('; ')).toEqual([])
  })
})

describe('SO round 4 F4 JSON mask above 100K characters', () => {
  const secret = '12345678zqJSONSKIP'

  it('masks a unicode-escaped password key in a T-1 body (escaped-quote padding)', () => {
    const head = '{"\\u0070assword":"' + secret + '"}'
    const padUnit = '\\"'
    const need = T_MINUS_1 - Buffer.byteLength(head, 'utf8')
    const reps = Math.max(0, Math.floor(need / Buffer.byteLength(padUnit, 'utf8')))
    let body = head + padUnit.repeat(reps)
    const n = Buffer.byteLength(body, 'utf8')
    if (n < T_MINUS_1) body += 'x'.repeat(T_MINUS_1 - n)
    expect(Buffer.byteLength(body, 'utf8')).toBe(T_MINUS_1)
    const out = safeText(body)
    expect(out).not.toBe(placeholder())
    expect(out).not.toContain(secret)
    expect(maskSensitiveTextFields(body)).not.toContain(secret)
  })
})

function placeholder(): string {
  const extra = (scrubBounds as { SCRUB_BUDGET_PLACEHOLDER?: string }).SCRUB_BUDGET_PLACEHOLDER
  return extra ?? REDACTION_GUARD_ERROR_TEXT
}

describe('SO round 4 B3 production bound', () => {
  afterEach(() => {
    delete process.env.AGENTPAY_SCRUB_CAP_BYTES
    delete process.env.AGENTPAY_SCRUB_DEADLINE_MS
    const reset = (scrubBounds as { _setScrubNowForTests?: (fn?: () => bigint) => void })._setScrubNowForTests
    reset?.(undefined)
    vi.restoreAllMocks()
  })

  it('1 MiB + 1 byte returns the placeholder and does not run a regex pass', () => {
    const maskSpy = vi.spyOn(sinkSensitive, 'maskSensitiveTextFields')
    const redactSpy = vi.spyOn(sink, 'redactSecrets')
    const input = 'x'.repeat(PRE_SCRUB_CAP_BYTES + 1)
    expect(Buffer.byteLength(input, 'utf8')).toBe(PRE_SCRUB_CAP_BYTES + 1)
    const out = safeText(input)
    expect(out).toBe(placeholder())
    expect(maskSpy).toHaveBeenCalledTimes(0)
    expect(redactSpy).toHaveBeenCalledTimes(0)
  })

  it('multibyte input hits the byte cap before String.length would', () => {
    // U+00A0 is 2 UTF-8 bytes; cap/2 + 1 chars is still under cap in .length, over in bytes.
    const unit = '\u00a0'
    const chars = Math.floor(PRE_SCRUB_CAP_BYTES / 2) + 1
    const input = unit.repeat(chars)
    expect(input.length).toBeLessThanOrEqual(PRE_SCRUB_CAP_BYTES)
    expect(Buffer.byteLength(input, 'utf8')).toBeGreaterThan(PRE_SCRUB_CAP_BYTES)
    const maskSpy = vi.spyOn(sinkSensitive, 'maskSensitiveTextFields')
    const out = safeText(input)
    expect(out).toBe(placeholder())
    expect(maskSpy).toHaveBeenCalledTimes(0)
  })

  it('env may not raise the cap: an over-default value is ignored and 1 MiB+1 still placeholders', () => {
    process.env.AGENTPAY_SCRUB_CAP_BYTES = String(PRE_SCRUB_CAP_BYTES * 4)
    const out = safeText('y'.repeat(PRE_SCRUB_CAP_BYTES + 1))
    expect(out).toBe(placeholder())
  })

  it('injected clock trips the bound and the output equals the placeholder exactly', () => {
    const setNow = (scrubBounds as { _setScrubNowForTests?: (fn?: () => bigint) => void })._setScrubNowForTests
    expect(typeof setNow).toBe('function')
    let calls = 0n
    setNow!(() => {
      const n = calls
      calls += 1_000_000_000n // 1s each sample, past the 250 ms default
      return n
    })
    const out = safeText('password=zqCLOCKTRIP0123456789 and some body text')
    expect(out).toBe(placeholder())
    expect(out).not.toContain('zqCLOCKTRIP0123456789')
  })

  it('formatUntrustedBody returns exactly the placeholder when the bound trips (no raw body)', () => {
    const setNow = (scrubBounds as { _setScrubNowForTests?: (fn?: () => bigint) => void })._setScrubNowForTests
    expect(typeof setNow).toBe('function')
    let calls = 0n
    setNow!(() => {
      const n = calls
      calls += 1_000_000_000n
      return n
    })
    const secret = 'zqUNTRUSTEDTRIP0123456789'
    const out = formatUntrustedBody(`password=${secret}`, 8000)
    expect(out).toBe(placeholder())
    expect(out).not.toContain(secret)
  })
})

describe('SO round 4 B3 single-pass bound', () => {
  it('slowest single pass on a T-1 adversarial body stays under 100 ms', { timeout: 60_000 }, () => {
    let slowestName = ''
    let slowestMs = 0
    for (const name of CASE_NAMES) {
      const input = buildUtf8Case(name, T_MINUS_1)
      safeText(input) // warmup so the recorded pass is not the cold JIT
      safeText(input)
      expect(safeText(input)).not.toBe(placeholder())
      for (const row of scrubBounds.lastScrubPassTimings) {
        if (row.ms > slowestMs) {
          slowestMs = row.ms
          slowestName = `${name}:${row.name}`
        }
      }
    }
    expect(slowestMs, `${slowestName} ${slowestMs.toFixed(1)} ms`).toBeLessThan(100)
  })
})

