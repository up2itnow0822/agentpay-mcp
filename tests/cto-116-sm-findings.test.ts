/**
 * Red-first / fix rows for the second-model findings at 78be251, widened
 * to the SO addendum 1 matrix (F1/F2/F3). Synthetic values only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/utils/wallet-binding.js', () => ({
  assertExpectedSmartWallet: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../src/utils/client.js', () => ({
  getConfig: vi.fn(() => ({
    walletAddress: '0x1234567890123456789012345678901234567890',
    chainId: 8453,
    rpcUrl: 'https://mainnet.base.org',
  })),
  getWallet: vi.fn(() => ({
    address: '0x1234567890123456789012345678901234567890',
    publicClient: { getBalance: vi.fn().mockResolvedValue(1_000_000_000_000_000_000n) },
    walletClient: {
      signMessage: vi.fn().mockResolvedValue('0x' + '11'.repeat(65)),
      sendTransaction: vi.fn(),
    },
    chain: { id: 8453 },
  })),
  _resetSingletons: vi.fn(),
}))

vi.mock('agentwallet-sdk', () => ({
  createX402Client: vi.fn(),
  isEvmTxHash: (value: unknown) => typeof value === 'string' && /^0x[a-fA-F0-9]{64}$/.test(value),
  classifySpendError: (error: unknown) => ({
    status: /timed out|timeout|abort/i.test(error instanceof Error ? error.message : String(error ?? ''))
      ? 'hold-unknown'
      : 'released',
    retrySafe: true,
    txHashes: [] as string[],
    reason: error instanceof Error ? error.message : String(error ?? ''),
  }),
  SpendingPolicy: vi.fn(),
  checkBudget: vi.fn(),
  getGlobalRegistry: vi.fn(() => ({
    getTokenByAddress: () => ({ symbol: 'USDC', decimals: 6 }),
    getToken: () => ({
      symbol: 'USDC',
      decimals: 6,
      address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    }),
  })),
}))

import { createX402Client } from 'agentwallet-sdk'
import { handleX402Pay as rawHandleX402Pay, handleX402Quote } from '../src/tools/x402.js'
import { _resetPolicyStore } from '../src/tools/budget.js'
import {
  _clearSafeTransportTestOverrides,
  _setSafeTransportTestOverrides,
} from '../src/utils/safe-fetch.js'
import { PAID_BODY_WITHHELD_SENTENCE } from '../src/utils/format.js'
import {
  REDACTION_GUARD_ERROR_TEXT,
  SCRUB_BUDGET_PLACEHOLDER,
  SCRUB_WITHHOLD_THRESHOLD_BYTES,
} from '../src/utils/scrub-bounds.js'
import { _resetSpendIntentStore } from '../src/utils/spend-intent.js'
import { _resetX402SettlementLog } from '../src/utils/x402-receipt-log.js'
import { guardToolCall, redactToolResult } from '../src/utils/tool-guard.js'
import { adaptX402Mock, install402ProbeConnector } from './helpers/x402-harness.js'

const T = SCRUB_WITHHOLD_THRESHOLD_BYTES
const PH = SCRUB_BUDGET_PLACEHOLDER
const CANARY = 'zqSM116CANARY_' + 'ABCDEFGH0123456789'
const SECRET_SHAPED = 'ghp_zqFAKESECRET116notrealXXXX'
const PAYEE = '0xfeedfacefeedfacefeedfacefeedfacefeedface'
const PAID_TX = '0xc480941a588f513a6f4ecbcee0826ea66147b0f68488131572522830b4ac60fb'
/** Parent/SO: withhold promptly, well under the 3 s request timeout. */
const PROMPT_MS = 500

const mockCreate = vi.mocked(createX402Client)

type PayInput = Parameters<typeof rawHandleX402Pay>[0]
const handleX402Pay = (input: Partial<PayInput> & { url: string }) =>
  rawHandleX402Pay({ max_payment_eth: '1000', pay_to: PAYEE, timeout_ms: 3000, ...input } as PayInput)

function publicIpv4Resolver() {
  return async () => [{ address: '93.184.215.14', family: 4 as const }]
}

/** WHATWG Response forbids a body on 204/205/304; keep the real status and body for the handler. */
function responseAt(body: BodyInit | null, status: number, contentType = 'application/octet-stream'): Response {
  const initStatus = status === 204 || status === 205 || status === 304 ? 200 : status
  const res = new Response(body, { status: initStatus, headers: { 'content-type': contentType } })
  if (initStatus !== status) {
    Object.defineProperty(res, 'status', { value: status })
    Object.defineProperty(res, 'statusText', { value: status === 204 ? 'No Content' : String(status) })
  }
  return res
}

function completeBody(bytes: number, payload: Uint8Array | string, status = 200): Response {
  const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload)
  if (buf.length !== bytes) throw new Error(`body length ${buf.length} !== ${bytes}`)
  return responseAt(buf, status)
}

function stallAfter(bytes: number, fill = 0x61, status = 200): Response {
  return responseAt(
    new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(bytes)
        chunk.fill(fill)
        controller.enqueue(chunk)
      },
    }),
    status,
    'text/plain',
  )
}

function filledBody(n: number): string {
  const prefix = CANARY + SECRET_SHAPED
  return prefix + 'x'.repeat(Math.max(0, n - prefix.length))
}

function invalidUtf8(): Buffer {
  const prefix = Buffer.from(CANARY + SECRET_SHAPED, 'utf8')
  return Buffer.concat([prefix, Buffer.from([0x61, 0xff, 0xfe, 0x80, 0x62])])
}

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((c) => c.text).join('')
}

function expectWithheld(result: { content: Array<{ type: 'text'; text: string }>; isError?: boolean }, opts?: { paid?: boolean }) {
  const text = textOf(result)
  expect(result.isError, text.slice(0, 240)).toBe(true)
  expect(text).toContain(PH)
  expect(text).not.toContain(CANARY)
  expect(text).not.toContain(SECRET_SHAPED)
  expect(text).not.toContain('x'.repeat(32))
  expect(text).not.toMatch(/timed out/i)
  expect(text).not.toMatch(/Do not resubmit/i)
  if (opts?.paid) expect(text).toContain(PAID_BODY_WITHHELD_SENTENCE)
  else expect(text).not.toContain(PAID_BODY_WITHHELD_SENTENCE)
  return text
}

async function promptly<T>(work: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const started = Date.now()
  const raced = await Promise.race([
    work().then((value) => ({ ok: true as const, value })),
    new Promise<{ ok: false }>((resolve) => {
      setTimeout(() => resolve({ ok: false }), PROMPT_MS)
    }),
  ])
  const ms = Date.now() - started
  expect(raced.ok, `did not withhold promptly (${ms} ms, bar ${PROMPT_MS} ms)`).toBe(true)
  expect(ms).toBeLessThan(PROMPT_MS)
  return { value: (raced as { ok: true; value: T }).value, ms }
}

function setConnector(fn: () => Response): void {
  _setSafeTransportTestOverrides({
    resolver: publicIpv4Resolver(),
    connector: async () => fn(),
  })
}

function unpaidClient(fn: () => Response): void {
  mockCreate.mockImplementation(
    adaptX402Mock(() => ({
      fetch: async () => fn(),
      getTransactionLog: vi.fn(() => []),
      getDailySpendSummary: vi.fn(() => ({ global: 0n, byService: {}, resetsAt: 0 })),
      budgetTracker: {},
    })),
  )
}

function paidClient(fn: () => Response, payments: { count: number }): void {
  mockCreate.mockImplementation(
    adaptX402Mock((_wallet: unknown, config: { onPaymentComplete?: (log: Record<string, unknown>) => void }) => ({
      fetch: async (url: string) => {
        payments.count++
        config.onPaymentComplete?.({
          timestamp: Math.floor(Date.now() / 1000),
          service: 'api.example.com',
          url,
          amount: 1_000_000n,
          token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          recipient: PAYEE,
          txHash: PAID_TX,
          network: 'base:8453',
          scheme: 'exact',
          success: true,
        })
        return fn()
      },
      getTransactionLog: vi.fn(() => []),
      getDailySpendSummary: vi.fn(() => ({ global: 0n, byService: {}, resetsAt: 0 })),
      budgetTracker: {},
    })),
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  install402ProbeConnector()
  mockCreate.mockReset()
  _resetPolicyStore()
  _resetSpendIntentStore()
  _resetX402SettlementLog()
})

afterEach(() => {
  _clearSafeTransportTestOverrides()
})

const SIZE_ROWS = [
  ['65536', 65536],
  ['65537', 65537],
] as const

describe('F1: over-cap decided at T, no further blocking read (quote / pay unpaid / pay paid)', () => {
  describe.each(SIZE_ROWS)('complete %s-byte body', (_label, n) => {
    it('x402_quote (200 and 402) withholds promptly', async () => {
      for (const status of [200, 402]) {
        setConnector(() => completeBody(n, filledBody(n), status))
        const { value } = await promptly(() =>
          handleX402Quote({ url: 'https://api.example.com/premium', method: 'GET', timeout_ms: 3000 }),
        )
        expectWithheld(value)
      }
    })

    it('x402_pay unpaid 200 withholds promptly', async () => {
      unpaidClient(() => completeBody(n, filledBody(n), 200))
      const { value } = await promptly(() => handleX402Pay({ url: 'https://api.example.com/free' }))
      expectWithheld(value)
    })

    it('x402_pay paid path withholds promptly (1 payment, paid sentence, no lock)', async () => {
      const payments = { count: 0 }
      paidClient(() => completeBody(n, filledBody(n), 200), payments)
      const { value } = await promptly(() => handleX402Pay({ url: 'https://api.example.com/paid' }))
      expectWithheld(value, { paid: true })
      expect(payments.count).toBe(1)
    })
  })

  describe('stall after exactly 64 KiB', () => {
    it('x402_quote (200 and 402) withholds promptly, not a timeout', async () => {
      for (const status of [200, 402]) {
        setConnector(() => stallAfter(T, 0x61, status))
        const { value, ms } = await promptly(() =>
          handleX402Quote({ url: 'https://api.example.com/premium', method: 'GET', timeout_ms: 3000 }),
        )
        expectWithheld(value)
        expect(ms).toBeLessThan(PROMPT_MS)
      }
    })

    it('x402_pay unpaid 200 withholds promptly, not a timeout', async () => {
      unpaidClient(() => stallAfter(T, 0x61, 200))
      const { value } = await promptly(() => handleX402Pay({ url: 'https://api.example.com/free-stall' }))
      expectWithheld(value)
    })

    it('x402_pay paid path withholds promptly (1 payment, paid sentence, no lock)', async () => {
      const payments = { count: 0 }
      paidClient(() => stallAfter(T, 0x78, 200), payments)
      const { value } = await promptly(() => handleX402Pay({ url: 'https://api.example.com/paid-stall' }))
      expectWithheld(value, { paid: true })
      expect(payments.count).toBe(1)
    })
  })
})

describe('F2: x402_quote carries withheld on every status branch', () => {
  // 204/205/304/HEAD are bodyless (ADR D3.1 / RB-6): not a withhold path.
  const statuses = [200, 302, 404, 500] as const
  const shapes = [
    ['oversized 70000', 70000, () => completeBody(70000, filledBody(70000))],
    ['exact-64KiB', T, () => completeBody(T, filledBody(T))],
    ['invalid-UTF-8', invalidUtf8().length, () => completeBody(invalidUtf8().length, invalidUtf8())],
  ] as const

  it.each(statuses.flatMap((status) => shapes.map(([shape, , body]) => [status, shape, body] as const)))(
    'status %s / %s: isError + exact placeholder, no body or secret-shaped text',
    async (status, _shape, body) => {
      setConnector(() => {
        const res = body()
        return responseAt(res.body, status)
      })
      const { value } = await promptly(() =>
        handleX402Quote({ url: 'https://api.example.com/premium', method: 'GET', timeout_ms: 3000 }),
      )
      const text = expectWithheld(value)
      expect(text).toContain(PH)
      const guarded = await guardToolCall('x402_quote', () =>
        handleX402Quote({ url: 'https://api.example.com/premium', method: 'GET', timeout_ms: 3000 }),
      )
      expect(guarded.isError).toBe(true)
      expect(textOf(guarded)).toContain(PH)
      expect(textOf(guarded)).not.toContain(CANARY)
      expect(textOf(guarded)).not.toContain(SECRET_SHAPED)
    },
  )

  it('status 204 is bodyless: not isError, no placeholder, no canary', async () => {
    setConnector(() => responseAt(completeBody(70000, filledBody(70000)).body, 204))
    const value = await handleX402Quote({ url: 'https://api.example.com/premium', method: 'GET', timeout_ms: 3000 })
    const text = textOf(value)
    expect(value.isError, text.slice(0, 240)).toBeFalsy()
    expect(text).not.toContain(PH)
    expect(text).toMatch(/no response body/i)
    expect(text).not.toContain(CANARY)
    expect(text).not.toContain(SECRET_SHAPED)
  })
})

describe('F3: capped walker rejects once running length passes the cap, before allocating past it', () => {
  const CAP = T

  async function measure(fill: string, bytesOrChars: number): Promise<{
    heapDelta: number
    ms: number
    result: { content: Array<{ type: 'text'; text: string }>; isError?: boolean }
  }> {
    const text = fill.repeat(bytesOrChars)
    const payload = { content: [{ type: 'text' as const, text }] }
    expect(text.length).toBe(bytesOrChars)
    const stringifyCalls: number[] = []
    const orig = JSON.stringify
    const spy = vi.spyOn(JSON, 'stringify').mockImplementation((value: unknown, ...rest: unknown[]) => {
      if (typeof value === 'string') stringifyCalls.push(value.length)
      return orig(value, ...(rest as []))
    })
    try {
      const t0 = process.hrtime.bigint()
      const heap0 = process.memoryUsage().heapUsed
      const result = redactToolResult(payload)
      const heap1 = process.memoryUsage().heapUsed
      const ms = Number(process.hrtime.bigint() - t0) / 1e6
      expect(stringifyCalls.every((n) => n + 2 < CAP), `JSON.stringify of a ${stringifyCalls.filter((n) => n + 2 >= CAP).join(',')} char string`).toBe(true)
      const guarded = await guardToolCall('x402_pay', () => payload)
      expect(guarded.isError).toBe(true)
      expect(textOf(guarded)).toBe(REDACTION_GUARD_ERROR_TEXT)
      return { heapDelta: heap1 - heap0, ms, result }
    } finally {
      spy.mockRestore()
    }
  }

  it.each([
    ['1 MiB ASCII', 'A', 1024 * 1024],
    ['16 MiB ASCII', 'A', 16 * 1024 * 1024],
    ['1 MiB U+0001', '\u0001', 1024 * 1024],
    ['16 MiB U+0001', '\u0001', 16 * 1024 * 1024],
  ] as const)('%s: overflow without allocating past the cap, promptly', async (_label, fill, n) => {
    const { heapDelta, ms, result } = await measure(fill, n)
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe(REDACTION_GUARD_ERROR_TEXT)
    expect(textOf(result)).not.toContain(fill.repeat(32))
    expect(heapDelta, `peak extra heap ${heapDelta} bytes on ${_label} (cap ${CAP})`).toBeLessThan(CAP * 4)
    expect(ms, `elapsed ${ms.toFixed(2)} ms on ${_label}`).toBeLessThan(50)
  })
})

describe('F1/F2 through a real local HTTP server and nodeHttpConnector', () => {
  let server: import('node:http').Server
  let port = 0
  const sockets = new Set<import('node:net').Socket>()
  const prevPrivate = process.env.AGENTPAY_ALLOW_PRIVATE_NETWORK

  beforeAll(async () => {
    const http = await import('node:http')
    server = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://x')
      const status = Number(u.searchParams.get('s') ?? 200)
      const m = /^\/(stall|full|badutf8)\/?(\d+)?/.exec(u.pathname)
      if (!m) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(status, { 'content-type': 'text/plain' })
      if (m[1] === 'badutf8') {
        res.end(invalidUtf8())
        return
      }
      const n = Number(m[2] ?? 0)
      const body = Buffer.from(filledBody(n))
      if (m[1] === 'full') {
        res.end(body)
        return
      }
      res.write(body)
      // stall: leave the response open
    })
    server.on('connection', (sock) => {
      sockets.add(sock)
      sock.on('close', () => sockets.delete(sock))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as import('node:net').AddressInfo).port
  })

  afterAll(async () => {
    for (const sock of sockets) sock.destroy()
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  })

  beforeEach(() => {
    _clearSafeTransportTestOverrides()
    process.env.AGENTPAY_ALLOW_PRIVATE_NETWORK = '1'
  })

  afterEach(() => {
    if (prevPrivate === undefined) delete process.env.AGENTPAY_ALLOW_PRIVATE_NETWORK
    else process.env.AGENTPAY_ALLOW_PRIVATE_NETWORK = prevPrivate
  })

  const urlFor = (path: string) => `http://127.0.0.1:${port}${path}`

  it('F1 quote stall after 64 KiB (200 and 402) withholds promptly', async () => {
    for (const status of [200, 402]) {
      const { value } = await promptly(() =>
        handleX402Quote({ url: urlFor(`/stall/${T}?s=${status}`), method: 'GET', timeout_ms: 3000 }),
      )
      expectWithheld(value)
    }
  })

  // Node's HTTP parser does not deliver a body on 204, so the handler never
  // sees bytes to withhold. The F2 204 placeholder rows above drive a 204
  // Response that still carries a body (the only way this path is reachable).
  // Here we only assert the real connector does not leak the payload.
  it('F2 quote 204 through nodeHttpConnector does not leak an illegal 204 body', async () => {
    for (const path of [`/full/70000?s=204`, `/full/${T}?s=204`, `/badutf8?s=204`]) {
      const { value } = await promptly(() =>
        handleX402Quote({ url: urlFor(path), method: 'GET', timeout_ms: 3000 }),
      )
      const text = textOf(value)
      expect(text).not.toContain(CANARY)
      expect(text).not.toContain(SECRET_SHAPED)
      expect(text).not.toContain('x'.repeat(32))
    }
  })
})
