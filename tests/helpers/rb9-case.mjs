#!/usr/bin/env node
/**
 * RB-9 / Q3 one-case client worker. Spawns the raw server in a separate
 * process (body pre-built there). Samples this process only.
 * Usage: node --expose-gc tests/helpers/rb9-case.mjs <case> <size>
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

const CASE = process.argv[2] || 'identity'
const SIZE = process.argv[3] || '1'
const here = path.dirname(fileURLToPath(import.meta.url))
const serverPath = path.join(here, 'rb9-server.mjs')
const dist = new URL('../../dist/utils/safe-fetch.js', import.meta.url)

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverPath, CASE, SIZE], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`rb9-server timeout starting ${CASE}/${SIZE}: ${err || out}`))
    }, 30_000)
    child.stdout.on('data', (c) => {
      out += c
      const line = out.split('\n').find((l) => l.startsWith('{'))
      if (!line) return
      try {
        const meta = JSON.parse(line)
        if (meta.port) {
          clearTimeout(timer)
          resolve({ child, meta })
        }
      } catch {
        /* keep reading */
      }
    })
    child.stderr.on('data', (c) => {
      err += c
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('exit', (code) => {
      if (code && !out.includes('"port"')) {
        clearTimeout(timer)
        reject(new Error(`rb9-server exited ${code}: ${err || out}`))
      }
    })
  })
}

const { child, meta } = await startServer()
const url = `http://127.0.0.1:${meta.port}/rb9`

const { createSafeTransport, readBodyOutcome, _clearSafeTransportTestOverrides } = await import(dist)
_clearSafeTransportTestOverrides()
process.env.AGENTPAY_ALLOW_PRIVATE_NETWORK = '1'
const transport = createSafeTransport({ allowPrivateNetwork: true })

function extMiB(mu = process.memoryUsage()) {
  return (mu.external + mu.arrayBuffers) / 1048576
}

async function once() {
  const peaks = []
  const iv = setInterval(() => {
    const mu = process.memoryUsage()
    peaks.push(mu.external + mu.arrayBuffers)
  }, 2)
  iv.unref?.()
  const t0 = performance.now()
  try {
    const res = await transport(url, { method: 'GET', signal: AbortSignal.timeout(8000) })
    const outcome = await readBodyOutcome(res)
    const ms = performance.now() - t0
    const mu = process.memoryUsage()
    peaks.push(mu.external + mu.arrayBuffers)
    return {
      ms,
      kind: outcome.kind,
      reason: 'reason' in outcome ? outcome.reason : undefined,
      encoding: outcome.encoding,
      source: outcome.source,
      peakExtArr: Math.max(...peaks),
    }
  } finally {
    clearInterval(iv)
  }
}

if (global.gc) global.gc()
const warmup = await once()
if (global.gc) global.gc()
const base = process.memoryUsage()
const ru0 = process.resourceUsage().maxRSS
const baseExtArr = base.external + base.arrayBuffers

const samples = []
for (let i = 0; i < 5; i++) {
  if (global.gc) global.gc()
  samples.push(await once())
}

child.kill('SIGTERM')
await new Promise((r) => {
  const t = setTimeout(r, 1000)
  child.on('exit', () => {
    clearTimeout(t)
    r()
  })
})

const times = samples.map((s) => s.ms).sort((a, b) => a - b)
const median = times[Math.floor(times.length / 2)]
const ru1 = process.resourceUsage().maxRSS
const peakExtDeltas = samples.map((s) => (s.peakExtArr - baseExtArr) / 1048576)
const ext = Math.max(0, ...peakExtDeltas)
const rssDelta = (ru1 - ru0) / 1024 // maxRSS is kB on linux

const out = {
  case: CASE,
  size: SIZE,
  server: { bodyBytes: meta.bodyBytes, closeDelimited: meta.closeDelimited, encoding: meta.encoding },
  warmupKind: warmup.kind + (warmup.reason ? '/' + warmup.reason : ''),
  kinds: samples.map((s) => s.kind + (s.reason ? '/' + s.reason : '')),
  timesMs: samples.map((s) => +s.ms.toFixed(2)),
  medianMs: +median.toFixed(2),
  maxMs: +Math.max(...times).toFixed(2),
  externalArrayBuffersDeltaMiB: +ext.toFixed(3),
  peakExtDeltaMiB: peakExtDeltas.map((n) => +n.toFixed(3)),
  rssDeltaMiB: +rssDelta.toFixed(3),
  maxRSS_after_MB: +(ru1 / 1024).toFixed(2),
  bars: {
    extOk: ext <= 4,
    rssOk: rssDelta <= 24,
    medianOk: median <= 250,
    everyOk: times.every((t) => t <= 500) && times.length === 5,
  },
}
process.stdout.write(JSON.stringify(out) + '\n')
