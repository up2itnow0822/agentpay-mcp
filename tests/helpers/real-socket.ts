/**
 * N5 / C-9 real-socket harness.
 *
 * Every bounds row must go through the production `nodeHttpConnector`.
 * Illegal or odd wire shapes are served by a raw `net.Server` (not
 * `http.createServer`), so bytes that Node's ServerResponse would drop
 * still reach the client.
 */
import net from 'node:net'
import { Buffer } from 'node:buffer'
import { expect } from 'vitest'
import {
  _clearSafeTransportTestOverrides,
  activeConnector,
  createSafeTransport,
  nodeHttpConnector,
  type OutboundFetch,
} from '../../src/utils/safe-fetch.js'
import { TEST_PUBLIC_ADDRESS, installDefaultTransportOverrides } from '../setup/test-env.js'

export const CANARY_70KIB = `CANARY-${'A'.repeat(70 * 1024 - 7)}`
export const SECRET_SHAPED = 'ghp_zQ9x'.padEnd(40, 'x')

export type WireAction =
  | { write: Buffer | string; delayMs?: number }
  | { stallMs: number }
  | { reset: true }
  | { close: true }

export interface RawScript {
  /** Exact bytes of the HTTP head (status line + headers + CRLFCRLF). */
  head?: Buffer | string
  httpVersion?: '1.0' | '1.1'
  status?: number
  statusText?: string
  headers?: Record<string, string | number | undefined>
  headerList?: Array<[string, string]>
  body?: Buffer | string | WireAction[]
  /** Extra bytes written after the formal body (e.g. a 204 canary). */
  trailing?: Buffer | string
}

function headerBlock(script: RawScript): Buffer {
  if (script.head) return Buffer.isBuffer(script.head) ? script.head : Buffer.from(script.head)
  const version = script.httpVersion ?? '1.1'
  const status = script.status ?? 200
  const text = script.statusText ?? (status === 200 ? 'OK' : '')
  const lines = [`HTTP/${version} ${status} ${text}`]
  if (script.headerList) {
    for (const [k, v] of script.headerList) lines.push(`${k}: ${v}`)
  } else {
    for (const [k, v] of Object.entries(script.headers ?? {})) {
      if (v === undefined) continue
      lines.push(`${k}: ${v}`)
    }
  }
  return Buffer.from(lines.join('\r\n') + '\r\n\r\n')
}

function toActions(body: RawScript['body']): WireAction[] {
  if (body === undefined) return []
  if (Array.isArray(body)) return body
  return [{ write: body }]
}

async function play(socket: net.Socket, script: RawScript): Promise<void> {
  const write = (buf: Buffer) =>
    new Promise<void>((resolve, reject) => {
      if (socket.destroyed) {
        resolve()
        return
      }
      socket.write(buf, (err) => (err ? reject(err) : resolve()))
    })
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
  await write(headerBlock(script))
  for (const action of toActions(script.body)) {
    if (socket.destroyed) return
    if ('delayMs' in action && action.delayMs) await sleep(action.delayMs)
    if ('write' in action) {
      await write(Buffer.isBuffer(action.write) ? action.write : Buffer.from(action.write))
    } else if ('stallMs' in action) {
      await sleep(action.stallMs)
    } else if ('reset' in action) {
      socket.resetAndDestroy()
      return
    } else if ('close' in action) {
      socket.end()
      return
    }
  }
  if (script.trailing) {
    await write(Buffer.isBuffer(script.trailing) ? script.trailing : Buffer.from(script.trailing))
  }
  if (!socket.destroyed) socket.end()
}

export interface RawServer {
  port: number
  url: (path?: string) => string
  close: () => Promise<void>
}

/**
 * Start a raw net server on 127.0.0.1. `scriptFor` is called once the request
 * head has been seen (or, if the client stalls, after `headTimeoutMs`).
 */
export async function listenRaw(
  scriptFor: (request: { raw: Buffer; url: string; method: string }) => RawScript | Promise<RawScript>,
  opts: { headTimeoutMs?: number } = {},
): Promise<RawServer> {
  const headTimeoutMs = opts.headTimeoutMs ?? 2000
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => undefined)
    const chunks: Buffer[] = []
    let started = false
    const begin = async (): Promise<void> => {
      if (started) return
      started = true
      const raw = Buffer.concat(chunks)
      const text = raw.toString('latin1')
      const reqLine = text.split('\r\n', 1)[0] ?? ''
      const parts = reqLine.split(' ')
      const method = parts[0] ?? 'GET'
      const url = parts[1] ?? '/'
      try {
        const script = await scriptFor({ raw, url, method })
        await play(socket, script)
      } catch {
        if (!socket.destroyed) socket.destroy()
      }
    }
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      const soFar = Buffer.concat(chunks)
      if (soFar.includes(Buffer.from('\r\n\r\n'))) void begin()
    })
    setTimeout(() => void begin(), headTimeoutMs)
  })
  await new Promise<void>((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => resolve())
    server.on('error', reject)
  })
  const port = (server.address() as net.AddressInfo).port
  return {
    port,
    url: (path = '/') => `http://127.0.0.1:${port}${path}`,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
    },
  }
}

/** Assert the production connector is in use. Call at the start of every bounds row. */
export function assertProductionConnector(): void {
  expect(activeConnector()).toBe(nodeHttpConnector)
}

/**
 * C-9 canary helper: true when the default undici test-env swap is still on.
 * Bounds rows must never pass in that state.
 */
export function undiciSwapIsOn(): boolean {
  return activeConnector() !== nodeHttpConnector
}

/** Clear test overrides so subsequent fetches use nodeHttpConnector. */
export function useProductionConnector(): void {
  _clearSafeTransportTestOverrides()
}

export function restoreTestConnectorSwap(): void {
  installDefaultTransportOverrides()
}

/** A transport that talks to loopback through the production connector. */
export function productionTransport(): OutboundFetch {
  useProductionConnector()
  assertProductionConnector()
  return createSafeTransport({ allowPrivateNetwork: true, requireHttps: false })
}

export const PAYEE_A = '0x1111111111111111111111111111111111111111'
export const PAYEE_B = '0x2222222222222222222222222222222222222222'
export const TX_HASH = `0x${'ab'.repeat(32)}`

export function paymentLog(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    amount: 1n,
    txHash: TX_HASH,
    recipient: PAYEE_A,
    token: '0x0000000000000000000000000000000000000001',
    timestamp: Date.now(),
    ...overrides,
  }
}

/** Chunked encoding of `body` (no trailing extensions). */
export function chunked(body: Buffer | string, size = 16): Buffer {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body)
  const parts: Buffer[] = []
  for (let i = 0; i < buf.length; i += size) {
    const slice = buf.subarray(i, i + size)
    parts.push(Buffer.from(`${slice.length.toString(16)}\r\n`), slice, Buffer.from('\r\n'))
  }
  parts.push(Buffer.from('0\r\n\r\n'))
  return Buffer.concat(parts)
}

export function identityHead(status: number, extra: Record<string, string | number> = {}): RawScript {
  return { status, headers: { 'Content-Type': 'text/plain', ...extra } }
}

void TEST_PUBLIC_ADDRESS
