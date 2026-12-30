#!/usr/bin/env node
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const port = Number(process.argv[2] || 9412)
const logPath = process.argv[3] || path.join(process.cwd(), 'sink.log')
fs.mkdirSync(path.dirname(logPath), { recursive: true })
const log = (line) => fs.appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`)

const server = http.createServer((req, res) => {
  log(`HTTP ${req.method} ${req.url}`)
  res.writeHead(403, { 'content-type': 'text/plain' })
  res.end('blocked\n')
})

server.on('connect', (req, socket) => {
  log(`CONNECT ${req.url}`)
  socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
  socket.destroy()
})

server.listen(port, '127.0.0.1', () => {
  log(`LISTENING 127.0.0.1:${port}`)
})
