/**
 * SEC-20261204-01 / Bill D-18: bridge_usdc is default-off and fail-closed in
 * 5.0.x (CTO decision agentpay-mcp-108-bridge-usdc-default-off-20261205).
 *
 * Boots the real src/index.ts wiring with a recording MCP Server stub, then
 * drives the registered tools/list and tools/call handlers across the matrix
 *
 *   AGENTPAY_ENABLE_BRIDGE_USDC       {unset, "0", "true", "1"}
 *   AGENTPAY_ALLOW_UNPOLICED_SPEND    {unset, "1"}
 *
 * Contract (every cell unless noted):
 *   - bridge_usdc is listed only when the flag is exactly "1";
 *   - a call is rejected (isError) — as an unknown tool when the flag is off,
 *     as "bridge_usdc unavailable until 8.0.0" when it is on;
 *   - no signer, wallet, bridge SDK or network call happens;
 *   - the handler never reads AGENTPAY_ALLOW_UNPOLICED_SPEND.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'

const FLAG = 'AGENTPAY_ENABLE_BRIDGE_USDC'
const UNPOLICED = 'AGENTPAY_ALLOW_UNPOLICED_SPEND'

const h = vi.hoisted(() => {
  const handlers: Array<[unknown, (req: unknown) => Promise<any>]> = []
  const walletClient = {
    account: { address: '0x1234567890123456789012345678901234567890' },
    sendTransaction: vi.fn(),
    writeContract: vi.fn(),
    signMessage: vi.fn(),
    signTransaction: vi.fn(),
    signTypedData: vi.fn(),
  }
  const spies = {
    getWallet: vi.fn(),
    getConfig: vi.fn(),
    createBridge: vi.fn(),
    createWallet: vi.fn(),
    fetch: vi.fn(),
    sendTransaction: walletClient.sendTransaction,
    writeContract: walletClient.writeContract,
    signMessage: walletClient.signMessage,
    signTransaction: walletClient.signTransaction,
    signTypedData: walletClient.signTypedData,
  }
  return { handlers, walletClient, spies }
})

vi.mock('@modelcontextprotocol/sdk/server/index.js', () => ({
  Server: class {
    setRequestHandler(schema: unknown, handler: (req: unknown) => Promise<any>) {
      h.handlers.push([schema, handler])
    }
    async connect() {}
    async close() {}
  },
}))
vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({
  StdioServerTransport: class {},
}))
vi.mock('../src/utils/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/client.js')>()
  h.spies.getWallet.mockImplementation(() => ({
    address: '0x1234567890123456789012345678901234567890',
    publicClient: {},
    walletClient: h.walletClient,
    chain: { id: 8453 },
  }))
  h.spies.getConfig.mockImplementation(() => ({
    chainId: 8453,
    walletAddress: '0x1234567890123456789012345678901234567890',
  }))
  return { ...actual, getWallet: h.spies.getWallet, getConfig: h.spies.getConfig }
})
vi.mock('agentwallet-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('agentwallet-sdk')>()
  return { ...actual, createBridge: h.spies.createBridge, createWallet: h.spies.createWallet }
})

function handlerFor(schema: unknown): (req: unknown) => Promise<any> {
  const entry = h.handlers.find(([s]) => s === schema)
  if (!entry) throw new Error('handler not registered by src/index.ts')
  return entry[1]
}
const listTools = async (): Promise<string[]> =>
  ((await handlerFor(ListToolsRequestSchema)({ method: 'tools/list' })).tools as Array<{ name: string }>).map(
    (t) => t.name
  )
const callTool = (name: string, args: unknown) =>
  handlerFor(CallToolRequestSchema)({ method: 'tools/call', params: { name, arguments: args } })

const BRIDGE_ARGS = { fromChain: 'base', toChain: 'polygon', amount: '1' }

type FlagValue = string | undefined
const FLAGS: FlagValue[] = [undefined, '0', 'true', '1']
const UNPOLICED_VALUES: FlagValue[] = [undefined, '1']
const CELLS = FLAGS.flatMap((flag) => UNPOLICED_VALUES.map((unpoliced) => ({ flag, unpoliced })))
const label = (c: { flag: FlagValue; unpoliced: FlagValue }) =>
  `${FLAG}=${c.flag === undefined ? '<unset>' : JSON.stringify(c.flag)} ${UNPOLICED}=${
    c.unpoliced === undefined ? '<unset>' : JSON.stringify(c.unpoliced)
  }`

function setEnv(cell: { flag: FlagValue; unpoliced: FlagValue }): void {
  for (const [key, value] of [
    [FLAG, cell.flag],
    [UNPOLICED, cell.unpoliced],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

function expectNoSignerActivity(): void {
  const calls = Object.fromEntries(Object.entries(h.spies).map(([k, s]) => [k, s.mock.calls.length]))
  expect(calls).toEqual(Object.fromEntries(Object.keys(h.spies).map((k) => [k, 0])))
}

const savedEnv = { flag: process.env[FLAG], unpoliced: process.env[UNPOLICED] }
const savedFetch = globalThis.fetch
const savedArgv = process.argv

beforeAll(async () => {
  process.argv = ['node', 'agentpay-mcp']
  await import('../src/index.js')
})

afterAll(() => {
  process.argv = savedArgv
})

beforeEach(() => {
  for (const spy of Object.values(h.spies)) spy.mockClear()
  globalThis.fetch = h.spies.fetch as unknown as typeof fetch
})

afterEach(() => {
  globalThis.fetch = savedFetch
  for (const [key, value] of [
    [FLAG, savedEnv.flag],
    [UNPOLICED, savedEnv.unpoliced],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('bridge_usdc default-off matrix (flag x UNPOLICED_SPEND)', () => {
  it('boots the real index.ts wiring (guards against a vacuous pass)', () => {
    expect(h.handlers.map(([s]) => s)).toContain(ListToolsRequestSchema)
    expect(h.handlers.map(([s]) => s)).toContain(CallToolRequestSchema)
  })

  it.each(CELLS)('lists bridge_usdc only when the flag is exactly "1": $flag / $unpoliced', async (cell) => {
    setEnv(cell)
    const names = await listTools()
    expect(names.includes('bridge_usdc'), label(cell)).toBe(cell.flag === '1')
    // The rest of the surface is unchanged by the flag.
    expect(names).toContain('swap_tokens')
    expect(names).toContain('send_payment')
    expectNoSignerActivity()
  })

  it.each(CELLS)('rejects a bridge_usdc call in every cell: $flag / $unpoliced', async (cell) => {
    setEnv(cell)
    const result = await callTool('bridge_usdc', BRIDGE_ARGS)
    const text: string = result.content[0].text
    expect(result.isError, label(cell)).toBe(true)
    if (cell.flag === '1') {
      expect(text).toContain('bridge_usdc unavailable until 8.0.0')
      expect(text).not.toMatch(/Unknown tool/)
    } else {
      // Flag off: indistinguishable from any other unknown tool.
      const baseline = await callTool('nonexistent_tool_xyz', BRIDGE_ARGS)
      expect(baseline.isError).toBe(true)
      expect(text).toBe(baseline.content[0].text.replace('nonexistent_tool_xyz', 'bridge_usdc'))
      expect(text).toMatch(/Unknown tool: "bridge_usdc"/)
      expect(text).not.toMatch(/unavailable until 8\.0\.0/)
      expect((text.split('Available tools:')[1] ?? '')).not.toContain('bridge_usdc')
    }
  })

  it.each(CELLS)('records zero signer/wallet/SDK/network calls: $flag / $unpoliced', async (cell) => {
    setEnv(cell)
    await callTool('bridge_usdc', BRIDGE_ARGS)
    await callTool('bridge_usdc', { ...BRIDGE_ARGS, idempotencyKey: 'k-1' })
    expectNoSignerActivity()
  })

  it.each(UNPOLICED_VALUES)('flag "1": the handler never reads AGENTPAY_ALLOW_UNPOLICED_SPEND (%s)', async (unpoliced) => {
    setEnv({ flag: '1', unpoliced })
    const reads: string[] = []
    const realEnv = process.env
    process.env = new Proxy(realEnv, {
      get(target, prop, receiver) {
        if (prop === UNPOLICED) reads.push(String(prop))
        return Reflect.get(target, prop, receiver)
      },
      has(target, prop) {
        if (prop === UNPOLICED) reads.push(String(prop))
        return Reflect.has(target, prop)
      },
    })
    try {
      const result = await callTool('bridge_usdc', BRIDGE_ARGS)
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('bridge_usdc unavailable until 8.0.0')
    } finally {
      process.env = realEnv
    }
    expect(reads).toEqual([])
    expectNoSignerActivity()
  })

  it('tools/list and tools/call agree on every name in every cell (one registry)', async () => {
    for (const cell of CELLS) {
      setEnv(cell)
      const listed = new Set(await listTools())
      expect(listed.has('bridge_usdc'), label(cell)).toBe(cell.flag === '1')
      const result = await callTool('bridge_usdc', BRIDGE_ARGS)
      const unknown = /Unknown tool: "bridge_usdc"/.test(result.content[0].text)
      expect(unknown, label(cell)).toBe(!listed.has('bridge_usdc'))
    }
  })
})
