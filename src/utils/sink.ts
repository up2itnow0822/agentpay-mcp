/**
 * The single redacting output sink (pay-2b round 3, SO f9fa2539).
 *
 * Every user-visible string — MCP tool results, stderr logs, CLI output —
 * passes through {@link safeText}, which applies {@link redactSecrets}.
 * tests/output-sink.test.ts fails the build if any file in src/ or examples/
 * writes output without going through this module.
 */
import { format } from 'node:util'
import * as viemAccounts from 'viem/accounts'
import { runScrubWithBounds, ScrubBudgetExceededError } from './scrub-pipeline.js'
import { maskSensitiveTextFields } from './sink-sensitive-text.js'
import {
  REDACTION_GUARD_ERROR_TEXT,
  SCRUB_BUDGET_PLACEHOLDER,
  SCRUB_MID_PASS_CHECK_BYTES,
  TEXT_OUTPUT_MAX_BYTES,
  type ScrubDeadlineCtx,
} from './scrub-bounds.js'

export { ScrubBudgetExceededError } from './scrub-pipeline.js'
export {
  PRE_SCRUB_CAP_BYTES,
  PRE_SCRUB_CUT_MARKER,
  PRE_SCRUB_TAIL_DROP_BYTES,
  SCRUB_BUDGET_PLACEHOLDER,
  REDACTION_GUARD_ERROR_TEXT,
  TEXT_OUTPUT_MAX_BYTES,
  _setScrubNowForTests,
} from './scrub-bounds.js'

let bip39: Set<string> | null | undefined
/** The BIP-39 English wordlist viem ships; null if unavailable (e.g. a test mock). */
function bip39Words(): Set<string> | null {
  if (bip39 !== undefined) return bip39
  try {
    const list = (viemAccounts as { english?: readonly string[] }).english
    bip39 = Array.isArray(list) && list.length === 2048 ? new Set(list) : null
  } catch {
    bip39 = null
  }
  return bip39
}

// BEGIN redact-core (vendored verbatim into examples/value-packs/shared/redact.ts;
// tests/output-sink.test.ts fails if the copies drift)
type Env = Record<string, string | undefined>

const SECRET_ENV_NAME =
  /(KEY|TOKEN|SECRET|PASSWORD|AUTH|PAT|PASSPHRASE|MNEMONIC|SEED|SEED_PHRASE|CREDENTIALS)$/i
const ALWAYS_SECRET_ENV = ['RPC_URL', 'AGENT_PRIVATE_KEY']
const MIN_SECRET_LEN = 8
const SECRET_QUERY_PARAM =
  /^(key|apikey|api_key|api-key|x-api-key|api_key|token|access[-_]?token|client[-_]?secret|auth|secret|password|signature|sig|credentials)$/i
const HASH_LABEL_LOOKBACK = 40

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** R1: every configured secret value, verbatim (with and without 0x, any hex case). */
function secretValues(env: Env): string[] {
  const values = new Set<string>()
  for (const [name, raw] of Object.entries(env)) {
    if (!raw || (!ALWAYS_SECRET_ENV.includes(name) && !SECRET_ENV_NAME.test(name))) continue
    const v = raw.trim()
    if (v.length < MIN_SECRET_LEN) continue
    values.add(v)
    if (raw !== v && raw.length >= MIN_SECRET_LEN) values.add(raw)
    if (/^0x[0-9a-fA-F]+$/.test(v)) values.add(v.slice(2))
  }
  // Longest first so a value that contains another is removed whole.
  return [...values].sort((a, b) => b.length - a.length)
}

/**
 * R3/S3: reduce a credential-bearing URL to scheme://host:port. Userinfo is
 * never kept; path and query are masked. URLs without credentials pass through.
 */
function redactUrl(url: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return url
  }
  const hasUserinfo = parsed.username !== '' || parsed.password !== '' || /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(url)
  // An API-key-shaped path segment (Alchemy, Infura, QuickNode): 20+ token
  // characters mixing letters and digits, or any 32+ token-character run
  // (digit-only or letter-only keys). Ordinary slugs (`paid-during-outage`)
  // are shorter or contain no digits, and pass through.
  const pathSegs = parsed.pathname.split('/').filter(Boolean)
  const longSegment = pathSegs.some(
    (seg, i) =>
      /^[A-Za-z0-9_-]{32,}$/.test(seg) ||
      (/^[A-Za-z0-9_-]{20,}$/.test(seg) && /[0-9]/.test(seg) && /[A-Za-z]/.test(seg)) ||
      (['v2', 'v3', 'ws'].includes(pathSegs[i - 1]?.toLowerCase() ?? '') &&
        /^[A-Za-z0-9_-]{8,}$/.test(seg) &&
        ((/[0-9]/.test(seg) && /[A-Za-z]/.test(seg)) || seg.length >= 16))
  )
  const secretQuery = [...parsed.searchParams.keys()].some((k) => SECRET_QUERY_PARAM.test(k))
  if (!hasUserinfo && !longSegment && !secretQuery) return url
  const port = parsed.port ? `:${parsed.port}` : ''
  return `${parsed.protocol}//${parsed.hostname}${port}/[redacted]`
}

// `[` ends a URL too, so an earlier `[redacted]` never hides a key path from R3.
// No leading \b: `abhttps://…` must match in the first pass too (R7 idempotence).
// Hex-bounded, not \b-bounded: ANSI codes (`\x1b[0m`) end in a word char.
const HEX64_RE = /(?<![0-9a-fA-F])(0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])/g
const SPLIT_HEX64_RE =
  /(?:^|(?<=[\s(,]))(?:0x)?(?:[0-9a-fA-F]{2}(?:[ \t\u00a0]+)){31}[0-9a-fA-F]{2}(?![0-9a-fA-F])/gi
const SPLIT_HEX32_PAIR_RE =
  /(?:^|(?<=[\s(,=]))(?:0x)?[0-9a-fA-F]{32}(?:[ \t\u00a0]+)[0-9a-fA-F]{32}(?![0-9a-fA-F])/gi
const TX_HASH_LABEL =
  /\b(?:txHash|tx_hash|transactionHash|blockHash|block|hash|tx)\s*:\s*$/i
const JSON_TX_HASH_VALUE =
  /"(?:[A-Za-z0-9_]*(?:txHash|tx_hash|transactionHash|blockHash)|hash|tx|block)"\s*:\s*"(?:0x)?$/i
const HTTP_REDACT_HEADER_NAMES = [
  'authorization',
  'proxy-authorization',
  'x-auth-token',
  'x-api-key',
  'api-key',
  'x-payment',
  'x-payment-response',
  'cookie',
  'cookie2',
  'set-cookie',
] as const
const HTTP_HEADER_NAME_ALT = HTTP_REDACT_HEADER_NAMES.join('|')
const HTTP_HEADER_COOKIE_ONLY = 'cookie'
const HTTP_HEADER_SET_COOKIE = 'set-cookie'
const HTTP_HEADER_COOKIE_PAIR_ALT = `${HTTP_HEADER_COOKIE_ONLY}|${HTTP_HEADER_SET_COOKIE}`
const HTTP_HEADER_NON_COOKIE_ALT = HTTP_REDACT_HEADER_NAMES.filter(
  (n) => n !== 'cookie' && n !== 'set-cookie'
).join('|')
const COOKIE_HEADER_LINE_RE = new RegExp(
  `(?<!set-)(?<![a-zA-Z0-9])(${HTTP_HEADER_COOKIE_ONLY})(\\s*[:=]\\s*)([^\\r\\n]*)`,
  'gi'
)
const JSON_EMBEDDED_COOKIE_LINE_RE = new RegExp(
  `(?:\\\\r\\\\n|\\\\n)\\s*(${HTTP_HEADER_COOKIE_ONLY})(\\s*[:=]\\s*)((?:[^"\\\\]|\\\\.)*)`,
  'gi'
)
const SET_COOKIE_HEADER_LINE_RE = new RegExp(
  `\\b(${HTTP_HEADER_SET_COOKIE})(\\s*[:=]\\s*)([^\\r\\n]*)`,
  'gi'
)
const HEADER_RE = new RegExp(
  `\\b(${HTTP_HEADER_NON_COOKIE_ALT})(\\s*[:=]\\s*)([^\\r\\n]*)`,
  'gi'
)
const CLI_SENSITIVE_FLAG_RE =
  /\B--(?:access[-_]?token|api[-_]?key|client[-_]?secret|password|secret|x[-_]?api[-_]?key)(?:=|\s+)([^\s"'`,]+)/gi
const JSON_HEADER_RE = new RegExp(
  `"(${HTTP_HEADER_NAME_ALT})"\\s*:\\s*"([^"]*)"`,
  'gi'
)
const SINGLE_QUOTED_HEADER_RE = new RegExp(
  `'(${HTTP_HEADER_NON_COOKIE_ALT})'\\s*:\\s*'[^']*'`,
  'gi'
)
const SINGLE_QUOTED_COOKIE_HEADER_RE = new RegExp(
  `'(${HTTP_HEADER_COOKIE_ONLY})'\\s*:\\s*[^\\r\\n]*`,
  'gi'
)
const SINGLE_QUOTED_SET_COOKIE_HEADER_RE = new RegExp(
  `'(${HTTP_HEADER_SET_COOKIE})'\\s*:\\s*([^\\r\\n]*)`,
  'gi'
)
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi
function utf8LenRange(text: string, from: number, to: number): number {
  for (let k = from; k < to; k++) {
    if (text.charCodeAt(k) > 0x7f) return Buffer.byteLength(text.slice(from, to), 'utf8')
  }
  return to - from
}

function makeMidPassTick(ctx: ScrubDeadlineCtx | undefined): (bytes: number) => void {
  let nextCheck = SCRUB_MID_PASS_CHECK_BYTES
  return (bytes: number): void => {
    if (!ctx?.checkMidPass) return
    if (bytes >= nextCheck) {
      ctx.checkMidPass(bytes)
      nextCheck = (Math.floor(bytes / SCRUB_MID_PASS_CHECK_BYTES) + 1) * SCRUB_MID_PASS_CHECK_BYTES
    }
  }
}

function isJsRegexSpace(code: number): boolean {
  return (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 11 ||
    code === 12 ||
    code === 13 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  )
}

function isUrlEndChar(code: number): boolean {
  if (isJsRegexSpace(code)) return true
  return (
    code === 0x22 ||
    code === 0x27 ||
    code === 0x3c ||
    code === 0x3e ||
    code === 0x60 ||
    code === 0x29 ||
    code === 0x5b ||
    code === 0x5d
  )
}

function schemeLengthBeforeColonSlash(text: string, colon: number): number {
  // Look behind `://` for http, https, ws, or wss (ASCII, case-insensitive).
  if (colon >= 5) {
    const a = text.charCodeAt(colon - 5) | 32
    const b = text.charCodeAt(colon - 4) | 32
    const c = text.charCodeAt(colon - 3) | 32
    const d = text.charCodeAt(colon - 2) | 32
    const e = text.charCodeAt(colon - 1) | 32
    if (a === 104 && b === 116 && c === 116 && d === 112 && e === 115) return 5 // https
  }
  if (colon >= 4) {
    const a = text.charCodeAt(colon - 4) | 32
    const b = text.charCodeAt(colon - 3) | 32
    const c = text.charCodeAt(colon - 2) | 32
    const d = text.charCodeAt(colon - 1) | 32
    if (a === 104 && b === 116 && c === 116 && d === 112) return 4 // http
  }
  if (colon >= 3) {
    const a = text.charCodeAt(colon - 3) | 32
    const b = text.charCodeAt(colon - 2) | 32
    const c = text.charCodeAt(colon - 1) | 32
    if (a === 119 && b === 115 && c === 115) return 3 // wss
  }
  if (colon >= 2) {
    const a = text.charCodeAt(colon - 2) | 32
    const b = text.charCodeAt(colon - 1) | 32
    if (a === 119 && b === 115) return 2 // ws
  }
  return 0
}

function redactUrlsLinear(text: string, ctx?: ScrubDeadlineCtx): string {
  const tick = makeMidPassTick(ctx)
  const parts: string[] = []
  let i = 0
  let bytes = 0
  const len = text.length
  const advance = (to: number, atBoundary: boolean): void => {
    bytes += utf8LenRange(text, i, to)
    i = to
    if (atBoundary) tick(bytes)
  }
  while (i < len) {
    const found = text.indexOf('://', i)
    if (found < 0) {
      parts.push(text.slice(i))
      break
    }
    const schemeLen = schemeLengthBeforeColonSlash(text, found)
    if (schemeLen === 0) {
      parts.push(text.slice(i, found + 3))
      advance(found + 3, true)
      continue
    }
    const start = found - schemeLen
    if (start > i) parts.push(text.slice(i, start))
    if (start > i) {
      bytes += utf8LenRange(text, i, start)
      i = start
    }
    let end = found + 3
    while (end < len && !isUrlEndChar(text.charCodeAt(end))) end++
    parts.push(redactUrl(text.slice(start, end)))
    advance(end, true)
  }
  return parts.join('')
}

function isUserFirst(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 46 ||
    code === 95 ||
    code === 45
  )
}

function isUserinfoLeftBoundary(text: string, userStart: number): boolean {
  if (userStart === 0) return true
  const c = text.charCodeAt(userStart - 1)
  if (isJsRegexSpace(c)) return true
  return c === 44 || c === 59 || c === 34 || c === 39 || c === 96 // , ; " ' `
}

function isPassChar(code: number): boolean {
  if (code === 64) return false // @
  if (isJsRegexSpace(code)) return false
  // '"`,;()
  return code !== 39 && code !== 34 && code !== 96 && code !== 44 && code !== 59 && code !== 40 && code !== 41
}

function isHostFirst(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isHostRest(code: number): boolean {
  return isHostFirst(code) || code === 46 || code === 45
}

function redactUserinfoLinear(text: string, ctx?: ScrubDeadlineCtx): string {
  const tick = makeMidPassTick(ctx)
  const parts: string[] = []
  let i = 0
  let bytes = 0
  const len = text.length
  const advance = (to: number, atBoundary: boolean): void => {
    bytes += utf8LenRange(text, i, to)
    i = to
    if (atBoundary) tick(bytes)
  }
  while (i < len) {
    const colon = text.indexOf(':', i)
    if (colon < 0) {
      parts.push(text.slice(i))
      break
    }
    let userStart = colon
    while (userStart > i && isUserFirst(text.charCodeAt(userStart - 1)) && colon - (userStart - 1) <= 64) {
      userStart--
    }
    const userLen = colon - userStart
    const leftOk = userLen >= 1 && userLen <= 64 && isUserinfoLeftBoundary(text, userStart)
    let passEnd = -1
    let hostEnd = -1
    if (leftOk) {
      let p = colon + 1
      const passLimit = Math.min(len, p + 256)
      while (p < passLimit && isPassChar(text.charCodeAt(p))) p++
      const passLen = p - (colon + 1)
      if (passLen >= 1 && passLen <= 256 && p < len && text.charCodeAt(p) === 64) {
        const hostStart = p + 1
        if (hostStart < len && isHostFirst(text.charCodeAt(hostStart))) {
          let h = hostStart + 1
          const hostLimit = hostStart + 254
          while (h < len && h < hostLimit && isHostRest(text.charCodeAt(h))) h++
          passEnd = p
          hostEnd = h
        }
      }
    }
    if (hostEnd < 0) {
      parts.push(text.slice(i, colon + 1))
      advance(colon + 1, true)
      continue
    }
    if (userStart > i) parts.push(text.slice(i, userStart))
    if (userStart > i) {
      bytes += utf8LenRange(text, i, userStart)
      i = userStart
    }
    const user = text.slice(userStart, colon)
    const host = text.slice(passEnd + 1, hostEnd)
    parts.push(`${user}:[redacted]@${host}`)
    advance(hostEnd, true)
  }
  return parts.join('')
}

/** R6: JWT-shaped tokens (three base64url segments; header segment starts with eyJ). */
const JWT_RE = /eyJ[A-Za-z0-9_-]*(?:\s*\.\s*)[A-Za-z0-9_-]+(?:\s*\.\s*)[A-Za-z0-9_-]+/g
// Any whitespace between words (incl. NBSP), so a mnemonic split across lines still matches.
const WORD_RUN_RE =
  /(?:\d+[.)]\s*)?[a-zA-Z]{3,8}(?:(?:[ \t\r\n\u00a0]+(?:\d+[.)]\s*)?)[a-zA-Z]{3,8}){11,23}\b/g
const COMMA_MNEMONIC_RE =
  /\b(?:[a-zA-Z]{3,8}\s*,\s*){11,}[a-zA-Z]{3,8}\b/g
const JSON_ARRAY_MNEMONIC_RE =
  /\[("(?:\\.|[^"\\])*"(?:\s*,\s*"(?:\\.|[^"\\])*"){11,})\]/g

function mnemonicWords(run: string): string[] {
  return run
    .split(/[ \t\r\n\u00a0]+/)
    .filter((w) => w.length > 0 && !/^\d+[.)]?$/.test(w))
    .map((w) => w.toLowerCase())
}

function hexHashExempt(offset: number, whole: string): boolean {
  const before = whole.slice(Math.max(0, offset - HASH_LABEL_LOOKBACK), offset)
  if (TX_HASH_LABEL.test(before)) return true
  const jsonBefore = whole.slice(Math.max(0, offset - 64), offset)
  return JSON_TX_HASH_VALUE.test(jsonBefore)
}

const SET_COOKIE_ATTR = /^(?:Path|Domain|Expires|Max-Age|SameSite)$/i
const SET_COOKIE_FLAG = /^(?:HttpOnly|Secure)$/i

function splitFoldedSetCookieHeaderValue(raw: string): string[] {
  const chunks: string[] = []
  let start = 0
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== ',') continue
    const tail = raw.slice(i + 1).trimStart()
    if (/^[A-Za-z0-9_-]+\s*=/.test(tail)) {
      chunks.push(raw.slice(start, i).trim())
      start = i + 1
    }
  }
  chunks.push(raw.slice(start).trim())
  return chunks
}

/** Mask the first cookie-pair on Set-Cookie; keep declared attributes; mask later name=value pairs. */

/** Fast path: a; b; c... where every segment is the same cookie-name=value (no attrs/flags). */
function redactUniformCookiePairs(raw: string): string | null {
  const n = raw.length
  let i = 0
  while (i < n && (raw.charCodeAt(i) === 32 || raw.charCodeAt(i) === 9 || raw[i] === ';')) i++
  if (i >= n) return null
  const firstStart = i
  while (i < n && raw[i] !== ';') i++
  const first = raw.slice(firstStart, i).trim()
  const eq = first.indexOf('=')
  if (eq < 0) return null
  const name = first.slice(0, eq).trim()
  if (!name || SET_COOKIE_ATTR.test(name) || SET_COOKIE_FLAG.test(name)) return null
  let count = 1
  while (i < n) {
    while (i < n && (raw.charCodeAt(i) === 32 || raw.charCodeAt(i) === 9 || raw[i] === ';')) i++
    if (i >= n) break
    const start = i
    while (i < n && raw[i] !== ';') i++
    const seg = raw.slice(start, i).trim()
    if (!seg) continue
    const e = seg.indexOf('=')
    if (e < 0) return null
    if (seg.slice(0, e).trim() !== name) return null
    if (SET_COOKIE_ATTR.test(name)) return null
    count++
  }
  // Second pass: keep the already-masked string (no 1MiB rebuild).
  if (first.slice(eq + 1).trim() === '[redacted]') {
    let allMasked = true
    // We already verified every later segment is name=...; check values.
    // Re-scan values only; cheap compared to allocating the output again.
    let j = firstStart
    let k = 0
    while (k < count) {
      while (j < n && (raw.charCodeAt(j) === 32 || raw.charCodeAt(j) === 9 || raw[j] === ';')) j++
      const s = j
      while (j < n && raw[j] !== ';') j++
      const seg = raw.slice(s, j).trim()
      if (!seg) continue
      if (seg.slice(seg.indexOf('=') + 1) !== '[redacted]') { allMasked = false; break }
      k++
    }
    if (allMasked) return raw
  }
  const unit = `${name}=[redacted]`
  return count === 1 ? unit : (unit + '; ').repeat(count - 1) + unit
}

function setCookieValueAlreadyRedacted(raw: string): boolean {
  let i = 0
  const n = raw.length
  let sawPair = false
  while (i < n) {
    while (i < n && (raw.charCodeAt(i) === 32 || raw.charCodeAt(i) === 9 || raw[i] === ';')) i++
    if (i >= n) break
    const start = i
    while (i < n && raw[i] !== ';') i++
    const seg = raw.slice(start, i).trim()
    if (!seg) continue
    const eq = seg.indexOf('=')
    if (eq < 0) {
      if (!SET_COOKIE_FLAG.test(seg) && seg !== '[redacted]') return false
      continue
    }
    const name = seg.slice(0, eq).trim()
    const val = seg.slice(eq + 1)
    if (SET_COOKIE_ATTR.test(name)) continue
    if (val !== '[redacted]') return false
    sawPair = true
  }
  return sawPair
}

function redactSetCookieHeaderValue(raw: string): string {
  // Comma-folded cookies must be split before any uniform / already-redacted shortcut.
  if (raw.includes(',') && /=/.test(raw)) {
    return splitFoldedSetCookieHeaderValue(raw).map((c) => redactOneSetCookieChunk(c)).join(', ')
  }
  const uniform = redactUniformCookiePairs(raw)
  if (uniform !== null) return uniform
  if (setCookieValueAlreadyRedacted(raw)) return raw
  return redactOneSetCookieChunk(raw)
}

function redactOneSetCookieChunk(raw: string): string {
  const out: string[] = []
  let i = 0
  const n = raw.length
  let first = true
  while (i < n) {
    while (i < n && (raw.charCodeAt(i) === 32 || raw.charCodeAt(i) === 9 || raw[i] === ';')) i++
    if (i >= n) break
    const start = i
    while (i < n && raw[i] !== ';') i++
    const seg = raw.slice(start, i).trim()
    if (!seg) continue
    const eq = seg.indexOf('=')
    if (first) {
      first = false
      if (eq >= 0) out.push(`${seg.slice(0, eq).trim()}=[redacted]`)
      else out.push('[redacted]')
      continue
    }
    if (eq < 0) {
      out.push(SET_COOKIE_FLAG.test(seg) ? seg : '[redacted]')
      continue
    }
    const name = seg.slice(0, eq).trim()
    const val = seg.slice(eq + 1)
    if (SET_COOKIE_ATTR.test(name)) out.push(`${name}=${val}`)
    else out.push(`${name}=[redacted]`)
  }
  return out.length === 0 ? '[redacted]' : out.join('; ')
}

function redactCliSensitiveFlagsLinear(text: string): string {
  const flags = [
    '--access-token',
    '--access_token',
    '--api-key',
    '--api_key',
    '--client-secret',
    '--client_secret',
    '--password',
    '--secret',
    '--x-api-key',
    '--x_api_key',
  ] as const
  const nextAt: number[] = flags.map(() => 0)
  const parts: string[] = []
  let i = 0
  const isFlagPrefix = (at: number): boolean => {
    if (at <= 0) return false
    const before = text[at - 1]!
    return /[A-Za-z0-9_-]/.test(before) || before === '-'
  }
  const findFlagFrom = (flagIdx: number, from: number): number => {
    if (nextAt[flagIdx]! < 0) return -1
    let start = Math.max(from, nextAt[flagIdx]!)
    const flag = flags[flagIdx]!
    while (start < text.length) {
      const at = text.indexOf(flag, start)
      if (at < 0) {
        nextAt[flagIdx] = -1
        return -1
      }
      if (isFlagPrefix(at)) {
        start = at + flag.length
        continue
      }
      nextAt[flagIdx] = at
      return at
    }
    nextAt[flagIdx] = -1
    return -1
  }
  while (i < text.length) {
    let best = -1
    let bestFlag: (typeof flags)[number] | null = null
    for (let f = 0; f < flags.length; f++) {
      const at = findFlagFrom(f, i)
      if (at >= 0 && (best < 0 || at < best)) {
        best = at
        bestFlag = flags[f]!
      }
    }
    if (best < 0 || bestFlag === null) {
      parts.push(text.slice(i))
      break
    }
    let valStart = best + bestFlag.length
    if (text[valStart] === '=') {
      valStart++
    } else if (text[valStart] === ' ' || text[valStart] === '\t') {
      valStart++
      while (valStart < text.length && (text[valStart] === ' ' || text[valStart] === '\t')) valStart++
    } else {
      parts.push(text.slice(i, best + bestFlag.length))
      i = best + bestFlag.length
      continue
    }
    let valEnd = valStart
    while (valEnd < text.length && !/[\s"'`,]/.test(text[valEnd]!)) valEnd++
    if (valEnd > valStart) {
      parts.push(text.slice(i, valStart), '[redacted]')
      i = valEnd
    } else {
      parts.push(text.slice(i, best + bestFlag.length))
      i = best + bestFlag.length
    }
  }
  return parts.join('')
}

function redactJwtLinear(text: string): string {
  if (!text.includes('eyJ') && !text.includes('eyj') && !text.includes('EYJ') && !text.includes('Eyj')) return text
  let out = ''
  let i = 0
  const len = text.length
  const isSeg = (ch: string) => {
    const c = ch.charCodeAt(0)
    return (
      (c >= 48 && c <= 57) ||
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      c === 45 ||
      c === 95
    )
  }
  while (i < len) {
    if (text.slice(i, i + 3).toLowerCase() !== 'eyj') {
      out += text[i]
      i++
      continue
    }
    let j = i + 3
    while (j < len && isSeg(text[j]!)) j++
    while (j < len && text[j] === ' ') j++
    if (j >= len || text[j] !== '.') {
      out += text.slice(i, j)
      i = j
      continue
    }
    const afterFirstDot = j + 1
    j = afterFirstDot
    while (j < len && text[j] === ' ') j++
    let j2 = j
    while (j2 < len && isSeg(text[j2]!)) j2++
    while (j2 < len && text[j2] === ' ') j2++
    if (j2 >= len || text[j2] !== '.') {
      out += text.slice(i, j2)
      i = j2
      continue
    }
    j2++
    while (j2 < len && text[j2] === ' ') j2++
    let j3 = j2
    while (j3 < len && isSeg(text[j3]!)) j3++
    if (j3 > i + 10) {
      out += '[redacted-jwt]'
      i = j3
    } else {
      out += text.slice(i, j3 > i ? j3 : i + 3)
      i = j3 > i ? j3 : i + 3
    }
  }
  return out
}

function redactHeaderArrayBracketBody(body: string, headerName: string): string {
  const setCookie = headerName.toLowerCase() === 'set-cookie'
  return body.replace(/'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"/g, (match, sq: string, dq: string) => {
    const raw =
      sq !== undefined
        ? sq.replace(/\\'/g, "'").replace(/\\\\/g, '\\')
        : dq.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    const redacted = setCookie ? redactSetCookieHeaderValue(raw) : '[redacted]'
    if (sq !== undefined) return `'${redacted}'`
    return `"${redacted}"`
  })
}

/** R5: a run of 12–24 BIP-39 words (12/15/18/21/24) is masked. */
function isMnemonicWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 0xa0
}
function isMnemonicLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}
function isMnemonicDigit(code: number): boolean {
  return code >= 48 && code <= 57
}

function redactMnemonics(text: string): string {
  const BIP39 = bip39Words()
  const wordStarts: number[] = []
  const wordEnds: number[] = []
  const wordVals: string[] = []
  const len = text.length
  let i = 0
  while (i < len) {
    const code = text.charCodeAt(i)
    if (isMnemonicWs(code)) {
      i++
      continue
    }
    let k = i
    if (isMnemonicDigit(code)) {
      while (k < len && isMnemonicDigit(text.charCodeAt(k))) k++
      if (k < len && (text[k] === '.' || text[k] === ')')) {
        k++
        let s = k
        while (s < len && isMnemonicWs(text.charCodeAt(s))) s++
        let w = s
        while (w < len && isMnemonicLetter(text.charCodeAt(w))) w++
        if (w > s && w - s >= 3 && w - s <= 8) {
          wordStarts.push(i)
          wordEnds.push(w)
          wordVals.push(text.slice(s, w).toLowerCase())
          i = w
          continue
        }
      }
    }
    if (isMnemonicLetter(code)) {
      let w = i
      while (w < len && isMnemonicLetter(text.charCodeAt(w))) w++
      if (w - i >= 3 && w - i <= 8) {
        wordStarts.push(i)
        wordEnds.push(w)
        wordVals.push(text.slice(i, w).toLowerCase())
      }
      i = w
      continue
    }
    i++
  }

  const linked = (idx: number): boolean => {
    if (idx + 1 >= wordStarts.length) return false
    const from = wordEnds[idx]!
    const to = wordStarts[idx + 1]!
    if (to <= from) return false
    for (let p = from; p < to; p++) {
      if (!isMnemonicWs(text.charCodeAt(p))) return false
    }
    return true
  }

  const shouldRedact = (fromIdx: number, toIdx: number): boolean => {
    if (!BIP39) return [12, 15, 18, 21, 24].includes(toIdx - fromIdx + 1)
    let streak = 0
    for (let w = fromIdx; w <= toIdx; w++) {
      streak = BIP39.has(wordVals[w]!) ? streak + 1 : 0
      if (streak >= 12) return true
    }
    return false
  }

  const parts: string[] = []
  let lastEmit = 0
  const emitUpTo = (pos: number) => {
    if (pos > lastEmit) {
      parts.push(text.slice(lastEmit, pos))
      lastEmit = pos
    }
  }

  let iWord = 0
  while (iWord < wordVals.length) {
    let j = iWord
    while (j + 1 < wordVals.length && linked(j) && j - iWord < 23) j++
    const count = j - iWord + 1
    if (count >= 12) {
      const to = iWord + Math.min(count, 24) - 1
      const start = wordStarts[iWord]!
      const end = wordEnds[to]!
      emitUpTo(start)
      parts.push(shouldRedact(iWord, to) ? '[redacted-mnemonic]' : text.slice(start, end))
      lastEmit = end
      iWord = to + 1
    } else {
      iWord++
    }
  }
  emitUpTo(len)
  return parts.join('')
}

/**
 * Strip secrets from text before it is shown to anyone. Rules, in order:
 *  R1 configured secret env values verbatim (RPC_URL, AGENT_PRIVATE_KEY, and
 *     any *KEY/*TOKEN/*SECRET/*PASSWORD/*AUTH), before any exemption (S2)
 *  R2 viem's `URL: <endpoint>` field
 *  R3 credential-bearing URLs reduced to scheme://host:port (S3)
 *  R4 bare 32-byte hex unless labelled as a tx/block hash
 *  R5 BIP-39 mnemonics
 *  R6 Authorization / X-PAYMENT / cookie headers, bearer tokens, and JWTs
 *  R7 idempotent, total (never throws), linear-time patterns
 * Public addresses, tx hashes and the deployment identity are not secrets.
 */

function startsQuotedHeaderName(text: string, i: number, quote: '"' | "'", name: string): boolean {
  const n = name.length
  if (i + 1 + n + 1 > text.length) return false
  if (text[i] !== quote || text[i + 1 + n] !== quote) return false
  return text.slice(i + 1, i + 1 + n).toLowerCase() === name
}

function findMatchingBracket(text: string, openIdx: number): number {
  let depth = 0
  let inStr: '"' | "'" | null = null
  let esc = false
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i]!
    if (inStr) {
      if (esc) {
        esc = false
        continue
      }
      if (ch === '\\') {
        esc = true
        continue
      }
      if (ch === inStr) inStr = null
      continue
    }
    if (ch === '"' || ch === "'") {
      inStr = ch
      continue
    }
    if (ch === '[') depth++
    else if (ch === ']') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/** Bounded single-pass scan for "cookie"|"set-cookie": [ ... ] (and single-quoted forms). */
function redactQuotedCookieArrays(text: string, quote: '"' | "'"): string {
  const names = ['set-cookie', 'cookie'] as const
  const parts: string[] = []
  let i = 0
  while (i < text.length) {
    const q = text.indexOf(quote, i)
    if (q < 0) {
      parts.push(text.slice(i))
      break
    }
    let name: (typeof names)[number] | null = null
    for (const candidate of names) {
      if (startsQuotedHeaderName(text, q, quote, candidate)) {
        name = candidate
        break
      }
    }
    if (name === null) {
      parts.push(text.slice(i, q + 1))
      i = q + 1
      continue
    }
    const afterName = q + quote.length + name.length + quote.length
    let j = afterName
    while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++
    if (text[j] !== ':') {
      parts.push(text.slice(i, afterName))
      i = afterName
      continue
    }
    j++
    while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++
    if (text[j] !== '[') {
      parts.push(text.slice(i, j))
      i = j
      continue
    }
    const close = findMatchingBracket(text, j)
    if (close < 0) {
      parts.push(text.slice(i))
      break
    }
    const body = text.slice(j, close + 1)
    const already = body.includes('[redacted]')
    const rendered = already ? body : redactHeaderArrayBracketBody(body, name)
    const mid = quote === '"' ? `:${rendered}` : `: ${rendered}`
    const originalName = text.slice(q + 1, afterName - 1)
    parts.push(text.slice(i, q), `${quote}${originalName}${quote}${mid}`)
    i = close + 1
  }
  return parts.join('')
}

export function redactSecrets(
  text: string,
  env: Env = process.env,
  opts: { errorContext?: boolean } = {},
  ctx?: ScrubDeadlineCtx
): string {
  const go = (name: string, work: () => string): string => (ctx ? ctx.runPass(name, work) : work())
  try {
    let out = String(text)
    // R1 (S2: unconditional, before the R4 tx-hash exemption)
    out = go('r1_env_secrets', () => {
      let next = out
      for (const v of secretValues(env)) {
        next = next.replace(new RegExp(escapeRegExp(v), 'gi'), '[redacted]')
        let encoded = encodeURIComponent(v)
        if (encoded !== v) {
          next = next.replace(new RegExp(escapeRegExp(encoded), 'gi'), '[redacted]')
          const double = encodeURIComponent(encoded)
          if (double !== encoded) {
            next = next.replace(new RegExp(escapeRegExp(double), 'gi'), '[redacted]')
          }
        }
      }
      return next
    })
    // R2: viem's transport errors print `URL: <endpoint>` right after
    // "... request failed." or right before "Request body:".
    if (/url:/i.test(out) || /request failed/i.test(out)) {
    out = go('r2_request_failed_url', () =>
      out.replace(/(request failed\.?[ \t]*(?:\r?\n[ \t]*)+)URL:[ \t]*(?!\[redacted\])\S+/gi, '$1URL: [redacted]')
    )
    out = go('r2_url_request_body', () =>
      out.replace(/\bURL:[ \t]*(?!\[redacted\])\S+(?=[ \t]*\r?\n[ \t]*Request body:)/g, 'URL: [redacted]')
    )
    if (opts.errorContext) {
      out = go('r2_url_error_context', () => out.replace(/\bURL:[ \t]*(?!\[redacted\])\S+/g, 'URL: [redacted]'))
    }
    }
    if (out.includes('://') || out.includes('www.') || out.includes('WWW.')) {
      out = go('r3_urls', () => redactUrlsLinear(out, ctx))
    }
    // R6 (set-cookie before cookie so Set-Cookie is not treated as a cookie suffix)
    const hasCookie = /cookie/i.test(out)
    const hasSetCookie = /set-cookie/i.test(out)
    const hasDq = out.includes('"')
    const hasSq = out.includes("'")
    const hasNonCookieHeader = /(?:authorization|proxy-authorization|x-auth-token|x-api-key|api-key|x-payment(?:-response)?|cookie2)/i.test(out)
    if (hasSetCookie) {
    out = go('r6_setcookie_line', () =>
      out.replace(
        SET_COOKIE_HEADER_LINE_RE,
        (_m, name: string, sep: string, val: string) => `${name}${sep}${redactSetCookieHeaderValue(val)}`
      )
    )
    }
    out = go('r6_json_embedded_cookie', () =>
      out.replace(
        JSON_EMBEDDED_COOKIE_LINE_RE,
        (_m, name: string, sep: string) => `${name}${sep}[redacted]`
      )
    )
    out = go('r6_cookie_line', () =>
      out.replace(
        COOKIE_HEADER_LINE_RE,
        (_m, name: string, sep: string) => `${name}${sep}[redacted]`
      )
    )
    if (hasCookie) {
      out = go('r6_cookie_arrays_dq', () => redactQuotedCookieArrays(out, '"'))
      out = go('r6_cookie_arrays_sq', () => redactQuotedCookieArrays(out, "'"))
    }
    if (hasNonCookieHeader) {
      out = go('r6_headers', () =>
        out.replace(HEADER_RE, (_m, name: string, sep: string) => `${name}${sep}[redacted]`)
      )
    }
    if (out.includes('@') && out.includes(':')) {
      out = go('r6_userinfo', () => redactUserinfoLinear(out, ctx))
    }
    if (out.includes('--')) {
      out = go('r6_cli_flags', () => {
        let next = out.replace(CLI_SENSITIVE_FLAG_RE, (m, val: string) => m.replace(val, '[redacted]'))
        return redactCliSensitiveFlagsLinear(next)
      })
    }
    if (hasDq) {
    out = go('r6_json_headers', () =>
      out.replace(JSON_HEADER_RE, (_m, name: string, val: string) => {
        if (name.toLowerCase() === 'set-cookie') {
          return `"${name}":"${redactSetCookieHeaderValue(val)}"`
        }
        return `"${name}":"[redacted]"`
      })
    )
    }
    if (hasSq) {
    out = go('r6_sq_headers', () => out.replace(SINGLE_QUOTED_HEADER_RE, (_m, name: string) => `'${name}': '[redacted]'`))
    if (hasCookie) {
    out = go('r6_sq_cookie_header', () =>
      out.replace(SINGLE_QUOTED_COOKIE_HEADER_RE, (_m, name: string) => `'${name}': '[redacted]'`)
    )
    }
    if (hasSetCookie) {
    out = go('r6_sq_setcookie_header', () =>
      out.replace(
        SINGLE_QUOTED_SET_COOKIE_HEADER_RE,
        (match, name: string, val: string) =>
          val.includes('[redacted]') ? match : `'${name}': '${redactSetCookieHeaderValue(val)}'`
      )
    )
    }
    }
    if (/bearer/i.test(out)) {
      out = go('r6_bearer', () => out.replace(BEARER_RE, 'Bearer [redacted]'))
    }
    out = go('r6_jwt', () => redactJwtLinear(out))
    // R4 (whitespace-split 32-byte hex and contiguous hex64)
    if (/[0-9a-fA-F]{16}/.test(out) || /[0-9a-fA-F]{2}(?:[ \t]+[0-9a-fA-F]{2}){7,}/.test(out)) {
    out = go('r4_split_hex32', () =>
      out.replace(SPLIT_HEX32_PAIR_RE, (match, offset: number, whole: string) =>
        hexHashExempt(offset, whole) ? match : '[redacted-hex64]'
      )
    )
    out = go('r4_split_hex64', () =>
      out.replace(SPLIT_HEX64_RE, (match, offset: number, whole: string) =>
        hexHashExempt(offset, whole) ? match : '[redacted-hex64]'
      )
    )
    out = go('r4_hex64', () =>
      out.replace(HEX64_RE, (match, _p, offset: number, whole: string) =>
        hexHashExempt(offset, whole) ? match : '[redacted-hex64]'
      )
    )
    }
    // R5
    out = go('r5_mnemonics', () => redactMnemonics(out))
    if (out.includes(',')) {
    out = go('r5_comma_mnemonic', () =>
      out.replace(COMMA_MNEMONIC_RE, (run) => {
        const words = run.split(/\s*,\s*/).filter(Boolean).map((w) => w.toLowerCase())
        const BIP39 = bip39Words()
        const okLen = [12, 15, 18, 21, 24].includes(words.length)
        if (!BIP39) return okLen ? '[redacted-mnemonic]' : run
        let streak = 0
        for (const w of words) {
          streak = BIP39.has(w) ? streak + 1 : 0
          if (streak >= 12) return '[redacted-mnemonic]'
        }
        return run
      })
    )
    }
    if (out.includes('[')) {
    out = go('r5_json_array_mnemonic', () =>
      out.replace(JSON_ARRAY_MNEMONIC_RE, (match, inner: string) => {
        const words = [...inner.matchAll(/"((?:\\.|[^"\\])*)"/g)].map((m) =>
          m[1]!.replace(/\\"/g, '"').replace(/\\\\/g, '\\').toLowerCase()
        )
        const BIP39 = bip39Words()
        const okLen = [12, 15, 18, 21, 24].includes(words.length)
        if (!BIP39) return okLen ? '[redacted-mnemonic]' : match
        let streak = 0
        for (const w of words) {
          streak = BIP39.has(w) ? streak + 1 : 0
          if (streak >= 12) return '[redacted-mnemonic]'
        }
        return match
      })
    )
    }
    return out
  } catch {
    return '[output withheld: redaction failed]'
  }
}
// END redact-core

export const LOG_REDACTION_WITHHELD = '[log withheld by redaction guard]'

let logRedactDepth = 0

export type SafeTextOptions = { errorContext?: boolean }

function scrubCore(text: string, opts: SafeTextOptions, ctx: ScrubDeadlineCtx): string {
  const masked = maskSensitiveTextFields(text, ctx)
  return redactSecrets(masked, process.env, opts, ctx)
}

/** The one function every user-visible string passes through (B1 + redactSecrets). */
export function safeText(text: string, opts: SafeTextOptions = {}): string {
  // Load the wordlist before the production deadline clock starts.
  bip39Words()
  return runScrubWithBounds(String(text), (s, ctx) => scrubCore(s, opts, ctx))
}

function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** stderr / console shim: fail-closed, non-reentrant, per-block size cap (same as tool guard). */
function safeTextForLogImpl(text: string): string {
  logRedactDepth++
  try {
    if (logRedactDepth > 1) return LOG_REDACTION_WITHHELD
    if (utf8ByteLength(text) > TEXT_OUTPUT_MAX_BYTES) return LOG_REDACTION_WITHHELD
    let out: string
    try {
      out = safeText(text, { errorContext: true })
    } catch (e) {
      if (e instanceof ScrubBudgetExceededError) return LOG_REDACTION_WITHHELD
      return LOG_REDACTION_WITHHELD
    }
    if (out === SCRUB_BUDGET_PLACEHOLDER) return LOG_REDACTION_WITHHELD
    if (utf8ByteLength(out) > TEXT_OUTPUT_MAX_BYTES) return LOG_REDACTION_WITHHELD
    return out
  } catch {
    return LOG_REDACTION_WITHHELD
  } finally {
    logRedactDepth--
  }
}

export function safeTextForLog(text: string): string {
  return REDACTION_LOG_ENTRY.redact(text)
}

/** Shared log-path redaction entry (stderr + console shim); tests spy this for F13. */
export const REDACTION_LOG_ENTRY = {
  redact: (text: string): string => safeTextForLogImpl(text),
}

/**
 * For text that came from an Error (SDK, RPC or transport messages): also masks
 * every `URL:` field, whatever precedes it.
 */
export function safeErrorText(text: string): string {
  return safeText(text, { errorContext: true })
}

/** MCP text content block; `textContent` in format.ts re-exports this. */
export function toolText(text: string): { type: 'text'; text: string } {
  return { type: 'text' as const, text: safeText(text) }
}

/** Trusted operator tool block (no scrub); used when scrub budget is already exceeded. */
export function redactionGuardToolText(): { type: 'text'; text: string } {
  return { type: 'text' as const, text: REDACTION_GUARD_ERROR_TEXT }
}

let stdioProtocolMode = false

/**
 * Called by the MCP server before it connects the stdio transport. From then
 * on stdout carries only protocol frames, so {@link logOut} diverts to stderr
 * (S6).
 */
export function enterStdioProtocolMode(): void {
  stdioProtocolMode = true
}

/** Test hook. */
export function _resetStdioProtocolModeForTests(): void {
  stdioProtocolMode = false
}

export function isStdioProtocolMode(): boolean {
  return stdioProtocolMode
}

/** Redacted line to stderr. */
export function logErr(line: string): void {
  process.stderr.write(REDACTION_LOG_ENTRY.redact(line) + '\n')
}

type ConsoleLevel = 'log' | 'info' | 'debug' | 'warn' | 'error'

const nativeConsole: Record<ConsoleLevel, (...args: unknown[]) => void> = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  debug: console.debug.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
}

let stdioConsoleSinkInstalled = false

/**
 * Route SDK / dependency `console.*` through the redacting sink. In MCP stdio
 * protocol mode every level goes to stderr via {@link safeErrorText}; otherwise
 * warn/error stay on stderr and log/info/debug on stdout (still redacted).
 */
export function installStdioConsoleSink(): void {
  if (stdioConsoleSinkInstalled) return
  stdioConsoleSinkInstalled = true
  const forward = (level: ConsoleLevel, args: unknown[]): void => {
    const line = format(...args)
    if (stdioProtocolMode) {
      process.stderr.write(REDACTION_LOG_ENTRY.redact(line) + '\n') // output-sink-allow: stdio console shim; same rules as logErr
      return
    }
    const redacted = safeText(line, { errorContext: level === 'error' || level === 'warn' }) + '\n'
    if (level === 'error' || level === 'warn') {
      process.stderr.write(redacted)
    } else {
      process.stdout.write(redacted)
    }
  }
  for (const level of ['log', 'info', 'debug', 'warn', 'error'] as const) {
    console[level] = (...args: unknown[]) => forward(level, args)
  }
}

/** Test hook: restore Node's console and allow reinstall. */
export function _resetStdioConsoleSinkForTests(): void {
  if (!stdioConsoleSinkInstalled) return
  for (const level of ['log', 'info', 'debug', 'warn', 'error'] as const) {
    console[level] = nativeConsole[level]
  }
  stdioConsoleSinkInstalled = false
}

/**
 * Redacted line to stdout, for the CLI and --help/--version only. Never
 * reaches stdout in MCP stdio mode (S6).
 */
export function logOut(line: string): void {
  if (stdioProtocolMode) {
    process.stderr.write(safeText(line) + '\n')
    return
  }
  process.stdout.write(safeText(line) + '\n')
}
