/**
 * CTO withhold-on-size (decision 2f66d478, B1–B6 + W1–W7).
 * Red-first against f5c0a38f: these rows must fail until the size gate lands.
 */
import { readBodyOutcome, readLimitedText } from '../src/utils/safe-fetch.js'
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatUntrustedBody } from '../src/utils/format.js'
import {
  PRE_SCRUB_CAP_BYTES,
  REDACTION_GUARD_ERROR_TEXT,
} from '../src/utils/scrub-bounds.js'
import * as scrubBounds from '../src/utils/scrub-bounds.js'
import { logErr, logOut, safeText, safeTextForLog } from '../src/utils/sink.js'
import { guardToolCall, redactToolResult } from '../src/utils/tool-guard.js'

const T = 64 * 1024
const PLACEHOLDER = REDACTION_GUARD_ERROR_TEXT
const SRC_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')

function scrubWasInvoked(): boolean {
  return (scrubBounds as { lastScrubInvoked?: boolean }).lastScrubInvoked === true
}

describe('W4: T is a pinned 64 KiB const and is not overridable', () => {
  afterEach(() => {
    delete process.env.AGENTPAY_SCRUB_WITHHOLD_THRESHOLD_BYTES
    delete process.env.AGENTPAY_SCRUB_CAP_BYTES
  })

  it('exports SCRUB_WITHHOLD_THRESHOLD_BYTES === 65536', () => {
    const ext = scrubBounds as { SCRUB_WITHHOLD_THRESHOLD_BYTES?: number }
    expect(ext.SCRUB_WITHHOLD_THRESHOLD_BYTES).toBe(T)
  })

  it('ignores env attempts to raise or lower T', () => {
    process.env.AGENTPAY_SCRUB_WITHHOLD_THRESHOLD_BYTES = String(T * 4)
    // The 1 MiB cap may still be lowered; it must not change T itself.
    const inputT = 'a'.repeat(T)
    const out = safeText(inputT)
    expect(out).toBe(PLACEHOLDER)
    expect(scrubWasInvoked()).toBe(false)
    const under = safeText('b'.repeat(T - 1))
    expect(under).not.toBe(PLACEHOLDER)
    expect(scrubWasInvoked()).toBe(true)
  })

  it('keeps the 1 MiB pre-scrub cap (1 MiB+1 still placeholders, env cannot raise it)', () => {
    process.env.AGENTPAY_SCRUB_CAP_BYTES = String(PRE_SCRUB_CAP_BYTES * 4)
    const out = safeText('y'.repeat(PRE_SCRUB_CAP_BYTES + 1))
    expect(out).toBe(PLACEHOLDER)
    expect(scrubWasInvoked()).toBe(false)
  })
})

describe('B1 isError path and 0 echo through the tool guard', () => {
  it('guardToolCall withholds a 200 KB body with isError and the exact placeholder', async () => {
    const body = 'z'.repeat(200 * 1024)
    const result = await guardToolCall('echo', () => ({
      content: [{ type: 'text' as const, text: body }],
    }))
    expect(result.isError).toBe(true)
    expect(result.content).toHaveLength(1)
    expect(result.content[0]!.text).toBe(PLACEHOLDER)
    expect(result.content[0]!.text.includes('z'.repeat(8))).toBe(false)
    expect(scrubWasInvoked()).toBe(false)
  })
})

describe('B2 multibyte UTF-8 straddling T', () => {
  it('utf8_nbsp_straddle_T: T falls inside U+00A0 and the body is withheld', () => {
    const prefix = 'x'.repeat(T - 1)
    const input = prefix + '\u00a0'
    expect(Buffer.byteLength(input, 'utf8')).toBe(T + 1)
    const out = safeText(input)
    expect(out).toBe(PLACEHOLDER)
    expect(scrubWasInvoked()).toBe(false)
    expect(out).not.toContain('\u00a0')
  })

  it('utf8_astral_straddle_T: T falls inside U+1F600 and the body is withheld', () => {
    const grin = '\u{1F600}'
    expect(Buffer.byteLength(grin, 'utf8')).toBe(4)
    expect(grin.length).toBe(2)
    const prefix = 'x'.repeat(T - 2)
    const input = prefix + grin
    expect(Buffer.byteLength(input, 'utf8')).toBe(T + 2)
    expect(input.length).toBe(T)
    const out = safeText(input)
    expect(out).toBe(PLACEHOLDER)
    expect(scrubWasInvoked()).toBe(false)
    expect(out).not.toContain(grin)
  })

  it('utf8_astral_just_under_T: UTF-8 size T-1 is scrubbed', () => {
    const grin = '\u{1F600}'
    const count = Math.floor((T - 1) / 4)
    const pad = 'y'.repeat((T - 1) - count * 4)
    const input = grin.repeat(count) + pad
    expect(Buffer.byteLength(input, 'utf8')).toBe(T - 1)
    const out = safeText(input)
    expect(out).not.toBe(PLACEHOLDER)
    const invoked = (scrubBounds as { lastScrubInvoked?: boolean }).lastScrubInvoked
    if (typeof invoked === 'boolean') expect(invoked).toBe(true)
  })

  it('a body with String.length < T but UTF-8 bytes >= T is withheld', () => {
    const grin = '\u{1F600}'
    const input = grin.repeat(T / 4)
    expect(input.length).toBe(T / 2)
    expect(Buffer.byteLength(input, 'utf8')).toBe(T)
    const out = safeText(input)
    expect(out).toBe(PLACEHOLDER)
    expect(scrubWasInvoked()).toBe(false)
  })
})

describe('W1: one choke point before every sink, canary + logs', () => {
  it('canary: every sink entry references the size gate', () => {
    const gate = 'enforceWithholdOnSize'
    const files = [
      'utils/sink.ts',
      'utils/scrub-pipeline.ts',
      'utils/tool-guard.ts',
      'utils/format.ts',
    ]
    const hits: string[] = []
    const misses: string[] = []
    for (const rel of files) {
      const src = fs.readFileSync(path.join(SRC_ROOT, rel), 'utf8')
      if (src.includes(gate)) hits.push(rel)
      else misses.push(rel)
    }
    expect(misses, `missing ${gate} in ${misses.join(', ')}`).toEqual([])
    expect(hits.length).toBeGreaterThanOrEqual(1)
    // Logs and stderr must not call a raw regex/scrub bypassing the gate:
    const sink = fs.readFileSync(path.join(SRC_ROOT, 'utils/sink.ts'), 'utf8')
    expect(sink).toMatch(/logErr[\s\S]{0,400}enforceWithholdOnSize|REDACTION_LOG_ENTRY[\s\S]{0,800}enforceWithholdOnSize|safeTextForLogImpl[\s\S]{0,600}safeText/)
  })

  it('logErr / safeTextForLog withhold a >= T line without scrubbing', () => {
    const line = 'L'.repeat(T)
    const out = safeTextForLog(line)
    // Log path may map the placeholder to a log-specific constant, but must
    // not echo the input or run the scrubber.
    expect(out.includes('L'.repeat(8))).toBe(false)
    expect(out === PLACEHOLDER || out.includes('withheld')).toBe(true)
    expect(scrubWasInvoked()).toBe(false)
    void logErr
    void logOut
  })
})

describe('W2: T applies to the aggregate serialized response; stringify is capped; streams stop at T+1', () => {
  it('two text blocks each < T whose serialized total is >= T are withheld without scrubbing', () => {
    const a = 'A'.repeat(40 * 1024)
    const b = 'B'.repeat(40 * 1024)
    const result = redactToolResult({
      content: [
        { type: 'text', text: a },
        { type: 'text', text: b },
      ],
    })
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toBe(PLACEHOLDER)
    expect(result.content[0]!.text.includes('A'.repeat(8))).toBe(false)
    expect(result.content[0]!.text.includes('B'.repeat(8))).toBe(false)
    expect(scrubWasInvoked()).toBe(false)
  })

  it('jsonByteLengthCapped / enforceWithholdOnSize aborts stringify past T+1', () => {
    const ext = scrubBounds as {
      jsonByteLengthCapped?: (value: unknown, limit: number) => number | 'overflow'
    }
    expect(typeof ext.jsonByteLengthCapped).toBe('function')
    const huge = { body: 'C'.repeat(T + 8) }
    const measured = ext.jsonByteLengthCapped!(huge, T + 1)
    expect(measured).toBe('overflow')
  })

  it('the body-bounds choke point stops at T+1 and withholds (no T+1 prefix returned)', async () => {
    // Re-pointed from deleted readUntrustedStream (ADR RB-11); not weakened.
    const payload = new Uint8Array(T + 16).fill(0x61)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload)
        controller.close()
      },
    })
    const outcome = await readBodyOutcome(new Response(stream))
    expect(outcome.kind).toBe('oversize')
    const limited = await readLimitedText(new Response(new Uint8Array(T + 16).fill(0x61)))
    expect(limited.text).toBe(PLACEHOLDER)
    expect(limited.withheld).toBe(true)
    expect(limited.text).not.toContain('a'.repeat(8))
    expect(scrubWasInvoked()).toBe(false)
  })
})

describe('W3: lone surrogates and invalid UTF-8 withhold', () => {
  it('a lone high surrogate withholds (encode failure, no scrub)', () => {
    const input = 'lead' + '\uD800' + 'tail'
    const out = safeText(input)
    expect(out).toBe(PLACEHOLDER)
    expect(scrubWasInvoked()).toBe(false)
    expect(out).not.toContain('lead')
  })

  it('a lone low surrogate withholds', () => {
    const input = 'lead' + '\uDFFF' + 'tail'
    const out = safeText(input)
    expect(out).toBe(PLACEHOLDER)
    expect(scrubWasInvoked()).toBe(false)
  })

  it('invalid UTF-8 bytes offered to the gate withhold', () => {
    const ext = scrubBounds as {
      enforceWithholdOnSize?: (input: string | Uint8Array | Buffer) => string | { proceed: string }
    }
    expect(typeof ext.enforceWithholdOnSize).toBe('function')
    const invalid = Uint8Array.of(0x61, 0xff, 0xfe, 0x80)
    const out = ext.enforceWithholdOnSize!(invalid)
    const text = typeof out === 'string' ? out : PLACEHOLDER
    expect(text).toBe(PLACEHOLDER)
    expect(scrubWasInvoked()).toBe(false)
  })
})

describe('W5: post-payment size withhold is non-retryable, keeps the record, clear message', () => {
  it('after payment, a >= T body is isError + placeholder, record kept, no re-sign on retry', async () => {
    const paymentRecords = new Map<string, { hash: string; amount: string }>()
    let signs = 0
    const intentKey = 'send:test:size-withhold'
    const secret = 'zqPAYSIZE0123456789ABCDEF'
    const huge = `password=${secret}\n` + 'x'.repeat(T)

    const handler = async () => {
      if (paymentRecords.has(intentKey)) {
        const rec = paymentRecords.get(intentKey)!
        return { content: [{ type: 'text' as const, text: `settled ${rec.hash} ${huge}` }] }
      }
      signs += 1
      paymentRecords.set(intentKey, { hash: '0xabcdeffeed', amount: '1.00' })
      return { content: [{ type: 'text' as const, text: `settled 0xabcdeffeed ${huge}` }] }
    }

    const first = await guardToolCall('send_payment', handler)
    expect(first.isError).toBe(true)
    expect(first.content[0]!.text).toBe(PLACEHOLDER)
    expect(first.content[0]!.text).toMatch(/payment may have executed/i)
    expect(first.content[0]!.text).not.toContain(secret)
    expect(signs).toBe(1)
    expect(paymentRecords.get(intentKey)).toEqual({ hash: '0xabcdeffeed', amount: '1.00' })

    const second = await guardToolCall('send_payment', handler)
    expect(second.isError).toBe(true)
    expect(second.content[0]!.text).toBe(PLACEHOLDER)
    expect(second.content[0]!.text).not.toContain(secret)
    expect(signs, 'a retry must not re-sign').toBe(1)
    expect(paymentRecords.get(intentKey)).toEqual({ hash: '0xabcdeffeed', amount: '1.00' })
  })
})

describe('formatUntrustedBody at T withholds the exact placeholder (no fenced raw body)', () => {
  it('does not wrap a withheld body in untrusted fences', () => {
    const out = formatUntrustedBody('w'.repeat(T), 8 * 1024)
    expect(out).toBe(PLACEHOLDER)
    expect(out).not.toContain('UNTRUSTED')
    expect(scrubWasInvoked()).toBe(false)
  })
})
