/**
 * B1 sensitive field masking for tool text (outside vendored redact-core).
 * Normalizes key names and masks string values in JSON-shaped and key=value text.
 */
import { SCRUB_MID_PASS_CHECK_BYTES, type ScrubDeadlineCtx } from './scrub-bounds.js'

export function normalizeSensitiveKeyName(name: string): string {
  return name.toLowerCase().replace(/[-_.\s]/g, '')
}

const SENSITIVE_KEY_EXACT = new Set([
  'apikey',
  'xapikey',
  'accesstoken',
  'refreshtoken',
  'authtoken',
  'sessiontoken',
  'bearertoken',
  'idtoken',
  'clientsecret',
  'secret',
  'secretkey',
  'privatekey',
  'password',
  'passphrase',
  'mnemonic',
  'seed',
  'seedphrase',
  'cookie',
  'cookie2',
  'setcookie',
  'authorization',
  'proxyauthorization',
  'xauthtoken',
  'xpayment',
  'credentials',
  'credential',
  'bearer',
  'dbpassword',
  'token',
  'apitoken',
  'passwd',
  'pwd',
  'jwt',
  'sessionid',
  'otp',
])

const SENSITIVE_KEY_SUFFIXES = ['password', 'passphrase', 'secret', 'privatekey', 'apikey', 'token'] as const

/** Suffix "token" would otherwise treat `tokenizer` as sensitive (SO over-redaction). */
const SENSITIVE_KEY_SUFFIX_EXCEPTIONS = new Set([
  'tokenizer',
  'fromtoken',
  'totoken',
  'paymenttoken',
  'buytoken',
  'selltoken',
  'inputtoken',
  'outputtoken',
  'basetoken',
  'quotetoken',
  'assettoken',
  'gastoken',
  'rewardtoken',
  'wrappedtoken',
  'nativetoken',
])

const SENSITIVE_KV_TO_EOL = new Set(['seed', 'mnemonic'])

const KEY_FIRST = /[A-Za-z]/
const KEY_REST = /[A-Za-z0-9_.\-%]/

/** Only the HTTP header wire form is masked by redactSecrets Set-Cookie rules. */
function isR6SetCookieHeaderKey(name: string): boolean {
  return name.trim().toLowerCase() === 'set-cookie'
}

export function isSensitiveTextKeyName(name: string): boolean {
  const normalized = normalizeSensitiveKeyName(decodeWireKeyName(name))
  if (SENSITIVE_KEY_SUFFIX_EXCEPTIONS.has(normalized)) return false
  if (SENSITIVE_KEY_EXACT.has(normalized)) return true
  return SENSITIVE_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
}

/** Bare key `token` only: ERC-20 address, 1-16 char symbol, number, object, or array is not masked. */
export function isErc20BareTokenValue(value: string): boolean {
  let v = value.trim()
  if (
    (v.startsWith('"') && v.endsWith('"') && v.length >= 2) ||
    (v.startsWith("'") && v.endsWith("'") && v.length >= 2)
  ) {
    v = v.slice(1, -1)
  }
  if (/^0x[0-9a-fA-F]{40}$/.test(v)) return true
  if (/^[A-Za-z0-9.]{1,16}$/.test(v)) return true
  if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(v)) return true
  if ((v.startsWith('{') && v.endsWith('}')) || (v.startsWith('[') && v.endsWith(']'))) return true
  return false
}

export function isBareTokenKeyName(name: string): boolean {
  return normalizeSensitiveKeyName(decodeWireKeyName(name)) === 'token'
}

export function shouldMaskSensitiveKeyValue(key: string, value: string): boolean {
  if (isR6SetCookieHeaderKey(key) || !isSensitiveTextKeyName(key)) return false
  if (isBareTokenKeyName(key) && isErc20BareTokenValue(value)) return false
  return true
}

function decodeWireKeyName(name: string): string {
  if (!name.includes('%')) return name
  try {
    return decodeURIComponent(name.replace(/\+/g, ' '))
  } catch {
    return name
  }
}

/** Representative wire forms for tests (one per logical sensitive name). */
export const SENSITIVE_TEXT_KEY_WIRE_FORMS = [
  'api_key',
  'apiKey',
  'x-api-key',
  'client_secret',
  'clientSecret',
  'access_token',
  'refresh_token',
  'auth_token',
  'session_token',
  'bearer_token',
  'id_token',
  'secret',
  'secret_key',
  'private_key',
  'privateKey',
  'password',
  'passphrase',
  'mnemonic',
  'seed',
  'seed_phrase',
  'cookie',
  'set-cookie',
  'authorization',
  'proxy-authorization',
  'x-auth-token',
  'x-payment',
  'credentials',
  'credential',
  'bearer',
  'db_password',
] as const

/** Suffix-rule wire forms exercised only in guard e2e tests. */
export const B1_GUARD_E2E_SUFFIX_WIRE_FORMS = ['SMTP_PASSWORD', 'webhookSecret'] as const

/** Full B1 guardToolCall matrix: exact set wire forms plus suffix examples. */
export const B1_GUARD_E2E_WIRE_FORMS = [
  ...SENSITIVE_TEXT_KEY_WIRE_FORMS,
  ...B1_GUARD_E2E_SUFFIX_WIRE_FORMS,
] as const

export const B1_TOKEN_FIELD_SURVIVORS = ['tokenAddress', 'tokenId', 'tokenAmount', 'tokenSymbol'] as const

function isWordCharCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  )
}

function isKeyFirstCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isKeyRestCode(code: number): boolean {
  return (
    isWordCharCode(code) ||
    code === 46 ||
    code === 45 ||
    code === 37
  )
}

function isWordChar(ch: string): boolean {
  return isWordCharCode(ch.charCodeAt(0))
}

function readKeyAt(text: string, start: number): { key: string; end: number } | null {
  if (start >= text.length || !isKeyFirstCode(text.charCodeAt(start))) return null
  let i = start + 1
  while (i < text.length && isKeyRestCode(text.charCodeAt(i))) i++
  return { key: text.slice(start, i), end: i }
}

/**
 * Single-quoted key at `start` (the opening quote). Linear: on a miss, skipTo
 * is past bytes already scanned so an unterminated quote is never re-walked.
 */
function readSingleQuotedKeyAt(
  text: string,
  start: number,
  progress?: (at: number) => void
): { key: string; end: number } | { skipTo: number } {
  if (text[start] !== "'") return { skipTo: start + 1 }
  const len = text.length
  let i = start + 1
  if (i >= len) return { skipTo: i }
  if (!isKeyFirstCode(text.charCodeAt(i))) return { skipTo: start + 1 }
  i++
  let next = start + 65536
  while (i < len && isKeyRestCode(text.charCodeAt(i))) {
    i++
    if (progress && i >= next) {
      progress(i)
      next = i + 65536
    }
  }
  if (i < len && text[i] === "'") return { key: text.slice(start + 1, i), end: i + 1 }
  // Unterminated or not closed immediately after the key body: do not rescan.
  return { skipTo: Math.max(start + 1, i) }
}

function skipWs(text: string, i: number): number {
  while (i < text.length) {
    const c = text.charCodeAt(i)
    if (c !== 32 && c !== 9) break
    i++
  }
  return i
}

function parseJsonString(text: string, start: number): { raw: string; end: number } | null {
  if (text[start] !== '"') return null
  let i = start + 1
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '\\') {
      i += text[i + 1] === 'u' ? 6 : 2
      continue
    }
    if (ch === '"') return { raw: text.slice(start + 1, i), end: i + 1 }
    i++
  }
  return null
}

function decodeJsonKey(rawKey: string): string {
  return rawKey.replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\\u([0-9a-fA-F]{4})/g, (_m, h) =>
    String.fromCharCode(parseInt(h, 16))
  )
}

/** Linear JSON "key":"value" walker — no length skip, no backtracking regex. */
function maskJsonStringFields(text: string): string {
  if (!text.includes('"')) return text
  const parts: string[] = []
  let i = 0
  const len = text.length
  while (i < len) {
    const q = text.indexOf('"', i)
    if (q < 0) {
      parts.push(text.slice(i))
      break
    }
    if (q > i) parts.push(text.slice(i, q))
    const keyParsed = parseJsonString(text, q)
    if (!keyParsed) {
      // No unescaped closer after this quote, so no later JSON string can start.
      parts.push(text.slice(i))
      break
    }
    let j = skipWs(text, keyParsed.end)
    if (text[j] !== ':') {
      parts.push(text.slice(q, keyParsed.end))
      i = keyParsed.end
      continue
    }
    j = skipWs(text, j + 1)
    if (text[j] !== '"') {
      parts.push(text.slice(q, j))
      i = j
      continue
    }
    const valParsed = parseJsonString(text, j)
    if (!valParsed) {
      parts.push(text.slice(q, j + 1))
      i = j + 1
      continue
    }
    const rawVal = valParsed.raw
    const key = decodeJsonKey(keyParsed.raw)
    const already = rawVal === '[redacted]' || rawVal.startsWith('[redacted-')
    if (!already && shouldMaskSensitiveKeyValue(key, rawVal)) {
      const escapedKey = JSON.stringify(key).slice(1, -1)
      parts.push(`"${escapedKey}":"[redacted]"`)
    } else {
      parts.push(text.slice(q, valParsed.end))
    }
    i = valParsed.end
  }
  return parts.join('')
}


const SET_COOKIE_ATTR_INLINE = /^(?:Path|Domain|Expires|Max-Age|SameSite)$/i
const SET_COOKIE_FLAG_INLINE = /^(?:HttpOnly|Secure)$/i

function redactUniformCookiePairsInline(raw: string): string | null {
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
  if (!name || SET_COOKIE_ATTR_INLINE.test(name) || SET_COOKIE_FLAG_INLINE.test(name)) return null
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

function redactSetCookieValueInline(raw: string): string {
  const uniform = raw.includes(',') ? null : redactUniformCookiePairsInline(raw)
  if (uniform !== null) return uniform
  const SET_COOKIE_ATTR = /^(?:Path|Domain|Expires|Max-Age|SameSite)$/i
  const SET_COOKIE_FLAG = /^(?:HttpOnly|Secure)$/i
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

function maskSetCookieKeyedValue(rawKey: string, rawVal: string, sepThrough: string): string {
  if (normalizeSensitiveKeyName(rawKey) === 'setcookie') {
    return `${rawKey}${sepThrough}${redactSetCookieValueInline(rawVal)}`
  }
  return `${rawKey}${sepThrough}[redacted]`
}

function maskTrailingChainedTokens(line: string): string {
  return line
    .replace(/(password\s*:\s*\[redacted\])\s+([A-Za-z0-9._-]+)/gi, '$1 [redacted]')
    .replace(/(password\s*=\s*\[redacted\])([;,])([A-Za-z0-9._-]+)/gi, '$1$2[redacted]')
}

function takeUnquotedValue(
  text: string,
  start: number,
  progress?: (at: number) => void
): { value: string; end: number } {
  let i = start
  let next = start + 65536
  while (i < text.length) {
    const ch = text[i]!
    if (ch === ';' || ch === ',' || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') break
    i++
    if (progress && i >= next) {
      progress(i)
      next = i + 65536
    }
  }
  return { value: text.slice(start, i), end: i }
}

function takeQuotedValue(
  text: string,
  start: number,
  quote: '"' | "'",
  progress?: (at: number) => void
): { value: string; end: number } {
  let i = start + 1
  let next = start + 65536
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '\\' && i + 1 < text.length) {
      i += 2
      continue
    }
    if (ch === quote) return { value: text.slice(start, i + 1), end: i + 1 }
    i++
    if (progress && i >= next) {
      progress(i)
      next = i + 65536
    }
  }
  return { value: text.slice(start), end: text.length }
}

function utf8LenRange(text: string, from: number, to: number): number {
  for (let k = from; k < to; k++) {
    if (text.charCodeAt(k) > 0x7f) return Buffer.byteLength(text.slice(from, to), 'utf8')
  }
  return to - from
}

function endsWithRandomSpace(text: string, i: number): boolean {
  if (i < 7) return false
  const sp = text.charCodeAt(i - 1)
  if (sp !== 32 && sp !== 9 && sp !== 10 && sp !== 13 && sp !== 0xa0) return false
  const a = i - 7
  return (
    (text.charCodeAt(a) | 32) === 114 &&
    (text.charCodeAt(a + 1) | 32) === 97 &&
    (text.charCodeAt(a + 2) | 32) === 110 &&
    (text.charCodeAt(a + 3) | 32) === 100 &&
    (text.charCodeAt(a + 4) | 32) === 111 &&
    (text.charCodeAt(a + 5) | 32) === 109
  )
}

function maskKvFieldsLinear(text: string, ctx?: Pick<ScrubDeadlineCtx, 'checkMidPass'>): string {
  const needKv = text.includes(':') || text.includes('=')
  if (!needKv) return text
  const parts: string[] = []
  let i = 0
  const len = text.length
  let bytes = 0
  let nextCheck = SCRUB_MID_PASS_CHECK_BYTES
  const tick = (): void => {
    if (!ctx?.checkMidPass) return
    if (bytes >= nextCheck) {
      ctx.checkMidPass(bytes)
      nextCheck = (Math.floor(bytes / SCRUB_MID_PASS_CHECK_BYTES) + 1) * SCRUB_MID_PASS_CHECK_BYTES
    }
  }
  const advance = (to: number, atBoundary: boolean): void => {
    bytes += utf8LenRange(text, i, to)
    i = to
    if (atBoundary) tick()
  }
  let scanFrom = -1
  let scanBytes = 0
  let lastScan = 0
  const progressScan = (at: number): void => {
    if (at <= i) return
    if (scanFrom !== i) {
      scanFrom = i
      scanBytes = 0
      lastScan = i
    }
    if (at > lastScan) {
      scanBytes += utf8LenRange(text, lastScan, at)
      lastScan = at
    }
    const b = bytes + scanBytes
    if (ctx?.checkMidPass && b >= nextCheck) {
      ctx.checkMidPass(b)
      nextCheck = (Math.floor(b / SCRUB_MID_PASS_CHECK_BYTES) + 1) * SCRUB_MID_PASS_CHECK_BYTES
    }
  }
  while (i < len) {
    const midWord =
      i > 0 &&
      isWordCharCode(text.charCodeAt(i - 1)) &&
      isWordCharCode(text.charCodeAt(i))
    if (midWord) {
      let k = i + 1
      while (k < len && isWordCharCode(text.charCodeAt(k))) k++
      parts.push(text.slice(i, k))
      advance(k, true)
      continue
    }
    let keyInfo: { key: string; end: number } | null = null
    if (text[i] === "'") {
      const quotedKey = readSingleQuotedKeyAt(text, i, progressScan)
      if ('skipTo' in quotedKey) {
        parts.push(text.slice(i, quotedKey.skipTo))
        advance(quotedKey.skipTo, true)
        continue
      }
      keyInfo = quotedKey
    } else {
      keyInfo = readKeyAt(text, i)
    }
    if (!keyInfo) {
      parts.push(text[i]!)
      advance(i + 1, true)
      continue
    }
    let j = skipWs(text, keyInfo.end)
    if (j >= len || (text[j] !== ':' && text[j] !== '=')) {
      parts.push(text.slice(i, keyInfo.end))
      advance(keyInfo.end, true)
      continue
    }
    j++
    j = skipWs(text, j)
    if (j >= len) {
      parts.push(text.slice(i))
      advance(len, true)
      break
    }
    const rawKey = keyInfo.key
    const keySpell = text.slice(i, keyInfo.end)
    const sepThrough = text.slice(keyInfo.end, j)
    const shortNonSecret = rawKey.length < 4 && !rawKey.includes('%') && !isSensitiveTextKeyName(rawKey)
    const norm = shortNonSecret ? '' : normalizeSensitiveKeyName(decodeWireKeyName(rawKey))
    let valEnd = j
    let masked = false
    if (text[j] === '"' || text[j] === "'") {
      const quoted = takeQuotedValue(text, j, text[j] as '"' | "'", progressScan)
      valEnd = quoted.end
      if (!shortNonSecret && shouldMaskSensitiveKeyValue(rawKey, quoted.value)) {
        parts.push(`${keySpell}${sepThrough}[redacted]`)
        masked = true
      }
    } else if (!shortNonSecret && SENSITIVE_KV_TO_EOL.has(norm)) {
      if (norm === 'seed' && endsWithRandomSpace(text, i)) {
        parts.push(text[i]!)
        advance(i + 1, false)
        continue
      }
      const lineEnd = text.indexOf('\n', j)
      valEnd = lineEnd < 0 ? len : lineEnd
      if (!isR6SetCookieHeaderKey(rawKey)) {
        parts.push(`${keySpell}${sepThrough}[redacted]`)
        masked = true
      }
    } else if (!shortNonSecret && text[i] !== "'" && normalizeSensitiveKeyName(rawKey) === 'setcookie') {
      const lineEnd = text.indexOf('\n', j)
      valEnd = lineEnd < 0 ? len : lineEnd
      parts.push(maskSetCookieKeyedValue(rawKey, text.slice(j, valEnd).trimEnd(), sepThrough))
      masked = true
    } else if (!shortNonSecret && isSensitiveTextKeyName(rawKey)) {
      const unquoted = takeUnquotedValue(text, j)
      valEnd = unquoted.end
      if (shouldMaskSensitiveKeyValue(rawKey, unquoted.value)) {
        parts.push(`${keySpell}${sepThrough}[redacted]`)
        masked = true
      }
    } else {
      valEnd = takeUnquotedValue(text, j).end
    }
    if (masked) {
      advance(valEnd, true)
      continue
    }
    parts.push(text.slice(i, valEnd))
    advance(valEnd, true)
  }
  return parts.join('')
}


function tryJsonStringPair(
  text: string,
  q: number,
  keyParsedArg?: { raw: string; end: number } | null
): { end: number; out: string | null } | null {
  if (text[q] !== '"') return null
  const keyParsed = keyParsedArg ?? parseJsonString(text, q)
  if (!keyParsed) return null
  let j = skipWs(text, keyParsed.end)
  if (text[j] !== ':') return null
  j = skipWs(text, j + 1)
  if (text[j] !== '"') return null
  const valParsed = parseJsonString(text, j)
  if (!valParsed) return null
  const rawVal = valParsed.raw
  const rawKey = keyParsed.raw
  // Keys shorter than 4 with no escapes match the KV shortNonSecret rule.
  if (rawKey.length < 4 && !rawKey.includes('\\') && !rawKey.includes('%') && !isSensitiveTextKeyName(rawKey)) {
    return { end: valParsed.end, out: null }
  }
  const key = decodeJsonKey(rawKey)
  const already = rawVal === '[redacted]' || rawVal.startsWith('[redacted-')
  if (!already && shouldMaskSensitiveKeyValue(key, rawVal)) {
    const escapedKey = JSON.stringify(key).slice(1, -1)
    return { end: valParsed.end, out: `"${escapedKey}":"[redacted]"` }
  }
  return { end: valParsed.end, out: null }
}

/** Single-pass JSON-string + key=value mask; mid-pass ticks every 64 KiB at token boundaries. */
function maskJsonAndKvFieldsLinear(text: string, ctx?: Pick<ScrubDeadlineCtx, 'checkMidPass'>): string {
  const needKv = text.includes(':') || text.includes('=')
  let needJson = text.includes('"')
  if (!needKv && !needJson) return text
  const parts: string[] = []
  let i = 0
  let copied = 0
  const len = text.length
  let bytes = 0
  let nextCheck = SCRUB_MID_PASS_CHECK_BYTES
  const tick = (): void => {
    if (!ctx?.checkMidPass) return
    if (bytes >= nextCheck) {
      ctx.checkMidPass(bytes)
      nextCheck = (Math.floor(bytes / SCRUB_MID_PASS_CHECK_BYTES) + 1) * SCRUB_MID_PASS_CHECK_BYTES
    }
  }
  const advance = (to: number, atBoundary: boolean): void => {
    bytes += utf8LenRange(text, i, to)
    i = to
    if (atBoundary) tick()
  }
  const flushTo = (to: number): void => {
    if (to > copied) {
      parts.push(text.slice(copied, to))
      copied = to
    }
  }
  const emitMasked = (from: number, to: number, masked: string): void => {
    flushTo(from)
    parts.push(masked)
    copied = to
  }
  let scanFrom = -1
  let scanBytes = 0
  let lastScan = 0
  const progressScan = (at: number): void => {
    if (at <= i) return
    if (scanFrom !== i) {
      scanFrom = i
      scanBytes = 0
      lastScan = i
    }
    if (at > lastScan) {
      scanBytes += utf8LenRange(text, lastScan, at)
      lastScan = at
    }
    const b = bytes + scanBytes
    if (ctx?.checkMidPass && b >= nextCheck) {
      ctx.checkMidPass(b)
      nextCheck = (Math.floor(b / SCRUB_MID_PASS_CHECK_BYTES) + 1) * SCRUB_MID_PASS_CHECK_BYTES
    }
  }
  while (i < len) {
    if (needJson && text[i] === '"') {
      const keyParsed = parseJsonString(text, i)
      if (!keyParsed) {
        needJson = false
      } else {
        const pair = tryJsonStringPair(text, i, keyParsed)
        if (pair) {
          if (pair.out !== null) emitMasked(i, pair.end, pair.out)
          advance(pair.end, true)
          continue
        }
      }
    }
    const midWord =
      i > 0 &&
      isWordCharCode(text.charCodeAt(i - 1)) &&
      isWordCharCode(text.charCodeAt(i))
    if (midWord) {
      let k = i + 1
      while (k < len && isWordCharCode(text.charCodeAt(k))) k++
      advance(k, true)
      continue
    }
    if (!needKv) {
      advance(i + 1, true)
      continue
    }
    let keyInfo: { key: string; end: number } | null = null
    if (text[i] === "'") {
      const quotedKey = readSingleQuotedKeyAt(text, i, progressScan)
      if ('skipTo' in quotedKey) {
        advance(quotedKey.skipTo, true)
        continue
      }
      keyInfo = quotedKey
    } else {
      keyInfo = readKeyAt(text, i)
    }
    if (!keyInfo) {
      advance(i + 1, true)
      continue
    }
    let j = skipWs(text, keyInfo.end)
    if (j >= len || (text[j] !== ':' && text[j] !== '=')) {
      advance(keyInfo.end, true)
      continue
    }
    j++
    j = skipWs(text, j)
    if (j >= len) {
      advance(len, true)
      break
    }
    const rawKey = keyInfo.key
    const keySpell = text.slice(i, keyInfo.end)
    const sepThrough = text.slice(keyInfo.end, j)
    const shortNonSecret = rawKey.length < 4 && !rawKey.includes('%') && !isSensitiveTextKeyName(rawKey)
    const norm = shortNonSecret ? '' : normalizeSensitiveKeyName(decodeWireKeyName(rawKey))
    let valEnd = j
    let masked: string | null = null
    if (text[j] === '"' || text[j] === "'") {
      const quoted = takeQuotedValue(text, j, text[j] as '"' | "'", progressScan)
      valEnd = quoted.end
      if (!shortNonSecret && shouldMaskSensitiveKeyValue(rawKey, quoted.value)) {
        masked = `${keySpell}${sepThrough}[redacted]`
      }
    } else if (!shortNonSecret && SENSITIVE_KV_TO_EOL.has(norm)) {
      if (norm === 'seed' && endsWithRandomSpace(text, i)) {
        advance(i + 1, false)
        continue
      }
      const lineEnd = text.indexOf('\n', j)
      valEnd = lineEnd < 0 ? len : lineEnd
      if (!isR6SetCookieHeaderKey(rawKey)) {
        masked = `${keySpell}${sepThrough}[redacted]`
      }
    } else if (!shortNonSecret && text[i] !== "'" && normalizeSensitiveKeyName(rawKey) === 'setcookie') {
      const lineEnd = text.indexOf('\n', j)
      valEnd = lineEnd < 0 ? len : lineEnd
      masked = maskSetCookieKeyedValue(rawKey, text.slice(j, valEnd).trimEnd(), sepThrough)
    } else if (!shortNonSecret && isSensitiveTextKeyName(rawKey)) {
      const unquoted = takeUnquotedValue(text, j)
      valEnd = unquoted.end
      if (shouldMaskSensitiveKeyValue(rawKey, unquoted.value)) {
        masked = `${keySpell}${sepThrough}[redacted]`
      }
    } else {
      valEnd = takeUnquotedValue(text, j).end
    }
    if (masked !== null) {
      let end = valEnd
      let n = 1
      const follow = '\n' + keySpell + sepThrough
      const followLen = follow.length
      if (valEnd >= len || text[valEnd] === '\n' || text[valEnd] === '\r') {
        while (end + followLen <= len && text.startsWith(follow, end)) {
          const after = end + followLen
          if (after < len && text[after] !== '\n' && text[after] !== '\r') break
          end = after
          n++
        }
      }
      const packed = n === 1 ? masked : masked + ('\n' + masked).repeat(n - 1)
      emitMasked(i, end, packed)
      advance(end, true)
      continue
    }
    advance(valEnd, true)
  }
  flushTo(len)
  return parts.join('')
}

function maskSensitiveLines(text: string, ctx?: Pick<ScrubDeadlineCtx, 'checkMidPass'>): string {
  if (!text.includes('password') || !text.includes('[redacted]')) return text
  if (!text.includes('\n')) return maskTrailingChainedTokens(text)
  let next = SCRUB_MID_PASS_CHECK_BYTES
  const tick = (bytes: number): void => {
    if (ctx?.checkMidPass && bytes >= next) {
      ctx.checkMidPass(bytes)
      next = (Math.floor(bytes / SCRUB_MID_PASS_CHECK_BYTES) + 1) * SCRUB_MID_PASS_CHECK_BYTES
    }
  }
  const parts: string[] = []
  let start = 0
  let bytes = 0
  while (start <= text.length) {
    const nl = text.indexOf('\n', start)
    const end = nl < 0 ? text.length : nl
    parts.push(maskTrailingChainedTokens(text.slice(start, end)))
    bytes += Buffer.byteLength(text.slice(start, end + (nl < 0 ? 0 : 1)), 'utf8')
    tick(bytes)
    if (nl < 0) break
    start = nl + 1
  }
  return parts.join('\n')
}


export function maskSensitiveTextFields(
  text: string,
  ctx?: Pick<ScrubDeadlineCtx, 'runPass' | 'checkMidPass'>
): string {
  if (!text) return text
  const run = ctx?.runPass ?? ((_n: string, work: () => string) => work())
  let out = run('maskJsonAndKvFieldsLinear', () => maskJsonAndKvFieldsLinear(text, ctx))
  out = run('maskSensitiveLines', () => maskSensitiveLines(out, ctx))
  return out
}
