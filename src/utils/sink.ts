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
import { isBareTokenKeyName, isErc20BareTokenValue, maskSensitiveTextFields } from './sink-sensitive-text.js'
import {
  REDACTION_GUARD_ERROR_TEXT,
  SCRUB_BUDGET_PLACEHOLDER,
  SCRUB_MID_PASS_CHECK_BYTES,
  TEXT_OUTPUT_MAX_BYTES,
  enforceWithholdOnSize,
  getWithholdThresholdBytes,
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
const ALWAYS_SECRET_ENV = ['RPC_URL', 'AGENT_PRIVATE_KEY', 'X402_SESSION']
const MIN_SECRET_LEN = 8
const SECRET_QUERY_PARAM =
  /^(key|api[-_]?key|x-api-key|token|api[-_]?token|access[-_]?token|auth[-_]?token|refresh[-_]?token|session[-_]?token|id[-_]?token|bearer[-_]?token|client[-_]?secret|auth|secret|password|passwd|pwd|jwt|sessionid|otp|signature|sig|credentials)$/i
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
  'token',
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
  /\B--(?:access[-_]?token|api[-_]?key|client[-_]?secret|password|secret|x[-_]?api[-_]?key|token)(?:=|\s+)([^\s"'`,]+)/gi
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
    const urlCap = Math.min(len, start + 16 * 1024)
    while (end < urlCap && !isUrlEndChar(text.charCodeAt(end))) end++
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
    let p = i + 1
    while (p < raw.length && (raw.charCodeAt(p) === 32 || raw.charCodeAt(p) === 9)) p++
    if (p >= raw.length) continue
    const c0 = raw.charCodeAt(p)
    if (!((c0 >= 48 && c0 <= 57) || (c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122) || c0 === 95 || c0 === 45)) continue
    while (
      p < raw.length &&
      ((raw.charCodeAt(p) >= 48 && raw.charCodeAt(p) <= 57) ||
        (raw.charCodeAt(p) >= 65 && raw.charCodeAt(p) <= 90) ||
        (raw.charCodeAt(p) >= 97 && raw.charCodeAt(p) <= 122) ||
        raw.charCodeAt(p) === 95 ||
        raw.charCodeAt(p) === 45)
    )
      p++
    while (p < raw.length && (raw.charCodeAt(p) === 32 || raw.charCodeAt(p) === 9)) p++
    if (p < raw.length && raw[p] === '=') {
      chunks.push(raw.slice(start, i).trim())
      start = i + 1
    }
  }
  chunks.push(raw.slice(start).trim())
  return chunks
}

/** Mask the first cookie-pair on Set-Cookie; keep declared attributes; mask later name=value pairs. */

/** Fast path: a; b; c... where every segment is the same cookie-name=value (no attrs/flags). */
function redactUniformCookiePairs(raw: string, ctx?: ScrubDeadlineCtx): string | null {
  const n = raw.length
  let i = 0
  const tick = makeMidPassTick(ctx)
  let next = 65536
  const maybeTick = (): void => {
    if (i >= next) {
      tick(i)
      next = i + 65536
    }
  }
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
    maybeTick()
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

function redactSetCookieHeaderValue(raw: string, ctx?: ScrubDeadlineCtx): string {
  // Comma-folded cookies must be split before any uniform / already-redacted shortcut.
  if (raw.includes(',') && /=/.test(raw)) {
    return splitFoldedSetCookieHeaderValue(raw).map((c) => redactOneSetCookieChunk(c, ctx)).join(', ')
  }
  const uniform = redactUniformCookiePairs(raw, ctx)
  if (uniform !== null) return uniform
  if (setCookieValueAlreadyRedacted(raw)) return raw
  return redactOneSetCookieChunk(raw, ctx)
}

function redactOneSetCookieChunk(raw: string, ctx?: ScrubDeadlineCtx): string {
  const out: string[] = []
  let i = 0
  const n = raw.length
  let first = true
  const tick = makeMidPassTick(ctx)
  let next = 65536
  while (i < n) {
    if (i >= next) {
      tick(i)
      next = i + 65536
    }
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

function redactCliSensitiveFlagsLinear(text: string, ctx?: ScrubDeadlineCtx): string {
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
    '--token',
  ] as const
  const nextAt: number[] = flags.map(() => 0)
  const tick = makeMidPassTick(ctx)
  const parts: string[] = []
  let i = 0
  let bytes = 0
  const isFlagPrefix = (at: number): boolean => {
    if (at <= 0) return false
    const c = text.charCodeAt(at - 1)
    return (
      (c >= 48 && c <= 57) ||
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      c === 95 ||
      c === 45
    )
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
  const isValStop = (c: number): boolean =>
    c === 32 || c === 9 || c === 10 || c === 13 || c === 34 || c === 39 || c === 96 || c === 44
  const advance = (to: number): void => {
    bytes += utf8LenRange(text, i, to)
    i = to
    tick(bytes)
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
      if (i < text.length) advance(text.length)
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
      advance(best + bestFlag.length)
      continue
    }
    let valEnd = valStart
    while (valEnd < text.length && !isValStop(text.charCodeAt(valEnd))) valEnd++
    if (valEnd > valStart) {
      const rawVal = text.slice(valStart, valEnd)
      if (bestFlag === '--token' && isErc20BareTokenValue(rawVal)) {
        parts.push(text.slice(i, valEnd))
        advance(valEnd)
      } else {
        parts.push(text.slice(i, valStart), '[redacted]')
        advance(valEnd)
      }
    } else {
      parts.push(text.slice(i, best + bestFlag.length))
      advance(best + bestFlag.length)
    }
  }
  return parts.join('')
}

function redactJwtLinear(text: string, ctx?: ScrubDeadlineCtx): string {
  if (!text.includes('eyJ') && !text.includes('eyj') && !text.includes('EYJ') && !text.includes('Eyj')) return text
  const tick = makeMidPassTick(ctx)
  const parts: string[] = []
  let i = 0
  let copyAt = 0
  let bytes = 0
  const len = text.length
  const isSegCode = (c: number): boolean =>
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95
  const startsEyj = (at: number): boolean => {
    if (at + 3 > len) return false
    const a = text.charCodeAt(at) | 32
    const b = text.charCodeAt(at + 1) | 32
    const c = text.charCodeAt(at + 2) | 32
    return a === 101 && b === 121 && c === 106 // eyj
  }
  const skipTo = (to: number): void => {
    bytes += utf8LenRange(text, i, to)
    i = to
    tick(bytes)
  }
  const findEyj = (from: number): number => {
    for (let k = from; k < len; k++) {
      const c = text.charCodeAt(k) | 32
      if (c === 101 && startsEyj(k)) return k
    }
    return -1
  }
  while (i < len) {
    if (!startsEyj(i)) {
      const k = findEyj(i)
      if (k < 0) {
        skipTo(len)
        break
      }
      skipTo(k)
      continue
    }
    let j = i + 3
    while (j < len && isSegCode(text.charCodeAt(j))) j++
    while (j < len && text.charCodeAt(j) === 32) j++
    if (j >= len || text.charCodeAt(j) !== 46) {
      skipTo(j)
      continue
    }
    j++
    while (j < len && text.charCodeAt(j) === 32) j++
    let j2 = j
    while (j2 < len && isSegCode(text.charCodeAt(j2))) j2++
    while (j2 < len && text.charCodeAt(j2) === 32) j2++
    if (j2 >= len || text.charCodeAt(j2) !== 46) {
      skipTo(j2)
      continue
    }
    j2++
    while (j2 < len && text.charCodeAt(j2) === 32) j2++
    let j3 = j2
    while (j3 < len && isSegCode(text.charCodeAt(j3))) j3++
    if (j3 > i + 10) {
      if (i > copyAt) parts.push(text.slice(copyAt, i))
      parts.push('[redacted-jwt]')
      skipTo(j3)
      copyAt = i
    } else {
      const to = j3 > i ? j3 : i + 3
      skipTo(to)
    }
  }
  if (copyAt === 0) return text
  if (copyAt < len) parts.push(text.slice(copyAt))
  return parts.join('')
}

function redactHeaderArrayBracketBody(body: string, headerName: string, ctx?: ScrubDeadlineCtx): string {
  const setCookie = headerName.toLowerCase() === 'set-cookie'
  return body.replace(/'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"/g, (match, sq: string, dq: string) => {
    const raw =
      sq !== undefined
        ? sq.replace(/\\'/g, "'").replace(/\\\\/g, '\\')
        : dq.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    const redacted = setCookie ? redactSetCookieHeaderValue(raw, ctx) : '[redacted]'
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

function redactMnemonics(text: string, ctx?: ScrubDeadlineCtx): string {
  const BIP39 = bip39Words()
  const tick = makeMidPassTick(ctx)
  const len0 = text.length
  // Cheap linear probe: if no whitespace-linked 12-word run exists, skip the
  // allocating streamer. Still mid-pass tick every 64 KiB.
  {
    let p = 0
    let streak = 0
    let prevEnd = -1
    let bytes = 0
    let marked = 0
    const bump = (to: number): void => {
      if (to > marked) {
        bytes += utf8LenRange(text, marked, to)
        marked = to
        tick(bytes)
      }
    }
    while (p < len0) {
      const c = text.charCodeAt(p)
      if (!isMnemonicLetter(c) && !isMnemonicDigit(c)) {
        p++
        continue
      }
      let letterAt = p
      let start = p
      if (isMnemonicDigit(c)) {
        let k = p
        while (k < len0 && isMnemonicDigit(text.charCodeAt(k))) k++
        if (k < len0 && (text[k] === '.' || text[k] === ')')) {
          k++
          let s = k
          while (s < len0 && isMnemonicWs(text.charCodeAt(s))) s++
          letterAt = s
          start = p
        } else {
          p = k
          while (p < len0 && (isMnemonicLetter(text.charCodeAt(p)) || isMnemonicDigit(text.charCodeAt(p)))) p++
          streak = 0
          prevEnd = -1
          bump(p)
          continue
        }
      }
      if (letterAt >= len0 || !isMnemonicLetter(text.charCodeAt(letterAt))) {
        p++
        streak = 0
        prevEnd = -1
        continue
      }
      let w = letterAt
      while (w < len0 && isMnemonicLetter(text.charCodeAt(w))) w++
      const n = w - letterAt
      const rightOk = w >= len0 || !(isMnemonicLetter(text.charCodeAt(w)) || isMnemonicDigit(text.charCodeAt(w)))
      if (n >= 3 && n <= 8 && rightOk) {
        if (prevEnd >= 0) {
          let ws = true
          for (let q = prevEnd; q < start; q++) {
            if (!isMnemonicWs(text.charCodeAt(q))) {
              ws = false
              break
            }
          }
          streak = ws ? streak + 1 : 1
        } else {
          streak = 1
        }
        prevEnd = w
        p = w
        bump(p)
        if (streak >= 12) break
      } else {
        p = w
        while (p < len0 && (isMnemonicLetter(text.charCodeAt(p)) || isMnemonicDigit(text.charCodeAt(p)))) p++
        streak = 0
        prevEnd = -1
        bump(p)
      }
    }
    bump(len0)
    if (streak < 12) return text
  }
  const parts: string[] = []
  let i = 0
  let bytes = 0
  const len = text.length
  let scanBytes = 0
  let scanAt = 0
  const accountTo = (to: number): void => {
    if (to <= scanAt) return
    scanBytes += utf8LenRange(text, scanAt, to)
    scanAt = to
    tick(scanBytes)
  }
  const advance = (to: number, atBoundary: boolean): void => {
    bytes += utf8LenRange(text, i, to)
    i = to
    if (atBoundary) accountTo(to)
  }
  const shouldRedactVals = (vals: string[]): boolean => {
    if (!BIP39) return [12, 15, 18, 21, 24].includes(vals.length)
    let streak = 0
    for (const w of vals) {
      streak = BIP39.has(w) ? streak + 1 : 0
      if (streak >= 12) return true
    }
    return false
  }
  // Streaming: accumulate a whitespace-linked run of 3–8 letter words (optional "1. " prefixes).
  let runStart = -1
  let runEnd = -1
  const runVals: string[] = []
  const flushRun = (nextI: number): void => {
    if (runVals.length >= 12 && runStart >= 0) {
      const toIdx = Math.min(runVals.length, 24)
      const end = runEnd
      if (i < runStart) {
        parts.push(text.slice(i, runStart))
        bytes += utf8LenRange(text, i, runStart)
        i = runStart
      }
      parts.push(shouldRedactVals(runVals.slice(0, toIdx)) ? '[redacted-mnemonic]' : text.slice(runStart, end))
      advance(end, true)
    }
    runStart = -1
    runEnd = -1
    runVals.length = 0
    void nextI
  }
  const tryReadWord = (at: number): { start: number; end: number; val: string } | null => {
    if (at >= len) return null
    const code = text.charCodeAt(at)
    let start = at
    let letterAt = at
    if (isMnemonicDigit(code)) {
      let k = at
      while (k < len && isMnemonicDigit(text.charCodeAt(k))) k++
      if (k < len && (text[k] === '.' || text[k] === ')')) {
        k++
        let s = k
        while (s < len && isMnemonicWs(text.charCodeAt(s))) s++
        letterAt = s
        start = at
      } else {
        return null
      }
    }
    if (!isMnemonicLetter(text.charCodeAt(letterAt))) return null
    let w = letterAt
    while (w < len && isMnemonicLetter(text.charCodeAt(w))) w++
    const n = w - letterAt
    if (n < 3 || n > 8) return null
    return { start, end: w, val: text.slice(letterAt, w).toLowerCase() }
  }
  const onlyWsBetween = (from: number, to: number): boolean => {
    if (to <= from) return false
    for (let p = from; p < to; p++) if (!isMnemonicWs(text.charCodeAt(p))) return false
    return true
  }
  let cursor = 0
  while (cursor < len) {
    const word0 = tryReadWord(cursor)
    const word =
      word0 &&
      (word0.end >= len ||
        !(isMnemonicLetter(text.charCodeAt(word0.end)) || isMnemonicDigit(text.charCodeAt(word0.end))))
        ? word0
        : null
    if (!word) {
      const c = text.charCodeAt(cursor)
      if (isMnemonicLetter(c) || isMnemonicDigit(c)) {
        while (
          cursor < len &&
          (isMnemonicLetter(text.charCodeAt(cursor)) || isMnemonicDigit(text.charCodeAt(cursor)))
        )
          cursor++
        accountTo(cursor)
        continue
      }
      cursor++
      accountTo(cursor)
      continue
    }
    if (runVals.length === 0) {
      runStart = word.start
      runEnd = word.end
      runVals.push(word.val)
      cursor = word.end
      accountTo(cursor)
      continue
    }
    if (onlyWsBetween(runEnd, word.start) && runVals.length < 24) {
      runVals.push(word.val)
      runEnd = word.end
      cursor = word.end
      accountTo(cursor)
      if (runVals.length === 24) {
        // Flush this 24-word window, then continue after it.
        if (i < runStart) {
          parts.push(text.slice(i, runStart))
          bytes += utf8LenRange(text, i, runStart)
          i = runStart
        }
        parts.push(shouldRedactVals(runVals) ? '[redacted-mnemonic]' : text.slice(runStart, runEnd))
        advance(runEnd, true)
        runStart = -1
        runEnd = -1
        runVals.length = 0
      }
      continue
    }
    flushRun(word.start)
    // retry this word as the start of a new run
    continue
  }
  flushRun(len)
  accountTo(len)
  if (i < len) {
    parts.push(text.slice(i))
  }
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
function redactQuotedCookieArrays(text: string, quote: '"' | "'", ctx?: ScrubDeadlineCtx): string {
  const names = ['set-cookie', 'cookie'] as const
  const tick = makeMidPassTick(ctx)
  const parts: string[] = []
  let i = 0
  let bytes = 0
  const advance = (to: number, atBoundary: boolean): void => {
    bytes += utf8LenRange(text, i, to)
    i = to
    if (atBoundary) tick(bytes)
  }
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
      advance(q + 1, true)
      continue
    }
    const afterName = q + quote.length + name.length + quote.length
    let j = afterName
    while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++
    if (text[j] !== ':') {
      parts.push(text.slice(i, afterName))
      advance(afterName, true)
      continue
    }
    j++
    while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++
    if (text[j] !== '[') {
      parts.push(text.slice(i, j))
      advance(j, true)
      continue
    }
    const close = findMatchingBracket(text, j)
    if (close < 0) {
      parts.push(text.slice(i))
      break
    }
    const body = text.slice(j, close + 1)
    const already = body.includes('[redacted]')
    const rendered = already ? body : redactHeaderArrayBracketBody(body, name, ctx)
    const mid = quote === '"' ? `:${rendered}` : `: ${rendered}`
    const originalName = text.slice(q + 1, afterName - 1)
    if (q > i) parts.push(text.slice(i, q))
    if (q > i) {
      bytes += utf8LenRange(text, i, q)
      i = q
    }
    parts.push(`${quote}${originalName}${quote}${mid}`)
    advance(close + 1, true)
  }
  return parts.join('')
}



function isAsciiWordChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  )
}

function startsWithCi(text: string, at: number, needle: string): boolean {
  if (at + needle.length > text.length) return false
  for (let k = 0; k < needle.length; k++) {
    const c = text.charCodeAt(at + k)
    const n = needle.charCodeAt(k)
    if (c === n) continue
    if ((c | 32) === (n | 32) && ((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) continue
    return false
  }
  return true
}

function indexOfCi(text: string, needle: string, from: number): number {
  if (!needle) return from
  const nlen = needle.length
  for (let i = from; i + nlen <= text.length; i++) {
    if (startsWithCi(text, i, needle)) return i
  }
  return -1
}

function asciiLower(text: string): string {
  let out = ''
  let last = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c >= 65 && c <= 90) {
      out += text.slice(last, i) + String.fromCharCode(c + 32)
      last = i + 1
    }
  }
  return last === 0 ? text : out + text.slice(last)
}

function redactLiteralCiLinear(text: string, needle: string, ctx?: ScrubDeadlineCtx): string {
  if (!needle) return text
  const tick = makeMidPassTick(ctx)
  const parts: string[] = []
  let i = 0
  let bytes = 0
  const lowerText = asciiLower(text)
  const lowerNeedle = asciiLower(needle)
  const nlen = needle.length
  const advance = (to: number, atBoundary: boolean): void => {
    bytes += utf8LenRange(text, i, to)
    i = to
    if (atBoundary) tick(bytes)
  }
  while (i < text.length) {
    const at = lowerText.indexOf(lowerNeedle, i)
    if (at < 0) {
      parts.push(text.slice(i))
      break
    }
    if (at > i) parts.push(text.slice(i, at))
    if (at > i) {
      bytes += utf8LenRange(text, i, at)
      i = at
    }
    parts.push('[redacted]')
    advance(at + nlen, true)
  }
  return parts.join('')
}

function redactEnvSecretsLinear(text: string, env: Env, ctx?: ScrubDeadlineCtx): string {
  const secrets = secretValues(env)
  if (secrets.length === 0) return text
  const needles: string[] = []
  for (const v of secrets) {
    needles.push(v)
    const encoded = encodeURIComponent(v)
    if (encoded !== v) {
      needles.push(encoded)
      const double = encodeURIComponent(encoded)
      if (double !== encoded) needles.push(double)
    }
  }
  const lower = asciiLower(text)
  if (!needles.some((n) => n && lower.includes(asciiLower(n)))) return text
  let next = text
  for (const v of needles) next = redactLiteralCiLinear(next, v, ctx)
  return next
}

function skipWsSep(text: string, i: number): number {
  while (i < text.length) {
    const c = text.charCodeAt(i)
    if (c !== 32 && c !== 9) break
    i++
  }
  return i
}

type HeaderLineKind = 'cookie' | 'set-cookie' | 'other'

function redactHeaderLinesLinear(
  text: string,
  names: readonly string[],
  kind: HeaderLineKind,
  ctx?: ScrubDeadlineCtx
): string {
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
  const leftOk = (at: number, name: string): boolean => {
    if (at > 0 && isAsciiWordChar(text.charCodeAt(at - 1))) return false
    if (kind === 'cookie' && at >= 4 && startsWithCi(text, at - 4, 'set-')) return false
    void name
    return true
  }
  while (i < len) {
    let best = -1
    let bestName: string | null = null
    for (let at = i; at < len; at++) {
      for (const name of names) {
        if (startsWithCi(text, at, name) && leftOk(at, name)) {
          if (best < 0 || at < best || (at === best && name.length > (bestName?.length ?? 0))) {
            best = at
            bestName = name
          }
        }
      }
      if (best >= 0) break
    }
    if (best < 0 || bestName === null) {
      parts.push(text.slice(i))
      break
    }
    const afterName = best + bestName.length
    let j = skipWsSep(text, afterName)
    const sepCh = text[j]
    if (sepCh !== ':' && sepCh !== '=') {
      parts.push(text.slice(i, afterName))
      advance(afterName, true)
      continue
    }
    j++
    j = skipWsSep(text, j)
    let valEnd = j
    while (valEnd < len && text[valEnd] !== '\n' && text[valEnd] !== '\r') valEnd++
    const nameSlice = text.slice(best, afterName)
    const sepSlice = text.slice(afterName, j)
    const val = text.slice(j, valEnd)
    if (best > i) parts.push(text.slice(i, best))
    if (best > i) {
      bytes += utf8LenRange(text, i, best)
      i = best
    }
    if (kind === 'set-cookie') {
      parts.push(`${nameSlice}${sepSlice}${redactSetCookieHeaderValue(val, ctx)}`)
    } else if (isBareTokenKeyName(nameSlice) && isErc20BareTokenValue(val)) {
      parts.push(`${nameSlice}${sepSlice}${val}`)
    } else {
      parts.push(`${nameSlice}${sepSlice}[redacted]`)
    }
    advance(valEnd, true)
  }
  return parts.join('')
}

function redactJsonEmbeddedCookieLinear(text: string, ctx?: ScrubDeadlineCtx): string {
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
    const n = text.indexOf('\\n', i)
    const r = text.indexOf('\\r\\n', i)
    let at = -1
    if (n >= 0 && (r < 0 || n <= r)) at = n
    else if (r >= 0) at = r
    if (at < 0) {
      parts.push(text.slice(i))
      break
    }
    const afterNl = at + (text.startsWith('\\r\\n', at) ? 4 : 2)
    let j = afterNl
    while (j < len && (text[j] === ' ' || text[j] === '\t')) j++
    if (!startsWithCi(text, j, 'cookie') || startsWithCi(text, j, 'cookie2')) {
      parts.push(text.slice(i, afterNl))
      advance(afterNl, true)
      continue
    }
    const afterName = j + 6
    let k = skipWsSep(text, afterName)
    if (text[k] !== ':' && text[k] !== '=') {
      parts.push(text.slice(i, afterName))
      advance(afterName, true)
      continue
    }
    k++
    k = skipWsSep(text, k)
    // Value: (?:[^"\\]|\\.)*
    let valEnd = k
    while (valEnd < len) {
      const ch = text[valEnd]!
      if (ch === '"') break
      if (ch === '\\' && valEnd + 1 < len) {
        valEnd += 2
        continue
      }
      valEnd++
    }
    if (at > i) parts.push(text.slice(i, at))
    if (at > i) {
      bytes += utf8LenRange(text, i, at)
      i = at
    }
    const nl = text.slice(at, afterNl)
    const ws = text.slice(afterNl, j)
    const name = text.slice(j, afterName)
    const sep = text.slice(afterName, k)
    parts.push(`${nl}${ws}${name}${sep}[redacted]`)
    advance(valEnd, true)
  }
  return parts.join('')
}

function redactJsonHeadersLinear(text: string, ctx?: ScrubDeadlineCtx): string {
  const tick = makeMidPassTick(ctx)
  const parts: string[] = []
  let i = 0
  let bytes = 0
  const len = text.length
  const names = HTTP_REDACT_HEADER_NAMES
  const advance = (to: number, atBoundary: boolean): void => {
    bytes += utf8LenRange(text, i, to)
    i = to
    if (atBoundary) tick(bytes)
  }
  while (i < len) {
    if (text[i] !== '"') {
      let q = i + 1
      while (q < len && text[q] !== '"') q++
      if (q >= len) {
        parts.push(text.slice(i))
        break
      }
      parts.push(text.slice(i, q))
      advance(q, false)
      continue
    }
    const q = i
    let matched: string | null = null
    for (const name of names) {
      if (startsWithCi(text, q + 1, name) && text[q + 1 + name.length] === '"') {
        if (!matched || name.length > matched.length) matched = name
      }
    }
    if (!matched) {
      parts.push('"')
      advance(q + 1, true)
      continue
    }
    const afterName = q + 1 + matched.length + 1
    let j = skipWsSep(text, afterName)
    if (text[j] !== ':') {
      parts.push(text.slice(i, afterName))
      advance(afterName, true)
      continue
    }
    j = skipWsSep(text, j + 1)
    if (text[j] !== '"') {
      parts.push(text.slice(i, j))
      advance(j, true)
      continue
    }
    const valStart = j + 1
    let valEnd = valStart
    while (valEnd < len && text[valEnd] !== '"') valEnd++
    if (valEnd >= len) {
      parts.push(text.slice(i))
      break
    }
    const nameSlice = text.slice(q + 1, q + 1 + matched.length)
    const val = text.slice(valStart, valEnd)
    if (q > i) parts.push(text.slice(i, q))
    if (q > i) {
      bytes += utf8LenRange(text, i, q)
      i = q
    }
    if (nameSlice.toLowerCase() === 'set-cookie') {
      parts.push(`"${nameSlice}":"${redactSetCookieHeaderValue(val, ctx)}"`)
    } else if (isBareTokenKeyName(nameSlice) && isErc20BareTokenValue(val)) {
      parts.push(`"${nameSlice}":"${val}"`)
    } else {
      parts.push(`"${nameSlice}":"[redacted]"`)
    }
    advance(valEnd + 1, true)
  }
  return parts.join('')
}

function redactSingleQuotedHeadersLinear(
  text: string,
  names: readonly string[],
  kind: HeaderLineKind,
  ctx?: ScrubDeadlineCtx
): string {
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
    if (text[i] !== "'") {
      let q = i + 1
      while (q < len && text[q] !== "'") q++
      if (q >= len) {
        parts.push(text.slice(i))
        break
      }
      parts.push(text.slice(i, q))
      advance(q, false)
      continue
    }
    const q = i
    let matched: string | null = null
    for (const name of names) {
      if (startsWithCi(text, q + 1, name) && text[q + 1 + name.length] === "'") {
        if (!matched || name.length > matched.length) matched = name
      }
    }
    if (!matched) {
      parts.push("'")
      advance(q + 1, true)
      continue
    }
    const afterName = q + 1 + matched.length + 1
    let j = skipWsSep(text, afterName)
    if (text[j] !== ':') {
      parts.push(text.slice(i, afterName))
      advance(afterName, true)
      continue
    }
    j = skipWsSep(text, j + 1)
    const nameSlice = text.slice(q + 1, q + 1 + matched.length)
    if (kind === 'cookie') {
      let valEnd = j
      while (valEnd < len && text[valEnd] !== '\n' && text[valEnd] !== '\r') valEnd++
      if (q > i) parts.push(text.slice(i, q))
      if (q > i) {
        bytes += utf8LenRange(text, i, q)
        i = q
      }
      parts.push(`'${nameSlice}': '[redacted]'`)
      advance(valEnd, true)
      continue
    }
    if (kind === 'set-cookie') {
      let valEnd = j
      if (text[j] === "'") {
        valEnd = j + 1
        while (valEnd < len && text[valEnd] !== '\n' && text[valEnd] !== '\r') valEnd++
      } else {
        while (valEnd < len && text[valEnd] !== '\n' && text[valEnd] !== '\r') valEnd++
      }
      const rawLine = text.slice(j, valEnd)
      // SINGLE_QUOTED_SET_COOKIE_HEADER_RE captures ([^\\r\\n]*) after :\\s*
      const val = rawLine
      if (q > i) parts.push(text.slice(i, q))
      if (q > i) {
        bytes += utf8LenRange(text, i, q)
        i = q
      }
      const match = text.slice(q, valEnd)
      if (val.includes('[redacted]')) parts.push(match)
      else parts.push(`'${nameSlice}': '${redactSetCookieHeaderValue(val, ctx)}'`)
      advance(valEnd, true)
      continue
    }
    // other: 'name': 'value'
    if (text[j] !== "'") {
      parts.push(text.slice(i, j))
      advance(j, true)
      continue
    }
    let valEnd = j + 1
    while (valEnd < len && text[valEnd] !== "'") valEnd++
    if (valEnd >= len) {
      parts.push(text.slice(i))
      break
    }
    if (q > i) parts.push(text.slice(i, q))
    if (q > i) {
      bytes += utf8LenRange(text, i, q)
      i = q
    }
    const sqVal = text.slice(j + 1, valEnd)
    if (isBareTokenKeyName(nameSlice) && isErc20BareTokenValue(sqVal)) {
      parts.push(text.slice(q, valEnd + 1))
    } else {
      parts.push(`'${nameSlice}': '[redacted]'`)
    }
    advance(valEnd + 1, true)
  }
  return parts.join('')
}


function isLeftSecretBoundary(text: string, at: number): boolean {
  if (at <= 0) return true
  const c = text.charCodeAt(at - 1)
  return !(
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95
  )
}

function takeCharsetRun(
  text: string,
  start: number,
  ok: (c: number) => boolean,
  min: number,
  max: number
): number | null {
  const cap = Math.min(text.length, start + max)
  let j = start
  while (j < cap && ok(text.charCodeAt(j))) j++
  if (j - start >= min) return j
  return null
}

const isAlnumChar = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
const isAlnumUnderscoreChar = (c: number): boolean => isAlnumChar(c) || c === 95
const isAlnumUnderscoreHyphenChar = (c: number): boolean => isAlnumUnderscoreChar(c) || c === 45
const isAlnumHyphenChar = (c: number): boolean => isAlnumChar(c) || c === 45
const isAkiaRestChar = (c: number): boolean => (c >= 48 && c <= 57) || (c >= 65 && c <= 90)

/** Prefix-anchored, left-bounded, bounded-quantifier well-known secret patterns (SO blocker 10). */
function matchWellKnownSecretPrefix(text: string, i: number): number | null {
  const len = text.length
  if (i + 4 <= len && text[i] === 'g' && text[i + 1] === 'h' && text[i + 3] === '_') {
    const k = text[i + 2]
    if (k === 'p' || k === 'o' || k === 'u' || k === 's' || k === 'r') {
      return takeCharsetRun(text, i + 4, isAlnumChar, 36, 255)
    }
  }
  if (text.startsWith('github_pat_', i)) {
    return takeCharsetRun(text, i + 11, isAlnumUnderscoreChar, 22, 255)
  }
  if (text.startsWith('glpat-', i)) {
    return takeCharsetRun(text, i + 6, isAlnumUnderscoreHyphenChar, 20, 64)
  }
  if (text.startsWith('npm_', i)) {
    return takeCharsetRun(text, i + 4, isAlnumChar, 36, 36)
  }
  if (text.startsWith('sk_live_', i) || text.startsWith('sk_test_', i)) {
    return takeCharsetRun(text, i + 8, isAlnumChar, 16, 128)
  }
  if (i + 5 <= len && text.startsWith('xox', i) && text[i + 4] === '-') {
    const k = text[i + 3]
    if (k === 'a' || k === 'b' || k === 'p' || k === 'o' || k === 's' || k === 'r') {
      return takeCharsetRun(text, i + 5, isAlnumHyphenChar, 10, 200)
    }
  }
  if (text.startsWith('AKIA', i)) {
    return takeCharsetRun(text, i + 4, isAkiaRestChar, 16, 16)
  }
  return null
}

function redactWellKnownSecretPrefixesLinear(text: string, ctx?: ScrubDeadlineCtx): string {
  if (
    !text.includes('gh') &&
    !text.includes('github_pat_') &&
    !text.includes('glpat-') &&
    !text.includes('npm_') &&
    !text.includes('sk_live_') &&
    !text.includes('sk_test_') &&
    !text.includes('xox') &&
    !text.includes('AKIA')
  ) {
    return text
  }
  const tick = makeMidPassTick(ctx)
  const parts: string[] = []
  let copyAt = 0
  let i = 0
  let bytes = 0
  const len = text.length
  const consumeTo = (to: number): void => {
    bytes += utf8LenRange(text, i, to)
    i = to
    tick(bytes)
  }
  while (i < len) {
    if (!isLeftSecretBoundary(text, i)) {
      i++
      continue
    }
    const end = matchWellKnownSecretPrefix(text, i)
    if (end !== null) {
      parts.push(text.slice(copyAt, i), '[redacted]')
      consumeTo(end)
      copyAt = end
      continue
    }
    i++
    if ((i - copyAt) >= 65536) {
      bytes += utf8LenRange(text, copyAt, i)
      tick(bytes)
      // keep scanning; don't copy yet
    }
  }
  if (copyAt === 0 && parts.length === 0) return text
  parts.push(text.slice(copyAt))
  return parts.join('')
}

function redactBearerLinear(text: string, ctx?: ScrubDeadlineCtx): string {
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
  const tokenChar = (c: number): boolean =>
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 46 ||
    c === 95 ||
    c === 126 ||
    c === 43 ||
    c === 47 ||
    c === 61
  while (i < len) {
    let at = i
    while (at < len && !startsWithCi(text, at, 'bearer')) at++
    if (at >= len) {
      parts.push(text.slice(i))
      break
    }
    if (at > 0 && isAsciiWordChar(text.charCodeAt(at - 1))) {
      parts.push(text.slice(i, at + 1))
      advance(at + 1, true)
      continue
    }
    let j = at + 6
    if (j >= len || (text[j] !== ' ' && text[j] !== '\t' && text[j] !== '\n' && text[j] !== '\r')) {
      parts.push(text.slice(i, at + 6))
      advance(at + 6, true)
      continue
    }
    while (j < len && (text[j] === ' ' || text[j] === '\t' || text[j] === '\n' || text[j] === '\r')) j++
    let k = j
    while (k < len && tokenChar(text.charCodeAt(k))) k++
    if (k - j < 8) {
      parts.push(text.slice(i, k))
      advance(k, true)
      continue
    }
    if (at > i) parts.push(text.slice(i, at))
    if (at > i) {
      bytes += utf8LenRange(text, i, at)
      i = at
    }
    parts.push('Bearer [redacted]')
    advance(k, true)
  }
  return parts.join('')
}

function isHexChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  )
}

function isSplitHexLeft(text: string, at: number): boolean {
  if (at === 0) return true
  const c = text.charCodeAt(at - 1)
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 40 || c === 44 || c === 61
}

function readHexRun(text: string, at: number): number {
  let k = at
  while (k < text.length && isHexChar(text.charCodeAt(k))) k++
  return k
}

function redactHex64Linear(text: string, ctx?: ScrubDeadlineCtx): string {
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
    let at = i
    while (at < len && !isHexChar(text.charCodeAt(at)) && !(text[at] === '0' && (text[at + 1] === 'x' || text[at + 1] === 'X'))) {
      at++
    }
    if (at >= len) {
      parts.push(text.slice(i))
      break
    }
    let start = at
    if (text[at] === '0' && (text[at + 1] === 'x' || text[at + 1] === 'X') && isHexChar(text.charCodeAt(at + 2))) {
      // optional 0x prefix only if not preceded by a hex char
      if (at > 0 && isHexChar(text.charCodeAt(at - 1))) {
        const end = readHexRun(text, at)
        parts.push(text.slice(i, end))
        advance(end, true)
        continue
      }
      start = at
      at = at + 2
    } else if (at > 0 && isHexChar(text.charCodeAt(at - 1))) {
      const end = readHexRun(text, at)
      parts.push(text.slice(i, end))
      advance(end, true)
      continue
    }
    const end = readHexRun(text, at)
    const hexLen = end - at
    if (hexLen === 64 && (end >= len || !isHexChar(text.charCodeAt(end)))) {
      const tokenStart = start
      if (hexHashExempt(tokenStart, text)) {
        parts.push(text.slice(i, end))
        advance(end, true)
        continue
      }
      if (tokenStart > i) parts.push(text.slice(i, tokenStart))
      if (tokenStart > i) {
        bytes += utf8LenRange(text, i, tokenStart)
        i = tokenStart
      }
      parts.push('[redacted-hex64]')
      advance(end, true)
      continue
    }
    parts.push(text.slice(i, end > i ? end : i + 1))
    advance(end > i ? end : i + 1, true)
  }
  return parts.join('')
}

function isWsHex(code: number): boolean {
  return code === 32 || code === 9 || code === 0xa0
}

function redactSplitHex32Linear(text: string, ctx?: ScrubDeadlineCtx): string {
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
    let at = i
    while (at < len && !isHexChar(text.charCodeAt(at)) && text[at] !== '0') at++
    if (at >= len) {
      parts.push(text.slice(i))
      break
    }
    if (!isSplitHexLeft(text, at) && !(at >= 2 && (text[at - 2] === '0') && (text[at - 1] === 'x' || text[at - 1] === 'X') && isSplitHexLeft(text, at - 2))) {
      parts.push(text.slice(i, at + 1))
      advance(at + 1, true)
      continue
    }
    const start = at
    if (text[at] === '0' && (text[at + 1] === 'x' || text[at + 1] === 'X') && isHexChar(text.charCodeAt(at + 2))) {
      if (!isSplitHexLeft(text, at)) {
        parts.push(text.slice(i, at + 1))
        advance(at + 1, true)
        continue
      }
      at += 2
    }
    const mid = readHexRun(text, at)
    if (mid - at !== 32) {
      parts.push(text.slice(i, mid > at ? mid : at + 1))
      advance(mid > at ? mid : at + 1, true)
      continue
    }
    let sp = mid
    if (sp >= len || !isWsHex(text.charCodeAt(sp))) {
      parts.push(text.slice(i, mid))
      advance(mid, true)
      continue
    }
    while (sp < len && isWsHex(text.charCodeAt(sp))) sp++
    const end = readHexRun(text, sp)
    if (end - sp !== 32 || (end < len && isHexChar(text.charCodeAt(end)))) {
      parts.push(text.slice(i, mid))
      advance(mid, true)
      continue
    }
    if (hexHashExempt(start, text)) {
      parts.push(text.slice(i, end))
      advance(end, true)
      continue
    }
    if (start > i) parts.push(text.slice(i, start))
    if (start > i) {
      bytes += utf8LenRange(text, i, start)
      i = start
    }
    parts.push('[redacted-hex64]')
    advance(end, true)
  }
  return parts.join('')
}

function redactSplitHex64Linear(text: string, ctx?: ScrubDeadlineCtx): string {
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
    let at = i
    while (at < len && !isHexChar(text.charCodeAt(at)) && text[at] !== '0') at++
    if (at >= len) {
      parts.push(text.slice(i))
      break
    }
    const start = at
    if (text[at] === '0' && (text[at + 1] === 'x' || text[at + 1] === 'X') && isHexChar(text.charCodeAt(at + 2))) {
      if (!(at === 0 || isSplitHexLeft(text, at))) {
        parts.push(text.slice(i, at + 1))
        advance(at + 1, true)
        continue
      }
      at += 2
    } else if (!(at === 0 || isSplitHexLeft(text, at))) {
      parts.push(text.slice(i, at + 1))
      advance(at + 1, true)
      continue
    }
    // 31 times (2 hex + ws) + 2 hex
    let p = at
    let ok = true
    for (let n = 0; n < 31; n++) {
      if (p + 2 > len || !isHexChar(text.charCodeAt(p)) || !isHexChar(text.charCodeAt(p + 1))) {
        ok = false
        break
      }
      p += 2
      if (p >= len || !isWsHex(text.charCodeAt(p))) {
        ok = false
        break
      }
      while (p < len && isWsHex(text.charCodeAt(p))) p++
    }
    if (!ok || p + 2 > len || !isHexChar(text.charCodeAt(p)) || !isHexChar(text.charCodeAt(p + 1))) {
      parts.push(text.slice(i, start + 1))
      advance(start + 1, true)
      continue
    }
    const end = p + 2
    if (end < len && isHexChar(text.charCodeAt(end))) {
      parts.push(text.slice(i, start + 1))
      advance(start + 1, true)
      continue
    }
    if (hexHashExempt(start, text)) {
      parts.push(text.slice(i, end))
      advance(end, true)
      continue
    }
    if (start > i) parts.push(text.slice(i, start))
    if (start > i) {
      bytes += utf8LenRange(text, i, start)
      i = start
    }
    parts.push('[redacted-hex64]')
    advance(end, true)
  }
  return parts.join('')
}

function isLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function redactCommaMnemonicLinear(text: string, ctx?: ScrubDeadlineCtx): string {
  const tick = makeMidPassTick(ctx)
  const BIP39 = bip39Words()
  const parts: string[] = []
  let i = 0
  let bytes = 0
  const len = text.length
  const advance = (to: number, atBoundary: boolean): void => {
    bytes += utf8LenRange(text, i, to)
    i = to
    if (atBoundary) tick(bytes)
  }
  const shouldRedact = (vals: string[]): boolean => {
    if (!BIP39) return [12, 15, 18, 21, 24].includes(vals.length) || vals.length >= 12
    let streak = 0
    for (const w of vals) {
      streak = BIP39.has(w) ? streak + 1 : 0
      if (streak >= 12) return true
    }
    return false
  }
  while (i < len) {
    // find a 3-8 letter word at a word boundary
    let at = i
    while (at < len && !isLetter(text.charCodeAt(at))) at++
    if (at >= len) {
      parts.push(text.slice(i))
      break
    }
    if (at > 0 && isAsciiWordChar(text.charCodeAt(at - 1))) {
      parts.push(text.slice(i, at + 1))
      advance(at + 1, true)
      continue
    }
    let w = at
    while (w < len && isLetter(text.charCodeAt(w))) w++
    if (w - at < 3 || w - at > 8 || (w < len && isAsciiWordChar(text.charCodeAt(w)))) {
      parts.push(text.slice(i, w))
      advance(w, true)
      continue
    }
    const vals = [text.slice(at, w).toLowerCase()]
    let end = w
    while (true) {
      let p = end
      while (p < len && (text[p] === ' ' || text[p] === '\t')) p++
      if (p >= len || text[p] !== ',') break
      p++
      while (p < len && (text[p] === ' ' || text[p] === '\t')) p++
      if (p >= len || !isLetter(text.charCodeAt(p))) break
      let q = p
      while (q < len && isLetter(text.charCodeAt(q))) q++
      if (q - p < 3 || q - p > 8 || (q < len && isAsciiWordChar(text.charCodeAt(q)))) break
      vals.push(text.slice(p, q).toLowerCase())
      end = q
    }
    if (vals.length >= 12 && shouldRedact(vals) && (end >= len || !isAsciiWordChar(text.charCodeAt(end)))) {
      if (at > i) parts.push(text.slice(i, at))
      if (at > i) {
        bytes += utf8LenRange(text, i, at)
        i = at
      }
      parts.push('[redacted-mnemonic]')
      advance(end, true)
      continue
    }
    parts.push(text.slice(i, end))
    advance(end, true)
  }
  return parts.join('')
}

function redactJsonArrayMnemonicLinear(text: string, ctx?: ScrubDeadlineCtx): string {
  // The scanner only redacts arrays of at least 12 JSON strings, which require
  // a `","` (or spaced) separator. `"set-cookie":["set-cookie":[` and
  // `[redacted]` contain '[' / '["' but no string-to-string comma.
  if (!/"\s*,\s*"/.test(text)) return text
  const tick = makeMidPassTick(ctx)
  const BIP39 = bip39Words()
  const parts: string[] = []
  let i = 0
  let bytes = 0
  const len = text.length
  const advance = (to: number, atBoundary: boolean): void => {
    bytes += utf8LenRange(text, i, to)
    i = to
    if (atBoundary) tick(bytes)
  }
  const shouldRedact = (vals: string[]): boolean => {
    if (!BIP39) return [12, 15, 18, 21, 24].includes(vals.length) || vals.length >= 12
    let streak = 0
    for (const w of vals) {
      streak = BIP39.has(w) ? streak + 1 : 0
      if (streak >= 12) return true
    }
    return false
  }
  while (i < len) {
    const open = text.indexOf('[', i)
    if (open < 0) {
      parts.push(text.slice(i))
      break
    }
    if (text[open + 1] !== '"') {
      parts.push(text.slice(i, open + 1))
      advance(open + 1, true)
      continue
    }
    const vals: string[] = []
    let p = open + 1
    let ok = true
    while (p < len && text[p] === '"') {
      let q = p + 1
      let raw = ''
      while (q < len) {
        if (text[q] === '\\' && q + 1 < len) {
          raw += text[q + 1] === '"' ? '"' : text[q + 1] === '\\' ? '\\' : text[q + 1]!
          q += 2
          continue
        }
        if (text[q] === '"') break
        raw += text[q]!
        q++
      }
      if (q >= len) {
        ok = false
        break
      }
      vals.push(raw.toLowerCase())
      q++
      let r = q
      while (r < len && (text[r] === ' ' || text[r] === '\t' || text[r] === '\n' || text[r] === '\r')) r++
      if (r < len && text[r] === ',') {
        r++
        while (r < len && (text[r] === ' ' || text[r] === '\t' || text[r] === '\n' || text[r] === '\r')) r++
        p = r
        continue
      }
      if (r < len && text[r] === ']') {
        p = r
        break
      }
      ok = false
      break
    }
    if (!ok || text[p] !== ']' || vals.length < 12 || !shouldRedact(vals)) {
      parts.push(text.slice(i, open + 1))
      advance(open + 1, true)
      continue
    }
    if (open > i) parts.push(text.slice(i, open))
    if (open > i) {
      bytes += utf8LenRange(text, i, open)
      i = open
    }
    parts.push('[redacted-mnemonic]')
    advance(p + 1, true)
  }
  return parts.join('')
}

function redactRequestFailedUrlLinear(text: string, ctx?: ScrubDeadlineCtx): string {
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
    const at = indexOfCi(text, 'request failed', i)
    if (at < 0) {
      parts.push(text.slice(i))
      break
    }
    let j = at + 'request failed'.length
    if (text[j] === '.') j++
    const leadStart = j
    while (j < len && (text[j] === ' ' || text[j] === '\t')) j++
    while (j < len && (text[j] === '\r' || text[j] === '\n')) {
      j++
      while (j < len && (text[j] === ' ' || text[j] === '\t')) j++
    }
    if (!startsWithCi(text, j, 'URL:')) {
      parts.push(text.slice(i, at + 1))
      advance(at + 1, true)
      continue
    }
    j += 4
    while (j < len && (text[j] === ' ' || text[j] === '\t')) j++
    if (text.startsWith('[redacted]', j)) {
      parts.push(text.slice(i, j))
      advance(j, true)
      continue
    }
    let end = j
    while (end < len && text[end] !== ' ' && text[end] !== '\t' && text[end] !== '\n' && text[end] !== '\r') end++
    if (end === j) {
      parts.push(text.slice(i, j))
      advance(j, true)
      continue
    }
    if (at > i) parts.push(text.slice(i, at))
    if (at > i) {
      bytes += utf8LenRange(text, i, at)
      i = at
    }
    parts.push(text.slice(at, leadStart) + text.slice(leadStart, j - (j - leadStart)) )
    // Reconstruct: prefix through "URL:" plus spaces, then [redacted]
    // Easier: text.slice(at, j) is "request failed...URL:" + spaces? j is start of URL value.
    // We already moved i conceptually. Just emit from at to j + replacement.
    parts.pop()
    if (at > i) {
      /* already accounted */
    }
    parts.push(text.slice(at, j) + '[redacted]')
    // wait, parts may have already pushed at>i above then popped the botched one.
    // Reset this emission cleanly:
    advance(end, true)
    // Fix: the "if at > i" push already happened. Then I pushed botched, popped, pushed good from at.
    // Good if at>i was pushed before. Then parts.push(text.slice(at,j)+'[redacted]'). Good.
    continue
  }
  return parts.join('')
}

function redactUrlRequestBodyLinear(text: string, ctx?: ScrubDeadlineCtx): string {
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
    const at = indexOfCi(text, 'URL:', i)
    if (at < 0) {
      parts.push(text.slice(i))
      break
    }
    if (at > 0 && isAsciiWordChar(text.charCodeAt(at - 1))) {
      parts.push(text.slice(i, at + 1))
      advance(at + 1, true)
      continue
    }
    let j = at + 4
    while (j < len && (text[j] === ' ' || text[j] === '\t')) j++
    if (text.startsWith('[redacted]', j)) {
      parts.push(text.slice(i, j))
      advance(j, true)
      continue
    }
    let end = j
    while (end < len && text[end] !== ' ' && text[end] !== '\t' && text[end] !== '\n' && text[end] !== '\r') end++
    // lookahead: [ \\t]*\\r?\\n[ \\t]*Request body:
    let k = end
    while (k < len && (text[k] === ' ' || text[k] === '\t')) k++
    if (k < len && text[k] === '\r') k++
    if (k >= len || text[k] !== '\n') {
      parts.push(text.slice(i, at + 1))
      advance(at + 1, true)
      continue
    }
    k++
    while (k < len && (text[k] === ' ' || text[k] === '\t')) k++
    if (!startsWithCi(text, k, 'Request body:')) {
      parts.push(text.slice(i, at + 1))
      advance(at + 1, true)
      continue
    }
    if (at > i) parts.push(text.slice(i, at))
    if (at > i) {
      bytes += utf8LenRange(text, i, at)
      i = at
    }
    parts.push('URL: [redacted]')
    advance(end, true)
  }
  return parts.join('')
}

function redactUrlErrorContextLinear(text: string, ctx?: ScrubDeadlineCtx): string {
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
    const at = indexOfCi(text, 'URL:', i)
    if (at < 0) {
      parts.push(text.slice(i))
      break
    }
    if (at > 0 && isAsciiWordChar(text.charCodeAt(at - 1))) {
      parts.push(text.slice(i, at + 1))
      advance(at + 1, true)
      continue
    }
    let j = at + 4
    while (j < len && (text[j] === ' ' || text[j] === '\t')) j++
    if (text.startsWith('[redacted]', j)) {
      parts.push(text.slice(i, j))
      advance(j, true)
      continue
    }
    let end = j
    while (end < len && text[end] !== ' ' && text[end] !== '\\t' && text[end] !== '\\n' && text[end] !== '\\r') end++
    if (end === j) {
      parts.push(text.slice(i, j))
      advance(j, true)
      continue
    }
    if (at > i) parts.push(text.slice(i, at))
    if (at > i) {
      bytes += utf8LenRange(text, i, at)
      i = at
    }
    parts.push('URL: [redacted]')
    advance(end, true)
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
    out = go('r1_env_secrets', () => redactEnvSecretsLinear(out, env, ctx))
    // R2: viem's transport errors print `URL: <endpoint>` right after
    // "... request failed." or right before "Request body:".
    if (/url:/i.test(out) || /request failed/i.test(out)) {
    out = go('r2_request_failed_url', () => redactRequestFailedUrlLinear(out, ctx))
    out = go('r2_url_request_body', () => redactUrlRequestBodyLinear(out, ctx))
    if (opts.errorContext) {
      out = go('r2_url_error_context', () => redactUrlErrorContextLinear(out, ctx))
    }
    }
    if (out.includes('://') || out.includes('www.') || out.includes('WWW.')) {
      out = go('r3_urls', () => redactUrlsLinear(out, ctx))
    }
    // R6 (set-cookie before cookie so Set-Cookie is not treated as a cookie suffix)
    const hasSetCookie = /set-cookie/i.test(out)
    // /cookie/i also matches the syllable inside Set-Cookie. Bare Cookie
    // headers, JSON "cookie" keys, and cookie arrays still need the cookie
    // passes; Set-Cookie-only bodies must not pay for them (200 KB
    // setcookie_semis / setcookie_array_open).
    const hasBareCookie = /(?<![sS][eE][tT]-)cookie/i.test(out)
    // Header-line Set-Cookie is `set-cookie` then optional space then : or =.
    // JSON `"set-cookie":` has a quote between the name and colon and is
    // handled by json_headers / cookie arrays, as at 965e559a.
    const hasSetCookieLine = /set-cookie\s*[:=]/i.test(out)
    const hasJsonColonString = /"\s*:\s*"/.test(out)
    const hasDq = out.includes('"')
    const hasSq = out.includes("'")
    const hasNonCookieHeader = /(?:authorization|proxy-authorization|x-auth-token|x-api-key|api-key|x-payment(?:-response)?|cookie2)/i.test(out)
    if (hasSetCookieLine) {
    out = go('r6_setcookie_line', () => redactHeaderLinesLinear(out, [HTTP_HEADER_SET_COOKIE], 'set-cookie', ctx))
    }
    if (hasBareCookie) {
    out = go('r6_json_embedded_cookie', () => redactJsonEmbeddedCookieLinear(out, ctx))
    out = go('r6_cookie_line', () => redactHeaderLinesLinear(out, [HTTP_HEADER_COOKIE_ONLY], 'cookie', ctx))
    }
    if ((hasBareCookie || hasSetCookie) && (hasDq || hasSq)) {
      out = go('r6_cookie_arrays_dq', () => redactQuotedCookieArrays(out, '"', ctx))
      out = go('r6_cookie_arrays_sq', () => redactQuotedCookieArrays(out, "'", ctx))
    }
    if (hasNonCookieHeader) {
      out = go('r6_headers', () => redactHeaderLinesLinear(out, HTTP_REDACT_HEADER_NAMES.filter((n) => n !== 'cookie' && n !== 'set-cookie'), 'other', ctx))
    }
    if (out.includes('@') && out.includes(':')) {
      out = go('r6_userinfo', () => redactUserinfoLinear(out, ctx))
    }
    if (out.includes('--')) {
      out = go('r6_cli_flags', () => redactCliSensitiveFlagsLinear(out, ctx))
    }
    const hasJsonHeaderName = hasNonCookieHeader || hasBareCookie || hasSetCookie
    if (hasDq && hasJsonHeaderName && hasJsonColonString) {
    out = go('r6_json_headers', () => redactJsonHeadersLinear(out, ctx))
    }
    if (hasSq) {
    if (hasNonCookieHeader) {
    out = go('r6_sq_headers', () => redactSingleQuotedHeadersLinear(out, HTTP_REDACT_HEADER_NAMES.filter((n) => n !== 'cookie' && n !== 'set-cookie'), 'other', ctx))
    }
    if (hasBareCookie) {
    out = go('r6_sq_cookie_header', () => redactSingleQuotedHeadersLinear(out, [HTTP_HEADER_COOKIE_ONLY], 'cookie', ctx))
    }
    if (hasSetCookie) {
    out = go('r6_sq_setcookie_header', () => redactSingleQuotedHeadersLinear(out, [HTTP_HEADER_SET_COOKIE], 'set-cookie', ctx))
    }
    }
    if (/bearer/i.test(out)) {
      out = go('r6_bearer', () => redactBearerLinear(out, ctx))
    }
    out = go('r_well_known_prefixes', () => redactWellKnownSecretPrefixesLinear(out, ctx))
    out = go('r6_jwt', () => redactJwtLinear(out, ctx))
    // R4 (whitespace-split 32-byte hex and contiguous hex64)
    if (/[0-9a-fA-F]{16}/.test(out) || /[0-9a-fA-F]{2}(?:[ \t]+[0-9a-fA-F]{2}){7,}/.test(out)) {
    out = go('r4_split_hex32', () => redactSplitHex32Linear(out, ctx))
    out = go('r4_split_hex64', () => redactSplitHex64Linear(out, ctx))
    out = go('r4_hex64', () => redactHex64Linear(out, ctx))
    }
    // R5
    out = go('r5_mnemonics', () => redactMnemonics(out, ctx))
    if (out.includes(',')) {
    out = go('r5_comma_mnemonic', () => redactCommaMnemonicLinear(out, ctx))
    }
    if (out.includes('[')) {
    out = go('r5_json_array_mnemonic', () => redactJsonArrayMnemonicLinear(out, ctx))
    }
    return out
  } catch (e) {
    if (e instanceof ScrubBudgetExceededError) throw e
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
  // Choke point (W1): size / encode gate runs before any scrub pass.
  const gated = enforceWithholdOnSize(String(text))
  if (typeof gated === 'string') return gated
  // Load the wordlist before the production deadline clock starts.
  bip39Words()
  return runScrubWithBounds(gated.proceed, (s, ctx) => scrubCore(s, opts, ctx))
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

function untrustedArgMustWithhold(value: unknown, seen: WeakSet<object>, remaining: { n: number }): boolean {
  if (remaining.n <= 0) return true
  remaining.n--
  if (typeof value === 'string') {
    const T = getWithholdThresholdBytes()
    return value.length >= T || Buffer.byteLength(value, 'utf8') >= T
  }
  if (typeof value !== 'object' || value === null) return false
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return value.length >= getWithholdThresholdBytes()
  }
  if (seen.has(value)) return false
  seen.add(value)
  if (value instanceof Error) {
    return untrustedArgMustWithhold(value.message, seen, remaining) || untrustedArgMustWithhold(value.stack ?? '', seen, remaining)
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (untrustedArgMustWithhold(item, seen, remaining)) return true
    }
    return false
  }
  for (const item of Object.values(value as Record<string, unknown>)) {
    if (untrustedArgMustWithhold(item, seen, remaining)) return true
  }
  return false
}

export function installStdioConsoleSink(): void {
  if (stdioConsoleSinkInstalled) return
  stdioConsoleSinkInstalled = true
  const forward = (level: ConsoleLevel, args: unknown[]): void => {
    const line = untrustedArgMustWithhold(args, new WeakSet(), { n: 64 })
      ? SCRUB_BUDGET_PLACEHOLDER
      : format(...args)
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
