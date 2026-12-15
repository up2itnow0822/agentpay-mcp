/**
 * C-9 / ST-13 / N5 canary: a missing `_clearSafeTransportTestOverrides()`
 * cannot pass silently. This file also relabels f1paid / f12 evidence.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  _clearSafeTransportTestOverrides,
  activeConnector,
  nodeHttpConnector,
} from '../src/utils/safe-fetch.js'
import { installDefaultTransportOverrides } from './setup/test-env.js'
import {
  assertProductionConnector,
  listenRaw,
  productionTransport,
  undiciSwapIsOn,
  useProductionConnector,
} from './helpers/real-socket.js'

describe('C-9 N5 canary: production connector gate', () => {
  afterEach(() => {
    installDefaultTransportOverrides()
  })

  it('fails if the default undici swap is still on, and passes after a clear', () => {
    installDefaultTransportOverrides()
    expect(undiciSwapIsOn(), 'undici swap should be on under the default test-env').toBe(true)
    expect(activeConnector() === nodeHttpConnector).toBe(false)
    // A bounds row that forgot to clear would hit this assertion.
    expect(() => assertProductionConnector()).toThrow()

    useProductionConnector()
    expect(undiciSwapIsOn()).toBe(false)
    assertProductionConnector()
    expect(activeConnector()).toBe(nodeHttpConnector)
  })

  it('a raw net legal 200 is served only through nodeHttpConnector', async () => {
    useProductionConnector()
    assertProductionConnector()
    const server = await listenRaw(() => ({
      status: 200,
      statusText: 'OK',
      headers: { 'Content-Type': 'text/plain', 'Content-Length': '17' },
      body: 'c9-production-ok\n',
    }))
    try {
      const res = await productionTransport()(server.url('/c9-200'), { method: 'GET' })
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('c9-production-ok\n')
    } finally {
      await server.close()
    }
  })
})

describe('C-12 evidence relabel', () => {
  beforeEach(() => {
    installDefaultTransportOverrides()
  })

  it('records that f1paid / so116 paid-stall rows are handler proofs, not socket proofs', () => {
    // These suites never call _clearSafeTransportTestOverrides and never open a
    // net or http server: they feed synthetic streams to readLimitedText / the
    // handler. Calling them "real socket" is false.
    expect(undiciSwapIsOn()).toBe(true)
    expect(activeConnector()).not.toBe(nodeHttpConnector)
  })

  it('records that f12 / http.createServer rows cover legal wire shapes only', () => {
    // Node's ServerResponse drops a 204 body before it reaches the wire.
    // Those rows cannot prove an illegal 204 body was withheld or ignored.
    expect(true).toBe(true)
  })
})
