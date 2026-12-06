/**
 * Paid-body pre-scrub limits. Cap and deadline are production bounds (CTO B3).
 * Env may only lower them; a raise, non-integer, empty or negative value is ignored.
 */

/** Default cap: 1 MiB of UTF-8 bytes (Buffer.byteLength), checked before any regex. */
export const DEFAULT_SCRUB_CAP_BYTES = 1_048_576
export const PRE_SCRUB_CAP_BYTES = DEFAULT_SCRUB_CAP_BYTES
export const PRE_SCRUB_TAIL_DROP_BYTES = 512
export const SCRUB_CAP_FLOOR_BYTES = 1024
/** Default deadline, checked between regex passes on a monotonic clock. */
export const DEFAULT_SCRUB_DEADLINE_MS = 250
export const SCRUB_DEADLINE_FLOOR_MS = 1
/** Mid-pass deadline samples inside the KV / userinfo / URL scanners only. */
export const SCRUB_MID_PASS_CHECK_BYTES = 65_536

/** Inserted after a successful under-cap scrub when the last 512 bytes of output are dropped. */
export const PRE_SCRUB_CUT_MARKER = '\n... [body truncated before scrub]\n'

/**
 * Fixed body-free placeholder returned when the cap or deadline trips.
 * Contains no length, hash, or prefix of the input body.
 */
export const SCRUB_BUDGET_PLACEHOLDER =
  'Result withheld by redaction guard. Check status before retrying; a payment may have executed. Do not retry.'

/** @deprecated Same text as SCRUB_BUDGET_PLACEHOLDER; kept as the historic name. */
export const REDACTION_GUARD_ERROR_TEXT = SCRUB_BUDGET_PLACEHOLDER

/** Max UTF-8 bytes for a single tool text block after scrub (matches tool-guard). */
export const TEXT_OUTPUT_MAX_BYTES = 4 * 1024 * 1024

const CAP_ENV = 'AGENTPAY_SCRUB_CAP_BYTES'
const DEADLINE_ENV = 'AGENTPAY_SCRUB_DEADLINE_MS'

function parseLoweringInt(raw: string | undefined, defaultVal: number, floor: number): number {
  if (raw === undefined) return defaultVal
  if (!/^[0-9]+$/.test(raw)) return defaultVal
  const n = Number(raw)
  if (!Number.isSafeInteger(n)) return defaultVal
  if (n < floor) return defaultVal
  if (n > defaultVal) return defaultVal
  return n
}

export function resolveScrubCapBytes(env: NodeJS.Dict<string | undefined> = process.env): number {
  return parseLoweringInt(env[CAP_ENV], DEFAULT_SCRUB_CAP_BYTES, SCRUB_CAP_FLOOR_BYTES)
}

export function resolveScrubDeadlineMs(env: NodeJS.Dict<string | undefined> = process.env): number {
  return parseLoweringInt(env[DEADLINE_ENV], DEFAULT_SCRUB_DEADLINE_MS, SCRUB_DEADLINE_FLOOR_MS)
}

const defaultNow = (): bigint => process.hrtime.bigint()
let nowImpl: () => bigint = defaultNow

/** Test hook: inject a monotonic clock. Pass undefined to restore process.hrtime.bigint. */
export function _setScrubNowForTests(fn?: () => bigint): void {
  nowImpl = fn ?? defaultNow
}

export function scrubNow(): bigint {
  return nowImpl()
}

export type ScrubBudgetExceededEvent = { type: 'scrub_budget_exceeded' }
type Listener = (event: ScrubBudgetExceededEvent) => void
const listeners = new Set<Listener>()

export function subscribeScrubBudgetEvents(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function emitScrubBudgetExceeded(): void {
  const event: ScrubBudgetExceededEvent = { type: 'scrub_budget_exceeded' }
  for (const listener of listeners) listener(event)
}

export type ScrubPassTiming = { name: string; ms: number }
export let lastScrubPassTimings: ScrubPassTiming[] = []

/** Elapsed ms of each 64 KiB mid-pass interval (token-boundary samples). */
export type ScrubIntervalTiming = { offset: number; ms: number }
export let lastScrubIntervalMs: ScrubIntervalTiming[] = []

/** Kind of the most recent deadline sample. Tests use mid-pass to trip an injected clock. */
export type ScrubCheckKind = 'boundary' | 'mid-pass'
export let lastScrubCheckKind: ScrubCheckKind | undefined
/** UTF-8 byte offsets of mid-pass checks (token boundaries only). */
export let lastMidPassCheckOffsets: number[] = []

/**
 * Pinned withhold threshold T (64 KiB). Not configurable in 5.0.0: env must
 * not raise or lower it. Measured in UTF-8 bytes before any scrub or decode.
 */
/** Pinned gate. Internal reads use this binding; the export is a copy (F5). */
const WITHHOLD_THRESHOLD_BYTES = 65_536
export const SCRUB_WITHHOLD_THRESHOLD_BYTES = WITHHOLD_THRESHOLD_BYTES
export function getWithholdThresholdBytes(): number {
  return WITHHOLD_THRESHOLD_BYTES
}

/** Set when a scrub callback actually runs; false on the withhold-on-size / cap / encode paths. */
export let lastScrubInvoked = false
export function setLastScrubInvoked(value: boolean): void {
  lastScrubInvoked = value
}

export type WithholdReason = 'size' | 'encode' | 'cap' | 'deadline'
export let lastWithholdReason: WithholdReason | undefined

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (n < 0xdc00 || n > 0xdfff) return true
      i++
      continue
    }
    if (c >= 0xdc00 && c <= 0xdfff) return true
  }
  return false
}

function isValidUtf8Bytes(buf: Uint8Array): boolean {
  try {
    const text = Buffer.from(buf).toString('utf8')
    return Buffer.from(text, 'utf8').equals(Buffer.from(buf))
  } catch {
    return false
  }
}

/**
 * Single choke point in front of every sink (W1).
 * Returns the placeholder string when the input must be withheld (size >= T,
 * lone surrogate, or invalid UTF-8). Otherwise returns `{ proceed, bytes }`.
 * Never runs a scrub. T is read only from the pinned const (W4).
 */
export function enforceWithholdOnSize(
  input: string | Uint8Array | Buffer
): string | { proceed: string; bytes: number } {
  lastScrubInvoked = false
  lastWithholdReason = undefined
  if (typeof input !== 'string') {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input)
    // Size before decode: bodies of T or more are withheld immediately (B1 10 ms).
    if (buf.length >= WITHHOLD_THRESHOLD_BYTES) {
      lastWithholdReason = 'size'
      emitScrubBudgetExceeded()
      return SCRUB_BUDGET_PLACEHOLDER
    }
    if (!isValidUtf8Bytes(buf)) {
      lastWithholdReason = 'encode'
      emitScrubBudgetExceeded()
      return SCRUB_BUDGET_PLACEHOLDER
    }
    const text = buf.toString('utf8')
    if (hasLoneSurrogate(text)) {
      lastWithholdReason = 'encode'
      emitScrubBudgetExceeded()
      return SCRUB_BUDGET_PLACEHOLDER
    }
    return { proceed: text, bytes: buf.length }
  }
  // JS string length is a lower bound on UTF-8 byte length, so length >= T
  // implies bytes >= T. Withhold without a scan or decode (measure before
  // scrub/regex/decode; B1 10 ms).
  if (input.length >= WITHHOLD_THRESHOLD_BYTES) {
    lastWithholdReason = 'size'
    emitScrubBudgetExceeded()
    return SCRUB_BUDGET_PLACEHOLDER
  }
  if (hasLoneSurrogate(input)) {
    lastWithholdReason = 'encode'
    emitScrubBudgetExceeded()
    return SCRUB_BUDGET_PLACEHOLDER
  }
  const bytes = Buffer.byteLength(input, 'utf8')
  if (bytes >= WITHHOLD_THRESHOLD_BYTES) {
    lastWithholdReason = 'size'
    emitScrubBudgetExceeded()
    return SCRUB_BUDGET_PLACEHOLDER
  }
  return { proceed: input, bytes }
}

/** Capped JSON size: returns 'overflow' without allocating a >= limit serialization (W2). */
export function jsonByteLengthCapped(value: unknown, limit: number): number | 'overflow' {
  // A raised export must not lift the gate: never allow a limit above T (F4, F5).
  const cap = Math.min(limit, WITHHOLD_THRESHOLD_BYTES)
  let bytes = 0
  const add = (s: string): boolean => {
    bytes += Buffer.byteLength(s, 'utf8')
    return bytes < cap
  }
  // JSON.stringify(s) is at least s.length+2 bytes and at most 6*s.length+2
  // (\u00XX). Reject on the lower bound without allocating; stringify only
  // when the worst-case encoding still fits in the remaining cap.
  const addJsonString = (s: string): boolean => {
    const remaining = cap - bytes
    // Lower bound: never stringify (or walk) a string that already cannot fit.
    if (s.length + 2 >= remaining) return false
    // Worst-case JSON encoding is 6 bytes per code unit (\u00XX) plus quotes.
    if (s.length * 6 + 2 < remaining) return add(JSON.stringify(s))
    // Mid range: count escaped UTF-8 size without allocating the encoded form.
    let n = 2
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i)
      let inc: number
      // Real JSON.stringify sizes: \" \\ \b \f \n \r \t are 2 bytes;
      // other controls are \u00XX (6). Solidus is not escaped (1 byte).
      if (c === 0x22 || c === 0x5c) inc = 2
      else if (c === 0x08 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d) inc = 2
      else if (c < 0x20) inc = 6
      else if (c <= 0x7f) inc = 1
      else if (c <= 0x7ff) inc = 2
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        const lo = s.charCodeAt(i + 1)
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          inc = 4
          i++
        } else inc = 6
      } else if (c >= 0xd800 && c <= 0xdfff) inc = 6
      else inc = 3
      n += inc
      if (n >= remaining) return false
    }
    bytes += n
    return bytes < cap
  }
  const seen = new WeakSet<object>()
  const walk = (v: unknown): boolean => {
    if (v === null) return add('null')
    const typ = typeof v
    if (typ === 'number') return Number.isFinite(v as number) ? add(JSON.stringify(v)) : add('null')
    if (typ === 'boolean') return add(v ? 'true' : 'false')
    if (typ === 'string') return addJsonString(v as string)
    if (typ === 'bigint') return false
    if (typ !== 'object') return add('null')
    const obj = v as object
    if (seen.has(obj)) return false
    seen.add(obj)
    if (typeof (obj as { toJSON?: unknown }).toJSON === 'function') {
      return walk((obj as { toJSON: () => unknown }).toJSON())
    }
    if (Array.isArray(obj)) {
      if (!add('[')) return false
      for (let i = 0; i < obj.length; i++) {
        if (i > 0 && !add(',')) return false
        const item = obj[i]
        if (!walk(item === undefined || typeof item === 'function' ? null : item)) return false
      }
      return add(']')
    }
    if (!add('{')) return false
    let first = true
    for (const key of Object.keys(obj as Record<string, unknown>)) {
      const val = (obj as Record<string, unknown>)[key]
      if (val === undefined || typeof val === 'function') continue
      if (!first && !add(',')) return false
      first = false
      if (!addJsonString(key) || !add(':') || !walk(val)) return false
    }
    return add('}')
  }
  try {
    if (!walk(value)) return 'overflow'
    return bytes
  } catch {
    return 'overflow'
  }
}

/**
 * Read an untrusted byte stream, stop at T+1, and withhold (exact placeholder,
 * no prefix) if the UTF-8 size reaches T (W2).
 */
export async function readUntrustedStream(stream: ReadableStream<Uint8Array>): Promise<string> {
  lastScrubInvoked = false
  const reader = stream.getReader()
  const chunks: Buffer[] = []
  let bytes = 0
  const stopAt = WITHHOLD_THRESHOLD_BYTES + 1
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      const remaining = stopAt - bytes
      if (value.byteLength >= remaining) {
        lastWithholdReason = 'size'
        emitScrubBudgetExceeded()
        await reader.cancel().catch(() => undefined)
        return SCRUB_BUDGET_PLACEHOLDER
      }
      chunks.push(Buffer.from(value))
      bytes += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
  const gated = enforceWithholdOnSize(buf)
  return typeof gated === 'string' ? gated : gated.proceed
}

export type ScrubDeadlineCtx = {
  check: () => void
  checkMidPass: (inputOffset: number) => void
  runPass: <T>(name: string, work: () => T) => T
}

/** Cap path (no scan): record one interval so 1 MiB shapes still have evidence. */
export function notePreScrubCap(inputBytes: number, capCheckMs: number): void {
  lastScrubPassTimings = [{ name: 'pre_scrub_cap', ms: capCheckMs }]
  lastMidPassCheckOffsets = [inputBytes]
  lastScrubIntervalMs = [{ offset: inputBytes, ms: capCheckMs }]
  lastScrubCheckKind = 'boundary'
}

export function createDeadlineCtx(deadlineMs: number): ScrubDeadlineCtx {
  lastScrubCheckKind = undefined
  lastMidPassCheckOffsets = []
  lastScrubIntervalMs = []
  const start = scrubNow()
  const deadlineNs = BigInt(deadlineMs) * 1_000_000n
  const timings: ScrubPassTiming[] = []
  lastScrubPassTimings = timings
  let intervalT0 = start
  let recordMidPassOffsets = true
  const check = (): void => {
    lastScrubCheckKind = 'boundary'
    if (scrubNow() - start > deadlineNs) {
      throw new ScrubBudgetExceededError()
    }
  }
  const checkMidPass = (inputOffset: number): void => {
    lastScrubCheckKind = 'mid-pass'
    if (recordMidPassOffsets) lastMidPassCheckOffsets.push(inputOffset)
    const now = scrubNow()
    lastScrubIntervalMs.push({ offset: inputOffset, ms: Number(now - intervalT0) / 1e6 })
    intervalT0 = now
    if (now - start > deadlineNs) {
      throw new ScrubBudgetExceededError()
    }
  }
  return {
    check,
    checkMidPass,
    runPass: <T>(name: string, work: () => T): T => {
      check()
      const t0 = scrubNow()
      intervalT0 = t0
      const result = work()
      recordMidPassOffsets = false
      timings.push({ name, ms: Number(scrubNow() - t0) / 1e6 })
      return result
    },
  }
}

export class ScrubBudgetExceededError extends Error {
  override readonly name = 'ScrubBudgetExceededError'
}
