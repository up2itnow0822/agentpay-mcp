/**
 * MCP SDK boundary (SO f9fa2539 S1). Tool results are text-only: strip
 * structuredContent / _meta / non-text blocks; redact each text through safeText.
 */
import { formatError, sanitizeUntrustedInline } from './format.js'
import {
  REDACTION_GUARD_ERROR_TEXT,
  TEXT_OUTPUT_MAX_BYTES,
  getWithholdThresholdBytes,
  jsonByteLengthCapped,
} from './scrub-bounds.js'
import * as bounds from './scrub-bounds.js'
import { logErr, redactionGuardToolText, safeErrorText, safeText, ScrubBudgetExceededError, toolText } from './sink.js'

export { REDACTION_GUARD_ERROR_TEXT, TEXT_OUTPUT_MAX_BYTES }

export type ToolResult = {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

const TOOL_ERROR_WITHHELD = '[tool error withheld: safe formatting failed]'
export const REQUEST_ERROR_WITHHELD = 'request error withheld'

function withholdToolResult(reason: string): ToolResult {
  logErr(`[tool-guard:withhold:${reason}]`)
  // logErr may scrub its short diagnostic line; that is not a scrub of the body.
  bounds.setLastScrubInvoked(false)
  return {
    content: [redactionGuardToolText()],
    isError: true,
  }
}

function assertJsonSerializable(value: unknown): void {
  JSON.stringify(value)
}

function readTextBlock(block: unknown): string {
  if (!block || typeof block !== 'object') throw new Error('invalid content block')
  const record = block as Record<string, unknown>
  if (record.type !== 'text') throw new Error('non-text block')
  const raw = record.text
  if (typeof raw === 'string') return raw
  if (raw && typeof raw === 'object' && typeof (raw as { toJSON?: () => unknown }).toJSON === 'function') {
    const materialized = (raw as { toJSON: () => unknown }).toJSON()
    if (typeof materialized === 'string') return materialized
    throw new Error('toJSON did not return string')
  }
  throw new Error('invalid text field')
}

export function redactToolResult(result: unknown): ToolResult {
  const sized = jsonByteLengthCapped(result, getWithholdThresholdBytes())
  if (sized === 'overflow') {
    // MIN-2: same size-withhold choke point as enforceWithholdOnSize,
    // without allocating a T-byte dummy string.
    bounds.noteSizeWithhold()
    return withholdToolResult('scrub-budget')
  }
  try {
    assertJsonSerializable(result)
  } catch {
    return withholdToolResult('cycle')
  }
  if (!result || typeof result !== 'object') return withholdToolResult('shape')
  const raw = result as Record<string, unknown>
  const contentIn = raw.content
  if (!Array.isArray(contentIn)) return withholdToolResult('content')

  // MIN-1: snapshot each text block once (getter/toJSON TOCTOU).
  const snapshots: string[] = []
  for (const block of contentIn) {
    if (!block || typeof block !== 'object') return withholdToolResult('block')
    const record = block as Record<string, unknown>
    if (record.type !== 'text') continue
    try {
      snapshots.push(readTextBlock(block))
    } catch {
      return withholdToolResult('text')
    }
  }
  let incomingBytes = 0
  for (const text of snapshots) {
    incomingBytes += Buffer.byteLength(text, 'utf8')
  }
  if (incomingBytes >= getWithholdThresholdBytes()) {
    // Same size-withhold choke point as enforceWithholdOnSize (W1 canary).
    bounds.noteSizeWithhold()
    return withholdToolResult('scrub-budget')
  }
  const textBlocks: Array<{ type: 'text'; text: string }> = []
  for (const snapshot of snapshots) {
    if (new TextEncoder().encode(snapshot).length > TEXT_OUTPUT_MAX_BYTES) {
      return withholdToolResult('size-cap')
    }
    let text: string
    try {
      text = safeText(snapshot)
    } catch (e) {
      if (e instanceof ScrubBudgetExceededError) return withholdToolResult('scrub-budget')
      return withholdToolResult('redact')
    }
    if (text === REDACTION_GUARD_ERROR_TEXT) return withholdToolResult('scrub-budget')
    if (new TextEncoder().encode(text).length > TEXT_OUTPUT_MAX_BYTES) {
      return withholdToolResult('size-cap')
    }
    textBlocks.push(toolText(text))
  }

  const out: ToolResult = { content: textBlocks }
  if (raw.isError === true) out.isError = true
  return out
}

export async function guardToolCall(
  name: unknown,
  run: () => Promise<unknown> | unknown
): Promise<ToolResult> {
  try {
    return redactToolResult(await run())
  } catch (error: unknown) {
    try {
      const formatted = formatError(error, `Tool "${sanitizeUntrustedInline(String(name), 64)}"`)
      if (formatted === REDACTION_GUARD_ERROR_TEXT) return withholdToolResult('scrub-budget')
      return {
        content: [toolText(formatted)],
        isError: true,
      }
    } catch (e) {
      if (e instanceof ScrubBudgetExceededError) return withholdToolResult('scrub-budget')
      return {
        content: [toolText(TOOL_ERROR_WITHHELD)],
        isError: true,
      }
    }
  }
}

/** For non-tool handlers (list): a throw must not carry raw text out either. */
export async function guardRequest<T>(run: () => Promise<T> | T): Promise<T> {
  try {
    return await run()
  } catch (error: unknown) {
    let rawMessage: string
    try {
      rawMessage = error instanceof Error ? error.message : String(error)
    } catch {
      throw new Error(REQUEST_ERROR_WITHHELD)
    }
    throw new Error(safeErrorText(rawMessage))
  }
}