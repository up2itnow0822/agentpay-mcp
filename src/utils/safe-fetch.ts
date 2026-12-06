/**
 * safe-fetch.ts — the only way this server makes an outbound HTTP request on
 * behalf of an MCP caller.
 *
 * Every caller-selected destination (x402_pay, x402_quote, x402_session_start,
 * x402_session_fetch, the OTel kill callback) goes through a transport created
 * here. One transport instance enforces, for its whole lifetime:
 *
 *   1. Scheme: http(s) only, and https only unless the caller opts out
 *      (`requireHttps: false`) or private-network development mode is on.
 *   2. No userinfo (`user:pass@host`) and no unresolvable empty-label names.
 *   3. Destination: the host is resolved ONCE, and if any answer is private,
 *      loopback, link-local, multicast or otherwise non-global the host is
 *      refused. Private-name suffixes (.internal, .local, …) are refused
 *      before any lookup.
 *   4. Pinning: the socket connects to an address from that validated answer
 *      set via a custom `lookup`, so a second DNS answer can never redirect the
 *      connection (closes DNS rebinding between check and connect). TLS SNI
 *      and the Host header still use the URL hostname, so certificate
 *      validation is unchanged. The pin is kept for the transport's lifetime,
 *      so the x402 paid retry reaches the same address as the 402 probe.
 *   5. No automatic redirects: a 3xx is returned to the caller as-is (or
 *      throws for `redirect: 'error'`), so a validated URL cannot bounce the
 *      request into private space.
 *   6. Bounded bodies: a declared Content-Length above the cap is refused
 *      before reading, and the body stream errors as soon as the cap is
 *      exceeded, so no reader (ours or the SDK's 402 parser) can be made to
 *      buffer an unbounded response. Responses are requested uncompressed;
 *      a compressed response is decoded with the cap applied to the decoded
 *      bytes, so a decompression bomb hits the same ceiling.
 *
 * Operators can permit specific private hosts with
 * AGENTPAY_ALLOWED_PRIVATE_HOSTS (comma-separated), or turn on private-network
 * development mode with AGENTPAY_ALLOW_PRIVATE_NETWORK=1. Both are off by
 * default.
 */
import http from 'node:http'
import https from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import {
  hasEmptyLabel,
  hostAllowlistFromEnv,
  isIpLiteral,
  isPrivateAddress,
  isPrivateHostName,
  normalizeHost,
  resolvePublicAddresses,
  UnsafeDestinationError,
  type HostResolver,
  type PinnedAddress,
} from './net-guard.js'

import { SCRUB_BUDGET_PLACEHOLDER, getWithholdThresholdBytes } from './scrub-bounds.js'
import {
  BODY_OUTCOME_PENDING,
  BodyReadError,
  attachOutcome,
  boundedWebStream,
  isBodylessStatus,
  peekAttachedOutcome,
  readBodyOutcome,
  readRemoteBody,
  type BodyOutcome,
} from './response-bounds.js'

export { BodyReadError, readBodyOutcome } from './response-bounds.js'
export type { BodyOutcome } from './response-bounds.js'

export { UnsafeDestinationError } from './net-guard.js'

/** Hard ceiling on any response body read through a safe transport. */
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
/** Soft ceiling for bodies rendered into tool results (truncated, not an error). */
export const MAX_DISPLAY_BODY_BYTES = 1024 * 1024

export const ALLOW_PRIVATE_NETWORK_ENV = 'AGENTPAY_ALLOW_PRIVATE_NETWORK'
export const ALLOWED_PRIVATE_HOSTS_ENV = 'AGENTPAY_ALLOWED_PRIVATE_HOSTS'

export type OutboundFetch = (_url: string, _init?: RequestInit) => Promise<Response>

/** Performs the actual I/O against an already-validated, pinned address set. */
export type OutboundConnector = (
  _url: URL,
  _init: RequestInit,
  _pinned: PinnedAddress[],
  _limits: { maxResponseBytes: number }
) => Promise<Response>

export interface SafeTransportOptions {
  /** Permit private/loopback destinations (development only). */
  allowPrivateNetwork?: boolean
  /** Hosts whose private destination is explicitly permitted. */
  allowedPrivateHosts?: Set<string>
  /** Require https: (default true). */
  requireHttps?: boolean
  /** Hard body cap in bytes (default MAX_RESPONSE_BYTES). */
  maxResponseBytes?: number
  /** Override DNS (tests). */
  resolver?: HostResolver
  /** Override the I/O layer (tests). */
  connector?: OutboundConnector
}

/** Response body exceeded the transport cap. */
export class ResponseTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`Response body exceeded the ${limit}-byte limit and was discarded.`)
    this.name = 'ResponseTooLargeError'
  }
}

// ─── Test seams ────────────────────────────────────────────────────────────

let testResolver: HostResolver | undefined
let testConnector: OutboundConnector | undefined

/**
 * Replace DNS and/or the I/O layer for every transport created afterwards.
 * Validation (scheme, userinfo, private names, private answers, pinning
 * bookkeeping) still runs; only the network edges are substituted.
 */
export function _setSafeTransportTestOverrides(overrides: {
  resolver?: HostResolver
  connector?: OutboundConnector
}): void {
  testResolver = overrides.resolver
  testConnector = overrides.connector
}

/** The connector a transport would use by default (honours test overrides). */
export function activeConnector(): OutboundConnector {
  return testConnector ?? nodeHttpConnector
}

export function _clearSafeTransportTestOverrides(): void {
  testResolver = undefined
  testConnector = undefined
}

function envFlag(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes'
}

// ─── Destination validation ────────────────────────────────────────────────

/**
 * Synchronous URL checks that need no DNS: scheme, userinfo, empty labels,
 * and private-only names. Returns the parsed URL.
 */
export function assertSafeUrl(
  raw: string,
  options: Pick<SafeTransportOptions, 'requireHttps' | 'allowPrivateNetwork' | 'allowedPrivateHosts'> = {}
): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new UnsafeDestinationError('not an absolute URL')
  }
  const allowPrivate = options.allowPrivateNetwork ?? envFlag(ALLOW_PRIVATE_NETWORK_ENV)
  const requireHttps = (options.requireHttps ?? true) && !allowPrivate
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new UnsafeDestinationError(`scheme "${url.protocol}" is not allowed`)
  }
  if (requireHttps && url.protocol !== 'https:') {
    throw new UnsafeDestinationError('https is required for this request')
  }
  if (url.username !== '' || url.password !== '') {
    throw new UnsafeDestinationError('URLs must not embed credentials (user:pass@host)')
  }
  const bracketed = url.hostname.startsWith('[')
  if (!bracketed && hasEmptyLabel(url.hostname)) {
    throw new UnsafeDestinationError(`host "${url.hostname}" is not externally routable`)
  }
  const host = normalizeHost(url.hostname)
  const allowlisted = (options.allowedPrivateHosts ?? hostAllowlistFromEnv(ALLOWED_PRIVATE_HOSTS_ENV)).has(host)
  if (!allowPrivate && !allowlisted && isPrivateHostName(host)) {
    throw new UnsafeDestinationError(`host "${host}" is a private network name`)
  }
  // Literal addresses need no DNS: refuse private ones synchronously so a
  // caller learns before any client, reservation, or session work starts.
  if (!allowPrivate && !allowlisted && isIpLiteral(host) && isPrivateAddress(host)) {
    throw new UnsafeDestinationError(`"${host}" is a private, loopback or link-local address`)
  }
  return url
}

// ─── Transport ─────────────────────────────────────────────────────────────

/**
 * Create a transport. Use one transport per logical tool call so the DNS pin
 * covers the probe, the paid retry, and any same-origin redirect hops.
 */
export function createSafeTransport(options: SafeTransportOptions = {}): OutboundFetch {
  const allowPrivate = options.allowPrivateNetwork ?? envFlag(ALLOW_PRIVATE_NETWORK_ENV)
  const allowlist = options.allowedPrivateHosts ?? hostAllowlistFromEnv(ALLOWED_PRIVATE_HOSTS_ENV)
  const maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES
  const resolver = options.resolver ?? testResolver
  const connector = options.connector ?? testConnector ?? nodeHttpConnector
  const pins = new Map<string, Promise<PinnedAddress[]>>()

  return async (raw: string, init: RequestInit = {}): Promise<Response> => {
    const url = assertSafeUrl(raw, {
      requireHttps: options.requireHttps,
      allowPrivateNetwork: allowPrivate,
      allowedPrivateHosts: allowlist,
    })
    const host = normalizeHost(url.hostname)
    let pinned = pins.get(host)
    if (!pinned) {
      pinned = resolvePublicAddresses(host, {
        allowPrivate: allowPrivate || allowlist.has(host),
        resolver,
        deadline: init.signal ?? undefined,
      })
      pins.set(host, pinned)
      // A failed resolution must not poison later calls on this transport
      // into a permanent rejection with a stale reason; it is re-tried (and
      // re-validated) next time.
      pinned.catch(() => pins.delete(host))
    }
    const addresses = await pinned
    return connector(url, init, addresses, { maxResponseBytes })
  }
}

// ─── Node http(s) connector (production) ───────────────────────────────────

const CONNECTOR_OWNED_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'content-length',
  'expect',
  'accept-encoding',
])

function headersToNode(headers: RequestInit['headers']): Record<string, string> {
  const out: Record<string, string> = {}
  new Headers(headers).forEach((value, key) => {
    if (!CONNECTOR_OWNED_HEADERS.has(key.toLowerCase())) out[key] = value
  })
  return out
}

function bodyToBuffer(body: RequestInit['body']): Buffer | undefined {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8')
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  throw new TypeError('safe-fetch only sends string, URLSearchParams, or byte bodies')
}

function pinnedLookup(pinned: PinnedAddress[]): LookupFunction {
  return ((_hostname: string, options: unknown, callback: unknown) => {
    const cb = (typeof options === 'function' ? options : callback) as (
      _err: NodeJS.ErrnoException | null,
      _address: string | Array<{ address: string; family: number }>,
      _family?: number
    ) => void
    const opts = (typeof options === 'object' && options !== null ? options : {}) as {
      all?: boolean
      family?: number
    }
    const candidates =
      opts.family === 4 || opts.family === 6
        ? pinned.filter((entry) => entry.family === opts.family)
        : pinned
    if (candidates.length === 0) {
      const error = new Error('no pinned address for the requested family') as NodeJS.ErrnoException
      error.code = 'ENOTFOUND'
      cb(error, '', 0)
      return
    }
    if (opts.all) {
      cb(null, candidates.map((entry) => ({ address: entry.address, family: entry.family })))
      return
    }
    cb(null, candidates[0]!.address, candidates[0]!.family)
  }) as LookupFunction
}

export const nodeHttpConnector: OutboundConnector = (url, init, pinned, limits) =>
  new Promise<Response>((resolve, reject) => {
    const isHttps = url.protocol === 'https:'
    const headers = headersToNode(init.headers)
    headers['host'] = url.host
    headers['accept-encoding'] = 'identity'
    const bareHost = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname
    let body: Buffer | undefined
    try {
      body = bodyToBuffer(init.body)
    } catch (error) {
      reject(error)
      return
    }
    if (body !== undefined) headers['content-length'] = String(body.length)

    const requestOptions: https.RequestOptions = {
      protocol: url.protocol,
      hostname: bareHost,
      ...(isHttps && isIP(bareHost) === 0 ? { servername: bareHost.replace(/\.+$/, '') } : {}),
      port: url.port || (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: (init.method ?? 'GET').toUpperCase(),
      headers,
      agent: false,
      lookup: pinnedLookup(pinned),
      signal: init.signal ?? undefined,
    }

    let settled = false
    const finish = (response: Response) => {
      if (settled) return
      settled = true
      Object.defineProperty(response, 'url', { value: url.href })
      resolve(response)
    }
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      reject(error)
    }

    const request = (isHttps ? https : http).request(requestOptions, (res) => {
      const status = res.statusCode ?? 0
      if (status >= 300 && status < 400 && init.redirect === 'error') {
        res.destroy()
        fail(new TypeError('fetch failed: redirect mode is set to "error"'))
        return
      }
      const responseHeaders = new Headers()
      for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
        try {
          responseHeaders.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!)
        } catch {
          // Drop a header value Headers refuses rather than failing the call.
        }
      }
      const method = (init.method ?? 'GET').toUpperCase()
      const outcomePromise = readRemoteBody({
        res,
        method,
        signal: init.signal ?? undefined,
        maxWireBytes: limits.maxResponseBytes,
      })
      // Safe status: WHATWG Response rejects 1xx and some odd codes.
      const safeStatus = status >= 200 && status <= 599 ? status : 502
      const bodyless = isBodylessStatus(method, status)
      try {
        if (bodyless) {
          const response = new Response(null, {
            status: safeStatus,
            statusText: res.statusMessage ?? '',
            headers: responseHeaders,
          })
          const pending = outcomePromise.then((outcome) => attachOutcome(response, outcome))
          Object.defineProperty(response, BODY_OUTCOME_PENDING, { value: pending.then(() => peekAttachedOutcome(response)!) })
          finish(response)
          return
        }
        const stream = boundedWebStream(outcomePromise)
        const response = new Response(stream, {
          status: safeStatus,
          statusText: res.statusMessage ?? '',
          headers: responseHeaders,
        })
        Object.defineProperty(response, BODY_OUTCOME_PENDING, { value: outcomePromise })
        finish(response)
      } catch (error) {
        res.destroy()
        fail(error)
      }
    })

    // C-13: the connector settles on every request ending.
    request.on('upgrade', (_res, socket) => {
      socket.destroy()
      const response = attachOutcome(
        new Response(null, { status: 502, statusText: 'Switching Protocols' }),
        { kind: 'transport_error', reason: 'parse' },
      )
      finish(response)
    })
    request.on('close', () => {
      if (settled) return
      const response = attachOutcome(
        new Response(null, { status: 502, statusText: 'Connection Closed' }),
        { kind: 'transport_error', reason: 'reset' },
      )
      finish(response)
    })
    request.on('error', (error: Error) => {
      if (settled) return
      const aborted =
        error.name === 'AbortError' ||
        (init.signal?.aborted ?? false) ||
        /aborted|abort/i.test(error.message)
      const response = attachOutcome(
        new Response(null, { status: 502, statusText: aborted ? 'Aborted' : 'Transport Error' }),
        aborted ? { kind: 'stall' } : { kind: 'transport_error', reason: 'reset' },
      )
      finish(response)
    })
    if (body !== undefined) request.write(body)
    request.end()
  })

export interface LimitedText {
  text: string
  truncated: boolean
  bytes: number
  /** Present and true when the body was withheld (size or invalid UTF-8). */
  withheld?: true
  /** Typed bounds outcome, when the response went through the production connector. */
  outcome?: BodyOutcome
}

/**
 * Classify a safe-transport Response into a LimitedText view.
 * Production tool handlers should prefer `readBodyOutcome` and the D2 table.
 */
export async function readLimitedText(
  response: Response,
  _maxBytes: number = MAX_DISPLAY_BODY_BYTES,
): Promise<LimitedText> {
  const T = getWithholdThresholdBytes()
  const outcome = await readBodyOutcome(response)
  switch (outcome.kind) {
    case 'ok':
      return { text: outcome.text, truncated: false, bytes: outcome.bytes, outcome }
    case 'bodyless':
      return { text: '', truncated: false, bytes: 0, outcome }
    case 'oversize':
    case 'unrenderable':
      return { text: SCRUB_BUDGET_PLACEHOLDER, truncated: true, bytes: T, withheld: true, outcome }
    case 'decode_failure':
    case 'stall':
    case 'transport_error':
      throw new BodyReadError(outcome, paidLockCauseSafe(outcome))
    default: {
      const _exhaustive: never = outcome
      throw new Error(`unhandled BodyOutcome ${JSON.stringify(_exhaustive)}`)
    }
  }
}

function paidLockCauseSafe(outcome: BodyOutcome): string {
  if (outcome.kind === 'decode_failure') return `The paid response body could not be decoded (${outcome.encoding}).`
  if (outcome.kind === 'stall') return 'The paid response body stalled before completion.'
  if (outcome.kind === 'transport_error') return `The paid response body was not delivered (${outcome.reason}).`
  return 'The paid response body was not delivered.'
}
