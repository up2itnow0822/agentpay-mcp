/**
 * K2 / C1: single-quoted 'token': 'V' is masked in the existing scanner.
 * ERC-20 symbols and addresses stay intact (carve-out is for bare token only).
 */
import { describe, expect, it } from 'vitest'
import { safeText } from '../src/utils/sink.js'

describe("K2: single-quoted 'token': 'V' masked under C1", () => {
  const V = 'zqTOKVAL0123456789abcdefXYZ'

  it("masks 'token': 'V' and leaves ERC-20 symbols intact", () => {
    const out = safeText(`leaked 'token': '${V}' tail`)
    expect(out).not.toContain(V)
    expect(out).toContain('[redacted]')
    expect(safeText("'token': 'USDC'")).toContain('USDC')
    expect(safeText("'token': '0x" + '11'.repeat(20) + "'")).toContain('0x' + '11'.repeat(20))
  })

  it('masks the additive C1 keys in the existing scanner (no new pass)', () => {
    const keys = ['key', 'auth', 'signature', 'sig', 'session', 'pin'] as const
    const secret = 'zqKEYVAL0123456789abcdefXYZ'
    for (const key of keys) {
      const kv = safeText(`pre ${key}=${secret} post`)
      expect(kv, key + '=').not.toContain(secret)
      const json = safeText(`pre "${key}":"${secret}" post`)
      expect(json, key + ' json').not.toContain(secret)
    }
  })

  it('T-1 backslash-quote runs scrub (no withhold) and finish under 100 ms', () => {
    const T_MINUS_1 = 64 * 1024 - 1
    const withheld = safeText('A'.repeat(64 * 1024))
    for (const unit of ["\\'", "'\\"] as const) {
      const input = unit.repeat(Math.floor(T_MINUS_1 / unit.length))
      const shape = input + 'x'.repeat(T_MINUS_1 - Buffer.byteLength(input, 'utf8'))
      expect(Buffer.byteLength(shape, 'utf8')).toBe(T_MINUS_1)
      const t0 = process.hrtime.bigint()
      const out = safeText(shape)
      const ms = Number(process.hrtime.bigint() - t0) / 1e6
      expect(out, unit).not.toBe(withheld)
      expect(ms, `${unit} ${ms.toFixed(2)}ms`).toBeLessThan(100)
    }
  })
})
