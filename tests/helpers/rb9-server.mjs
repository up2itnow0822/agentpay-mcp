#!/usr/bin/env node
/**
 * RB-9 raw net server in its own process. Body is built before listen.
 * Prints one JSON line { port } then serves until SIGTERM/SIGHUP.
 * Usage: node tests/helpers/rb9-server.mjs <case> <size>
 */
import net from 'node:net'
import zlib from 'node:zlib'

const CASE = process.argv[2] || 'identity'
const SIZE = process.argv[3] || '1'

function emptyGzipMember() {
  return zlib.gzipSync(Buffer.alloc(0))
}

async function gzipOfZeros(nbytes) {
  const gz = zlib.createGzip({ level: 9 })
  const chunks = []
  const done = new Promise((resolve, reject) => {
    gz.on('data', (c) => chunks.push(c))
    gz.on('end', resolve)
    gz.on('error', reject)
  })
  const block = Buffer.alloc(Math.min(nbytes, 1024 * 1024), 0)
  let left = nbytes
  while (left > 0) {
    const n = Math.min(left, block.length)
    const slice = n === block.length ? block : block.subarray(0, n)
    const ok = gz.write(slice)
    if (!ok) await new Promise((r) => gz.once('drain', r))
    left -= n
  }
  gz.end()
  await done
  return Buffer.concat(chunks)
}

async function buildBody() {
  if (CASE === 'gzip-bomb') {
    const body = await gzipOfZeros(1024 * 1024 * 1024)
    return { encoding: 'gzip', body, closeDelimited: false }
  }
  if (CASE === 'empty-flood') {
    const member = emptyGzipMember()
    const body = Buffer.concat(Array.from({ length: Math.ceil((3 * 1024 * 1024) / member.length) }, () => member))
    // Close-delimited so the client reads until wire_cap rather than declared_cap.
    return { encoding: 'gzip', body, closeDelimited: true }
  }
  const mib = Number(SIZE) || 1
  const raw = Buffer.alloc(Math.floor(mib * 1048576), 0x61)
  const closeDelimited = CASE === 'identity' && mib >= 16
  if (CASE === 'identity') return { encoding: undefined, body: raw, closeDelimited }
  if (CASE === 'gzip') return { encoding: 'gzip', body: zlib.gzipSync(raw), closeDelimited: false }
  if (CASE === 'deflate') return { encoding: 'deflate', body: zlib.deflateSync(raw), closeDelimited: false }
  if (CASE === 'br' || CASE === 'br-lgwin22') {
    return {
      encoding: 'br',
      body: zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_LGWIN]: 22 } }),
      closeDelimited: false,
    }
  }
  if (CASE === 'br-lgwin24') {
    return {
      encoding: 'br',
      body: zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_LGWIN]: 24 } }),
      closeDelimited: false,
    }
  }
  return { encoding: undefined, body: raw, closeDelimited: false }
}

const built = await buildBody()
const { encoding, body, closeDelimited } = built

const server = net.createServer((socket) => {
  socket.on('error', () => undefined)
  const chunks = []
  socket.on('data', (c) => {
    chunks.push(c)
    const raw = Buffer.concat(chunks)
    if (!raw.includes('\r\n\r\n')) return
    const encLine = encoding ? `Content-Encoding: ${encoding}\r\n` : ''
    const lengthLine = closeDelimited ? '' : `Content-Length: ${body.length}\r\n`
    const head = Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n${encLine}${lengthLine}\r\n`)
    socket.write(head)
    const CHUNK = 64 * 1024
    let off = 0
    const writeNext = () => {
      while (off < body.length) {
        const n = Math.min(CHUNK, body.length - off)
        const ok = socket.write(body.subarray(off, off + n))
        off += n
        if (!ok) {
          socket.once('drain', writeNext)
          return
        }
      }
      socket.end()
    }
    writeNext()
  })
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()
process.stdout.write(JSON.stringify({ port, case: CASE, size: SIZE, bodyBytes: body.length, closeDelimited: !!closeDelimited, encoding: encoding ?? 'identity' }) + '\n')

const shutdown = () => {
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 500).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
