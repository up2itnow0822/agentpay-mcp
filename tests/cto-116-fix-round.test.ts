/**
 * Red-first rows for the #116 exact-head fix round (CTO NO at 2276a3f).
 * Secrets and canaries are synthetic only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatError, formatUntrustedBody } from '../src/utils/format.js'
import {
  SCRUB_BUDGET_PLACEHOLDER,
  SCRUB_WITHHOLD_THRESHOLD_BYTES,
  enforceWithholdOnSize,
  jsonByteLengthCapped,
  subscribeScrubBudgetEvents,
} from '../src/utils/scrub-bounds.js'
import { readLimitedText } from '../src/utils/safe-fetch.js'
import { logErr, logOut, safeErrorText, safeText, safeTextForLog } from '../src/utils/sink.js'
import { guardRequest, guardToolCall, redactToolResult } from '../src/utils/tool-guard.js'
import * as scrubBounds from '../src/utils/scrub-bounds.js'

const T = SCRUB_WITHHOLD_THRESHOLD_BYTES
const T_MINUS_1 = T - 1
const T_PLUS_1 = T + 1
const PH = SCRUB_BUDGET_PLACEHOLDER
const CANARY = 'zqCANARY116_w1_' + 'ABCDEFGH' + '0123456789'
const BAR_T_MINUS_1_MS = 100

function responseFromBytes(bytes: Uint8Array, extra?: ResponseInit): Response {
  return new Response(bytes, extra)
}

describe('CTO-116 B-3 / W2 aggregate boundary at exactly T bytes', () => {
  it('withholds a serialized tool result of exactly 65536 UTF-8 bytes', () => {
    // Build a result whose JSON serialization is exactly T (probe P4).
    const prefix = '{"content":[{"type":"text","text":"'
    const suffix = '"}]}'
    const overhead = Buffer.byteLength(prefix + suffix, 'utf8')
    const text = 'x'.repeat(T - overhead)
    const result = { content: [{ type: 'text', text }] }
    const measured = jsonByteLengthCapped(result, T)
    expect(measured, `exact T must overflow, got ${String(measured)}`).toBe('overflow')
    const redacted = redactToolResult(result)
    expect(redacted.isError).toBe(true)
    expect(redacted.content[0]!.text).toBe(PH)
    expect(redacted.content[0]!.text).not.toContain('x'.repeat(16))
  })

  it('scrubs a serialized result of T-1 bytes and withholds T+1', () => {
    const prefix = '{"content":[{"type":"text","text":"'
    const suffix = '"}]}'
    const overhead = Buffer.byteLength(prefix + suffix, 'utf8')
    const atTm1 = { content: [{ type: 'text', text: 'y'.repeat(T_MINUS_1 - overhead) }] }
    const atTp1 = { content: [{ type: 'text', text: 'z'.repeat(T_PLUS_1 - overhead) }] }
    expect(jsonByteLengthCapped(atTm1, T)).toBe(T_MINUS_1)
    expect(jsonByteLengthCapped(atTp1, T)).toBe('overflow')
    const scrubbed = redactToolResult(atTm1)
    expect(scrubbed.isError).toBeFalsy()
    expect(scrubbed.content[0]!.text).not.toBe(PH)
    const withheld = redactToolResult(atTp1)
    expect(withheld.isError).toBe(true)
    expect(withheld.content[0]!.text).toBe(PH)
  })
})

describe('CTO-116 B-2 / W3 network path encoding (readLimitedText)', () => {
  it.each([T_MINUS_1, T, T_PLUS_1])(
    'invalid UTF-8 at %s bytes is withheld (no U+FFFD, no raw tail)',
    async (size) => {
      const buf = Buffer.alloc(size, 0x61) // 'a'
      buf[Math.min(4, size - 1)] = 0xff // invalid UTF-8
      if (size > 20) buf.set(Buffer.from('SK_LIVE_TAIL'), size - 12)
      const limited = await readLimitedText(responseFromBytes(buf), T + 8)
      expect(limited.text).toBe(PH)
      expect(limited.text).not.toContain('\uFFFD')
      expect(limited.text).not.toContain('SK_LIVE_TAIL')
      expect(limited.truncated).toBe(true)
    }
  )

  it.each([T_MINUS_1, T, T_PLUS_1])(
    'lone surrogate in a JS string of %s code units is withheld before any scrub (same gate the network path uses)',
    (size) => {
      const s = 'A'.repeat(8) + '\uD800' + 'B'.repeat(Math.max(0, size - 9))
      expect(s.length).toBe(size)
      const gated = enforceWithholdOnSize(s)
      expect(gated).toBe(PH)
      const out = safeText(s)
      expect(out).toBe(PH)
      expect(out).not.toContain('\uD800')
      expect(out).not.toContain('\uFFFD')
    }
  )
})

describe('CTO-116 B-4 / W1 canary through every sink', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('a canary planted in a body above T is absent from tool result, error text, logs, debug, telemetry and stderr', async () => {
    const body = CANARY + 'x'.repeat(T)
    const stderrChunks: string[] = []
    const stdoutChunks: string[] = []
    const events: unknown[] = []
    const unsub = subscribeScrubBudgetEvents((e) => events.push(e))
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown, ..._rest: unknown[]) => {
      stderrChunks.push(String(chunk))
      return true
    }) as typeof process.stderr.write)
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown, ..._rest: unknown[]) => {
      stdoutChunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    const { installStdioConsoleSink, _resetStdioConsoleSinkForTests } = await import('../src/utils/sink.js')
    installStdioConsoleSink()

    const tool = await guardToolCall('canary-tool', () => ({
      content: [{ type: 'text', text: body }],
    }))
    const thrown = await guardToolCall('canary-throw', () => {
      throw new Error(body)
    })
    const formatted = formatUntrustedBody(body, 8000)
    const errorText = safeErrorText(body)
    const formattedError = formatError(new Error(body), 'canary-format')
    const logText = safeTextForLog(body)
    logErr(body)
    logOut(body)
    await expect(guardRequest(async () => { throw new Error(body) })).rejects.toSatisfy((e: unknown) => {
      const msg = e instanceof Error ? e.message : String(e)
      return !msg.includes(CANARY)
    })
    console.log(body)
    console.log({ body })
    console.debug(body)
    console.info(body)
    console.warn(body)
    console.error(body)

    unsub()
    const blob = [
      tool.content[0]!.text,
      thrown.content[0]!.text,
      formatted,
      errorText,
      formattedError,
      logText,
      JSON.stringify(events),
      stderrChunks.join(''),
      stdoutChunks.join(''),
    ].join('\n')

    expect(tool.isError).toBe(true)
    expect(thrown.isError).toBe(true)
    expect(tool.content[0]!.text).toBe(PH)
    expect(formatted).toBe(PH)
    expect(blob).not.toContain(CANARY)
    expect(blob).not.toContain(CANARY.slice(0, 12))

    stderrSpy.mockRestore()
    stdoutSpy.mockRestore()
    _resetStdioConsoleSinkForTests()
  })
})

describe('CTO-116 item 10 exact key token= (T-1 within speed bars)', () => {
  const pat = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6'
  const plain = 'zqTOKENPLAIN0123456789ABCDEF'

  it('masks token= values at T-1 within the 100 ms scrub bar and leaves tokenizer= / csrf_tokens_count= intact', () => {
    const pad = (s: string) => {
      const n = Buffer.byteLength(s, 'utf8')
      return s + 'x'.repeat(T_MINUS_1 - n)
    }
    const cases: Array<{ name: string; input: string; needle: string; intact?: boolean }> = [
      { name: 'pat', input: pad(`token=${pat} tail\n`), needle: pat },
      { name: 'plain', input: pad(`token=${plain} tail\n`), needle: plain },
      { name: 'quoted', input: pad(`token="zqTOKENQUOTED0123456789ABCD" tail\n`), needle: 'zqTOKENQUOTED0123456789ABCD' },
      { name: 'query', input: pad(`https://api.example.test/v1?q=1&token=${pat}&x=2\n`), needle: pat },
      { name: 'header', input: pad(`GET / HTTP/1.1\r\ntoken: ${plain}\r\nHost: x\n`), needle: plain },
      { name: 'json', input: pad(`{"token":"${pat}","ok":true}\n`), needle: pat },
    ]
    for (const row of cases) {
      expect(Buffer.byteLength(row.input, 'utf8')).toBe(T_MINUS_1)
      const t0 = process.hrtime.bigint()
      const out = safeText(row.input)
      const ms = Number(process.hrtime.bigint() - t0) / 1e6
      expect(ms, `${row.name} T-1 wall ${ms.toFixed(2)} ms`).toBeLessThan(BAR_T_MINUS_1_MS)
      expect(out, row.name).not.toContain(row.needle)
      expect(out, row.name).not.toBe(PH)
    }
    const tokenizer = pad('tokenizer=zqTOKENIZER_MUST_SURVIVE_012345 tail\n')
    const csrf = pad('csrf_tokens_count=42 visible\n')
    expect(safeText(tokenizer)).toContain('zqTOKENIZER_MUST_SURVIVE_012345')
    expect(safeText(csrf)).toContain('csrf_tokens_count=42')
  })
})


describe('CTO-116 / SO F2 extra invalid encodings through readLimitedText', () => {
  async function collect(bytes: Uint8Array, chunkSize?: number): Promise<{ text: string; withheld?: boolean }> {
    let stream: ReadableStream<Uint8Array>
    if (!chunkSize) {
      stream = new Response(bytes).body!
    } else {
      stream = new ReadableStream({
        start(c) {
          for (let i = 0; i < bytes.byteLength; i += chunkSize) {
            c.enqueue(bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength)))
          }
          c.close()
        },
      })
    }
    return readLimitedText(new Response(stream), T + 8)
  }

  it.each([T_MINUS_1, T, T_PLUS_1])('overlong c0 af at %s bytes is withheld', async (size) => {
    const buf = Buffer.alloc(size, 0x61)
    buf[2] = 0xc0
    buf[3] = 0xaf
    const out = await collect(buf)
    expect(out.text).toBe(PH)
    expect(out.text).not.toContain('\uFFFD')
    expect(out.withheld ?? (out.text === PH)).toBe(true)
  })

  it.each([T_MINUS_1, T, T_PLUS_1])('CESU surrogate ed a0 80 at %s bytes is withheld', async (size) => {
    const buf = Buffer.alloc(size, 0x61)
    buf[2] = 0xed
    buf[3] = 0xa0
    buf[4] = 0x80
    const out = await collect(buf)
    expect(out.text).toBe(PH)
    expect(out.withheld ?? (out.text === PH)).toBe(true)
  })

  it.each([T_MINUS_1, T, T_PLUS_1])('truncated trailing multibyte at %s bytes is withheld (1-byte and 7-byte chunking)', async (size) => {
    const buf = Buffer.alloc(size, 0x61)
    buf[size - 1] = 0xe2 // start of 3-byte UTF-8, truncated
    for (const chunk of [1, 7]) {
      const out = await collect(buf, chunk)
      expect(out.text, `chunk ${chunk}`).toBe(PH)
      expect(out.withheld ?? (out.text === PH)).toBe(true)
    }
  })

  it('short invalid sequence 61 ff fe 80 62 is withheld, not shown with U+FFFD', async () => {
    const out = await collect(Buffer.from([0x61, 0xff, 0xfe, 0x80, 0x62]))
    expect(out.text).toBe(PH)
    expect(out.text).not.toContain('\uFFFD')
    expect(out.withheld ?? (out.text === PH)).toBe(true)
  })
})

describe('CTO-116 / SO F5 module-local T cannot be raised via the export', () => {
  it('assigning SCRUB_WITHHOLD_THRESHOLD_BYTES does not let a T-byte body through the gate', () => {
    const ext = scrubBounds as { SCRUB_WITHHOLD_THRESHOLD_BYTES: number }
    const original = ext.SCRUB_WITHHOLD_THRESHOLD_BYTES
    expect(original).toBe(65536)
    let assigned = true
    try {
      ext.SCRUB_WITHHOLD_THRESHOLD_BYTES = 2 ** 30
    } catch {
      assigned = false
    }
    try {
      const out = safeText('x'.repeat(original))
      expect(out).toBe(PH)
    } finally {
      if (assigned) ext.SCRUB_WITHHOLD_THRESHOLD_BYTES = original
    }
  })
})

describe('CTO-116 / SO blocker 10 hostile timing at 8 KiB and T-1', () => {
  const KB8 = 8 * 1024
  const gens: Array<{ name: string; unit: string }> = [
    { name: 'ghp_', unit: 'ghp_' },
    { name: 'github_pat_', unit: 'github_pat_' },
    { name: 'token=', unit: 'token=' },
    { name: 'token:"', unit: 'token:"' },
    { name: '--token ', unit: '--token ' },
    { name: 'AKIA', unit: 'AKIA' },
    { name: 'xoxb-', unit: 'xoxb-' },
  ]

  function build(unit: string, bytes: number): string {
    const s = unit.repeat(Math.ceil((bytes + 16) / unit.length))
    const buf = Buffer.from(s, 'utf8')
    let end = Math.min(bytes, buf.length)
    while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end--
    let out = buf.subarray(0, end).toString('utf8')
    const n = Buffer.byteLength(out, 'utf8')
    if (n < bytes) out += 'x'.repeat(bytes - n)
    if (Buffer.byteLength(out, 'utf8') !== bytes) {
      const b2 = Buffer.from(out, 'utf8').subarray(0, bytes)
      out = b2.toString('utf8')
      const n2 = Buffer.byteLength(out, 'utf8')
      if (n2 < bytes) out += 'x'.repeat(bytes - n2)
    }
    return out
  }

  function median(xs: number[]): number {
    const a = [...xs].sort((x, y) => x - y)
    const mid = Math.floor(a.length / 2)
    return a.length % 2 ? a[mid]! : (a[mid - 1]! + a[mid]!) / 2
  }

  it.each(gens)('$name at T-1 is under 100 ms wall and per pass; t(T-1)/t(8KiB) <= 12', { timeout: 30_000 }, ({ name, unit }) => {
    const input8 = build(unit, KB8)
    const inputT = build(unit, T_MINUS_1)
    expect(Buffer.byteLength(input8, 'utf8')).toBe(KB8)
    expect(Buffer.byteLength(inputT, 'utf8')).toBe(T_MINUS_1)
    safeText(input8)
    safeText(inputT)
    const walls8: number[] = []
    const wallsT: number[] = []
    for (let i = 0; i < 8; i++) {
      const t0 = process.hrtime.bigint()
      safeText(input8)
      walls8.push(Number(process.hrtime.bigint() - t0) / 1e6)
    }
    for (let i = 0; i < 5; i++) {
      const t1 = process.hrtime.bigint()
      const out = safeText(inputT)
      wallsT.push(Number(process.hrtime.bigint() - t1) / 1e6)
      expect(out).not.toBe(PH)
      for (const row of (scrubBounds as { lastScrubPassTimings?: Array<{ name: string; ms: number }> }).lastScrubPassTimings ?? []) {
        expect(row.ms, `${name}:${row.name} ${row.ms.toFixed(2)}`).toBeLessThan(BAR_T_MINUS_1_MS)
      }
    }
    const t8 = median(walls8)
    const tT = median(wallsT)
    expect(tT, `${name} T-1 wall ${tT.toFixed(2)}`).toBeLessThan(BAR_T_MINUS_1_MS)
    const ratio = tT / Math.max(t8, Number.EPSILON)
    expect(ratio, `${name} t(T-1)/t(8KiB)=${ratio.toFixed(2)} (tT=${tT.toFixed(3)} t8=${t8.toFixed(3)})`).toBeLessThanOrEqual(12)
  })
})

describe('SO #116 single-quoted token form (folded into the key scanner)', () => {
  const V = 'zqTOKVAL0123456789abcdefXYZ'

  it("masks 'token': 'V' and leaves ERC-20 symbols intact", () => {
    const out = safeText(`leaked 'token': '${V}' tail`)
    expect(out).not.toContain(V)
    expect(out).toContain('[redacted]')
    expect(safeText("'token': 'USDC'")).toContain('USDC')
    expect(safeText("'token': '0x" + '11'.repeat(20) + "'")).toContain('0x' + '11'.repeat(20))
  })
})

describe('SO #116 quoted-token hostile timing (near-matches, unterminated quotes)', () => {
  const sizes = [
    ['200KB', 200 * 1024],
    ['512KB', 512 * 1024],
    ['1MiB', 1024 * 1024],
  ] as const
  const gens = [
    { name: "near-match 'token': '", unit: "'token': '" },
    { name: "unterminated '", unit: "'" },
    { name: "backslash-quote \\' runs", unit: "\\'" },
    { name: "unterminated quote-backslash '\\ runs", unit: "'\\" },
    { name: "open 'token without closer", unit: "'token" },
  ]

  function build(unit: string, bytes: number): string {
    const s = unit.repeat(Math.ceil((bytes + 16) / Math.max(1, unit.length)))
    const buf = Buffer.from(s, 'utf8')
    let end = Math.min(bytes, buf.length)
    while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end--
    let out = buf.subarray(0, end).toString('utf8')
    const n = Buffer.byteLength(out, 'utf8')
    if (n < bytes) out += 'x'.repeat(bytes - n)
    if (Buffer.byteLength(out, 'utf8') !== bytes) {
      const b2 = Buffer.from(out, 'utf8').subarray(0, bytes)
      out = b2.toString('utf8')
      const n2 = Buffer.byteLength(out, 'utf8')
      if (n2 < bytes) out += 'x'.repeat(bytes - n2)
    }
    return out
  }

  it.each(sizes)('%s near-matches withhold before any scrub (< 10 ms, exact placeholder)', (_label, n) => {
    for (const { name, unit } of gens) {
      const input = build(unit, n)
      expect(Buffer.byteLength(input, 'utf8'), name).toBe(n)
      ;(scrubBounds as { setLastScrubInvoked?: (v: boolean) => void }).setLastScrubInvoked?.(false)
      const t0 = process.hrtime.bigint()
      const out = safeText(input)
      const ms = Number(process.hrtime.bigint() - t0) / 1e6
      expect(out, name).toBe(PH)
      expect((scrubBounds as { lastScrubInvoked?: boolean }).lastScrubInvoked, `${name} must not scrub`).toBe(false)
      expect(ms, `${name} ${n} wall ${ms.toFixed(3)}`).toBeLessThan(10)
    }
  })

  it.each(gens)('$name at T-1 scrubs under 100 ms wall and per pass (no withhold)', { timeout: 30_000 }, ({ name, unit }) => {
    const input = build(unit, T_MINUS_1)
    expect(Buffer.byteLength(input, 'utf8')).toBe(T_MINUS_1)
    safeText(input)
    const walls: number[] = []
    for (let i = 0; i < 5; i++) {
      const t0 = process.hrtime.bigint()
      const out = safeText(input)
      walls.push(Number(process.hrtime.bigint() - t0) / 1e6)
      expect(out, name).not.toBe(PH)
      for (const row of (scrubBounds as { lastScrubPassTimings?: Array<{ name: string; ms: number }> }).lastScrubPassTimings ?? []) {
        expect(row.ms, `${name}:${row.name} ${row.ms.toFixed(2)}`).toBeLessThan(BAR_T_MINUS_1_MS)
      }
    }
    const mid = [...walls].sort((a, b) => a - b)[Math.floor(walls.length / 2)]!
    expect(mid, `${name} T-1 wall ${mid.toFixed(2)}`).toBeLessThan(BAR_T_MINUS_1_MS)
  })
})
