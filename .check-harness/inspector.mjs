import fs from 'node:fs'
import path from 'node:path'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function posToLineCol(src, idx) {
  const before = src.slice(0, idx)
  const lines = before.split('\n')
  return { lineNumber: lines.length - 1, columnNumber: lines[lines.length - 1].length }
}

export async function connectInspector({ port, chunksDir, logFile }) {
  let wsUrl = null
  const dead = Date.now() + 30_000
  while (Date.now() < dead && !wsUrl) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })
      if (r.ok) {
        const list = await r.json()
        if (Array.isArray(list) && list[0]?.webSocketDebuggerUrl) {
          wsUrl = list[0].webSocketDebuggerUrl
          break
        }
      }
    } catch {}
    await sleep(150)
  }
  if (!wsUrl) throw new Error(`Inspector port ${port} did not become ready`)

  const ws = new WebSocket(wsUrl)
  const pending = new Map()
  const events = []
  let nextId = 0

  function record(obj) {
    events.push(obj)
    if (logFile) {
      try {
        fs.appendFileSync(logFile, `${JSON.stringify(obj)}\n`)
      } catch {}
    }
  }

  function call(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++nextId
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
  }

  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(String(data))
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.args?.[0]?.value === 'QA_LP') {
      const raw = msg.params.args[1]?.value
      if (typeof raw === 'string') {
        try {
          record(JSON.parse(raw))
        } catch {
          record({ event: 'raw', raw, t: Date.now() })
        }
      }
    }
    if (msg.method === 'Debugger.paused') {
      void call('Debugger.resume').catch(() => {})
    }
    if (msg.id) {
      const p = pending.get(msg.id)
      pending.delete(msg.id)
      if (p) {
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else p.resolve(msg.result)
      }
    }
  }

  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = (e) => reject(new Error(`Inspector WS error: ${e?.message || e}`))
  })

  await call('Runtime.enable')
  await call('Debugger.enable')

  const files = fs.readdirSync(chunksDir).filter((n) => n.endsWith('.js'))
  const backendFile = files.find((n) => /^packed-backend-[\w-]{8}\.js$/.test(n))
  const lazyMiscFile = files.find((n) => /^packed-backend-lazy-misc-[\w-]{8}\.js$/.test(n))
  if (!backendFile || !lazyMiscFile) {
    throw new Error(`Missing expected chunks in ${chunksDir}: backend=${backendFile} lazyMisc=${lazyMiscFile}`)
  }

  const bpSummary = []
  async function setCond(fileName, idx, condition, label) {
    const fullPath = path.join(chunksDir, fileName)
    const src = fs.readFileSync(fullPath, 'utf8')
    const { lineNumber, columnNumber } = posToLineCol(src, idx)
    const urlRegex = `${fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`
    const res = await call('Debugger.setBreakpointByUrl', {
      urlRegex,
      lineNumber,
      columnNumber,
      condition
    })
    bpSummary.push({ label, fileName, lineNumber, columnNumber, locations: res.locations?.length ?? 0 })
    return res
  }

  // 1. Inspect packed-backend-*.js for AntigravityAccountService
  const backendSrc = fs.readFileSync(path.join(chunksDir, backendFile), 'utf8')

  const listAnchor = 'async listAccounts(){'
  const listStart = backendSrc.indexOf(listAnchor)
  if (listStart < 0) throw new Error('Could not locate listAccounts in backend chunk')
  const listSerRel = backendSrc.slice(listStart, listStart + 600).indexOf('this.serialize(')
  if (listSerRel < 0) throw new Error('Could not locate this.serialize in listAccounts')
  await setCond(
    backendFile,
    listStart + listSerRel,
    '(globalThis.__qaReadTag="list",console.log("QA_LP",JSON.stringify({event:"listAccountsSerialize",t:Date.now(),pending:this.pending,blockers:this.selectionBlockers??null})),false)',
    'listAccounts.serialize'
  )

  const usageAnchor = 'runPromptFreeUsageOp('
  const usageStart = backendSrc.indexOf(usageAnchor)
  if (usageStart < 0) throw new Error('Could not locate runPromptFreeUsageOp in backend chunk')
  const usageSerRel = backendSrc.slice(usageStart, usageStart + 400).indexOf('this.serialize(')
  if (usageSerRel < 0) throw new Error('Could not locate this.serialize in runPromptFreeUsageOp')
  await setCond(
    backendFile,
    usageStart + usageSerRel,
    '(globalThis.__qaReadTag="usage",console.log("QA_LP",JSON.stringify({event:"usageOpSerialize",t:Date.now(),pending:this.pending,blockers:this.selectionBlockers??null})),false)',
    'runPromptFreeUsageOp.serialize'
  )

  // Match serialize=(<op>,<mayPrompt>=!0[,<sel>=`blocking`])=>{
  const serMatch = /serialize=\((\w+),(\w+)=!0(?:,(\w+)=`blocking`)?\)=>\{/.exec(backendSrc.slice(listStart, listStart + 10000))
  if (!serMatch) throw new Error('Could not locate AntigravityAccountService.serialize in backend chunk')
  const serBodyIdx = listStart + serMatch.index + serMatch[0].length
  const opVar = serMatch[1]
  const selVar = serMatch[3] || null
  const selExpr = selVar ? selVar : '"legacy"'
  const wrapCond = `((() => {
    const tag = globalThis.__qaReadTag;
    globalThis.__qaReadTag = null;
    const h = globalThis.__qaHold;
    console.log("QA_LP", JSON.stringify({ event: "serializeEnter", tag, sel: ${selExpr}, pendingBefore: this.pending, blockersBefore: this.selectionBlockers ?? null, holdArmed: Boolean(h && h.armed), holdKind: h?.kind ?? null, t: Date.now() }));
    if (h && h.armed && (!h.kind || h.kind === tag)) {
      h.armed = false;
      const orig = ${opVar};
      const self = this;
      ${opVar} = async () => {
        console.log("QA_LP", JSON.stringify({ event: "readHoldStart", id: h.id, kind: tag, ms: h.ms, pending: self.pending, blockers: self.selectionBlockers ?? null, t: Date.now() }));
        await new Promise((res) => {
          globalThis.__qaReleaseHold = res;
          setTimeout(res, h.ms);
        });
        globalThis.__qaReleaseHold = null;
        console.log("QA_LP", JSON.stringify({ event: "readHoldEnd", id: h.id, kind: tag, pending: self.pending, blockers: self.selectionBlockers ?? null, t: Date.now() }));
        return orig();
      };
    }
  })(), false)`
  await setCond(backendFile, serBodyIdx, wrapCond, 'service.serialize')

  // Log selectAccount entries
  const selAcctMatch = /selectAccount\((\w+),(\w+),(\w+)\)\{/.exec(backendSrc.slice(listStart, listStart + 5000))
  if (selAcctMatch) {
    const selAcctIdx = listStart + selAcctMatch.index + selAcctMatch[0].length
    const idVar = selAcctMatch[1]
    const guardVar = selAcctMatch[3]
    await setCond(
      backendFile,
      selAcctIdx,
      `(console.log("QA_LP",JSON.stringify({event:"selectAccount",accountId:${idVar},guarded:Boolean(${guardVar}),kind:${guardVar}?.kind??null,pending:this.pending,blockers:this.selectionBlockers??null,t:Date.now()})),false)`,
      'service.selectAccount'
    )
  }

  // 2. Inspect packed-backend-lazy-misc-*.js for openAgyAttempt and defer
  const lazySrc = fs.readFileSync(path.join(chunksDir, lazyMiscFile), 'utf8')
  const blockMatch = /let (\w+)=await \w+\.automaticSelectionBlock\([^;]*\);/.exec(lazySrc)
  if (blockMatch) {
    const afterBlockIdx = blockMatch.index + blockMatch[0].length
    const bVar = blockMatch[1]
    await setCond(
      lazyMiscFile,
      afterBlockIdx,
      `(console.log("QA_LP",JSON.stringify({event:"autoBlock",block:${bVar}??null,t:Date.now()})),false)`,
      'openAgyAttempt.autoBlock'
    )
  }
  const deferMatch = /defer\(\w+,\w+,(\w+),\w+=\[\]\)\{/.exec(lazySrc)
  if (deferMatch) {
    const deferBodyIdx = deferMatch.index + deferMatch[0].length
    const midVar = deferMatch[1]
    await setCond(
      lazyMiscFile,
      deferBodyIdx,
      `(console.log("QA_LP",JSON.stringify({event:"busyDefer",midRun:Boolean(${midVar}),t:Date.now()})),false)`,
      'agySwitchDeferral.defer'
    )
  }

  record({ event: 'inspectorReady', breakpoints: bpSummary, t: Date.now() })

  return {
    events,
    breakpoints: bpSummary,
    async evalExpr(expression) {
      return await call('Runtime.evaluate', { expression, returnByValue: true })
    },
    async armHold({ id, kind, ms }) {
      const spec = JSON.stringify({ id, kind, ms, armed: true })
      await call('Runtime.evaluate', { expression: `globalThis.__qaHold = ${spec}; true` })
    },
    async clearHold() {
      await call('Runtime.evaluate', { expression: 'globalThis.__qaHold = null; globalThis.__qaReleaseHold?.(); true' })
    },
    async releaseHold() {
      await call('Runtime.evaluate', { expression: 'globalThis.__qaReleaseHold?.(); true' })
    },
    async waitEvent(pred, timeoutMs = 25_000, fromIdx = 0, desc = 'inspector event') {
      const until = Date.now() + timeoutMs
      while (Date.now() < until) {
        for (let i = fromIdx; i < events.length; i++) {
          if (pred(events[i])) return { hit: events[i], index: i }
        }
        await sleep(50)
      }
      throw new Error(`Timed out waiting for ${desc} (events=${events.length})`)
    },
    close() {
      try {
        ws.close()
      } catch {}
    }
  }
}
