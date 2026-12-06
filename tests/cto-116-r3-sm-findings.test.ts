/**
 * Round-3 red-first / fix rows for second-model FAIL fdcfab13 items 1–3.
 * Real localhost sockets for item 1 and item 2. Synthetic values only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as http from 'node:http'
import * as zlib from 'node:zlib'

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
  createSafeTransport,
  readLimitedText,
  readBodyOutcome,
} from '../src/utils/safe-fetch.js'
import {
  REDACTION_GUARD_ERROR_TEXT,
  SCRUB_BUDGET_PLACEHOLDER,
  SCRUB_WITHHOLD_THRESHOLD_BYTES,
  jsonByteLengthCapped,
} from '../src/utils/scrub-bounds.js'
import { _resetSpendIntentStore } from '../src/utils/spend-intent.js'
import { _resetX402SettlementLog } from '../src/utils/x402-receipt-log.js'
import { guardToolCall, redactToolResult } from '../src/utils/tool-guard.js'
import { adaptX402Mock } from './helpers/x402-harness.js'

const T = SCRUB_WITHHOLD_THRESHOLD_BYTES
const PH = SCRUB_BUDGET_PLACEHOLDER
const CANARY = 'zqR3CANARY_' + 'ABCDEFGH0123456789'
const SECRET_SHAPED = 'ghp_zqFAKESECRET116r3notrealXX'
const PAYEE = '0xfeedfacefeedfacefeedfacefeedfacefeedface'
const ENCODINGS = ['gzip', 'br', 'deflate'] as const
const NULL_STATUSES = [204, 304] as const

const mockCreate = vi.mocked(createX402Client)
type PayInput = Parameters<typeof rawHandleX402Pay>[0]
const handleX402Pay = (input: Partial<PayInput> & { url: string }) =>
  rawHandleX402Pay({ max_payment_eth: '1000', pay_to: PAYEE, timeout_ms: 3000, ...input } as PayInput)

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((c) => c.text).join('')
}

function zlibError(text: string): boolean {
  return /Z_BUF_ERROR|Z_DATA_ERROR|unexpected end|incorrect header check|invalid compressed|brotli/i.test(
    text,
  )
}

describe('Item 2: empty compressed null-body responses at a real socket, plus truncated gzip', () => {
  let server: http.Server
  let port = 0
  const sockets = new Set<import('node:net').Socket>()
  const prevPrivate = process.env.AGENTPAY_ALLOW_PRIVATE_NETWORK
  const truncatedGzip = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00])

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://x')
      const enc = u.searchParams.get('enc') ?? undefined
      const status = Number(u.searchParams.get('s') ?? 200)
      const headers: http.OutgoingHttpHeaders = { 'content-type': 'text/plain' }
      if (enc) headers['content-encoding'] = enc
      if (u.pathname === '/truncated-gzip') {
        res.writeHead(status, { 'content-type': 'text/plain', 'content-encoding': 'gzip' })
        res.end(truncatedGzip)
        return
      }
      if (u.pathname === '/item1-204') {
        res.writeHead(204, { 'content-type': 'text/plain' })
        res.end(Buffer.from(CANARY + SECRET_SHAPED + 'x'.repeat(70000)))
        return
      }
      res.writeHead(status, headers)
      res.end()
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
    vi.clearAllMocks()
    _clearSafeTransportTestOverrides()
    process.env.AGENTPAY_ALLOW_PRIVATE_NETWORK = '1'
    mockCreate.mockReset()
    mockCreate.mockImplementation(
      adaptX402Mock(() => ({
        fetch: async (url: string, init?: RequestInit) => createSafeTransport()(url, init),
        getTransactionLog: vi.fn(() => []),
        getDailySpendSummary: vi.fn(() => ({ global: 0n, byService: {}, resetsAt: 0 })),
        budgetTracker: {},
      })),
    )
    _resetPolicyStore()
    _resetSpendIntentStore()
    _resetX402SettlementLog()
  })

  afterEach(() => {
    _clearSafeTransportTestOverrides()
    if (prevPrivate === undefined) delete process.env.AGENTPAY_ALLOW_PRIVATE_NETWORK
    else process.env.AGENTPAY_ALLOW_PRIVATE_NETWORK = prevPrivate
  })

  const urlFor = (path: string) => `http://127.0.0.1:${port}${path}`
  const transport = () => createSafeTransport({ allowPrivateNetwork: true })

  describe.each(ENCODINGS)('Content-Encoding %s, empty body', (enc) => {
    it('HEAD through createSafeTransport returns a clean non-throwing response', async () => {
      const res = await transport()(urlFor(`/empty?enc=${enc}&s=200`), { method: 'HEAD' })
      expect(res.status).toBe(200)
      const limited = await res.text()
      expect(limited).toBe('')
    })

    it.each(NULL_STATUSES)(
      'status %s through createSafeTransport, x402_quote and x402_pay is clean and non-throwing',
      async (status) => {
        const path = `/empty?enc=${enc}&s=${status}`
        const fetched = await transport()(urlFor(path), { method: 'GET' })
        expect(fetched.status).toBe(status)
        expect(await fetched.text()).toBe('')

        const quote = await handleX402Quote({ url: urlFor(path), method: 'GET', timeout_ms: 3000 })
        const quoteText = textOf(quote)
        expect(zlibError(quoteText), quoteText.slice(0, 300)).toBe(false)
        expect(quoteText).not.toMatch(/did not complete the operation/i)

        const pay = await handleX402Pay({ url: urlFor(path) })
        const payText = textOf(pay)
        expect(zlibError(payText), payText.slice(0, 300)).toBe(false)
        expect(payText).not.toMatch(/did not complete the operation/i)
      },
    )
  })

  it('truncated gzip body fails closed as decode_failure (transport, quote, unpaid pay)', async () => {
    const path = '/truncated-gzip?s=200'
    const fetched = await transport()(urlFor(path), { method: 'GET' })
    const outcome = await readBodyOutcome(fetched)
    expect(outcome).toEqual({ kind: 'decode_failure', encoding: 'gzip' })

    const quote = await handleX402Quote({ url: urlFor(path), method: 'GET', timeout_ms: 3000 })
    expect(quote.isError).toBe(true)
    expect(textOf(quote)).toContain(PH)
    expect(textOf(quote)).not.toContain(truncatedGzip.toString('latin1'))
    expect(zlibError(textOf(quote))).toBe(false)

    // This mock does not fire onPaymentComplete, so the pay path is unpaid.
    const pay = await handleX402Pay({ url: urlFor(path) })
    expect(pay.isError).toBe(true)
    expect(textOf(pay)).toContain(PH)
    expect(zlibError(textOf(pay))).toBe(false)
    expect(textOf(pay)).not.toMatch(/64 KiB or larger/)
  })
})

describe('Item 1: real-socket 204 with an illegal oversized body (test-only unless red)', () => {
  let server: http.Server
  let port = 0
  const sockets = new Set<import('node:net').Socket>()
  const prevPrivate = process.env.AGENTPAY_ALLOW_PRIVATE_NETWORK

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.writeHead(204, { 'content-type': 'text/plain' })
      res.end(Buffer.from(CANARY + SECRET_SHAPED + 'x'.repeat(70000)))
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

  it('x402_quote does not leak a 204 body the Node HTTP parser does not deliver', async () => {
    const quote = await handleX402Quote({
      url: `http://127.0.0.1:${port}/`,
      method: 'GET',
      timeout_ms: 3000,
    })
    const text = textOf(quote)
    expect(text).not.toContain(CANARY)
    expect(text).not.toContain(SECRET_SHAPED)
    expect(text).not.toContain('x'.repeat(32))
    // Node's client parser does not surface a 204 body, so withheld cannot fire.
    // This is a test-gap row, not a production leak: no code change unless a canary appears.
  })
})

describe('Item 3: JSON string counter charges real short-escape sizes', () => {
  function toolResult(text: string) {
    return { content: [{ type: 'text' as const, text }] }
  }

  function serializedBytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value), 'utf8')
  }

  /** Object whose JSON is exactly `target` utf8 bytes, with an LF-heavy string so mid-range counting is used. */
  function lfHeavyAt(target: number): { payload: ReturnType<typeof toolResult>; bytes: number } {
    const budgetForTextJson = target - serializedBytes(toolResult('')) + 2 // empty text was 2 quote bytes
    // Prefer as many LFs as possible, then pad with 'x' to hit the exact target.
    // text JSON size = 2 + 2*nLfs + nPad  (quotes + \n\n… + ascii pad)
    let nLf = Math.max(0, Math.floor((budgetForTextJson - 2) / 2))
    let nPad = budgetForTextJson - 2 - 2 * nLf
    if (nPad < 0) {
      nLf -= 1
      nPad = budgetForTextJson - 2 - 2 * nLf
    }
    const text = '\n'.repeat(nLf) + 'x'.repeat(nPad)
    const payload = toolResult(text)
    const bytes = serializedBytes(payload)
    if (bytes !== target) {
      // Adjust pad by the off-by-n (should be 0); fall back to a pad-only tweak.
      const delta = target - bytes
      if (delta > 0) payload.content[0].text += 'x'.repeat(delta)
      else if (delta < 0 && payload.content[0].text.length >= -delta) {
        payload.content[0].text = payload.content[0].text.slice(0, payload.content[0].text.length + delta)
      }
    }
    const finalBytes = serializedBytes(payload)
    if (finalBytes !== target) throw new Error(`wanted ${target} serialized bytes, got ${finalBytes}`)
    return { payload, bytes: finalBytes }
  }

  it('11,000 LFs in a tool result stay under T and must not withhold', async () => {
    const payload = toolResult('\n'.repeat(11_000))
    expect(serializedBytes(payload)).toBeLessThan(T)
    expect(jsonByteLengthCapped(payload, T)).not.toBe('overflow')
    const result = redactToolResult(payload)
    expect(result.isError).not.toBe(true)
    expect(textOf(result as { content: Array<{ type: 'text'; text: string }> })).not.toBe(REDACTION_GUARD_ERROR_TEXT)
    const guarded = await guardToolCall('x402_pay', () => payload)
    expect(guarded.isError).not.toBe(true)
  })

  it('exact T and T+1 in real serialized bytes withhold; T-1 does not', async () => {
    const under = lfHeavyAt(T - 1)
    expect(under.bytes).toBe(T - 1)
    expect(jsonByteLengthCapped(under.payload, T)).not.toBe('overflow')
    expect(redactToolResult(under.payload).isError).not.toBe(true)

    const atT = lfHeavyAt(T)
    expect(atT.bytes).toBe(T)
    expect(jsonByteLengthCapped(atT.payload, T)).toBe('overflow')
    const withheldT = redactToolResult(atT.payload)
    expect(withheldT.isError).toBe(true)
    expect(textOf(withheldT)).toBe(REDACTION_GUARD_ERROR_TEXT)

    const over = lfHeavyAt(T + 1)
    expect(over.bytes).toBe(T + 1)
    expect(jsonByteLengthCapped(over.payload, T)).toBe('overflow')
    const withheldOver = redactToolResult(over.payload)
    expect(withheldOver.isError).toBe(true)
    expect(textOf(withheldOver)).toBe(REDACTION_GUARD_ERROR_TEXT)
  })
})
