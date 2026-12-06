import {
  PRE_SCRUB_CUT_MARKER,
  PRE_SCRUB_TAIL_DROP_BYTES,
  SCRUB_BUDGET_PLACEHOLDER,
  ScrubBudgetExceededError,
  createDeadlineCtx,
  emitScrubBudgetExceeded,
  enforceWithholdOnSize,
  notePreScrubCap,
  resolveScrubCapBytes,
  resolveScrubDeadlineMs,
  type ScrubDeadlineCtx,
} from './scrub-bounds.js'
import * as bounds from './scrub-bounds.js'

export { ScrubBudgetExceededError } from './scrub-bounds.js'
export {
  PRE_SCRUB_CAP_BYTES,
  PRE_SCRUB_CUT_MARKER,
  PRE_SCRUB_TAIL_DROP_BYTES,
  SCRUB_BUDGET_PLACEHOLDER,
} from './scrub-bounds.js'

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** UTF-8-safe slice that keeps the first `end` bytes (end is exclusive). */
function sliceUtf8Bytes(text: string, end: number): string {
  if (end <= 0) return ''
  const buf = Buffer.from(text, 'utf8')
  if (end >= buf.length) return text
  let cut = end
  while (cut > 0 && (buf[cut]! & 0xc0) === 0x80) cut--
  return buf.subarray(0, cut).toString('utf8')
}

/**
 * After a successful under-cap scrub: if the input was near the cap, drop the
 * last 512 bytes of the scrubbed output (and any partial token at the cut)
 * and append the marker. Short inputs are unchanged.
 */
export function applyPostScrubTailDrop(input: string, scrubbed: string, capBytes: number): string {
  if (utf8ByteLength(input) <= capBytes - PRE_SCRUB_TAIL_DROP_BYTES) return scrubbed
  const outBuf = Buffer.from(scrubbed, 'utf8')
  const limit = Math.min(outBuf.length, capBytes)
  const end = Math.max(0, limit - PRE_SCRUB_TAIL_DROP_BYTES)
  return sliceUtf8Bytes(scrubbed, end) + PRE_SCRUB_CUT_MARKER
}

export function runScrubWithBounds(text: string, scrub: (s: string, ctx: ScrubDeadlineCtx) => string): string {
  bounds.setLastScrubInvoked(false)
  const gated = enforceWithholdOnSize(text)
  if (typeof gated === 'string') {
    return gated
  }
  const capT0 = typeof process.hrtime !== 'undefined' ? process.hrtime.bigint() : 0n
  const cap = resolveScrubCapBytes()
  const bytes = gated.bytes
  if (bytes > cap) {
    const capMs = capT0 ? Number((typeof process.hrtime !== 'undefined' ? process.hrtime.bigint() : capT0) - capT0) / 1e6 : 0
    notePreScrubCap(bytes, capMs)
    bounds.setLastWithholdReason('cap')
    emitScrubBudgetExceeded()
    return SCRUB_BUDGET_PLACEHOLDER
  }
  const ctx = createDeadlineCtx(resolveScrubDeadlineMs())
  try {
    bounds.setLastScrubInvoked(true)
    const out = scrub(gated.proceed, ctx)
    ctx.check()
    return applyPostScrubTailDrop(gated.proceed, out, cap)
  } catch (e) {
    if (e instanceof ScrubBudgetExceededError) {
      bounds.setLastWithholdReason('deadline')
      emitScrubBudgetExceeded()
      return SCRUB_BUDGET_PLACEHOLDER
    }
    throw e
  }
}
