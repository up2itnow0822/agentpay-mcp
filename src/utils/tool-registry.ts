/**
 * Single tool registry for the MCP server (SEC-20261204-01 / Bill D-18).
 *
 * Both the tools/list handler and the tools/call dispatcher read the registry
 * built here, so the list and the dispatcher cannot diverge.
 *
 * `bridge_usdc` is default-off: it is registered (listed and dispatchable)
 * only when AGENTPAY_ENABLE_BRIDGE_USDC is exactly "1". Any other value —
 * "true", "yes", "0", empty, unset — leaves it unregistered, and a call by that
 * name is rejected like any other unknown tool before any handler runs. Even
 * when registered, the 5.0.x handler is a fail-closed stub (the real bridge is
 * 8.0.0).
 */
import { bridgeUsdcTool } from '../tools/bridge.js'
import { sanitizeUntrustedInline } from './format.js'

export const BRIDGE_USDC_ENABLE_ENV = 'AGENTPAY_ENABLE_BRIDGE_USDC'

export interface ToolDefinition {
  name: string
}

type Env = Record<string, string | undefined>

/** Strict opt-in: only the exact string "1" enables bridge_usdc. */
export function isBridgeUsdcEnabled(env: Env = process.env): boolean {
  return env[BRIDGE_USDC_ENABLE_ENV] === '1'
}

/** Build the registry from the always-on tools plus any opt-in tools. */
export function buildToolRegistry<T extends ToolDefinition>(
  baseTools: readonly T[],
  env: Env = process.env
): Array<T | typeof bridgeUsdcTool> {
  const tools: Array<T | typeof bridgeUsdcTool> = [...baseTools]
  if (isBridgeUsdcEnabled(env)) {
    const after = tools.findIndex((t) => t.name === 'swap_tokens')
    tools.splice(after === -1 ? tools.length : after + 1, 0, bridgeUsdcTool)
  }
  return tools
}

export function isRegisteredTool(registry: readonly ToolDefinition[], name: unknown): boolean {
  return typeof name === 'string' && registry.some((t) => t.name === name)
}

/** The one error every unregistered name gets (isError, no handler invoked). */
export function unknownToolResult(registry: readonly ToolDefinition[], name: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text:
          `❌ Unknown tool: "${sanitizeUntrustedInline(name, 64)}". ` +
          `Available tools: ${registry.map((t) => t.name).join(', ')}`,
      },
    ],
    isError: true,
  }
}
