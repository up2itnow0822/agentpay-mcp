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
