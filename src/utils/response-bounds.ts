/**
 * One choke point for every remote response body (ADR response-bounds, D1).
 * Nothing else in src/ reads a body stream.
 */
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'
import type { IncomingMessage } from 'node:http'
import { getWithholdThresholdBytes } from './scrub-bounds.js'

export type BodyEncoding = 'gzip' | 'deflate' | 'br'

export type BodyOutcome =
  | { kind: 'ok'; text: string; bytes: number; completeness: 'proven' | 'unproven' }
  | { kind: 'bodyless' }
  | { kind: 'oversize'; source: 'measured' | 'declared' }
  | { kind: 'unrenderable'; reason: 'invalid_utf8' | 'lone_surrogate' | 'scrub_deadline' | 'scrub_cap' }
  | { kind: 'decode_failure'; encoding: BodyEncoding }
  | { kind: 'stall' }
  | {
      kind: 'transport_error'
      reason: 'wire_cap' | 'declared_cap' | 'reset' | 'parse' | 'unsupported_encoding'
    }

export const BODY_OUTCOME = Symbol('agentpay.bodyOutcome')
export const BODY_OUTCOME_PENDING = Symbol('agentpay.bodyOutcomePending')

export const PAID_UNRENDERABLE_SENTENCE =
  'Payment settled. The response body was withheld by the redaction guard; it cannot be retrieved through agentpay-mcp. Do not pay again.'

export const UNPROVEN_COMPLETENESS_SENTENCE =
  'Note: the server did not state the response length, so this body may be incomplete.'

export class BodyReadError extends Error {
  readonly outcome: BodyOutcome
  constructor(outcome: Extract<BodyOutcome, { kind: 'decode_failure' | 'stall' | 'transport_error' }>, message: string) {
    super(message)
    this.name = 'BodyReadError'
    this.outcome = outcome
  }
}

export function paidLockCause(outcome: BodyOutcome): string {
  switch (outcome.kind) {
    case 'decode_failure':
      return `The paid response body could not be decoded (${outcome.encoding}).`
    case 'stall':
      return 'The paid response body stalled before completion.'
    case 'transport_error':
      return `The paid response body was not delivered (${outcome.reason}).`
    default:
      return 'The paid response body was not delivered.'
  }
}

export function assertNeverOutcome(x: never, context: string): never {
  throw new Error(`${context}: unhandled BodyOutcome ${JSON.stringify(x)}`)
}

export function isBodylessStatus(method: string, status: number): boolean {
  const m = method.toUpperCase()
  return m === 'HEAD' || status === 204 || status === 205 || status === 304
}

export type ContentEncodingKind = 'identity' | BodyEncoding | 'unsupported'

export function classifyContentEncoding(header: string | string[] | undefined): ContentEncodingKind {
  const raw = Array.isArray(header) ? header.join(',') : (header ?? '')
  const token = raw.trim().toLowerCase()
  if (token === '' || token === 'identity') return 'identity'
  if (token === 'gzip' || token === 'x-gzip') return 'gzip'
  if (token === 'deflate') return 'deflate'
  if (token === 'br') return 'br'
  return 'unsupported'
}

/** RFC 7932 window bits from the first byte of a brotli stream (LSB first). */
export function brotliWindowBits(firstByte: number): number {
  if ((firstByte & 1) === 0) return 16
  return 17 + ((firstByte >> 1) & 7)
}

const MAX_BROTLI_WINDOW_BITS = 22

export function attachOutcome(response: Response, outcome: BodyOutcome): Response {
  Object.defineProperty(response, BODY_OUTCOME, { value: outcome, enumerable: false })
  return response
}

export function peekAttachedOutcome(response: Response): BodyOutcome | undefined {
  const rec = response as unknown as Record<symbol, BodyOutcome>
  return rec[BODY_OUTCOME]
}

function declaredLength(res: IncomingMessage): number | undefined {
  const raw = res.headers['content-length']
  if (typeof raw !== 'string') return undefined
  if (!/^\d+$/.test(raw)) return undefined
  const n = Number(raw)
  return Number.isSafeInteger(n) ? n : undefined
}

function hasChunked(res: IncomingMessage): boolean {
  const te = res.headers['transfer-encoding']
  const token = Array.isArray(te) ? te.join(',') : (te ?? '')
  return /\bchunked\b/i.test(token)
}

function hasLoneSurrogate(text: string): boolean {
  // UTF-16 trail/lead units that do not form a valid pair. A valid non-BMP
  // character (emoji) is a paired surrogate and must stay ok.
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = text.charCodeAt(i + 1)
      if (n < 0xdc00 || n > 0xdfff) return true
      i++
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true
    }
  }
  return false
}

function utf8OrUnrenderable(buf: Buffer): BodyOutcome {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf)
    if (hasLoneSurrogate(text)) {
      return { kind: 'unrenderable', reason: 'lone_surrogate' }
    }
    return { kind: 'ok', text, bytes: buf.length, completeness: 'proven' }
  } catch {
    return { kind: 'unrenderable', reason: 'invalid_utf8' }
  }
}

export interface BoundReadOptions {
  res: IncomingMessage
  method: string
  signal?: AbortSignal | null
  maxWireBytes: number
  /** Called with a body-less / header-decided outcome before any read. */
}

/**
 * Decide the outcome and, when a body must be read, pull it with backpressure.
 * Header-only decisions never read a byte and destroy the socket.
 */
export async function readRemoteBody(opts: BoundReadOptions): Promise<BodyOutcome> {
  const { res, method, maxWireBytes } = opts
  const signal = opts.signal ?? undefined
  const status = res.statusCode ?? 0
  const T = getWithholdThresholdBytes()

  if (isBodylessStatus(method, status)) {
    res.destroy()
    return { kind: 'bodyless' }
  }

  const encoding = classifyContentEncoding(res.headers['content-encoding'])
  const declared = declaredLength(res)

  if (declared !== undefined && declared > maxWireBytes) {
    res.destroy()
    return { kind: 'transport_error', reason: 'declared_cap' }
  }
  if (encoding === 'unsupported') {
    res.destroy()
    return { kind: 'transport_error', reason: 'unsupported_encoding' }
  }
  if (encoding === 'identity' && declared !== undefined && declared >= T) {
    res.destroy()
    return { kind: 'oversize', source: 'declared' }
  }

  if (signal?.aborted) {
    res.destroy()
    return { kind: 'stall' }
  }

  return readStreaming({ res, signal, maxWireBytes, encoding, T, declared, method, status })
}

interface StreamArgs {
  res: IncomingMessage
  signal?: AbortSignal
  maxWireBytes: number
  encoding: 'identity' | BodyEncoding
  T: number
  declared?: number
  method: string
  status: number
}

async function readStreaming(args: StreamArgs): Promise<BodyOutcome> {
  const { res, signal, maxWireBytes, encoding, T, declared, method, status } = args
  const chunks: Buffer[] = []
  let wire = 0
  let decoded = 0
  let decodeFailed = false
  let reset = false
  let aborted = Boolean(signal?.aborted)
  let sawSocketError = false

  const onAbort = () => {
    aborted = true
    res.destroy()
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  res.on('aborted', () => {
    aborted = true
  })
  res.on('error', () => {
    sawSocketError = true
    reset = true
  })

  try {
    if (encoding === 'identity') {
      res.pause()
      const outcome = await pullIdentity()
      if (outcome) return outcome
    } else {
      const outcome = await pullDecoded()
      if (outcome) return outcome
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }

  if (aborted || (signal?.aborted && !res.complete)) {
    return { kind: 'stall' }
  }
  if (reset || sawSocketError) {
    return { kind: 'transport_error', reason: 'reset' }
  }

  // Completeness (C-1). A body whose end coincides with an abort is stall.
  if (signal?.aborted || aborted) {
    return { kind: 'stall' }
  }
  const complete = res.complete === true && !res.aborted
  if (!complete) {
    return { kind: 'stall' }
  }

  const buf = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, decoded)
  const classified = utf8OrUnrenderable(buf)
  if (classified.kind !== 'ok') return classified

  const framed = declared !== undefined || hasChunked(res) || encoding !== 'identity'
  const completeness: 'proven' | 'unproven' = framed ? 'proven' : 'unproven'
  // R-1: unproven ok only for identity, 2xx, GET/POST. Anything else, including
  // an unframed close-delimited 402, must fail typed (never ok).
  if (completeness === 'unproven') {
    const m = method.toUpperCase()
    const r1ok =
      encoding === 'identity' && status >= 200 && status < 300 && (m === 'GET' || m === 'POST')
    if (!r1ok) {
      return { kind: 'transport_error', reason: 'parse' }
    }
  }
  return { kind: 'ok', text: classified.text, bytes: classified.bytes, completeness }

  async function pullIdentity(): Promise<BodyOutcome | undefined> {
    return new Promise((resolve, reject) => {
      const finish = (o?: BodyOutcome) => {
        res.removeAllListeners('readable')
        res.removeAllListeners('end')
        resolve(o)
      }
      const onReadable = () => {
        for (;;) {
          const chunk = res.read() as Buffer | null
          if (chunk === null) break
          wire += chunk.length
          if (wire > maxWireBytes) {
            res.destroy()
            finish({ kind: 'transport_error', reason: 'wire_cap' })
            return
          }
          const remaining = T + 1 - decoded
          if (chunk.length >= remaining || decoded + chunk.length >= T) {
            const take = Math.min(chunk.length, Math.max(remaining, 0))
            if (take > 0) {
              chunks.push(chunk.subarray(0, take))
              decoded += take
            }
            res.destroy()
            finish({ kind: 'oversize', source: 'measured' })
            return
          }
          chunks.push(chunk)
          decoded += chunk.length
        }
      }
      res.on('readable', onReadable)
      res.on('end', () => finish(undefined))
      res.on('close', () => finish(undefined))
      res.on('error', (err) => {
        reset = true
        sawSocketError = true
        finish(undefined)
        void err
      })
      if (signal) {
        const abortNow = () => finish({ kind: 'stall' })
        if (signal.aborted) abortNow()
        else signal.addEventListener('abort', abortNow, { once: true })
      }
      onReadable()
    })
  }

  async function pullDecoded(): Promise<BodyOutcome | undefined> {
    const enc = encoding as BodyEncoding
    // Peek first byte of a br stream for the lgwin-24 refusal (Flag 5).
    let decoder: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress
    const first = await peekFirst(res, signal)
    if (first.type === 'abort' || signal?.aborted) {
      res.destroy()
      return { kind: 'stall' }
    }
    // A first-byte RST may fire before peekFirst attaches; readStreaming's
    // error listener already latched reset / sawSocketError.
    if (first.type === 'reset' || reset || sawSocketError) {
      res.destroy()
      return { kind: 'transport_error', reason: 'reset' }
    }
    const firstChunk = first.type === 'chunk' ? first.chunk : undefined
    if (firstChunk && firstChunk.length > 0) {
      if (firstChunk.length > maxWireBytes) {
        res.destroy()
        return { kind: 'transport_error', reason: 'wire_cap' }
      }
      if (enc === 'br') {
        const bits = brotliWindowBits(firstChunk[0]!)
        if (bits > MAX_BROTLI_WINDOW_BITS) {
          res.destroy()
          return { kind: 'transport_error', reason: 'unsupported_encoding' }
        }
      }
    }
    try {
      decoder = decoderFor(enc)
    } catch {
      res.destroy()
      return { kind: 'transport_error', reason: 'unsupported_encoding' }
    }

    return new Promise((resolve) => {
      let finished = false
      const finish = (o?: BodyOutcome) => {
        if (finished) return
        finished = true
        try {
          decoder.destroy()
        } catch {
          // already closed
        }
        res.destroy()
        resolve(o)
      }
      decoder.on('error', () => {
        decodeFailed = true
        finish({ kind: 'decode_failure', encoding: enc })
      })
      decoder.on('data', (chunk: Buffer) => {
        const remaining = T + 1 - decoded
        if (chunk.length >= remaining || decoded + chunk.length >= T) {
          const take = Math.min(chunk.length, Math.max(remaining, 0))
          if (take > 0) {
            chunks.push(chunk.subarray(0, take))
            decoded += take
          }
          finish({ kind: 'oversize', source: 'measured' })
          return
        }
        chunks.push(chunk)
        decoded += chunk.length
      })
      decoder.on('end', () => finish(undefined))

      const writeWire = (chunk: Buffer) => {
        wire += chunk.length
        if (wire > maxWireBytes) {
          finish({ kind: 'transport_error', reason: 'wire_cap' })
          return false
        }
        if (enc === 'br' && wire === chunk.length) {
          // already peeked
        }
        const ok = decoder.write(chunk)
        if (!ok) res.pause()
        return true
      }

      if (firstChunk && firstChunk.length > 0) {
        if (!writeWire(firstChunk)) return
      }

      decoder.on('drain', () => res.resume())
      const endDecoder = () => {
        if (!finished) decoder.end()
      }
      if (res.readableEnded || res.complete) {
        endDecoder()
      } else {
        res.on('data', (chunk: Buffer) => {
          if (finished) return
          writeWire(chunk)
        })
        res.on('end', endDecoder)
        res.on('close', () => {
          if (!finished) endDecoder()
        })
      }
      if (signal) {
        const abortNow = () => finish({ kind: 'stall' })
        if (signal.aborted) abortNow()
        else signal.addEventListener('abort', abortNow, { once: true })
      }
      res.on('error', () => {
        // Origin tag: socket error is reset, never forwarded into the decoder.
        reset = true
        sawSocketError = true
        try {
          decoder.destroy()
        } catch {
          // ignore
        }
        finish({ kind: 'transport_error', reason: 'reset' })
      })
      res.resume()
    })
  }
}

function decoderFor(encoding: BodyEncoding): zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress {
  switch (encoding) {
    case 'gzip':
      return zlib.createGunzip()
    case 'deflate':
      return zlib.createInflate()
    case 'br':
      return zlib.createBrotliDecompress()
  }
}

type PeekFirst =
  | { type: 'chunk'; chunk: Buffer }
  | { type: 'end' }
  | { type: 'reset' }
  | { type: 'abort' }

function peekFirst(res: IncomingMessage, signal?: AbortSignal): Promise<PeekFirst> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (result: PeekFirst) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }
    const onReadable = () => {
      const chunk = res.read() as Buffer | null
      if (chunk && chunk.length > 0) finish({ type: 'chunk', chunk })
    }
    const sock = res.socket
    const onEnd = () => {
      // Node may emit 'end' (and even complete=true) on a close-delimited
      // identity-less body, then the RST error on the next tick. Prefer reset.
      setImmediate(() => {
        if (settled) return
        const err = (res as { errored?: Error | null }).errored || (sock as { errored?: Error | null } | undefined)?.errored
        finish(err ? { type: 'reset' } : { type: 'end' })
      })
    }
    const onReset = () => finish({ type: 'reset' })
    const onClose = () => {
      setImmediate(() => {
        if (settled) return
        const err = (res as { errored?: Error | null }).errored || (sock as { errored?: Error | null } | undefined)?.errored
        if (err) finish({ type: 'reset' })
        else if (res.readableEnded || res.complete) finish({ type: 'end' })
        else finish({ type: 'reset' })
      })
    }
    const onAbort = () => finish({ type: 'abort' })
    const cleanup = () => {
      res.off('readable', onReadable)
      res.off('end', onEnd)
      res.off('close', onClose)
      res.off('error', onReset)
      sock?.off('error', onReset)
      signal?.removeEventListener('abort', onAbort)
    }
    if (signal?.aborted) {
      finish({ type: 'abort' })
      return
    }
    const alreadyErr = (res as { errored?: Error | null }).errored
    if (alreadyErr || (res.destroyed && !res.readableEnded && !res.complete)) {
      finish({ type: 'reset' })
      return
    }
    if (res.readableEnded || res.complete) {
      const leftover = res.read() as Buffer | null
      if (leftover && leftover.length > 0) finish({ type: 'chunk', chunk: leftover })
      else finish({ type: 'end' })
      return
    }
    res.pause()
    res.on('readable', onReadable)
    res.on('end', onEnd)
    // close without end is a drop/reset, not a clean end (C-3 / ST-4).
    res.on('close', onClose)
    res.on('error', onReset)
    sock?.on('error', onReset)
    signal?.addEventListener('abort', onAbort, { once: true })
    const already = res.read() as Buffer | null
    if (already && already.length > 0) {
      finish({ type: 'chunk', chunk: already })
    }
  })
}

/**
 * A WHATWG ReadableStream that caps at T decoded bytes and maxWireBytes, and
 * errors (never a clean end) once either cap is crossed, or if the body ends
 * unframed with an abort (C-14, C-1).
 */
export function boundedWebStream(
  outcomePromise: Promise<BodyOutcome>,
  textWhenOk?: { current?: string },
): ReadableStream<Uint8Array> {
  const T = getWithholdThresholdBytes()
  return new ReadableStream({
    async start(controller) {
      const outcome = await outcomePromise
      if (outcome.kind === 'ok') {
        const bytes = Buffer.from(outcome.text, 'utf8')
        if (bytes.length > 0) controller.enqueue(new Uint8Array(bytes))
        controller.close()
        if (textWhenOk) textWhenOk.current = outcome.text
        return
      }
      if (outcome.kind === 'bodyless') {
        controller.close()
        return
      }
      controller.error(new BodyReadError(
        outcome.kind === 'decode_failure' || outcome.kind === 'stall' || outcome.kind === 'transport_error'
          ? outcome
          : { kind: 'transport_error', reason: 'parse' },
        outcome.kind === 'oversize' ? `response body exceeded ${T} decoded bytes` : outcome.kind,
      ))
    },
  })
}

export async function readBodyOutcome(response: Response): Promise<BodyOutcome> {
  const attached = peekAttachedOutcome(response)
  if (attached) return attached
  const rec = response as unknown as Record<symbol, Promise<BodyOutcome> | undefined>
  const pending = rec[BODY_OUTCOME_PENDING]
  if (pending) {
    const outcome = await pending
    attachOutcome(response, outcome)
    return outcome
  }
  // Test / non-connector WHATWG bodies (the production connector always
  // attaches a pending outcome). Still capped at T, never a second reader in
  // the handlers themselves.
  const outcome = await readWhatwgBody(response)
  attachOutcome(response, outcome)
  return outcome
}

async function readWhatwgBody(response: Response): Promise<BodyOutcome> {
  const T = getWithholdThresholdBytes()
  if (!response.body) return { kind: 'bodyless' }
  const status = response.status
  // A WHATWG Response cannot carry a 204/205/304 body.
  if (status === 204 || status === 205 || status === 304) return { kind: 'bodyless' }
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let decoded = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      const remaining = T + 1 - decoded
      if (value.byteLength >= remaining || decoded + value.byteLength >= T) {
        return { kind: 'oversize', source: 'measured' }
      }
      chunks.push(Buffer.from(value))
      decoded += value.byteLength
    }
  } catch (error) {
    const name = error instanceof Error ? error.name : ''
    if (name === 'AbortError' || /abort/i.test(String((error as Error)?.message ?? error))) {
      return { kind: 'stall' }
    }
    return { kind: 'decode_failure', encoding: 'gzip' }
  } finally {
    await reader.cancel().catch(() => undefined)
    try {
      reader.releaseLock()
    } catch {
      // already released
    }
  }
  const buf = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks)
  const classified = utf8OrUnrenderable(buf)
  if (classified.kind !== 'ok') return classified
  return { ...classified, completeness: 'proven' }
}

void Readable
void pipeline
