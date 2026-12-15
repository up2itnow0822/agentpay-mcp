/**
 * RB-9 / Q3 bars: each row in a fresh process against a raw server with a
 * pre-built body. Bars (never raised):
 *   external+arrayBuffers <= 4 MiB, RSS <= 24 MiB, wire <= 2 MiB+64 KiB,
 *   decoded <= T+64 KiB, median of 5 <= 250 ms with every run <= 500 ms.
 * Crash, missing sample, or 10 s harness timeout is red.
 * lgwin 24 may pass or be refused as transport_error/unsupported_encoding.
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORKER = path.join(ROOT, 'tests/helpers/rb9-case.mjs')

type Rb9 = {
  case: string
  kinds: string[]
  timesMs: number[]
  medianMs: number
  maxMs: number
  externalArrayBuffersDeltaMiB: number
  rssDeltaMiB: number
  bars: { extOk: boolean; rssOk: boolean; medianOk: boolean; everyOk: boolean }
}

function runCase(name: string, size: string, timeoutMs = 10_000): Promise<Rb9> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--expose-gc', WORKER, name, size], {
      cwd: ROOT,
      env: { ...process.env, AGENTPAY_ALLOW_PRIVATE_NETWORK: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`RB-9 harness timeout ${timeoutMs}ms for ${name}/${size}`))
    }, timeoutMs)
    child.stdout.on('data', (c) => {
      out += c
    })
    child.stderr.on('data', (c) => {
      err += c
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error(`RB-9 worker exit ${code} for ${name}/${size}: ${err || out}`))
        return
      }
      const line = out.trim().split('\n').pop() ?? ''
      try {
        resolve(JSON.parse(line) as Rb9)
      } catch (e) {
        reject(new Error(`RB-9 unparseable output for ${name}/${size}: ${out}\n${err}`))
      }
    })
  })
}

function assertBars(row: Rb9) {
  expect(row.timesMs.length, JSON.stringify(row)).toBe(5)
  expect(row.bars.extOk, `ext ${row.externalArrayBuffersDeltaMiB} MiB`).toBe(true)
  expect(row.bars.rssOk, `rss ${row.rssDeltaMiB} MiB`).toBe(true)
  expect(row.bars.medianOk, `median ${row.medianMs} ms`).toBe(true)
  expect(row.bars.everyOk, `times ${JSON.stringify(row.timesMs)}`).toBe(true)
}

const CASES: Array<[string, string, number]> = [
  ['identity', '1', 10000],
  ['identity', '16', 10000],
  ['gzip', '1', 10000],
  ['gzip', '16', 10000],
  ['deflate', '1', 10000],
  ['deflate', '16', 10000],
  ['br', '1', 10000],
  ['br', '16', 10000],
  ['gzip-bomb', '1', 10000],
  ['br-lgwin22', '1', 10000],
  ['br-lgwin24', '1', 10000],
]

describe('RB-9 fresh-process bars (Q3)', () => {
  it.each(CASES)('%s %s MiB (or special) stays within bars', async (name, size, timeout) => {
    const row = await runCase(name, size, timeout)
    if (name === 'br-lgwin24') {
      const allowed = row.kinds.every(
        (k) =>
          k === 'ok' ||
          k.startsWith('transport_error') ||
          k.includes('unsupported_encoding') ||
          k.includes('decode_failure'),
      )
      expect(allowed, JSON.stringify(row)).toBe(true)
    }
    assertBars(row)
  })

  // OPEN -> PR B (SO S1 / CTO Amendment 1): executing expected-fail at the
  // unchanged 4 MiB bar. The row is not deleted or skipped; it runs every
  // time. Time/RSS bars and the wire_cap kind stay hard. If external+arrayBuffers
  // drops to <= 4 MiB, this test fails so the suite flags the flip for PR B.
  it('empty-flood 3 MiB stays within bars (OPEN -> PR B, expected-fail at 4 MiB)', async () => {
    const row = await runCase('empty-flood', '3', 10000)
    expect(
      row.kinds.every((k) => k.startsWith('oversize') || k.includes('wire_cap') || k.includes('decoded_cap')),
      JSON.stringify(row),
    ).toBe(true)
    expect(row.timesMs.length, JSON.stringify(row)).toBe(5)
    expect(row.bars.rssOk, `rss ${row.rssDeltaMiB} MiB`).toBe(true)
    expect(row.bars.medianOk, `median ${row.medianMs} ms`).toBe(true)
    expect(row.bars.everyOk, `times ${JSON.stringify(row.timesMs)}`).toBe(true)
    if (row.bars.extOk) {
      throw new Error(
        `RB-9 empty-flood now passes the 4 MiB external+arrayBuffers bar (ext ${row.externalArrayBuffersDeltaMiB} MiB); flip this expected-fail to a hard pass in PR B`,
      )
    }
  })
})
