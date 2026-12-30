#!/usr/bin/env node
import crypto from 'node:crypto'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { connectInspector } from './inspector.mjs'

const require = createRequire(import.meta.url)

const WORKTREE = path.resolve(process.env.CHECK_WORKTREE || process.cwd())
const WORK_DIR = path.resolve(process.env.CHECK_WORK_DIR || path.join(WORKTREE, '.check-work'))
const BIN_DIR = path.resolve(process.env.CHECK_BIN_DIR || path.join(WORK_DIR, 'bin'))
const OUT_DIR = path.resolve(process.env.CHECK_OUT_DIR || path.join(WORK_DIR, 'results'))
const HEAD_MAIN_DIR = path.resolve(process.env.CHECK_HEAD_MAIN_DIR || path.join(WORK_DIR, 'out-head-main'))
const BASE_MAIN_DIR = path.resolve(process.env.CHECK_BASE_MAIN_DIR || path.join(WORK_DIR, 'out-base-main'))
const TERM_HOST_BIN = path.resolve(process.env.CHECK_TERM_HOST_BIN || '')
const TERM_HOST_SHA = (process.env.CHECK_TERM_HOST_SHA || '').trim().toLowerCase()
const HARNESS_DIR = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const IS_WIN = process.platform === 'win32'
const IS_MAC = process.platform === 'darwin'
const IS_LINUX = process.platform === 'linux'

const { chromium } = require(path.join(WORKTREE, 'node_modules', 'playwright-core'))

fs.mkdirSync(WORK_DIR, { recursive: true })
fs.mkdirSync(OUT_DIR, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ts = () => new Date().toISOString().slice(11, 23)
const log = (msg) => {
  const line = `[${ts()}] ${msg}`
  fs.appendFileSync(path.join(OUT_DIR, 'driver.log'), `${line}\n`)
  process.stderr.write(`${line}\n`)
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
}

function b64u(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url')
}

function makeAgyToken(tag, sub, gen = 1) {
  const email = `${tag}@example.invalid`
  const idToken = `${b64u({ alg: 'RS256', typ: 'JWT' })}.${b64u({
    iss: 'https://accounts.google.com',
    sub,
    email,
    aud: 'synthetic-client',
    exp: 4102444800
  })}.synthetic_sig`
  return JSON.stringify({
    auth_method: 'consumer',
    unified: false,
    email,
    token: {
      access_token: `at-acct-${tag}-g${gen}`,
      refresh_token: `rt-acct-${tag}-g${gen}`,
      expiry: '2030-01-01T00:00:00Z',
      token_type: 'Bearer'
    },
    id_token: idToken
  })
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return []
  return fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l)
      } catch {
        return { raw: l }
      }
    })
}

function resolveElectronBin() {
  if (IS_MAC) {
    return path.join(WORKTREE, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
  }
  if (IS_WIN) {
    return path.join(WORKTREE, 'node_modules', 'electron', 'dist', 'electron.exe')
  }
  return path.join(WORKTREE, 'node_modules', 'electron', 'dist', 'electron')
}

const ELECTRON_BIN = resolveElectronBin()
let WIN_USER_SID = null
if (IS_WIN) {
  try {
    const out = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' })
    const m = /"(S-1-[^"]+)"/.exec(out)
    if (m) WIN_USER_SID = m[1]
  } catch {}
}
function hardenWindowsPrivatePath(targetPath, isDir) {
  if (!IS_WIN) return
  const userPrincipal = WIN_USER_SID ? `*${WIN_USER_SID}` : process.env.USERNAME || 'runneradmin'
  const perm = isDir ? '(OI)(CI)(F)' : '(F)'
  execFileSync(
    'icacls',
    [
      targetPath,
      '/inheritance:r',
      '/grant:r',
      `*S-1-5-18:${perm}`,
      `*S-1-5-32-544:${perm}`,
      `${userPrincipal}:${perm}`
    ],
    { stdio: 'ignore' }
  )
}
let portBase = 9540
function allocPorts() {
  const cdp = portBase
  const inspect = portBase + 1
  const sink = portBase + 2
  portBase += 4
  return { cdp, inspect, sink }
}

function swapMainBundle(tag) {
  const src = tag === 'base' ? BASE_MAIN_DIR : HEAD_MAIN_DIR
  const dst = path.join(WORKTREE, 'out', 'main')
  if (!fs.existsSync(path.join(src, 'index.js'))) {
    throw new Error(`Missing built main bundle for ${tag} at ${src}`)
  }
  fs.rmSync(dst, { recursive: true, force: true })
  fs.cpSync(src, dst, { recursive: true })
  const chunksDir = path.join(dst, 'chunks')
  const backendFile = fs.readdirSync(chunksDir).find((n) => /^packed-backend-[\w-]{8}\.js$/.test(n))
  const sha = backendFile ? sha256File(path.join(chunksDir, backendFile)) : sha256File(path.join(dst, 'index.js'))
  log(`Swapped out/main to ${tag} (backend=${backendFile} sha=${sha.slice(0, 12)})`)
  return { tag, backendFile, sha }
}

function readDiskAccount(homeDir) {
  const tokenPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
  if (!fs.existsSync(tokenPath)) return { present: false, tag: null, sub: null, refreshToken: null }
  try {
    const parsed = JSON.parse(fs.readFileSync(tokenPath, 'utf8'))
    const at = parsed?.token?.access_token || ''
    const rt = parsed?.token?.refresh_token || ''
    let sub = null
    const idTok = parsed?.id_token || parsed?.token?.id_token
    if (typeof idTok === 'string' && idTok.split('.').length === 3) {
      const claims = JSON.parse(Buffer.from(idTok.split('.')[1], 'base64url').toString('utf8'))
      sub = claims.sub || null
    }
    let tag = 'unknown'
    if (sub === '1001' || at.includes('acct-a')) tag = 'a'
    else if (sub === '1002' || at.includes('acct-b')) tag = 'b'
    else if (sub === '1003' || at.includes('acct-c')) tag = 'c'
    return { present: true, tag, sub, refreshToken: rt, expiry: parsed?.token?.expiry || null }
  } catch (err) {
    return { present: true, tag: 'error', error: String(err) }
  }
}

function inspectLiveTerminalHost(userDataDir) {
  const normUd = IS_WIN ? userDataDir.toLowerCase() : userDataDir
  const matches = []
  if (IS_LINUX) {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue
      try {
        const cmd = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').replace(/\0/g, ' ').trim()
        if (!cmd.includes('orca-terminal-host') || !cmd.includes(userDataDir)) continue
        const exe = fs.readlinkSync(`/proc/${entry}/exe`)
        matches.push({
          pid: Number(entry),
          execPath: exe,
          sha256: fs.existsSync(exe) ? sha256File(exe) : null,
          cmd: cmd.slice(0, 260)
        })
      } catch {}
    }
  } else if (IS_MAC) {
    const ps = spawnSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', timeout: 5000 })
    for (const line of (ps.stdout || '').split('\n')) {
      if (!line.includes('orca-terminal-host') || !line.includes(userDataDir)) continue
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)
      if (!m) continue
      const cmd = m[3]
      const binPath = cmd.split(' --')[0].trim()
      matches.push({
        pid: Number(m[1]),
        ppid: Number(m[2]),
        execPath: binPath,
        sha256: fs.existsSync(binPath) ? sha256File(binPath) : null,
        cmd: cmd.slice(0, 260)
      })
    }
  } else if (IS_WIN) {
    const ps = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='orca-terminal-host.exe'\" | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress"
      ],
      { encoding: 'utf8', timeout: 8000 }
    )
    const raw = (ps.stdout || '').trim()
    if (raw) {
      try {
        const parsed = JSON.parse(raw)
        const arr = Array.isArray(parsed) ? parsed : [parsed]
        for (const p of arr) {
          const cmd = String(p.CommandLine || '')
          if (!cmd.toLowerCase().includes(normUd)) continue
          const exe = p.ExecutablePath || null
          matches.push({
            pid: Number(p.ProcessId),
            ppid: Number(p.ParentProcessId),
            execPath: exe,
            sha256: exe && fs.existsSync(exe) ? sha256File(exe) : null,
            cmd: cmd.slice(0, 260)
          })
        }
      } catch {}
    }
  }
  return {
    expectedBin: TERM_HOST_BIN,
    expectedSha256: TERM_HOST_SHA,
    live: matches,
    verified: matches.some((m) => m.sha256 && (!TERM_HOST_SHA || m.sha256 === TERM_HOST_SHA))
  }
}

function checkNoSystemKeyringEntries() {
  if (IS_MAC) {
    const r = spawnSync('/usr/bin/security', ['find-generic-password', '-s', 'gemini'], {
      encoding: 'utf8',
      timeout: 5000
    })
    return { os: 'darwin', clean: r.status === 44, exitCode: r.status }
  }
  if (IS_WIN) {
    const r = spawnSync('cmdkey', ['/list'], { encoding: 'utf8', timeout: 5000 })
    const out = r.stdout || ''
    const hasGemini = /gemini:/i.test(out)
    return { os: 'win32', clean: !hasGemini, exitCode: r.status }
  }
  return { os: 'linux', clean: true, privateDbus: true }
}

class AppCase {
  constructor(caseId, opts = {}) {
    this.caseId = caseId
    this.opts = opts
    const { cdp, inspect, sink } = allocPorts()
    this.cdpPort = cdp
    this.inspectPort = inspect
    this.sinkPort = sink
    this.runDir = path.join(WORK_DIR, 'cases', `${caseId}-${Date.now().toString(36)}`)
    fs.mkdirSync(this.runDir, { recursive: true })
    this.runDir = fs.realpathSync(this.runDir)
    this.homeDir = path.join(this.runDir, 'home')
    this.userData = path.join(this.runDir, 'userData')
    this.repoDir = path.join(this.runDir, 'repo')
    this.wsDir = path.join(this.runDir, 'workspaces')
    this.tmpDir = path.join(this.runDir, 'tmp')
    this.runtimeDir = path.join(this.runDir, 'runtime')
    this.appdataDir = path.join(this.runDir, 'appdata')
    this.localAppdataDir = path.join(this.runDir, 'localappdata')
    this.emptyGitConfig = path.join(this.runDir, 'empty.gitconfig')
    this.agyLogPath = path.join(this.runDir, 'agy-events.jsonl')
    this.scenarioPath = path.join(this.runDir, 'agy-scenario.json')
    this.sinkLogPath = path.join(this.runDir, 'sink.log')
    this.inspectorLogPath = path.join(this.runDir, 'inspector-events.jsonl')
    this.appLogPath = path.join(this.runDir, 'app.log')
    this.dbusAddress = `unix:path=${path.join(this.runtimeDir, 'bus')}`
    this.dbusProc = null
    this.mockProc = null
    this.xvfbProc = null
    this.sinkProc = null
    this.display = null
    this.child = null
    this.browser = null
    this.page = null
    this.inspector = null
    this.busProof = null
  }

  prepare() {
    for (const d of [
      this.homeDir,
      path.join(this.homeDir, '.gemini', 'antigravity-cli', 'cache'),
      path.join(this.homeDir, '.config'),
      path.join(this.homeDir, '.local', 'share'),
      path.join(this.homeDir, '.local', 'state'),
      path.join(this.homeDir, '.cache'),
      this.userData,
      this.repoDir,
      this.wsDir,
      this.tmpDir,
      this.runtimeDir,
      this.appdataDir,
      this.localAppdataDir
    ]) {
      fs.mkdirSync(d, { recursive: true })
    }
    if (!IS_WIN) {
      for (const d of [this.homeDir, this.runtimeDir, this.userData, path.join(this.homeDir, '.gemini')]) {
        fs.chmodSync(d, 0o700)
      }
      fs.writeFileSync(path.join(this.homeDir, '.bashrc'), 'export PS1="$ "\n')
      fs.writeFileSync(path.join(this.homeDir, '.profile'), 'export PS1="$ "\n')
      fs.writeFileSync(path.join(this.homeDir, '.zshrc'), 'PROMPT="$ "\n')
    } else {
      hardenWindowsPrivatePath(this.homeDir, true)
      hardenWindowsPrivatePath(path.join(this.homeDir, '.gemini'), true)
      hardenWindowsPrivatePath(path.join(this.homeDir, '.gemini', 'antigravity-cli'), true)
    }
    fs.writeFileSync(this.emptyGitConfig, '')

    // Throwaway git repo
    fs.writeFileSync(path.join(this.repoDir, 'README.md'), '# Demo App\n\nSynthetic workspace.\n')
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: this.emptyGitConfig, GIT_CONFIG_NOSYSTEM: '1' }
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: this.repoDir, env: gitEnv })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: this.repoDir, env: gitEnv })
    execFileSync('git', ['config', 'user.email', 'user@example.invalid'], { cwd: this.repoDir, env: gitEnv })
    execFileSync('git', ['add', 'README.md'], { cwd: this.repoDir, env: gitEnv })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: this.repoDir, env: gitEnv })

    const nowMs = Date.now()
    const surface = this.opts.surface || 'terminal'
    const nativeChat = this.opts.nativeChat ?? (surface === 'chat')
    const settings = {
      workspaceDir: this.wsDir,
      agentDefaultSurface: surface,
      agentStatusHooksEnabled: true,
      claudeOAuthUsageEnabled: false,
      automaticAccountSwitching: true,
      nativeChatAutoContinueAfterUsageLimit: true,
      nativeChatAutoContinueAfterUsageLimitDefaultedOn: true,
      automaticUpdateMode: 'off',
      automaticUpdates: false,
      checkAgentCliUpdates: false,
      nativeChatInheritShellEnvironment: false,
      nativeChatProviders: { claude: false, codex: false, antigravity: nativeChat },
      statusBarUsageMode: 'verbose',
      usagePercentageDisplay: 'used',
      telemetry: {
        optedIn: false,
        installId: '00000000-0000-4000-8000-000000000000',
        existedBeforeTelemetryRelease: false
      },
      automaticAccountSwitchFloors: {
        codex: nowMs - 60_000,
        claude: nowMs - 60_000,
        antigravity: nowMs - 60_000
      }
    }
    const orcaData = {
      settings,
      onboarding: { flowVersion: 4, closedAt: 1, outcome: 'completed', lastCompletedStep: 5 },
      starNag: { dismissed: true, dismissedAt: 1 },
      ui: {
        contextualToursAutoEligible: false,
        usagePercentageDisplayChangeNoticeDismissed: true,
        statusBarUsageMode: 'verbose',
        usagePercentageDisplay: 'used',
        statusBarUsageCompactNoticeDismissed: true
      }
    }
    fs.writeFileSync(path.join(this.userData, 'orca-data.json'), JSON.stringify(orcaData, null, 2))
    fs.writeFileSync(path.join(this.userData, 'settings.json'), JSON.stringify(settings, null, 2))
  }

  writeScenario(sc) {
    fs.writeFileSync(this.scenarioPath, JSON.stringify(sc, null, 2))
  }

  writeAgyToken(tag, sub, gen = 1) {
    const p = path.join(this.homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, makeAgyToken(tag, sub, gen), IS_WIN ? undefined : { mode: 0o600 })
    if (IS_WIN) hardenWindowsPrivatePath(p, false)
  }

  readAgyEvents() {
    return readJsonl(this.agyLogPath)
  }

  async waitAgyEvent(pred, timeoutMs = 35_000, fromIdx = 0, desc = 'agy event') {
    const dead = Date.now() + timeoutMs
    while (Date.now() < dead) {
      const evs = this.readAgyEvents()
      for (let i = fromIdx; i < evs.length; i++) {
        if (pred(evs[i])) return { hit: evs[i], index: i, events: evs }
      }
      await sleep(100)
    }
    throw new Error(`Timed out waiting for ${desc} (events=${this.readAgyEvents().length})`)
  }

  async startInfra() {
    // Sink proxy
    const sinkFd = fs.openSync(path.join(this.runDir, 'sink-stderr.log'), 'a')
    this.sinkProc = spawn(process.execPath, [path.join(HARNESS_DIR, 'sink-proxy.mjs'), String(this.sinkPort), this.sinkLogPath], {
      stdio: ['ignore', sinkFd, sinkFd]
    })
    fs.closeSync(sinkFd)
    for (let i = 0; i < 40 && !fs.existsSync(this.sinkLogPath); i++) await sleep(50)

    if (!IS_LINUX) return

    const busConfPath = path.join(HARNESS_DIR, 'bus.conf')
    const busEnv = {
      PATH: '/usr/bin:/bin',
      HOME: this.homeDir,
      USERPROFILE: this.homeDir,
      XDG_CONFIG_HOME: path.join(this.homeDir, '.config'),
      XDG_DATA_HOME: path.join(this.homeDir, '.local', 'share'),
      XDG_STATE_HOME: path.join(this.homeDir, '.local', 'state'),
      XDG_CACHE_HOME: path.join(this.homeDir, '.cache'),
      XDG_RUNTIME_DIR: this.runtimeDir,
      DBUS_SESSION_BUS_ADDRESS: this.dbusAddress
    }
    const dbusFd = fs.openSync(path.join(this.runDir, 'dbus.log'), 'a')
    this.dbusProc = spawn('dbus-daemon', [`--config-file=${busConfPath}`, '--nofork', `--address=${this.dbusAddress}`], {
      env: busEnv,
      stdio: ['ignore', dbusFd, dbusFd]
    })
    fs.closeSync(dbusFd)
    const busSock = path.join(this.runtimeDir, 'bus')
    for (let i = 0; i < 60 && !fs.existsSync(busSock); i++) await sleep(100)
    if (!fs.existsSync(busSock)) throw new Error('Private D-Bus socket did not appear')

    const mockFd = fs.openSync(path.join(this.runDir, 'mock-secrets.log'), 'a')
    this.mockProc = spawn('python3', [path.join(HARNESS_DIR, 'mock.py')], {
      env: busEnv,
      stdio: ['ignore', mockFd, mockFd]
    })
    fs.closeSync(mockFd)

    let busOk = false
    for (let i = 0; i < 50; i++) {
      const chk = spawnSync('busctl', [`--address=${this.dbusAddress}`, '--no-pager', '--no-legend', 'list'], {
        env: busEnv,
        encoding: 'utf8',
        timeout: 5000
      })
      const lines = (chk.stdout || '').trim().split('\n').filter(Boolean)
      const hasDbus = lines.some((l) => l.trim().startsWith('org.freedesktop.DBus ') && l.includes(String(this.dbusProc.pid)))
      const hasSec = lines.some((l) => l.trim().startsWith('org.freedesktop.secrets ') && l.includes(String(this.mockProc.pid)))
      if (chk.status === 0 && hasDbus && hasSec) {
        busOk = true
        this.busProof = { dbusPid: this.dbusProc.pid, secretsPid: this.mockProc.pid, lines: lines.length }
        break
      }
      await sleep(120)
    }
    if (!busOk) throw new Error('Private D-Bus + mock secrets failed to initialize')

    // Private Xvfb
    const dispFile = path.join(this.runDir, 'xvfb.display')
    const dispFd = fs.openSync(dispFile, 'w')
    const xvfbErrFd = fs.openSync(path.join(this.runDir, 'xvfb.log'), 'a')
    this.xvfbProc = spawn('Xvfb', ['-displayfd', String(dispFd), '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], {
      stdio: ['ignore', 'ignore', xvfbErrFd, dispFd]
    })
    // Wait until Xvfb writes display number
    let disp = ''
    for (let i = 0; i < 60; i++) {
      try {
        disp = fs.readFileSync(dispFile, 'utf8').trim()
        if (/^\d+$/.test(disp)) break
      } catch {}
      await sleep(100)
    }
    fs.closeSync(dispFd)
    fs.closeSync(xvfbErrFd)
    if (!/^\d+$/.test(disp)) {
      // Fallback: pick a fixed high display
      try { this.xvfbProc.kill('SIGTERM') } catch {}
      const n = 50 + (this.cdpPort % 40)
      this.xvfbProc = spawn('Xvfb', [`:${n}`, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], { stdio: 'ignore' })
      await sleep(600)
      this.display = `:${n}`
    } else {
      this.display = `:${disp}`
    }
  }

  buildEnv() {
    const nodeDir = path.dirname(process.execPath)
    if (IS_WIN) {
      const sysRoot = process.env.SystemRoot || 'C:\\Windows'
      const winPath = [
        BIN_DIR,
        nodeDir,
        `${sysRoot}\\System32`,
        sysRoot,
        `${sysRoot}\\System32\\WindowsPowerShell\\v1.0`,
        'C:\\Program Files\\Git\\cmd'
      ].join(';')
      const drive = this.homeDir.slice(0, 2)
      const homePath = this.homeDir.slice(2)
      return {
        PATH: winPath,
        Path: winPath,
        HOME: this.homeDir,
        USERPROFILE: this.homeDir,
        HOMEDRIVE: drive,
        HOMEPATH: homePath,
        APPDATA: this.appdataDir,
        LOCALAPPDATA: this.localAppdataDir,
        TEMP: this.tmpDir,
        TMP: this.tmpDir,
        SystemRoot: sysRoot,
        WINDIR: sysRoot,
        ComSpec: process.env.ComSpec || `${sysRoot}\\System32\\cmd.exe`,
        PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.JS;.MSC',
        USERNAME: 'testuser',
        ORCA_BACKGROUND_LAUNCH: '1',
        ORCA_E2E_USER_DATA_DIR: this.userData,
        ORCA_E2E_HOME_DIR: this.homeDir,
        ORCA_TERMINAL_HOST_BIN: TERM_HOST_BIN,
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        CHECK_AGY_RUN_DIR: this.runDir,
        CHECK_WORK_DIR: WORK_DIR,
        CHECK_AGY_LOG: this.agyLogPath,
        CHECK_AGY_SCENARIO: this.scenarioPath,
        DISABLE_AUTOUPDATER: '1',
        DO_NOT_TRACK: '1',
        HTTP_PROXY: `http://127.0.0.1:${this.sinkPort}`,
        HTTPS_PROXY: `http://127.0.0.1:${this.sinkPort}`,
        NO_PROXY: '127.0.0.1,localhost',
        NODE_USE_ENV_PROXY: '1',
        GIT_CONFIG_GLOBAL: this.emptyGitConfig,
        GIT_CONFIG_NOSYSTEM: '1'
      }
    }
    const base = {
      PATH: `${BIN_DIR}:${nodeDir}:/usr/local/bin:/usr/bin:/bin`,
      HOME: this.homeDir,
      USERPROFILE: this.homeDir,
      USER: 'testuser',
      SHELL: '/bin/bash',
      LANG: 'C.UTF-8',
      TERM: 'xterm-256color',
      TMPDIR: this.tmpDir,
      XDG_CONFIG_HOME: path.join(this.homeDir, '.config'),
      XDG_DATA_HOME: path.join(this.homeDir, '.local', 'share'),
      XDG_STATE_HOME: path.join(this.homeDir, '.local', 'state'),
      XDG_CACHE_HOME: path.join(this.homeDir, '.cache'),
      ORCA_BACKGROUND_LAUNCH: '1',
      ORCA_DISABLE_MACOS_LOGIN_SHELL: '1',
      ORCA_E2E_USER_DATA_DIR: this.userData,
      ORCA_E2E_HOME_DIR: this.homeDir,
      ORCA_TERMINAL_HOST_BIN: TERM_HOST_BIN,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      CHECK_AGY_RUN_DIR: this.runDir,
      CHECK_WORK_DIR: WORK_DIR,
      CHECK_AGY_LOG: this.agyLogPath,
      CHECK_AGY_SCENARIO: this.scenarioPath,
      DISABLE_AUTOUPDATER: '1',
      DO_NOT_TRACK: '1',
      HTTP_PROXY: `http://127.0.0.1:${this.sinkPort}`,
      HTTPS_PROXY: `http://127.0.0.1:${this.sinkPort}`,
      NO_PROXY: '127.0.0.1,localhost',
      NODE_USE_ENV_PROXY: '1',
      GIT_CONFIG_GLOBAL: this.emptyGitConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      BROWSER: '/usr/bin/false'
    }
    if (IS_LINUX) {
      base.DISPLAY = this.display
      base.XDG_SESSION_TYPE = 'x11'
      base.GDK_BACKEND = 'x11'
      base.ELECTRON_OZONE_PLATFORM_HINT = 'x11'
      base.OZONE_PLATFORM = 'x11'
      base.XDG_RUNTIME_DIR = this.runtimeDir
      base.DBUS_SESSION_BUS_ADDRESS = this.dbusAddress
      base.DBUS_SYSTEM_BUS_ADDRESS = `unix:path=${path.join(this.runtimeDir, 'no-system')}`
    }
    return base
  }

  async launch() {
    this.prepare()
    await this.startInfra()
    const env = this.buildEnv()
    const args = [
      WORKTREE,
      `--user-data-dir=${this.userData}`,
      `--remote-debugging-port=${this.cdpPort}`,
      '--remote-debugging-address=127.0.0.1',
      `--inspect=127.0.0.1:${this.inspectPort}`,
      '--disable-gpu',
      '--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
      `--proxy-server=http://127.0.0.1:${this.sinkPort}`,
      '--proxy-bypass-list=localhost,127.0.0.1'
    ]
    if (IS_LINUX) {
      args.push('--ozone-platform=x11', '--no-sandbox', '--disable-dev-shm-usage', '--password-store=gnome-libsecret')
    } else if (IS_MAC) {
      args.push('--use-mock-keychain')
    }

    const logFd = fs.openSync(this.appLogPath, 'a')
    this.child = spawn(ELECTRON_BIN, args, { env, cwd: WORKTREE, stdio: ['ignore', logFd, logFd] })
    fs.closeSync(logFd)
    this.child.on('exit', (code, signal) => log(`[${this.caseId}] electron exit code=${code} signal=${signal}`))

    // Wait for CDP
    const dead = Date.now() + 45_000
    let cdpReady = false
    while (Date.now() < dead && !cdpReady) {
      try {
        const r = await fetch(`http://127.0.0.1:${this.cdpPort}/json/version`, { signal: AbortSignal.timeout(2000) })
        if (r.ok) cdpReady = true
      } catch {}
      if (!cdpReady) await sleep(250)
    }
    if (!cdpReady) {
      const tail = fs.existsSync(this.appLogPath) ? fs.readFileSync(this.appLogPath, 'utf8').slice(-2000) : ''
      throw new Error(`CDP port ${this.cdpPort} not ready (${this.caseId}). Log tail:\n${tail}`)
    }

    this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${this.cdpPort}`, { timeout: 25_000 })
    let page = null
    const pageDead = Date.now() + 35_000
    while (Date.now() < pageDead && !page) {
      for (const ctx of this.browser.contexts()) {
        for (const p of ctx.pages()) {
          try {
            if (await p.evaluate(() => Boolean(window.api?.runtime?.call && window.api?.pty && window.api?.repos))) {
              page = p
              break
            }
          } catch {}
        }
        if (page) break
      }
      if (!page) await sleep(250)
    }
    if (!page) throw new Error(`Renderer page not ready (${this.caseId})`)
    this.page = page
    await page.setViewportSize({ width: 1280, height: 800 })
    await sleep(1200)
    await this.dismissPopups()

    // Connect V8 inspector to main process
    this.inspector = await connectInspector({
      port: this.inspectPort,
      chunksDir: path.join(WORKTREE, 'out', 'main', 'chunks'),
      logFile: this.inspectorLogPath
    })
  }

  async dismissPopups() {
    for (let r = 0; r < 3; r++) {
      const clicked = await this.page
        .evaluate(() => {
          let c = 0
          for (const b of document.querySelectorAll('button')) {
            const t = (b.textContent || '').trim()
            const rect = b.getBoundingClientRect()
            if (rect.width <= 0 || rect.height <= 0) continue
            if (/^(Keep Minimal|Stay in terminal|Got it|Dismiss|Skip|Not now|Later|No thanks|Skip tour)$/i.test(t)) {
              b.click()
              c++
            }
          }
          return c
        })
        .catch(() => 0)
      if (!clicked) break
      await sleep(200)
    }
  }

  async rpc(method, params = {}, withOrch = false) {
    const payload = {
      method,
      params,
      ...(withOrch ? { orchestration: { contractVersion: 1, requestId: crypto.randomUUID() } } : {})
    }
    const resp = await this.page.evaluate((a) => window.api.runtime.call(a), payload)
    if (!resp || resp.ok === false) throw new Error(`RPC ${method} failed: ${JSON.stringify(resp)}`)
    return resp.result ?? resp.data ?? resp
  }

  async addRepo() {
    await this.page.evaluate((p) => window.api.repos.add({ path: p, kind: 'git' }), this.repoDir)
    await sleep(800)
  }

  async refreshActiveUsage(accountId) {
    await this.page.evaluate(async () => {
      await window.api.rateLimits?.refreshAntigravity?.().catch(() => {})
    })
    const dead = Date.now() + 15_000
    while (Date.now() < dead) {
      const state = await this.page.evaluate(() => window.api.rateLimits.get())
      const entry = (state?.antigravityAccounts || []).find((a) => a.accountId === accountId)
      if (entry?.rateLimits?.status === 'ok') return entry
      await sleep(250)
    }
    return null
  }

  /** Seeds A, B, C; refreshes specified accounts so unread ones stay stale for Linux menu reads. */
  async seedAccounts({ refreshTags = ['b', 'a'], initialSelect = 'a' } = {}) {
    const defs = [
      { tag: 'a', sub: '1001', name: 'Account A' },
      { tag: 'b', sub: '1002', name: 'Account B' },
      { tag: 'c', sub: '1003', name: 'Account C' }
    ]
    // Block active poller from caching an ok reading for accounts that must remain stale for menu reads
    const savedScenario = fs.existsSync(this.scenarioPath) ? JSON.parse(fs.readFileSync(this.scenarioPath, 'utf8')) : null
    if (savedScenario) {
      const seedSc = JSON.parse(JSON.stringify(savedScenario))
      seedSc.accounts = seedSc.accounts || {}
      for (const d of defs) {
        if (!refreshTags.includes(d.tag)) {
          const upper = d.tag.toUpperCase()
          seedSc.accounts[upper] = { ...(seedSc.accounts[upper] || {}), usageError: true }
        }
      }
      this.writeScenario(seedSc)
    }
    const ids = {}
    for (const d of defs) {
      this.writeAgyToken(d.tag, d.sub, 1)
      const added = await this.rpc('accounts.antigravityAddCurrent', { runtime: 'host' })
      const found = (added.accounts || []).find((a) => a.subject === d.sub)
      if (!found) throw new Error(`Failed to add ${d.name}`)
      ids[d.tag] = found.id
      await this.rpc('accounts.antigravityRename', { target: { runtime: 'host' }, accountId: found.id, displayName: d.name })
    }
    await this.rpc('accounts.antigravityReorder', { target: { runtime: 'host' }, accountIds: defs.map((d) => ids[d.tag]) })
    for (const t of refreshTags) {
      await this.rpc('accounts.antigravitySelect', { target: { runtime: 'host' }, accountId: ids[t], runningSessions: 'keep' })
      await sleep(250)
      await this.refreshActiveUsage(ids[t])
    }
    await this.rpc('accounts.antigravitySelect', { target: { runtime: 'host' }, accountId: ids[initialSelect], runningSessions: 'keep' })
    await sleep(400)
    if (savedScenario) this.writeScenario(savedScenario)
    return ids
  }

  async openAntigravityUsageMenu() {
    await this.dismissPopups()
    const direct = this.page.locator('button[aria-label*="Open Antigravity details and account switcher" i]').first()
    if (await direct.waitFor({ state: 'visible', timeout: 1200 }).then(() => true, () => false)) {
      await direct.click({ force: true })
      return { uiClicked: true, direct: true }
    }
    const usageBtn = this.page
      .locator('div[data-usage-row]:not([aria-hidden="true"]) button[data-usage-trigger]:visible, button[aria-label="Usage"]:visible')
      .first()
    if (await usageBtn.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false)) {
      await usageBtn.click({ force: true })
      await sleep(300)
      const sub = this.page
        .locator('[data-slot="dropdown-menu-sub-trigger"]:has-text("Antigravity"), [role="menu"] :text-is("Antigravity")')
        .first()
      if (await sub.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) {
        await sub.hover({ force: true })
        await sleep(300)
        return { uiClicked: true, direct: false }
      }
    }
    // Fallback if status bar usage popover did not render
    await this.page.evaluate(() => {
      void window.api.rateLimits?.fetchInactiveAntigravityAccounts?.(false)
    })
    return { uiClicked: false, direct: false }
  }

  async closeMenuIfOpen() {
    if (await this.page.locator('[role="menu"]').first().isVisible().catch(() => false)) {
      await this.page.keyboard.press('Escape').catch(() => {})
      await sleep(150)
    }
  }

  /** Starts the ~holdMs nonblocking read and returns once readHoldStart is observed inside service.serialize. */
  async startHeldRead({ id, holdMs }) {
    const startInspIdx = this.inspector.events.length
    if (IS_LINUX) {
      // Trigger real Usage menu read of C; wait until standin-agy starts C's usage probe, then arm hold for recordInactiveReadings.
      const cFile = path.join(this.runDir, 'c-usage-started')
      try { fs.unlinkSync(cFile) } catch {}
      const menuInfo = await this.openAntigravityUsageMenu()
      const deadC = Date.now() + 12_000
      while (Date.now() < deadC && !fs.existsSync(cFile)) await sleep(40)
      const cReadStarted = fs.existsSync(cFile)
      await this.inspector.armHold({ id, kind: 'usage', ms: holdMs })
      if (!cReadStarted) {
        // Fallback: explicitly invoke inactive refresh so C runs
        await this.page.evaluate(() => {
          void window.api.rateLimits?.fetchInactiveAntigravityAccounts?.(true)
        })
      }
      const { hit } = await this.inspector.waitEvent(
        (e) => e.event === 'readHoldStart' && e.id === id,
        15_000,
        startInspIdx,
        `readHoldStart(${id})`
      )
      return { trigger: 'menu-read-c', menuInfo, cReadStarted, holdStart: hit, listPromise: null }
    } else {
      // Mac/Windows: inactive menu reads are disabled by supportsInactiveAntigravityUsageOnPlatform(); use Settings account list (listAccounts).
      await this.inspector.armHold({ id, kind: 'list', ms: holdMs })
      const listPromise = this.rpc('accounts.antigravityList', { runtime: 'host' }).catch((err) => ({
        error: String(err?.message || err)
      }))
      const { hit } = await this.inspector.waitEvent(
        (e) => e.event === 'readHoldStart' && e.id === id,
        10_000,
        startInspIdx,
        `readHoldStart(${id})`
      )
      return { trigger: 'settings-account-list', menuInfo: null, cReadStarted: false, holdStart: hit, listPromise }
    }
  }

  async ptys() {
    return await this.page.evaluate(() => window.api.pty.listSessions())
  }

  async ptyWrite(ptyId, text) {
    await this.page.evaluate(({ id, t }) => window.api.pty.write(id, t, 'driving'), { id: ptyId, t: text })
  }

  async launchTerminal(promptText) {
    const launch = await this.rpc('agent.launch', {
      agent: 'antigravity',
      surface: 'terminal',
      target: { kind: 'existing', worktree: `path:${this.repoDir}` },
      ...(promptText ? { prompt: { text: promptText, delivery: 'submit' } } : {}),
      presentation: 'focused'
    })
    const paneKey = launch?.outcome?.paneKey ?? launch?.paneKey
    let pty = null
    const dead = Date.now() + 25_000
    while (Date.now() < dead) {
      pty = (await this.ptys()).find((p) => p.paneKey === paneKey)
      if (pty) break
      await sleep(200)
    }
    if (!pty) throw new Error(`PTY not found for paneKey=${paneKey}`)
    return { ptyId: pty.id, paneKey }
  }

  async getAccountState() {
    const st = await this.rpc('accounts.antigravityList', { runtime: 'host' })
    const rl = await this.page.evaluate(() => window.api.rateLimits.get()).catch(() => null)
    return { list: st, rateLimits: rl }
  }

  async snap(fileName) {
    try {
      await this.page.screenshot({ path: path.join(OUT_DIR, fileName), timeout: 10_000 })
      return fileName
    } catch {
      return null
    }
  }

  async stop() {
    if (this.inspector) {
      await Promise.race([this.inspector.clearHold().catch(() => {}), sleep(1500)])
      this.inspector.close()
      this.inspector = null
    }
    if (this.browser) {
      const b = this.browser
      this.browser = null
      this.page = null
      try {
        const s = await Promise.race([b.newBrowserCDPSession(), sleep(2000).then(() => null)])
        if (s) await Promise.race([s.send('Browser.close').catch(() => {}), sleep(2500)])
      } catch {}
      await Promise.race([b.close().catch(() => {}), sleep(1500)])
    }
    if (this.child && this.child.exitCode === null && !this.child.signalCode) {
      for (let i = 0; i < 50 && this.child.exitCode === null && !this.child.signalCode; i++) await sleep(100)
      if (this.child.exitCode === null && !this.child.signalCode) {
        try {
          if (IS_WIN) spawnSync('taskkill', ['/PID', String(this.child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 })
          else this.child.kill('SIGKILL')
        } catch {}
      }
    }
    // Stop any live terminal host belonging to this case's userData
    const hostInfo = inspectLiveTerminalHost(this.userData)
    for (const h of hostInfo.live) {
      try {
        if (IS_WIN) spawnSync('taskkill', ['/PID', String(h.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 })
        else process.kill(h.pid, 'SIGTERM')
      } catch {}
    }
    for (const p of [this.sinkProc, this.xvfbProc, this.mockProc, this.dbusProc]) {
      if (p && p.exitCode === null) {
        try {
          if (IS_WIN) spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 })
          else p.kill('SIGTERM')
        } catch {}
      }
    }
    for (const [src, suffix] of [
      [this.agyLogPath, 'agy-events.jsonl'],
      [this.inspectorLogPath, 'inspector-events.jsonl'],
      [this.appLogPath, 'app.log'],
      [this.sinkLogPath, 'sink.log']
    ]) {
      try {
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(OUT_DIR, `${this.caseId}-${suffix}`))
      } catch {}
    }
  }
}

function baseScenario() {
  return {
    cUsageDelayMs: 600,
    accounts: {
      A: { limitOnTrigger: true, usageRemainingFraction: 0.85 },
      B: { usageRemainingFraction: 0.85 },
      C: { usageRemainingFraction: 0.75 }
    }
  }
}

async function runCase1Trial(tag, trialNum, captureShot = false) {
  const caseId = `${tag}-case1-t${trialNum}`
  log(`=== Starting ${caseId} ===`)
  const app = new AppCase(caseId, { surface: 'terminal', nativeChat: false })
  try {
    await app.launch()
    app.writeScenario(baseScenario())
    await app.addRepo()
    const ids = await app.seedAccounts({ refreshTags: IS_LINUX ? ['b', 'a'] : ['b', 'c', 'a'], initialSelect: 'a' })

    // On Mac/Win trial 1 of head, first prove menu open does NOT trigger inactive C reads
    let menuProbe = null
    if (!IS_LINUX && tag === 'head' && trialNum === 1) {
      const beforeIdx = app.readAgyEvents().length
      const opened = await app.openAntigravityUsageMenu()
      await sleep(2200)
      await app.closeMenuIfOpen()
      const afterEvs = app.readAgyEvents().slice(beforeIdx)
      const inactiveC = afterEvs.filter((e) => e.event === 'usage' && e.isPrivateUsageHome)
      menuProbe = { opened, inactiveReadsCount: inactiveC.length, reason: 'supportsInactiveAntigravityUsageOnPlatform() is false on darwin/win32' }
      log(`[${caseId}] Mac/Win menu probe: inactiveReads=${inactiveC.length}`)
    }

    const { ptyId } = await app.launchTerminal('SEED_TERM CTX_TERM')
    const { hit: startA } = await app.waitAgyEvent((e) => e.event === 'terminal/start' && e.account === 'A', 25_000, 0, 'terminal start A')
    const convId = startA.conversationId
    await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'COMPLETED',
      25_000,
      0,
      'initial terminal COMPLETED'
    )
    const hostProof = inspectLiveTerminalHost(app.userData)
    await sleep(400)

    const hold = await app.startHeldRead({ id: caseId, holdMs: 3000 })
    const beforeLimitIdx = app.readAgyEvents().length
    await app.ptyWrite(ptyId, 'TRIGGER_LIMIT_A continue task\r')
    const { hit: stopErr } = await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'ERROR',
      15_000,
      beforeLimitIdx,
      'terminal Stop ERROR'
    )

    const { hit: holdEnd } = await app.inspector.waitEvent(
      (e) => e.event === 'readHoldEnd' && e.id === caseId,
      15_000,
      0,
      'readHoldEnd'
    )
    if (hold.listPromise) await hold.listPromise

    let bStart = null
    let bPrompt = null
    let bCompleted = null
    if (tag === 'head') {
      bStart = (await app.waitAgyEvent((e) => e.event === 'terminal/start' && e.account === 'B', 25_000, beforeLimitIdx, 'terminal start B')).hit
      bPrompt = (await app.waitAgyEvent((e) => e.event === 'terminal/prompt' && e.account === 'B', 35_000, beforeLimitIdx, 'terminal prompt B')).hit
      bCompleted = (
        await app.waitAgyEvent(
          (e) => e.event === 'terminal/hook' && e.account === 'B' && e.eventName === 'Stop' && e.terminationReason === 'COMPLETED',
          30_000,
          beforeLimitIdx,
          'terminal COMPLETED B'
        )
      ).hit
      if (captureShot) await app.snap(`shot-${caseId}.png`)
    } else {
      // Base: wait 8 s after hold ends to confirm terminal stays stuck on A forever
      await sleep(8000)
    }

    const evsAfter = app.readAgyEvents().slice(beforeLimitIdx)
    const bStarts = evsAfter.filter((e) => e.event === 'terminal/start' && e.account === 'B')
    const bPrompts = evsAfter.filter((e) => e.event === 'terminal/prompt' && e.account === 'B')
    const state = await app.getAccountState()
    const selectedAfter = Object.entries(ids).find(([, v]) => v === state.list.selectedAccountId)?.[0] || state.list.selectedAccountId
    const diskAfter = readDiskAccount(app.homeDir)
    const overlap = stopErr.t >= hold.holdStart.t && stopErr.t < holdEnd.t
    const cUsageEvents = app.readAgyEvents().filter((e) => e.account === 'C' && e.event === 'usage' && e.isPrivateUsageHome)

    const passed =
      tag === 'head'
        ? Boolean(
            overlap &&
              hostProof.verified &&
              selectedAfter === 'b' &&
              diskAfter.tag === 'b' &&
              bStarts.length === 1 &&
              bPrompts.length === 1 &&
              bStart?.conversationId === convId &&
              bStart?.resumed === true &&
              bCompleted &&
              (!IS_LINUX || cUsageEvents.length >= 1)
          )
        : Boolean(
            overlap &&
              hostProof.verified &&
              selectedAfter === 'a' &&
              diskAfter.tag === 'a' &&
              bStarts.length === 0 &&
              bPrompts.length === 0
          )

    const res = {
      caseId,
      tag,
      passed,
      trigger: hold.trigger,
      menuProbe,
      convId,
      overlap,
      holdStartT: hold.holdStart.t,
      stopErrT: stopErr.t,
      holdEndT: holdEnd.t,
      holdDurationMs: holdEnd.t - hold.holdStart.t,
      cUsageCount: cUsageEvents.length,
      bStarts: bStarts.length,
      bPrompts: bPrompts.length,
      bSameConv: bStart?.conversationId === convId,
      bResumed: Boolean(bStart?.resumed),
      bCompleted: Boolean(bCompleted),
      selectedAfter,
      diskAfter: diskAfter.tag,
      hostProof,
      autoBlocks: app.inspector.events.filter((e) => e.event === 'autoBlock' || e.event === 'busyDefer')
    }
    fs.writeFileSync(path.join(OUT_DIR, `${caseId}.json`), JSON.stringify(res, null, 2))
    log(`[${caseId}] passed=${passed} overlap=${overlap} selected=${selectedAfter} bStarts=${bStarts.length} bPrompts=${bPrompts.length} sameConv=${res.bSameConv}`)
    return res
  } finally {
    await app.stop()
  }
}

async function runCase2Trial(tag, trialNum) {
  const caseId = `${tag}-case2-t${trialNum}`
  log(`=== Starting ${caseId} ===`)
  const app = new AppCase(caseId, { surface: 'terminal', nativeChat: false })
  try {
    await app.launch()
    app.writeScenario(baseScenario())
    await app.addRepo()
    const ids = await app.seedAccounts({ refreshTags: IS_LINUX ? ['b', 'a'] : ['b', 'c', 'a'], initialSelect: 'a' })

    // Create coordinator terminal and orchestration run
    const coord = await app.rpc('terminal.create', {
      worktree: `path:${app.repoDir}`,
      presentation: 'background'
    })
    const coordHandle = coord?.handle || coord?.terminal?.handle || coord?.paneKey
    if (!coordHandle) throw new Error(`terminal.create missing handle: ${JSON.stringify(coord)}`)
    const runRes = await app.rpc(
      'orchestration.runCreate',
      { from: coordHandle, objective: `Worker switch check ${caseId}` },
      true
    )
    const runId = runRes?.run?.id || runRes?.id
    if (!runId) throw new Error(`runCreate missing runId: ${JSON.stringify(runRes)}`)

    const workerRes = await app.rpc(
      'orchestration.workerStart',
      {
        from: coordHandle,
        run: runId,
        worktree: `path:${app.repoDir}`,
        agent: 'antigravity',
        model: 'gemini-3-pro-m',
        spec: 'CTX_WORKER please check status then TRIGGER_WORKER_LIMIT'
      },
      true
    )
    const workerMode = workerRes?.mode?.mode || null
    log(`[${caseId}] workerStart mode=${workerMode} state=${workerRes?.state}`)

    // Wait until worker terminal receives prompt and hits the wait gate
    const { hit: startA } = await app.waitAgyEvent((e) => e.event === 'terminal/start' && e.account === 'A', 25_000, 0, 'worker start A')
    const convId = startA.conversationId
    await app.waitAgyEvent((e) => e.event === 'terminal/worker_wait_gate' && e.account === 'A', 25_000, 0, 'worker wait gate')
    const hostProof = inspectLiveTerminalHost(app.userData)

    const hold = await app.startHeldRead({ id: caseId, holdMs: 3000 })
    const beforeLimitIdx = app.readAgyEvents().length
    // Release worker gate so A immediately hits its limit inside the 3s hold
    fs.writeFileSync(path.join(app.runDir, 'worker-fire-limit'), '1')
    const { hit: stopErr } = await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'ERROR',
      15_000,
      beforeLimitIdx,
      'worker Stop ERROR'
    )
    const { hit: holdEnd } = await app.inspector.waitEvent((e) => e.event === 'readHoldEnd' && e.id === caseId, 15_000, 0, 'readHoldEnd')
    if (hold.listPromise) await hold.listPromise

    let bStart = null
    let bPrompt = null
    let bCompleted = null
    if (tag === 'head') {
      bStart = (await app.waitAgyEvent((e) => e.event === 'terminal/start' && e.account === 'B', 25_000, beforeLimitIdx, 'worker start B')).hit
      bPrompt = (await app.waitAgyEvent((e) => e.event === 'terminal/prompt' && e.account === 'B', 35_000, beforeLimitIdx, 'worker prompt B')).hit
      bCompleted = (
        await app.waitAgyEvent(
          (e) => e.event === 'terminal/hook' && e.account === 'B' && e.eventName === 'Stop' && e.terminationReason === 'COMPLETED',
          30_000,
          beforeLimitIdx,
          'worker COMPLETED B'
        )
      ).hit
    } else {
      await sleep(8000)
    }

    const evsAfter = app.readAgyEvents().slice(beforeLimitIdx)
    const bStarts = evsAfter.filter((e) => e.event === 'terminal/start' && e.account === 'B')
    const bPrompts = evsAfter.filter((e) => e.event === 'terminal/prompt' && e.account === 'B')
    const state = await app.getAccountState()
    const selectedAfter = Object.entries(ids).find(([, v]) => v === state.list.selectedAccountId)?.[0] || state.list.selectedAccountId
    const diskAfter = readDiskAccount(app.homeDir)
    const overlap = stopErr.t >= hold.holdStart.t && stopErr.t < holdEnd.t

    const passed =
      tag === 'head'
        ? Boolean(
            workerMode === 'terminal' &&
              overlap &&
              hostProof.verified &&
              selectedAfter === 'b' &&
              diskAfter.tag === 'b' &&
              bStarts.length === 1 &&
              bPrompts.length === 1 &&
              bStart?.conversationId === convId &&
              bStart?.resumed === true &&
              bCompleted
          )
        : Boolean(
            workerMode === 'terminal' &&
              overlap &&
              hostProof.verified &&
              selectedAfter === 'a' &&
              diskAfter.tag === 'a' &&
              bStarts.length === 0 &&
              bPrompts.length === 0
          )

    const res = {
      caseId,
      tag,
      passed,
      workerMode,
      trigger: hold.trigger,
      convId,
      overlap,
      holdStartT: hold.holdStart.t,
      stopErrT: stopErr.t,
      holdEndT: holdEnd.t,
      bStarts: bStarts.length,
      bPrompts: bPrompts.length,
      bSameConv: bStart?.conversationId === convId,
      bResumed: Boolean(bStart?.resumed),
      bCompleted: Boolean(bCompleted),
      selectedAfter,
      diskAfter: diskAfter.tag,
      hostProof
    }
    fs.writeFileSync(path.join(OUT_DIR, `${caseId}.json`), JSON.stringify(res, null, 2))
    log(`[${caseId}] passed=${passed} workerMode=${workerMode} overlap=${overlap} selected=${selectedAfter} bStarts=${bStarts.length}`)
    return res
  } finally {
    await app.stop()
  }
}

async function runCase3() {
  const caseId = 'head-case3'
  log(`=== Starting ${caseId} (17s held read + next limit) ===`)
  const app = new AppCase(caseId, { surface: 'terminal', nativeChat: false })
  try {
    await app.launch()
    app.writeScenario(baseScenario())
    await app.addRepo()
    const ids = await app.seedAccounts({ refreshTags: IS_LINUX ? ['b', 'a'] : ['b', 'c', 'a'], initialSelect: 'a' })

    const { ptyId } = await app.launchTerminal('SEED_TERM CTX_TERM')
    const { hit: startA } = await app.waitAgyEvent((e) => e.event === 'terminal/start' && e.account === 'A', 25_000, 0, 'terminal start A')
    const convId = startA.conversationId
    await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'COMPLETED',
      25_000,
      0,
      'initial terminal COMPLETED'
    )
    await sleep(400)

    // Part 1: 17s held read -> terminal times out at 15s, nothing written after 17s release
    const hold = await app.startHeldRead({ id: caseId, holdMs: 17_000 })
    const beforeLimit1 = app.readAgyEvents().length
    await app.ptyWrite(ptyId, 'TRIGGER_LIMIT_A first limit\r')
    const { hit: stopErr1 } = await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'ERROR',
      15_000,
      beforeLimit1,
      'terminal Stop ERROR #1'
    )
    const { hit: holdEnd } = await app.inspector.waitEvent((e) => e.event === 'readHoldEnd' && e.id === caseId, 30_000, 0, 'readHoldEnd 17s')
    if (hold.listPromise) await hold.listPromise
    await sleep(5000)

    const evsAfter1 = app.readAgyEvents().slice(beforeLimit1)
    const bStarts1 = evsAfter1.filter((e) => e.event === 'terminal/start' && e.account === 'B').length
    const state1 = await app.getAccountState()
    const selectedAfter17s = Object.entries(ids).find(([, v]) => v === state1.list.selectedAccountId)?.[0] || state1.list.selectedAccountId
    const diskAfter17s = readDiskAccount(app.homeDir)

    // Part 2: next limit with no held read works!
    const beforeLimit2 = app.readAgyEvents().length
    await app.ptyWrite(ptyId, 'TRIGGER_LIMIT_A next limit\r')
    await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'ERROR',
      15_000,
      beforeLimit2,
      'terminal Stop ERROR #2'
    )
    const { hit: bStart2 } = await app.waitAgyEvent((e) => e.event === 'terminal/start' && e.account === 'B', 25_000, beforeLimit2, 'terminal start B #2')
    const { hit: bPrompt2 } = await app.waitAgyEvent((e) => e.event === 'terminal/prompt' && e.account === 'B', 35_000, beforeLimit2, 'terminal prompt B #2')
    const { hit: bComp2 } = await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'B' && e.eventName === 'Stop' && e.terminationReason === 'COMPLETED',
      30_000,
      beforeLimit2,
      'terminal COMPLETED B #2'
    )
    const evsAfter2 = app.readAgyEvents().slice(beforeLimit2)
    const bPrompts2 = evsAfter2.filter((e) => e.event === 'terminal/prompt' && e.account === 'B').length
    const state2 = await app.getAccountState()
    const selectedAfterNext = Object.entries(ids).find(([, v]) => v === state2.list.selectedAccountId)?.[0] || state2.list.selectedAccountId
    const diskAfterNext = readDiskAccount(app.homeDir)

    const holdDurationMs = holdEnd.t - hold.holdStart.t
    const passed = Boolean(
      holdDurationMs >= 16_500 &&
        stopErr1.t >= hold.holdStart.t &&
        stopErr1.t < holdEnd.t &&
        selectedAfter17s === 'a' &&
        diskAfter17s.tag === 'a' &&
        bStarts1 === 0 &&
        selectedAfterNext === 'b' &&
        diskAfterNext.tag === 'b' &&
        bStart2.conversationId === convId &&
        bStart2.resumed === true &&
        bPrompts2 === 1 &&
        bComp2
    )

    const res = {
      caseId,
      passed,
      trigger: hold.trigger,
      convId,
      holdDurationMs,
      selectedAfter17s,
      diskAfter17s: diskAfter17s.tag,
      bStartsAfter17s: bStarts1,
      selectedAfterNext,
      diskAfterNext: diskAfterNext.tag,
      bNextSameConv: bStart2.conversationId === convId,
      bNextPrompts: bPrompts2,
      bNextPromptPreview: bPrompt2.promptPreview
    }
    fs.writeFileSync(path.join(OUT_DIR, `${caseId}.json`), JSON.stringify(res, null, 2))
    log(`[${caseId}] passed=${passed} holdMs=${holdDurationMs} after17s=${selectedAfter17s}/${diskAfter17s.tag} afterNext=${selectedAfterNext}/${diskAfterNext.tag}`)
    return res
  } finally {
    await app.stop()
  }
}

async function runCase4(tag) {
  // Sub-trial 4a: chat at limit during 3s read defers on busy (as on main) and recovers on retry
  // Sub-trial 4b: chat at limit during 5s read -> person's own message in between is NOT held up
  const run4a = async () => {
    const caseId = `${tag}-case4a-retry`
    log(`=== Starting ${caseId} ===`)
    const app = new AppCase(caseId, { surface: 'chat', nativeChat: true })
    try {
      await app.launch()
      app.writeScenario(baseScenario())
      await app.addRepo()
      const ids = await app.seedAccounts({ refreshTags: IS_LINUX ? ['b', 'a'] : ['b', 'c', 'a'], initialSelect: 'a' })

      const launched = await app.rpc('agent.launch', {
        agent: 'antigravity',
        surface: 'chat',
        target: { kind: 'existing', worktree: `path:${app.repoDir}` },
        sessionOptions: { model: 'gemini-3-pro-m' },
        prompt: { text: 'Hello CTX_CHAT setup', delivery: 'submit' },
        presentation: 'focused'
      })
      const sessionId = launched?.outcome?.sessionId || launched?.sessionId
      const { hit: initReply } = await app.waitAgyEvent((e) => e.event === 'session/reply' && e.account === 'A', 25_000, 0, 'chat init reply A')
      const convId = initReply.sessionId
      await sleep(600)

      const hold = await app.startHeldRead({ id: caseId, holdMs: 3000 })
      const beforeLimit = app.readAgyEvents().length
      await app.rpc('agent.send', { id: sessionId, text: 'TRIGGER_LIMIT_A check chat' }, true)
      const { hit: refusal } = await app.waitAgyEvent((e) => e.event === 'session/quota_refusal' && e.account === 'A', 15_000, beforeLimit, 'chat quota refusal A')
      const { hit: holdEnd } = await app.inspector.waitEvent((e) => e.event === 'readHoldEnd' && e.id === caseId, 15_000, 0, 'readHoldEnd')
      if (hold.listPromise) await hold.listPromise

      // Wait for 10s sweep retry to move to B and continue once in same conversation
      const { hit: bPrompt } = await app.waitAgyEvent((e) => e.event === 'session/prompt' && e.account === 'B', 30_000, beforeLimit, 'chat prompt B')
      const { hit: bReply } = await app.waitAgyEvent((e) => e.event === 'session/reply' && e.account === 'B', 20_000, beforeLimit, 'chat reply B')
      const state = await app.getAccountState()
      const selectedAfter = Object.entries(ids).find(([, v]) => v === state.list.selectedAccountId)?.[0] || state.list.selectedAccountId
      const busyBeforeEnd = app.inspector.events.some(
        (e) => (e.event === 'autoBlock' && e.block === 'busy' || e.event === 'busyDefer') && e.t >= hold.holdStart.t && e.t <= holdEnd.t + 500
      )
      const overlap = refusal.t >= hold.holdStart.t && refusal.t < holdEnd.t
      const bPrompts = app.readAgyEvents().slice(beforeLimit).filter((e) => e.event === 'session/prompt' && e.account === 'B').length

      const passed = Boolean(
        overlap &&
          busyBeforeEnd &&
          selectedAfter === 'b' &&
          bPrompt.sessionId === convId &&
          bPrompts === 1 &&
          bReply
      )
      const res = {
        caseId,
        tag,
        passed,
        trigger: hold.trigger,
        convId,
        overlap,
        busyBeforeEnd,
        selectedAfter,
        bSameConv: bPrompt.sessionId === convId,
        bPrompts,
        retryDelayMs: bPrompt.t - refusal.t
      }
      fs.writeFileSync(path.join(OUT_DIR, `${caseId}.json`), JSON.stringify(res, null, 2))
      log(`[${caseId}] passed=${passed} busyBeforeEnd=${busyBeforeEnd} selected=${selectedAfter} retryDelayMs=${res.retryDelayMs}`)
      return res
    } finally {
      await app.stop()
    }
  }

  const run4b = async () => {
    const caseId = `${tag}-case4b-person-msg`
    log(`=== Starting ${caseId} ===`)
    const app = new AppCase(caseId, { surface: 'chat', nativeChat: true })
    try {
      await app.launch()
      app.writeScenario(baseScenario())
      await app.addRepo()
      const ids = await app.seedAccounts({ refreshTags: IS_LINUX ? ['b', 'a'] : ['b', 'c', 'a'], initialSelect: 'a' })

      const launched = await app.rpc('agent.launch', {
        agent: 'antigravity',
        surface: 'chat',
        target: { kind: 'existing', worktree: `path:${app.repoDir}` },
        sessionOptions: { model: 'gemini-3-pro-m' },
        prompt: { text: 'Hello CTX_CHAT setup', delivery: 'submit' },
        presentation: 'focused'
      })
      const sessionId = launched?.outcome?.sessionId || launched?.sessionId
      await app.waitAgyEvent((e) => e.event === 'session/reply' && e.account === 'A', 25_000, 0, 'chat init reply A')
      await sleep(600)

      // Hold read for 5s; after A hits limit, chat defers immediately on busy and releases the chat turn queue so person's message begins immediately (identical to main).
      const hold = await app.startHeldRead({ id: caseId, holdMs: 5000 })
      const beforeLimit = app.readAgyEvents().length
      await app.rpc('agent.send', { id: sessionId, text: 'TRIGGER_LIMIT_A check chat' }, true)
      const { hit: refusal } = await app.waitAgyEvent((e) => e.event === 'session/quota_refusal' && e.account === 'A', 15_000, beforeLimit, 'chat quota refusal A')
      await sleep(400)
      const personSentAt = Date.now()
      const afterRefusalIdx = app.readAgyEvents().length
      await app.rpc('agent.send', { id: sessionId, text: 'PERSON_OWN_MSG quick follow up' }, true)
      const { hit: personReply } = await app.waitAgyEvent(
        (e) => e.event === 'session/reply' && e.account === 'A' && String(e.promptPreview || '').includes('PERSON_OWN_MSG'),
        15_000,
        afterRefusalIdx,
        'person own msg reply'
      )
      const { hit: holdEnd } = await app.inspector.waitEvent((e) => e.event === 'readHoldEnd' && e.id === caseId, 15_000, 0, 'readHoldEnd')
      if (hold.listPromise) await hold.listPromise
      const state = await app.getAccountState()
      const selectedAfter = Object.entries(ids).find(([, v]) => v === state.list.selectedAccountId)?.[0] || state.list.selectedAccountId

      const evsAfterPerson = app.readAgyEvents().slice(afterRefusalIdx)
      const turnStartEv = evsAfterPerson.find((e) => e.t >= personSentAt - 50 && (e.event === 'version' || e.event === 'session/prompt'))
      const busyBeforeEnd = app.inspector.events.some(
        (e) => ((e.event === 'autoBlock' && e.block === 'busy') || e.event === 'busyDefer') && e.t >= hold.holdStart.t && e.t < holdEnd.t
      )
      const turnStartWaitMs = turnStartEv ? turnStartEv.t - personSentAt : null
      const turnStartedBeforeHoldEnd = Boolean(turnStartEv && turnStartEv.t < holdEnd.t && turnStartWaitMs < 2000)
      const personWaitMs = personReply.t - personSentAt
      const repliedBeforeHoldEnd = personReply.t < holdEnd.t
      const overlap = refusal.t >= hold.holdStart.t && refusal.t < holdEnd.t
      const passed = Boolean(overlap && busyBeforeEnd && turnStartedBeforeHoldEnd && personReply && selectedAfter === 'a')

      const res = {
        caseId,
        tag,
        passed,
        trigger: hold.trigger,
        overlap,
        busyBeforeEnd,
        holdStartT: hold.holdStart.t,
        refusalT: refusal.t,
        personSentAt,
        turnStartT: turnStartEv?.t ?? null,
        turnStartWaitMs,
        turnStartedBeforeHoldEnd,
        personReplyT: personReply.t,
        holdEndT: holdEnd.t,
        personWaitMs,
        repliedBeforeHoldEnd,
        selectedAfter
      }
      fs.writeFileSync(path.join(OUT_DIR, `${caseId}.json`), JSON.stringify(res, null, 2))
      log(`[${caseId}] passed=${passed} busy=${busyBeforeEnd} turnStartWaitMs=${turnStartWaitMs} personWaitMs=${personWaitMs} selected=${selectedAfter}`)
      return res
    } finally {
      await app.stop()
    }
  }

  const r4a = await run4a()
  const r4b = await run4b()
  return { passed: r4a.passed && r4b.passed, retry: r4a, personMsg: r4b }
}

async function runCase5() {
  if (!IS_LINUX) {
    const res = {
      caseId: 'head-case5',
      status: 'not_run',
      passed: false,
      reason: 'supportsInactiveAntigravityUsageOnPlatform() is false on darwin and win32 at this head; inactive B renewal probes do not run from the app while A is active.'
    }
    fs.writeFileSync(path.join(OUT_DIR, 'head-case5.json'), JSON.stringify(res, null, 2))
    log(`[head-case5] NOT RUN on ${process.platform}: ${res.reason}`)
    return res
  }
  const caseId = 'head-case5'
  log(`=== Starting ${caseId} (Linux: B renews login at that moment) ===`)
  const app = new AppCase(caseId, { surface: 'terminal', nativeChat: false })
  try {
    await app.launch()
    // Refresh C and A so B is unread -> menu probes B first and renews B's token!
    app.writeScenario({
      accounts: {
        A: { limitOnTrigger: true, usageRemainingFraction: 0.85 },
        B: { usageRemainingFraction: 0.85 },
        C: { usageRemainingFraction: 0.75 }
      }
    })
    await app.addRepo()
    const ids = await app.seedAccounts({ refreshTags: ['c', 'a'], initialSelect: 'a' })

    const { ptyId } = await app.launchTerminal('SEED_TERM CTX_TERM')
    const { hit: startA } = await app.waitAgyEvent((e) => e.event === 'terminal/start' && e.account === 'A', 25_000, 0, 'terminal start A')
    const convId = startA.conversationId
    await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'COMPLETED',
      25_000,
      0,
      'initial terminal COMPLETED'
    )
    await sleep(400)

    // Configure standin-agy to rotate/renew B during its private usage probe and hold for 2.5s
    app.writeScenario({
      rotate: 'B',
      renewTag: 'renewed',
      holdMs: 2500,
      accounts: {
        A: { limitOnTrigger: true, usageRemainingFraction: 0.85 },
        B: { usageRemainingFraction: 0.85 },
        C: { usageRemainingFraction: 0.75 }
      }
    })
    const probeFile = path.join(app.runDir, 'probe-start')
    try { fs.unlinkSync(probeFile) } catch {}

    await app.openAntigravityUsageMenu()
    // Wait for B's renewal probe to start (with fallback explicit inactive fetch if menu popover closed)
    let dead = Date.now() + 8000
    while (Date.now() < dead && !fs.existsSync(probeFile)) await sleep(40)
    if (!fs.existsSync(probeFile)) {
      await app.page.evaluate(() => {
        void window.api.rateLimits?.fetchInactiveAntigravityAccounts?.(true)
      })
      dead = Date.now() + 12_000
      while (Date.now() < dead && !fs.existsSync(probeFile)) await sleep(40)
    }
    if (!fs.existsSync(probeFile)) throw new Error('B renewal probe did not start')

    // Wait until B has actually written the renewed token and rotated-B marker (still held inside probe!)
    const { hit: renewedEv } = await app.waitAgyEvent((e) => e.event === 'renewed' && e.account === 'B', 10_000, 0, 'B renewed')
    const beforeLimit = app.readAgyEvents().length
    await app.ptyWrite(ptyId, 'TRIGGER_LIMIT_A continue on renewed B\r')
    const { hit: stopErr } = await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'ERROR',
      15_000,
      beforeLimit,
      'terminal Stop ERROR'
    )
    const { hit: releasedEv } = await app.waitAgyEvent((e) => e.event === 'released' && e.account === 'B', 15_000, 0, 'B probe released')
    const { hit: bStart } = await app.waitAgyEvent((e) => e.event === 'terminal/start' && e.account === 'B', 25_000, beforeLimit, 'terminal start B')
    const { hit: bPrompt } = await app.waitAgyEvent((e) => e.event === 'terminal/prompt' && e.account === 'B', 35_000, beforeLimit, 'terminal prompt B')
    const { hit: bComp } = await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'B' && e.eventName === 'Stop' && e.terminationReason === 'COMPLETED',
      30_000,
      beforeLimit,
      'terminal COMPLETED B'
    )

    const allEvs = app.readAgyEvents()
    const refused = allEvs.filter((e) => e.event === 'refused')
    const acceptedB = allEvs.filter((e) => e.event === 'accepted' && e.account === 'B')
    const state = await app.getAccountState()
    const selectedAfter = Object.entries(ids).find(([, v]) => v === state.list.selectedAccountId)?.[0] || state.list.selectedAccountId
    const diskAfter = readDiskAccount(app.homeDir)
    const signedOutAccounts = (state.list.accounts || []).filter((a) => Boolean(a.signedOutAt || a.needsSignIn))
    const overlap = stopErr.t >= renewedEv.t && stopErr.t <= releasedEv.t

    const passed = Boolean(
      overlap &&
        selectedAfter === 'b' &&
        diskAfter.tag === 'b' &&
        diskAfter.refreshToken === renewedEv.newRefresh &&
        bStart.conversationId === convId &&
        bStart.resumed === true &&
        bStart.refreshToken === renewedEv.newRefresh &&
        bPrompt &&
        bComp &&
        refused.length === 0 &&
        acceptedB.length >= 1 &&
        signedOutAccounts.length === 0 &&
        (state.list.accounts || []).length === 3
    )

    const res = {
      caseId,
      status: passed ? 'passed' : 'failed',
      passed,
      convId,
      overlap,
      renewedToken: renewedEv.newRefresh,
      diskRefreshToken: diskAfter.refreshToken,
      bStartRefreshToken: bStart.refreshToken,
      refusedCount: refused.length,
      acceptedBCount: acceptedB.length,
      signedOutCount: signedOutAccounts.length,
      accountCount: (state.list.accounts || []).length,
      selectedAfter
    }
    fs.writeFileSync(path.join(OUT_DIR, `${caseId}.json`), JSON.stringify(res, null, 2))
    log(`[${caseId}] passed=${passed} overlap=${overlap} diskRt=${diskAfter.refreshToken} refused=${refused.length} signedOut=${signedOutAccounts.length}`)
    return res
  } finally {
    await app.stop()
  }
}

async function runCase6() {
  const caseId = 'head-case6'
  log(`=== Starting ${caseId} (person picks C by hand in between) ===`)
  const app = new AppCase(caseId, { surface: 'terminal', nativeChat: false })
  try {
    await app.launch()
    app.writeScenario(baseScenario())
    await app.addRepo()
    const ids = await app.seedAccounts({ refreshTags: IS_LINUX ? ['b', 'a'] : ['b', 'c', 'a'], initialSelect: 'a' })

    const { ptyId } = await app.launchTerminal('SEED_TERM CTX_TERM')
    await app.waitAgyEvent((e) => e.event === 'terminal/start' && e.account === 'A', 25_000, 0, 'terminal start A')
    await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'COMPLETED',
      25_000,
      0,
      'initial terminal COMPLETED'
    )
    await sleep(400)

    const hold = await app.startHeldRead({ id: caseId, holdMs: 3500 })
    const beforeLimit = app.readAgyEvents().length
    await app.ptyWrite(ptyId, 'TRIGGER_LIMIT_A manual pick race\r')
    const { hit: stopErr } = await app.waitAgyEvent(
      (e) => e.event === 'terminal/hook' && e.account === 'A' && e.eventName === 'Stop' && e.terminationReason === 'ERROR',
      15_000,
      beforeLimit,
      'terminal Stop ERROR'
    )

    // Wait 500ms so the automatic switch to B is in flight / queued behind the held read, then person picks C by hand!
    await sleep(500)
    const manualPickAt = Date.now()
    const manualPromise = app.rpc('accounts.antigravitySelect', {
      target: { runtime: 'host' },
      accountId: ids.c,
      runningSessions: 'keep'
    })

    const { hit: holdEnd } = await app.inspector.waitEvent((e) => e.event === 'readHoldEnd' && e.id === caseId, 15_000, 0, 'readHoldEnd')
    await manualPromise
    if (hold.listPromise) await hold.listPromise
    // Wait 5 seconds after release to verify C stays and B is never published/launched
    await sleep(5000)

    const evsAfter = app.readAgyEvents().slice(beforeLimit)
    const bStarts = evsAfter.filter((e) => e.event === 'terminal/start' && e.account === 'B').length
    const state = await app.getAccountState()
    const selectedAfter = Object.entries(ids).find(([, v]) => v === state.list.selectedAccountId)?.[0] || state.list.selectedAccountId
    const diskAfter = readDiskAccount(app.homeDir)
    const manualInBetween = manualPickAt >= stopErr.t && manualPickAt < holdEnd.t

    const passed = Boolean(
      manualInBetween &&
        selectedAfter === 'c' &&
        diskAfter.tag === 'c' &&
        bStarts === 0
    )

    const res = {
      caseId,
      passed,
      trigger: hold.trigger,
      holdStartT: hold.holdStart.t,
      stopErrT: stopErr.t,
      manualPickAt,
      holdEndT: holdEnd.t,
      manualInBetween,
      selectedAfter,
      diskAfter: diskAfter.tag,
      bStarts,
      selectEvents: app.inspector.events.filter((e) => e.event === 'selectAccount')
    }
    fs.writeFileSync(path.join(OUT_DIR, `${caseId}.json`), JSON.stringify(res, null, 2))
    log(`[${caseId}] passed=${passed} manualInBetween=${manualInBetween} selected=${selectedAfter} disk=${diskAfter.tag} bStarts=${bStarts}`)
    return res
  } finally {
    await app.stop()
  }
}

async function main() {
  const startedAt = new Date().toISOString()
  const keyringBefore = checkNoSystemKeyringEntries()
  const termHostActualSha = TERM_HOST_BIN && fs.existsSync(TERM_HOST_BIN) ? sha256File(TERM_HOST_BIN) : null
  const envMeta = {
    startedAt,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    electronBin: ELECTRON_BIN,
    termHostBin: TERM_HOST_BIN,
    termHostExpectedSha: TERM_HOST_SHA,
    termHostActualSha,
    termHostShaMatch: Boolean(termHostActualSha && (!TERM_HOST_SHA || termHostActualSha === TERM_HOST_SHA)),
    keyringBefore
  }
  fs.writeFileSync(path.join(OUT_DIR, 'env-meta.json'), JSON.stringify(envMeta, null, 2))
  log(`Environment: ${JSON.stringify(envMeta)}`)
  if (!envMeta.termHostShaMatch) {
    throw new Error(`Packaged orca-terminal-host SHA mismatch: expected=${TERM_HOST_SHA} actual=${termHostActualSha}`)
  }

  const summary = {
    env: envMeta,
    builds: {},
    head: {},
    base: {},
    cases: {},
    errors: {}
  }

  // ===== HEAD RUNS =====
  summary.builds.head = swapMainBundle('head')

  try {
    const trials = []
    for (let i = 1; i <= 5; i++) {
      trials.push(await runCase1Trial('head', i, i === 1))
    }
    summary.head.case1 = { passed: trials.every((t) => t.passed), passCount: trials.filter((t) => t.passed).length, total: trials.length, trials }
  } catch (err) {
    summary.errors.headCase1 = String(err?.stack || err)
    log(`ERROR headCase1: ${err?.stack || err}`)
  }

  try {
    const trials = []
    for (let i = 1; i <= 3; i++) {
      trials.push(await runCase2Trial('head', i))
    }
    summary.head.case2 = { passed: trials.every((t) => t.passed), passCount: trials.filter((t) => t.passed).length, total: trials.length, trials }
  } catch (err) {
    summary.errors.headCase2 = String(err?.stack || err)
    log(`ERROR headCase2: ${err?.stack || err}`)
  }

  try {
    summary.head.case3 = await runCase3()
  } catch (err) {
    summary.errors.headCase3 = String(err?.stack || err)
    log(`ERROR headCase3: ${err?.stack || err}`)
  }

  try {
    summary.head.case4 = await runCase4('head')
  } catch (err) {
    summary.errors.headCase4 = String(err?.stack || err)
    log(`ERROR headCase4: ${err?.stack || err}`)
  }

  try {
    summary.head.case5 = await runCase5()
  } catch (err) {
    summary.errors.headCase5 = String(err?.stack || err)
    log(`ERROR headCase5: ${err?.stack || err}`)
  }

  try {
    summary.head.case6 = await runCase6()
  } catch (err) {
    summary.errors.headCase6 = String(err?.stack || err)
    log(`ERROR headCase6: ${err?.stack || err}`)
  }

  // ===== BASE COMPARISON RUNS =====
  summary.builds.base = swapMainBundle('base')

  try {
    const trials = []
    for (let i = 1; i <= 2; i++) {
      trials.push(await runCase1Trial('base', i, false))
    }
    summary.base.case1 = { passed: trials.every((t) => t.passed), passCount: trials.filter((t) => t.passed).length, total: trials.length, trials }
  } catch (err) {
    summary.errors.baseCase1 = String(err?.stack || err)
    log(`ERROR baseCase1: ${err?.stack || err}`)
  }

  try {
    const trials = []
    for (let i = 1; i <= 2; i++) {
      trials.push(await runCase2Trial('base', i))
    }
    summary.base.case2 = { passed: trials.every((t) => t.passed), passCount: trials.filter((t) => t.passed).length, total: trials.length, trials }
  } catch (err) {
    summary.errors.baseCase2 = String(err?.stack || err)
    log(`ERROR baseCase2: ${err?.stack || err}`)
  }

  try {
    summary.base.case4 = await runCase4('base')
  } catch (err) {
    summary.errors.baseCase4 = String(err?.stack || err)
    log(`ERROR baseCase4: ${err?.stack || err}`)
  }

  // Restore head bundle
  swapMainBundle('head')

  const keyringAfter = checkNoSystemKeyringEntries()
  summary.keyringAfter = keyringAfter

  // Aggregate 6 case verdicts
  const c1 = Boolean(summary.head.case1?.passed && summary.base.case1?.passed)
  const c2 = Boolean(summary.head.case2?.passed && summary.base.case2?.passed)
  const c3 = Boolean(summary.head.case3?.passed)
  const c4 = Boolean(summary.head.case4?.passed && summary.base.case4?.passed)
  const c5Status = summary.head.case5?.status === 'not_run' ? 'not_run' : summary.head.case5?.passed ? 'passed' : 'failed'
  const c6 = Boolean(summary.head.case6?.passed)
  summary.cases = {
    case1: c1 ? 'passed' : 'failed',
    case2: c2 ? 'passed' : 'failed',
    case3: c3 ? 'passed' : 'failed',
    case4: c4 ? 'passed' : 'failed',
    case5: c5Status,
    case6: c6 ? 'passed' : 'failed'
  }
  const passCount = Object.values(summary.cases).filter((v) => v === 'passed').length
  summary.score = `${passCount}/6`
  summary.finishedAt = new Date().toISOString()

  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2))
  log(`=== DONE score=${summary.score} cases=${JSON.stringify(summary.cases)} errors=${Object.keys(summary.errors).length} ===`)

  const anyFailed = Object.values(summary.cases).some((v) => v === 'failed') || Object.keys(summary.errors).length > 0 || !keyringAfter.clean
  process.exit(anyFailed ? 1 : 0)
}

main().catch((err) => {
  log(`FATAL: ${err?.stack || err}`)
  process.exit(1)
})
