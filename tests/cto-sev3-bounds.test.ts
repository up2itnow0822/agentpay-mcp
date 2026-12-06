/**
 * Official Sev3 response-bounds rows (N5 harness, production nodeHttpConnector,
 * raw net.Server). Temporary zz-sev3-redfirst*.tmp.test.ts files are not this.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { createX402Client } from 'agentwallet-sdk'
import { handleX402Pay as rawHandleX402Pay, handleX402Quote } from '../src/tools/x402.js'
import { _resetPolicyStore } from '../src/tools/budget.js'
import { createSafeTransport, readBodyOutcome, readLimitedText } from '../src/utils/safe-fetch.js'
import {
  BODY_OUTCOME,
  BodyReadError,
  type BodyOutcome,
  PAID_UNRENDERABLE_SENTENCE,
} from '../src/utils/response-bounds.js'
import { PAID_BODY_WITHHELD_SENTENCE } from '../src/utils/format.js'
import { SCRUB_BUDGET_PLACEHOLDER as PH } from '../src/utils/scrub-bounds.js'
import { _resetSpendIntentStore } from '../src/utils/spend-intent.js'
import { _resetX402SettlementLog } from '../src/utils/x402-receipt-log.js'
import { installDefaultTransportOverrides } from './setup/test-env.js'
import {
  CANARY_70KIB,
  PAYEE_A,
  PAYEE_B,
  assertProductionConnector,
  listenRaw,
  paymentLog,
  productionTransport,
  useProductionConnector,
  type RawScript,
} from './helpers/real-socket.js'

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

const mockCreate = vi.mocked(createX402Client)
const PAYEE = PAYEE_A
type PayInput = Parameters<typeof rawHandleX402Pay>[0]
const handleX402Pay = (input: Partial<PayInput> & { url: string }) =>
  rawHandleX402Pay({ max_payment_eth: '1000', pay_to: PAYEE, timeout_ms: 3000, ...input } as PayInput)

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((c) => c.text).join('')
}

function isLock(text: string): boolean {
  return /locked until the payment is reconciled|new x402 payments to .+ are locked|new x402 payments to this host/i.test(text)
}

function attached(res: Response): BodyOutcome | undefined {
  return (res as unknown as Record<symbol, BodyOutcome>)[BODY_OUTCOME]
}

function installPaidDriver() {
  mockCreate.mockImplementation(
    (_wallet: unknown, config: { onPaymentComplete?: (log: Record<string, unknown>) => void }) => ({
      settle402AndRetry: async (_probe: Response, url: string, init?: RequestInit, transport?: typeof fetch) => {
        config.onPaymentComplete?.(paymentLog())
        const hop = transport ?? ((u: string, i?: RequestInit) => createSafeTransport({ allowPrivateNetwork: true })(u, i))
        return hop(url, init)
      },
      fetch: async (url: string, init?: RequestInit) => {
        const transport = createSafeTransport({ allowPrivateNetwork: true })
        const probe = await transport(url, init)
        if (probe.status !== 402) return probe
        config.onPaymentComplete?.(paymentLog())
        return transport(url, init)
      },
      getTransactionLog: vi.fn(() => []),
      getDailySpendSummary: vi.fn(() => ({ global: 0n, byService: {}, resetsAt: 0 })),
      budgetTracker: {},
    }),
  )
}

async function listenPaid(script: () => RawScript | Promise<RawScript>) {
  let hops = 0
  return listenRaw(async () => {
    hops++
    if (hops === 1) {
      return {
        status: 402,
        statusText: 'Payment Required',
        headers: { 'Content-Type': 'application/json', 'Content-Length': 2 },
        body: '{}',
      }
    }
    return script()
  })
}

function emptyGzipMember(): Buffer {
  return gzipSync(Buffer.alloc(0))
}

function restoreEnvAndSwap() {
  installDefaultTransportOverrides()
  delete process.env.AGENTPAY_ALLOW_PRIVATE_NETWORK
}

describe('Official Sev3 transport rows (N5)', () => {
  beforeEach(() => {
    useProductionConnector()
    assertProductionConnector()
    process.env.AGENTPAY_ALLOW_PRIVATE_NETWORK = '1'
  })
  afterEach(() => {
    restoreEnvAndSwap()
  })

  it('N1/RB-6: HEAD and 304 with Content-Length 5000000 are bodyless', async () => {
    const server = await listenRaw(({ url }) => {
      const status = url.includes('head') ? 200 : 304
      return {
        status,
        statusText: status === 304 ? 'Not Modified' : 'OK',
        headers: { 'Content-Length': 5_000_000, 'Content-Type': 'text/plain' },
      }
    })
    try {
      const transport = productionTransport()
      const head = await transport(server.url('/head'), { method: 'HEAD' })
      const n304 = await transport(server.url('/304'), { method: 'GET' })
      expect(head.status).toBe(200)
      expect(n304.status).toBe(304)
      expect((await readBodyOutcome(head)).kind).toBe('bodyless')
      expect((await readBodyOutcome(n304)).kind).toBe('bodyless')
    } finally {
      await server.close()
    }
  })

  it('N6/C-1/ST-1 unpaid: close-delimited identity stall is stall, not a clean 200', async () => {
    const server = await listenRaw(() => ({
      status: 200,
      headers: { 'Content-Type': 'text/plain' },
      body: [{ write: 'x'.repeat(20_000) }, { stallMs: 4000 }],
    }))
    try {
      const res = await productionTransport()(server.url('/id-partial-stall'), {
        method: 'GET',
        signal: AbortSignal.timeout(3000),
      })
      const outcome = await readBodyOutcome(res)
      expect(outcome.kind).toBe('stall')
    } finally {
      await server.close()
    }
  })

  it('N3/RB-8: close-delimited empty-gzip-member flood is transport_error/wire_cap', async () => {
    const member = emptyGzipMember()
    const flood = Buffer.concat(Array.from({ length: Math.ceil((3 * 1024 * 1024) / member.length) }, () => member))
    const server = await listenRaw(() => ({
      status: 200,
      headers: { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' },
      body: flood,
    }))
    try {
      const res = await productionTransport()(server.url('/n3-close'), {
        method: 'GET',
        signal: AbortSignal.timeout(8000),
      })
      const outcome = await readBodyOutcome(res)
      expect(outcome.kind).toBe('transport_error')
      if (outcome.kind === 'transport_error') expect(outcome.reason).toBe('wire_cap')
    } finally {
      await server.close()
    }
  }, 15_000)

  it('N8/C-13: 101 to a non-upgrade request settles as transport_error/parse', async () => {
    const server = await listenRaw(() => ({
      status: 101,
      statusText: 'Switching Protocols',
      headers: { Upgrade: 'websocket', Connection: 'Upgrade' },
    }))
    try {
      const res = await productionTransport()(server.url('/101'), {
        method: 'GET',
        signal: AbortSignal.timeout(1500),
      })
      const outcome = attached(res) ?? (await readBodyOutcome(res))
      expect(res.status).toBe(502)
      expect(outcome.kind).toBe('transport_error')
      if (outcome.kind === 'transport_error') expect(outcome.reason).toBe('parse')
    } finally {
      await server.close()
    }
  })

  it('C-13: 100 close, 103 close, 103 then 200, 103 stall', async () => {
    const close100 = await listenRaw(() => ({
      head: Buffer.from('HTTP/1.1 100 Continue\r\n\r\n'),
      body: [{ close: true }],
    }))
    try {
      const res = await productionTransport()(close100.url('/100-close'), { method: 'GET', signal: AbortSignal.timeout(1500) })
      const outcome = attached(res) ?? (await readBodyOutcome(res))
      expect(outcome.kind).toBe('transport_error')
      if (outcome.kind === 'transport_error') expect(['reset', 'parse']).toContain(outcome.reason)
    } finally {
      await close100.close()
    }

    const close103 = await listenRaw(() => ({
      head: Buffer.from('HTTP/1.1 103 Early Hints\r\n\r\n'),
      body: [{ close: true }],
    }))
    try {
      const res = await productionTransport()(close103.url('/103-close'), { method: 'GET', signal: AbortSignal.timeout(1500) })
      const outcome = attached(res) ?? (await readBodyOutcome(res))
      expect(outcome.kind).toBe('transport_error')
      if (outcome.kind === 'transport_error') expect(['reset', 'parse']).toContain(outcome.reason)
    } finally {
      await close103.close()
    }

    const then200 = await listenRaw(() => ({
      head: Buffer.from('HTTP/1.1 103 Early Hints\r\n\r\n'),
      body: 'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 5\r\n\r\nhello',
    }))
    try {
      const res = await productionTransport()(then200.url('/103-200'), { method: 'GET' })
      expect(res.status).toBe(200)
      const outcome = await readBodyOutcome(res)
      expect(outcome.kind).toBe('ok')
      if (outcome.kind === 'ok') expect(outcome.text).toBe('hello')
    } finally {
      await then200.close()
    }

    const stall103 = await listenRaw(() => ({
      head: Buffer.from('HTTP/1.1 103 Early Hints\r\n\r\n'),
      body: [{ stallMs: 4000 }],
    }))
    try {
      const res = await productionTransport()(stall103.url('/103-stall'), {
        method: 'GET',
        signal: AbortSignal.timeout(1500),
      })
      const outcome = attached(res) ?? (await readBodyOutcome(res))
      expect(outcome.kind === 'stall' || outcome.kind === 'transport_error').toBe(true)
    } finally {
      await stall103.close()
    }
  }, 15_000)

  it('C-7/RB-7: 204 + 70 KiB canary resolves bodyless and never flips to a throw', async () => {
    const server = await listenRaw(() => ({
      status: 204,
      statusText: 'No Content',
      headers: { 'Content-Type': 'text/plain' },
      trailing: CANARY_70KIB,
    }))
    try {
      const res = await productionTransport()(server.url('/204-canary'), { method: 'GET' })
      expect(res.status).toBe(204)
      const outcome = await readBodyOutcome(res)
      expect(outcome.kind).toBe('bodyless')
      const text = await res.text()
      expect(text).not.toContain('CANARY-')
    } finally {
      await server.close()
    }
  })

  it('RB-2 unpaid: truncated gzip/deflate/br is decode_failure (no zlib leak through readLimitedText)', async () => {
    const bodies: Array<[string, Buffer]> = [
      ['gzip', Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00])],
      ['deflate', Buffer.from([0x78, 0x9c, 0x01])],
      ['br', Buffer.from([0xce, 0x00])],
    ]
    for (const [enc, body] of bodies) {
      const server = await listenRaw(() => ({
        status: 200,
        headers: { 'Content-Type': 'text/plain', 'Content-Encoding': enc, 'Content-Length': body.length },
        body,
      }))
      try {
        const res = await productionTransport()(server.url('/trunc'), { method: 'GET' })
        const outcome = await readBodyOutcome(res)
        expect(outcome.kind, enc).toBe('decode_failure')
        if (outcome.kind === 'decode_failure') expect(outcome.encoding).toBe(enc === 'gzip' ? 'gzip' : enc === 'deflate' ? 'deflate' : 'br')
        await expect(readLimitedText(res.clone ? res : res)).rejects.toBeInstanceOf(BodyReadError)
      } finally {
        await server.close()
      }
    }
  })

  it('R-6/ST-3 unpaid: gzip valid prefix then FIN is decode_failure', async () => {
    const prefix = gzipSync(Buffer.from('hello world, this is a short payload')).subarray(0, 16)
    const server = await listenRaw(() => ({
      status: 200,
      headers: { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip', 'Content-Length': prefix.length },
      body: prefix,
    }))
    try {
      const res = await productionTransport()(server.url('/gz-prefix'), { method: 'GET' })
      const outcome = await readBodyOutcome(res)
      expect(outcome.kind).toBe('decode_failure')
    } finally {
      await server.close()
    }
  })

  it('E7-2: 103 then 101 settles as transport_error/parse (never hangs)', async () => {
    const server = await listenRaw(() => ({
      head: Buffer.from('HTTP/1.1 103 Early Hints\r\n\r\n'),
      body: 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    }))
    try {
      const res = await productionTransport()(server.url('/103-101'), {
        method: 'GET',
        signal: AbortSignal.timeout(1500),
      })
      const outcome = attached(res) ?? (await readBodyOutcome(res))
      expect(res.status).toBe(502)
      expect(outcome.kind).toBe('transport_error')
      if (outcome.kind === 'transport_error') expect(outcome.reason).toBe('parse')
    } finally {
      await server.close()
    }
  })

  it('C-14: clone().json() of a >T JSON array errors (stream capped, never a clean end)', async () => {
    const payload = Buffer.from('[' + '"x",'.repeat(20_000) + '0]')
    expect(payload.length).toBeGreaterThan(64 * 1024)
    const server = await listenRaw(() => ({
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length },
      body: payload,
    }))
    try {
      const res = await productionTransport()(server.url('/c14'), { method: 'GET' })
      await expect(res.clone().json()).rejects.toBeTruthy()
    } finally {
      await server.close()
    }
  })

  it('valid non-BMP UTF-8 (emoji) is ok, not lone_surrogate', async () => {
    const body = Buffer.from('hello 😀 world', 'utf8')
    const server = await listenRaw(() => ({
      status: 200,
      headers: { 'Content-Type': 'text/plain', 'Content-Length': body.length },
      body,
    }))
    try {
      const res = await productionTransport()(server.url('/emoji'), { method: 'GET' })
      const outcome = await readBodyOutcome(res)
      expect(outcome.kind).toBe('ok')
      if (outcome.kind === 'ok') expect(outcome.text).toBe('hello 😀 world')
    } finally {
      await server.close()
    }
  })

  it('gzip that stalls before the first body byte is stall (peekFirst respects abort)', async () => {
    const server = await listenRaw(() => ({
      status: 200,
      headers: { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' },
      body: [{ stallMs: 4000 }],
    }))
    try {
      const res = await productionTransport()(server.url('/gz-no-first-byte'), {
        method: 'GET',
        signal: AbortSignal.timeout(1500),
      })
      const outcome = await readBodyOutcome(res)
      expect(outcome.kind).toBe('stall')
    } finally {
      await server.close()
    }
  })
})

describe('Official Sev3 paid handler rows', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useProductionConnector()
    assertProductionConnector()
    process.env.AGENTPAY_ALLOW_PRIVATE_NETWORK = '1'
    installPaidDriver()
    _resetPolicyStore()
    _resetSpendIntentStore()
    _resetX402SettlementLog()
  })
  afterEach(() => {
    restoreEnvAndSwap()
  })

  it('RB-1/R3-1 paid truncated gzip locks (W3), no 64 KiB sentence', async () => {
    const body = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00])
    const server = await listenPaid(() => ({
      status: 200,
      headers: { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip', 'Content-Length': body.length },
      body,
    }))
    try {
      const pay = await handleX402Pay({ url: server.url('/trunc-gz') })
      const text = textOf(pay)
      expect(isLock(text), text.slice(0, 400)).toBe(true)
      expect(text).not.toMatch(/64 KiB or larger/)
      expect(text).not.toContain(PAID_BODY_WITHHELD_SENTENCE)
      const follow = await handleX402Pay({ url: server.url('/other'), pay_to: PAYEE_B })
      expect(isLock(textOf(follow))).toBe(true)
    } finally {
      await server.close()
    }
  })

  it('ST-1 paid close-delimited stall locks, not a settled partial 200', async () => {
    const server = await listenPaid(() => ({
      status: 200,
      headers: { 'Content-Type': 'text/plain' },
      body: [{ write: 'x'.repeat(20_000) }, { stallMs: 5000 }],
    }))
    try {
      const pay = await handleX402Pay({ url: server.url('/id-partial-stall'), timeout_ms: 3000 })
      const text = textOf(pay)
      expect(isLock(text), text.slice(0, 400)).toBe(true)
      expect(text).not.toContain('x'.repeat(32))
    } finally {
      await server.close()
    }
  })

  it('N2/RB-3 paid invalid UTF-8 settles with the neutral sentence, never 64 KiB', async () => {
    const body = Buffer.from([0xff, 0xfe, 0xfd, 0xfc, 0x80])
    const server = await listenPaid(() => ({
      status: 200,
      headers: { 'Content-Type': 'text/plain', 'Content-Length': body.length },
      body,
    }))
    try {
      const pay = await handleX402Pay({ url: server.url('/bad-utf8') })
      const text = textOf(pay)
      expect(isLock(text)).toBe(false)
      expect(text).not.toMatch(/64 KiB or larger/)
      expect(text).toContain(PAID_UNRENDERABLE_SENTENCE)
    } finally {
      await server.close()
    }
  })

  it('ST-9: paid 204 settles bodyless; paid 304 locks', async () => {
    const s204 = await listenPaid(() => ({
      status: 204,
      statusText: 'No Content',
      headers: { 'Content-Type': 'text/plain' },
      trailing: CANARY_70KIB,
    }))
    try {
      const pay = await handleX402Pay({ url: s204.url('/204') })
      const text = textOf(pay)
      expect(isLock(text)).toBe(false)
      expect(text).not.toContain('CANARY-')
      expect(pay.isError).not.toBe(true)
    } finally {
      await s204.close()
    }

    const s304 = await listenPaid(() => ({
      status: 304,
      statusText: 'Not Modified',
      headers: { 'Content-Length': 0 },
    }))
    try {
      const pay = await handleX402Pay({ url: s304.url('/304') })
      expect(isLock(textOf(pay)), textOf(pay).slice(0, 400)).toBe(true)
    } finally {
      await s304.close()
    }
  })
})

void handleX402Quote
void PAYEE_B
