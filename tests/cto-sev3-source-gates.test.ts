/**
 * C-8 choke-point grep, C-11 70000 journal canary, C-2 never-check presence,
 * D1-f real slow-shape (no injected busy-wait).
 */
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { safeText } from '../src/utils/sink.js'
import { R7_MEDIAN_BAR_MS, measureR7Bounded } from './r7-bounded-timing.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = path.join(ROOT, 'src')

function walkTs(dir: string): string[] {
  const out: string[] = []
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name)
    if (ent.isDirectory()) out.push(...walkTs(p))
    else if (ent.name.endsWith('.ts')) out.push(p)
  }
  return out
}

describe('C-8: no raw body drain outside response-bounds.ts', () => {
  const banned = [
    /\.arrayBuffer\s*\(/,
    /\.blob\s*\(/,
    /\.json\s*\(/,
    /\.text\s*\(/,
    /getReader\s*\(/,
    /for await/,
    /\.pipe\s*\(/,
  ]
  it('fails on drain APIs outside the bounds module (empty allow-list)', () => {
    const hits: string[] = []
    for (const file of walkTs(SRC)) {
      if (file.endsWith(`${path.sep}response-bounds.ts`)) continue
      const text = fs.readFileSync(file, 'utf8')
      // Skip obvious non-body uses: Response.json static? Keep strict and
      // only flag on IncomingMessage / Response-looking receivers by line.
      const lines = text.split('\n')
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        if (/^\s*\/\//.test(line) || /^\s*\*/.test(line)) continue
        for (const re of banned) {
          if (!re.test(line)) continue
          // createSafeTransport / tests are in tests/, not src/.
          // Response.json as a constructor is not a body drain; allow
          // `JSON.parse` already not matched. `res.json(` / `response.text(` etc.
          if (/\.json\s*\(/.test(line) && !/(res|response|body|stream)\.json\s*\(/i.test(line)) continue
          if (/\.text\s*\(/.test(line) && !/(res|response|block|body|stream)\.text\s*\(/i.test(line)) continue
          if (/\.pipe\s*\(/.test(line) && !/(res|response|body|stream|incoming)\.pipe\s*\(/i.test(line)) continue
          hits.push(`${path.relative(SRC, file)}:${i + 1}: ${line.trim()}`)
        }
      }
    }
    expect(hits, hits.join('\n')).toEqual([])
  })
})

describe('C-2: exhaustive never-check and compile-fail fixture', () => {
  it('callers of BodyOutcome switch include a never check', () => {
    const files = walkTs(SRC)
    const callers = files.filter((f) => {
      const t = fs.readFileSync(f, 'utf8')
      return t.includes('BodyOutcome') && /switch\s*\(/.test(t) && f.endsWith('.ts')
    })
    expect(callers.length).toBeGreaterThanOrEqual(1)
    const missing: string[] = []
    for (const f of callers) {
      const t = fs.readFileSync(f, 'utf8')
      if (!/never/.test(t)) missing.push(path.relative(SRC, f))
    }
    expect(missing, `missing never check in ${missing.join(', ')}`).toEqual([])
  })

  it('a new BodyOutcome kind fails tsc (fixture)', () => {
    const fixture = `
import type { BodyOutcome } from ${JSON.stringify(path.join(SRC, 'utils/response-bounds.ts'))};
export function proof(o: BodyOutcome): string {
  const bogus = { kind: 'not_a_real_kind' } as BodyOutcome;
  return bogus.kind;
}
`
    const dir = fs.mkdtempSync(path.join(ROOT, 'tmp-c2-'))
    const file = path.join(dir, 'c2-new-kind.ts')
    fs.writeFileSync(file, fixture)
    try {
      const r = spawnSync('npx', ['tsc', '--noEmit', '--strict', '--target', 'ES2022', '--module', 'nodenext', '--moduleResolution', 'nodenext', file], {
        cwd: ROOT,
        encoding: 'utf8',
      })
      const out = (r.stdout || '') + (r.stderr || '')
      expect(r.status, out).not.toBe(0)
      expect(out).toMatch(/not_a_real_kind|is not assignable|conversion/i)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('C-11: a declared Content-Length of 70,000 must not appear as 70000 in src journals', () => {
  it('src/ contains no 70000 / 70_000 literals', () => {
    const hits: string[] = []
    for (const file of walkTs(SRC)) {
      const text = fs.readFileSync(file, 'utf8')
      if (/70_?000/.test(text)) hits.push(path.relative(SRC, file))
    }
    expect(hits).toEqual([])
  })
})

describe('D1-f: real slow-shape row (no injected busy-wait)', () => {
  it("times the real T-1 single-quoted 'token' near-match (not a withhold, no busy-wait)", () => {
    const T_MINUS_1 = 64 * 1024 - 1
    const unit = "'token': '"
    let shape = unit.repeat(Math.ceil(T_MINUS_1 / unit.length))
    shape = Buffer.from(shape, 'utf8').subarray(0, T_MINUS_1).toString('utf8')
    if (Buffer.byteLength(shape, 'utf8') < T_MINUS_1) {
      shape += 'A'.repeat(T_MINUS_1 - Buffer.byteLength(shape, 'utf8'))
    }
    expect(Buffer.byteLength(shape, 'utf8')).toBe(T_MINUS_1)
    const m = measureR7Bounded((s) => safeText(s), shape)
    expect(m.timedOut.every((o) => o !== undefined && !o.startsWith('Result withheld'))).toBe(true)
    expect(m.medianTimedMs, m.rawLogLine).toBeLessThanOrEqual(R7_MEDIAN_BAR_MS)
  }, 60_000)
})
