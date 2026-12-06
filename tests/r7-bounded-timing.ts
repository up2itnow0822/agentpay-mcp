/**
 * R7 1 MB bound measurement: two warm-ups, then the median of 5 timed runs.
 * Helper for tests/redact.test.ts only. A one-time measurement change;
 * not a precedent for any other timing bar (D1-d / M10).
 */

export const R7_MEDIAN_BAR_MS = 500
export const R7_PER_RUN_CAP_MS = 750
export const R7_TIMED_RUN_COUNT = 5
export const R7_WARMUP_COUNT = 2

/** Same-run cap: median(redact ms) / max(median(baseline ms), floor). */
export const R7_SAME_RUN_RATIO_CAP = 50
export const R7_BASELINE_FLOOR_MS = 0.05

export function medianMs(samples: number[]): number {
  if (samples.length === 0) {
    throw new Error('medianMs: no samples')
  }
  const sorted = [...samples].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid]!
  return (sorted[mid - 1]! + sorted[mid]!) / 2
}

/**
 * One left-to-right, non-backtracking pass over `input`.
 * Used as the same-run baseline for the M6 ratio assertion.
 */
export function linearBaselineScan(input: string): number {
  const re = /https:\/\/|Bearer |abandon |0x|[Aa]|\n/g
  let n = 0
  let m: RegExpExecArray | null
  re.lastIndex = 0
  while ((m = re.exec(input))) {
    n++
    if (m[0].length === 0) re.lastIndex += 1
  }
  return n
}

export type R7BoundedMeasurement = {
  warmupMs: number
  warmupOut: string
  timedMs: number[]
  timedOut: string[]
  medianTimedMs: number
  baselineMs: number[]
  medianBaselineMs: number
  sameRunRatio: number
  rawLogLine: string
}

function wallDateMs(fn: () => void): number {
  const t = Date.now()
  fn()
  return Date.now() - t
}

function wallHrMs(fn: () => void): number {
  const t0 = process.hrtime.bigint()
  fn()
  return Number(process.hrtime.bigint() - t0) / 1e6
}

/**
 * Run `fn(input)` twice as a warm-up, then five timed runs (D1-d).
 * Times the same-run linear baseline with hrtime on each timed iteration.
 * Logs raw ms for all 6 scrub runs. Does not throw if `fn` throws mid-loop;
 * `timedMs.length` may then be less than 5 (M4).
 */
export function measureR7Bounded(
  fn: (_input: string) => string,
  input: string,
  baseline: (_s: string) => unknown = linearBaselineScan,
): R7BoundedMeasurement {
  let warmupOut = ''
  let warmupMs = 0
  for (let w = 0; w < R7_WARMUP_COUNT; w++) {
    warmupMs = wallDateMs(() => {
      warmupOut = fn(input)
    })
  }

  const timedMs: number[] = []
  const timedOut: string[] = []
  const baselineMs: number[] = []
  let firstError: unknown

  for (let i = 0; i < R7_TIMED_RUN_COUNT; i++) {
    try {
      let out = ''
      const ms = wallDateMs(() => {
        out = fn(input)
      })
      timedMs.push(ms)
      timedOut.push(out)
      baselineMs.push(wallHrMs(() => baseline(input)))
    } catch (err) {
      firstError = err
      break
    }
  }

  const medianTimedMs = timedMs.length > 0 ? medianMs(timedMs) : Number.NaN
  const medianBaselineMs = baselineMs.length > 0 ? medianMs(baselineMs) : Number.NaN
  const denom = Number.isFinite(medianBaselineMs)
    ? Math.max(medianBaselineMs, R7_BASELINE_FLOOR_MS)
    : Number.NaN
  const sameRunRatio = Number.isFinite(medianTimedMs) && Number.isFinite(denom)
    ? medianTimedMs / denom
    : Number.NaN

  const rawLogLine =
    `R7 raw ms: warmup=${warmupMs} timed=[${timedMs.join(',')}] ` +
    `(${timedMs.length}/${R7_TIMED_RUN_COUNT} completed) ` +
    `median=${Number.isFinite(medianTimedMs) ? medianTimedMs : 'n/a'} ` +
    `baseline_ms=[${baselineMs.map((x) => x.toFixed(3)).join(',')}] ` +
    `median_baseline=${Number.isFinite(medianBaselineMs) ? medianBaselineMs.toFixed(3) : 'n/a'} ` +
    `same_run_ratio=${Number.isFinite(sameRunRatio) ? sameRunRatio.toFixed(2) : 'n/a'}`

  process.stdout.write(`${rawLogLine}\n`)

  if (firstError) {
    process.stdout.write(
      `R7 timed run failed after ${timedMs.length} completed run(s): ${String(firstError)}\n`,
    )
  }

  return {
    warmupMs,
    warmupOut,
    timedMs,
    timedOut,
    medianTimedMs,
    baselineMs,
    medianBaselineMs,
    sameRunRatio,
    rawLogLine,
  }
}
