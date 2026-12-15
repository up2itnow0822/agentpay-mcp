/**
 * Round-3 red-first rows for Codex r2 items 1-4 / SO J2.
 * Expects ADR-correct behavior (red at 982d199, green after the fix).
 * N5 harness: production nodeHttpConnector, raw net.Server, C-9 canary.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { gzipSync } from 'node:zlib'
import { createX402Client } from 'agentwallet-sdk'
import { handleX402Pay as rawHandleX402Pay } from '../src/tools/x402.js'
import { handleX402SessionStart as rawHandleX402SessionStart } from '../src/tools/session.js'
import { _clearAllSessions } from '../src/session/manager.js'
import { _resetPolicyStore } from '../src/tools/budget.js'
import { createSafeTransport, readBodyOutcome } from '../src/utils/safe-fetch.js'
import {
  BODY_OUTCOME,
  type BodyOutcome,
  PAID_UNRENDERABLE_SENTENCE,
} from '../src/utils/response-bounds.js'
import { appendUntrustedOutcome } from '../src/utils/format.js'
import { listX402Settlements, _resetX402SettlementLog } from '../src/utils/x402-receipt-log.js'
import { _resetSpendIntentStore } from '../src/utils/spend-intent.js'
import * as scrubBounds from '../src/utils/scrub-bounds.js'
import { installDefaultTransportOverrides } from './setup/test-env.js'
import {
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
const payments = { count: 0 }

type PayInput = Parameters<typeof rawHandleX402Pay>[0]
const handleX402Pay = (input: Partial<PayInput> & { url: string }) =>
  rawHandleX402Pay({ max_payment_eth: '1000', pay_to: PAYEE, timeout_ms: 3000, ...input } as PayInput)

type StartInput = Parameters<typeof rawHandleX402SessionStart>[0]
const handleX402SessionStart = (input: Partial<StartInput> & { endpoint: string }) =>
  rawHandleX402SessionStart({
    max_payment_eth: '1000',
    pay_to: PAYEE,
    timeout_ms: 3000,
    ...input,
  } as StartInput)

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((c) => c.text).join('')
}

function isLock(text: string): boolean {
  return /locked until the payment is reconciled|new x402 payments to .+ are locked|new x402 payments to this host/i.test(
    text,
  )
}

function attached(res: Response): BodyOutcome | undefined {
  return (res as unknown as Record<symbol, BodyOutcome>)[BODY_OUTCOME]
}

function installPaidDriver() {
  payments.count = 0
  mockCreate.mockImplementation(
    (_wallet: unknown, config: { onPaymentComplete?: (log: Record<string, unknown>) => void }) => ({
      settle402AndRetry: async (_probe: Response, url: string, init?: RequestInit, transport?: typeof fetch) => {
        payments.count++
        config.onPaymentComplete?.(paymentLog())
        const hop =
          transport ?? ((u: string, i?: RequestInit) => createSafeTransport({ allowPrivateNetwork: true })(u, i))
        return hop(url, init)
      },
      fetch: async (url: string, init?: RequestInit) => {
        const transport = createSafeTransport({ allowPrivateNetwork: true })
        const probe = await transport(url, init)
        if (probe.status !== 402) return probe
        payments.count++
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
    // Every probe hop (odd) is a 402 so a second entry-point call is a real paid retry.
    if (hops % 2 === 1) {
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

function e71TruncatedFramed200(): RawScript {
  return {
    head: Buffer.from('HTTP/1.1 103 Early Hints\r\n\r\n'),
    body: 'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 20\r\n\r\nshort',
  }
}

function e72Then101(): RawScript {
  return {
    head: Buffer.from('HTTP/1.1 103 Early Hints\r\n\r\n'),
    body: 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
  }
}

function challenge63KiB(): Buffer {
  const padLen = 63 * 1024
  const pad = 'A'.repeat(padLen)
  const json = JSON.stringify({
    x402Version: 1,
    accepts: [
      {
        scheme: 'exact',
        network: 'base',
        maxAmountRequired: '1000',
        payTo: PAYEE,
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        extra: { pad },
      },
    ],
  })
  const buf = Buffer.from(json)
  // May be slightly over 63 KiB because of JSON wrapping; keep under T.
  expect(buf.length).toBeGreaterThanOrEqual(63 * 1024)
  expect(buf.length).toBeLessThan(64 * 1024)
  return buf
}

function restoreEnvAndSwap() {
  installDefaultTransportOverrides()
  delete process.env.AGENTPAY_ALLOW_PRIVATE_NETWORK
  const setNow = (scrubBounds as { _setScrubNowForTests?: (fn?: () => bigint) => void })._setScrubNowForTests
  setNow?.(undefined)
}

describe('J2 red-first: E7-1 / E7-2 / R-1 402 / C-3 reset (N5)', () => {
  beforeEach(() => {
    useProductionConnector()
    assertProductionConnector()
    process.env.AGENTPAY_ALLOW_PRIVATE_NETWORK = '1'
  })
  afterEach(() => {
    restoreEnvAndSwap()
  })

  it('E7-1 unpaid: 103 then a truncated framed 200 is a typed error, never ok', async () => {
    const server = await listenRaw(() => e71TruncatedFramed200())
    try {
      const res = await productionTransport()(server.url('/e71'), {
        method: 'GET',
        signal: AbortSignal.timeout(2000),
      })
      const outcome = attached(res) ?? (await readBodyOutcome(res))
      expect(outcome.kind, JSON.stringify(outcome)).not.toBe('ok')
      expect(['stall', 'transport_error', 'decode_failure']).toContain(outcome.kind)
    } finally {
      await server.close()
    }
  })

  it('C-3/ST-4: a compressed first-byte socket reset is transport_error, not decode_failure', async () => {
    const server = await listenRaw(() => ({
      status: 200,
      headers: { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' },
      body: [{ reset: true }],
    }))
    try {
      const res = await productionTransport()(server.url('/gz-reset'), {
        method: 'GET',
        signal: AbortSignal.timeout(2000),
      })
      const outcome = attached(res) ?? (await readBodyOutcome(res))
      expect(outcome.kind, JSON.stringify(outcome)).toBe('transport_error')
      if (outcome.kind === 'transport_error') expect(outcome.reason).toBe('reset')
    } finally {
      await server.close()
    }
  })

  it('R-1/C-14: an unframed close-delimited 402 is never ok, while a 63 KiB framed challenge still parses', async () => {
    let unframedKind: string | undefined
    let unframedJsonOk = false
    const unframed = await listenRaw(() => ({
      status: 402,
      statusText: 'Payment Required',
      headers: { 'Content-Type': 'application/json' },
      body: '{"x402Version":1,"accepts":[]}',
    }))
    try {
      const res = await productionTransport()(unframed.url('/unframed-402'), { method: 'GET' })
      const outcome = await readBodyOutcome(res)
      unframedKind = outcome.kind
      try {
        await res.clone().json()
        unframedJsonOk = true
      } catch {
        unframedJsonOk = false
      }
    } finally {
      await unframed.close()
    }

    const challenge = challenge63KiB()
    const framed = await listenRaw(() => ({
      status: 402,
      statusText: 'Payment Required',
      headers: { 'Content-Type': 'application/json', 'Content-Length': challenge.length },
      body: challenge,
    }))
    try {
      const res = await productionTransport()(framed.url('/c14-63k'), { method: 'GET' })
      expect(res.status).toBe(402)
      const parsed = await res.clone().json()
      expect(parsed).toMatchObject({ x402Version: 1 })
      const outcome = await readBodyOutcome(res)
      expect(outcome.kind, '63 KiB framed challenge must still parse').toBe('ok')
    } finally {
      await framed.close()
    }

    expect(unframedKind, 'unframed close-delimited 402 must never be ok').not.toBe('ok')
    expect(unframedJsonOk, 'unframed 402 must not json() as a clean challenge').toBe(false)
  })
})

describe('J2 red-first: paid E7-1 / E7-2 / C-14 pay (N5 entry points)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useProductionConnector()
    assertProductionConnector()
    process.env.AGENTPAY_ALLOW_PRIVATE_NETWORK = '1'
    installPaidDriver()
    _resetPolicyStore()
    _resetSpendIntentStore()
    _resetX402SettlementLog()
    _clearAllSessions()
  })
  afterEach(() => {
    restoreEnvAndSwap()
  })

  it('E7-1 paid: 103 then a truncated framed 200 locks host and payee', async () => {
    const server = await listenPaid(() => e71TruncatedFramed200())
    try {
      const pay = await handleX402Pay({ url: server.url('/e71-paid') })
      expect(isLock(textOf(pay)), textOf(pay).slice(0, 400)).toBe(true)
      const follow = await handleX402Pay({ url: server.url('/other'), pay_to: PAYEE_B })
      expect(isLock(textOf(follow))).toBe(true)
    } finally {
      await server.close()
    }
  })

  it('E7-2 paid: 103 then 101 locks host and payee', async () => {
    const server = await listenPaid(() => e72Then101())
    try {
      const pay = await handleX402Pay({ url: server.url('/e72-paid') })
      expect(isLock(textOf(pay)), textOf(pay).slice(0, 400)).toBe(true)
    } finally {
      await server.close()
    }
  })

  it('C-14: a 63 KiB framed valid challenge still pays', async () => {
    const challenge = challenge63KiB()
    let hops = 0
    const server = await listenRaw(async () => {
      hops++
      if (hops === 1) {
        return {
          status: 402,
          statusText: 'Payment Required',
          headers: { 'Content-Type': 'application/json', 'Content-Length': challenge.length },
          body: challenge,
        }
      }
      const body = Buffer.from('ok-paid')
      return {
        status: 200,
        headers: { 'Content-Type': 'text/plain', 'Content-Length': body.length },
        body,
      }
    })
    try {
      const pay = await handleX402Pay({ url: server.url('/c14-pay') })
      const text = textOf(pay)
      expect(isLock(text)).toBe(false)
      expect(text).toMatch(/Payment Made|ok-paid/)
      expect(payments.count).toBeGreaterThanOrEqual(1)
    } finally {
      await server.close()
    }
  })
})

describe('J2 red-first: durable reason, session replay, formatting refusal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useProductionConnector()
    assertProductionConnector()
    process.env.AGENTPAY_ALLOW_PRIVATE_NETWORK = '1'
    installPaidDriver()
    _resetPolicyStore()
    _resetSpendIntentStore()
    _resetX402SettlementLog()
    _clearAllSessions()
  })
  afterEach(() => {
    restoreEnvAndSwap()
  })

  it('a formatting refusal keeps its own reason (not invalid_utf8)', () => {
    const setNow = (scrubBounds as { _setScrubNowForTests?: (fn?: () => bigint) => void })._setScrubNowForTests
    expect(typeof setNow).toBe('function')
    setNow!(() => (scrubBounds.lastScrubCheckKind === 'mid-pass' || scrubBounds.lastScrubCheckKind === 'boundary' ? 1_000_000_000n : 0n))
    const body = 'token=' + 'A'.repeat(2048)
    const built = appendUntrustedOutcome('trusted\n', { kind: 'ok', text: body, bytes: Buffer.byteLength(body), completeness: 'proven' }, 8000, { paid: true })
    setNow!(undefined)
    expect(built.withheld || built.isError).toBe(true)
    const rec = built as { reason?: string }
    expect(rec.reason, JSON.stringify(rec)).toBe('scrub_deadline')
    expect(rec.reason).not.toBe('invalid_utf8')
  })

  it('session_start replay after a settled withhold returns the stored reason and does not pay twice', async () => {
    const bad = Buffer.from([0xff, 0xfe, 0xfd, 0xfc, 0x80])
    const server = await listenPaid(() => ({
      status: 200,
      headers: { 'Content-Type': 'text/plain', 'Content-Length': bad.length },
      body: bad,
    }))
    try {
      const first = await handleX402SessionStart({ endpoint: server.url('/sess') })
      const firstText = textOf(first)
      expect(isLock(firstText)).toBe(false)
      expect(firstText).toContain(PAID_UNRENDERABLE_SENTENCE)
      expect(payments.count).toBe(1)

      _clearAllSessions()
      const second = await handleX402SessionStart({ endpoint: server.url('/sess') })
      const secondText = textOf(second)
      // Payment-safety first (must not depend on receipt field presence).
      expect(payments.count, 'second payment must not fire; second text=' + secondText.slice(0, 240)).toBe(1)
      expect(secondText).toContain(PAID_UNRENDERABLE_SENTENCE)
      expect(isLock(secondText)).toBe(false)
      const receipts = listX402Settlements()
      const stored = receipts[receipts.length - 1] as { kind?: string; reason?: string } | undefined
      expect(stored?.kind, JSON.stringify(stored)).toBe('unrenderable')
      expect(stored?.reason).toBe('invalid_utf8')
    } finally {
      await server.close()
    }
  })
})
