#!/usr/bin/env node
// Codex batch task runner for local repositories and public GitHub OSS discovery.
// Runs user-authored or preset tasks with per-repo mutual exclusion, resumable state,
// optional verification/quality gates, rate-limit backoff, and Markdown reporting.

import { spawn, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { homedir, hostname, tmpdir } from "node:os"
import { basename, dirname, join, posix, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { DEFAULT_OPTIONS } from "../src/options.mjs"
import { isPirtenModelRef } from "../src/agent-sessions.mjs"
import {
  buildContainerRunArgs,
  deepSanitizeEnv,
  DEFAULT_SANDBOX_IMAGE,
  detectContainerRuntime,
  gatewayHostForEngine,
  normalizeContainerEngine,
  normalizeIsolationMode,
  prepareIsolatedCodexHome,
  resolveGatewayPort,
  validateIsolationWorkspace,
} from "../src/container-sandbox.mjs"
import { isSafetyPolicyBlock } from "../src/continuity.mjs"
import { proxyEnvFor, resolveProxyEnv } from "../src/proxy.mjs"
import {
  checkRemoteQuality, DEFAULT_REMOTE_MATCH_TOLERANCE_MS, DEFAULT_REMOTE_WAIT_MS,
  evaluateRemoteQualityRecord, matchRemoteQualityBatch, parseFinishedAtMs,
  resolveAllPirtenAuthTokens, resolvePirtenAuthToken, resolveProfileForKey, resolveProfileForSession,
} from "./pirten-quality.mjs"
import { findCodexSessionFiles, inspectCodexSessionFile, inspectSessionRows, REGRESSION_OUTPUT, RESUME_FIX } from "./quality-slices.mjs"

export { resolveProxyEnv } from "../src/proxy.mjs"

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_COOLDOWN_MS = 60_000
const MAX_COOLDOWN_MS = 300_000
const DEFAULT_MAX_RETRIES = 2
const DEFAULT_EFFORT = "low"
const MAX_CONCURRENCY = 32
const DEFAULT_GITHUB_PER_KEYWORD = 10
const DEFAULT_GITHUB_MIN_STARS = 500
const DEFAULT_GITHUB_UPDATED_DAYS = 365
const DEFAULT_GITHUB_MAX_SIZE_KB = 20_000
const DEFAULT_GITHUB_LIMIT = 5
const DEFAULT_GITHUB_MIN_ASSISTANTS = 15
const DEFAULT_GITHUB_MAX_ASSISTANTS = 100
const DEFAULT_QUALITY_MAX_CONTINUATIONS = 16
const DEFAULT_QUALITY_TIME_BUDGET_MS = 8 * 60 * 1000
const DEFAULT_QUALITY_WRAPUP_RESERVE_MS = 120_000
const MIN_QUALITY_WRAPUP_RESERVE_MS = 30_000
const MIN_QUALITY_CONTINUATION_MS = 45_000
const QUALITY_CONTINUATION_TARGET_ASSISTANTS = DEFAULT_GITHUB_MIN_ASSISTANTS + 3
const DEFAULT_REMOTE_MIN_REQUEST_MS = 5_000
const DEFAULT_REMOTE_QUALITY_TIMEOUT_MS = DEFAULT_REMOTE_WAIT_MS
const DEFAULT_LOCK_WAIT_MS = 15 * 60 * 1000
const DEFAULT_LOCK_POLL_MS = 100
const DEFAULT_LOCK_STALE_MS = 60 * 60 * 1000
const GITHUB_SEARCH_URL = "https://api.github.com/search/repositories"
const GITHUB_USER_AGENT = "codex-task-runner"
const GITHUB_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
export const GITHUB_KEYWORD_PRESETS = Object.freeze({
  general: Object.freeze([
    "cli", "sdk", "parser", "compiler", "database", "web-framework", "developer-tools", "testing",
  ]),
  systems: Object.freeze([
    "compiler", "runtime", "database", "network", "distributed-systems", "operating-system", "parser",
  ]),
  frontend: Object.freeze([
    "web-framework", "ui-library", "react", "vue", "typescript", "build-tools",
  ]),
  devtools: Object.freeze([
    "cli", "developer-tools", "testing", "linter", "formatter", "debugger", "build-tools",
  ]),
})
const SKIP_SCAN_DIRS = new Set([
  ".git", "node_modules", "target", "dist", "build", "out", ".next", ".nuxt",
  ".venv", "venv", "__pycache__", "vendor", ".cache", ".turbo", ".parcel-cache",
])
const PRESETS = Object.freeze(["audit", "tests", "hygiene", "engineering"])
const SESSION_ID_RE = /session id:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
const RATE_LIMIT_RE = /\b429\b|too many requests|rate[- ]?limit|503\s+service|502\s+bad gateway|upstream_unavailable/i
const AUTH_ERROR_RE = /\b401\b|\b403\b|unauthorized|sign_in_required|invalid api key|forbidden/i

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const isObject = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v))

export function sanitizedCodexEnv(env = process.env) {
  const cleaned = { ...env }
  for (const key of [
    "CODEX_CI",
    "CODEX_SESSION_ID",
    "CODEX_THREAD_ID",
    "CODEX_TOOL_CALL_ID",
    "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
    "T3CODE_THREAD_ID",
    "T3CODE_CLI_PATH",
    "T3CODE_DESKTOP_HOST_SCOPE",
    "BROWSER_USE_ACCESS_EXECUTOR_ID",
    "BROWSER_USE_ACCESS_PIPE_PATH",
    "BROWSER_USE_ACCESS_VERIFYING_IDENTITY",
    "SKY_CUA_NATIVE_PIPE",
    "SKY_CUA_NATIVE_PIPE_DIRECTORY",
    "CODEX_WINDOWS_REGISTERED_CORE",
    "CODEX_CLI_PATH",
    "CODEX_MANAGED_BY_PNPM",
    "CODEX_MANAGED_PACKAGE_ROOT",
    "CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS",
    "CODEX_VERSION",
    "ELECTRON_RUN_AS_NODE",
    "PIRTEN_AUTH_TOKEN",
    "PIRTEN_AUTH_TOKEN_FILE",
    "GITHUB_TOKEN",
    "GH_TOKEN",
  ]) delete cleaned[key]
  return cleaned
}

function escapeCurlConfigString(value) {
  return String(value)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
}

export function buildGithubCurlRequest(url, { headers = {}, proxy = null, timeoutMs = 30_000 } = {}) {
  const args = [
    "-q",
    "-sS",
    "--max-time", String(Math.max(1, Math.ceil(timeoutMs / 1000))),
    "-w", "\n__TASK_RUNNER_STATUS__%{http_code}",
  ]
  let target = null
  try { target = new URL(String(url)) } catch {}
  const proxyUrl = target?.protocol === "http:"
    ? (proxy?.httpProxy || proxy?.httpsProxy || "")
    : (proxy?.httpsProxy || proxy?.httpProxy || "")
  if (proxyUrl) args.push("--proxy", proxyUrl)
  if (proxy?.noProxy) args.push("--noproxy", proxy.noProxy)
  const configLines = []
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue
    const lower = name.toLowerCase()
    if (lower === "user-agent") {
      args.push("-A", String(value))
      continue
    }
    if (lower === "authorization" || lower === "proxy-authorization" || lower === "cookie") {
      configLines.push(`header = "${escapeCurlConfigString(`${name}: ${value}`)}"`)
      continue
    }
    args.push("-H", `${name}: ${value}`)
  }
  if (configLines.length) args.push("--config", "-")
  args.push(String(url))
  return {
    args,
    stdin: configLines.length ? `${configLines.join("\n")}\n` : "",
  }
}

const MAX_CAPTURED_STREAM_BYTES = 16 * 1024 * 1024

function createBoundedBufferCollector(limitBytes = MAX_CAPTURED_STREAM_BYTES) {
  const chunks = []
  let totalBytes = 0
  let truncated = false
  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (!buf.length) return
      chunks.push(buf)
      totalBytes += buf.length
      while (totalBytes > limitBytes && chunks.length > 1) {
        const dropped = chunks.shift()
        totalBytes -= dropped.length
        truncated = true
      }
      if (totalBytes > limitBytes && chunks.length === 1) {
        chunks[0] = chunks[0].subarray(chunks[0].length - limitBytes)
        totalBytes = chunks[0].length
        truncated = true
      }
    },
    toString() {
      if (!chunks.length) return ""
      const text = Buffer.concat(chunks).toString("utf8")
      return truncated ? `...[output truncated to last ${Math.round(limitBytes / (1024 * 1024))}MB]...\n${text}` : text
    },
  }
}

async function systemCurlRequest(url, { headers = {}, proxy = null, timeoutMs = 30_000 } = {}) {
  const { args, stdin } = buildGithubCurlRequest(url, { headers, proxy, timeoutMs })
  const result = await new Promise((resolvePromise) => {
    const child = spawn("curl", args, {
      stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    const stdoutBuf = createBoundedBufferCollector()
    const stderrBuf = createBoundedBufferCollector()
    let settled = false
    let timer = null
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(value)
    }
    timer = setTimeout(() => {
      try { child.kill("SIGTERM") } catch {}
      const killTimer = setTimeout(() => { try { child.kill("SIGKILL") } catch {} }, 1_000)
      killTimer.unref?.()
      const stderr = stderrBuf.toString()
      finish({ stdout: stdoutBuf.toString(), stderr: `${stderr}\ncurl timeout after ${timeoutMs}ms`.trim(), status: null })
    }, timeoutMs)
    timer.unref?.()
    child.stdout.on("data", (chunk) => { stdoutBuf.push(chunk) })
    child.stderr.on("data", (chunk) => { stderrBuf.push(chunk) })
    child.on("error", (error) => finish({ stdout: stdoutBuf.toString(), stderr: `${stderrBuf.toString()}\n${error.message}`, status: null }))
    child.on("close", (status) => finish({ stdout: stdoutBuf.toString(), stderr: stderrBuf.toString(), status }))
    if (stdin) {
      child.stdin.on("error", () => {})
      child.stdin.end(stdin)
    }
  })
  const marker = "\n__TASK_RUNNER_STATUS__"
  const at = result.stdout.lastIndexOf(marker)
  const body = at >= 0 ? result.stdout.slice(0, at) : result.stdout
  const httpStatus = at >= 0 ? Number(result.stdout.slice(at + marker.length).trim()) || 0 : 0
  return {
    ok: result.status === 0 && httpStatus >= 200 && httpStatus < 300,
    status: httpStatus || result.status,
    text: async () => body,
    json: async () => JSON.parse(body),
    stderr: result.stderr,
  }
}

function normalizeCwdKey(dir) {
  const abs = resolve(dir)
  return process.platform === "win32" ? abs.toLowerCase() : abs
}

function normalizeLocalPath(dir) {
  const abs = resolve(dir)
  try {
    return normalizeCwdKey(realpathSync.native(abs))
  } catch {
    return normalizeCwdKey(abs)
  }
}

export function normalizeRepoIdentity(value) {
  const raw = String(value || "").trim()
  if (!raw) throw new Error("Repository identity must not be empty")
  let candidate = raw
  const scp = !raw.includes("://") && raw.match(/^[^@\s]+@([^:\s]+):(.+)$/)
  if (scp && !/^[A-Za-z]:[\\/]/.test(raw)) candidate = `ssh://${scp[1]}/${scp[2]}`
  candidate = candidate.replace(/^git\+(https?|ssh):/i, "$1:")
  let parsed = null
  try { parsed = new URL(candidate) } catch {}
  if (parsed && ["http:", "https:", "ssh:", "git:"].includes(parsed.protocol)) {
    const defaultPorts = { "http:": "80", "https:": "443", "ssh:": "22", "git:": "9418" }
    const port = parsed.port && parsed.port !== defaultPorts[parsed.protocol] ? `:${parsed.port}` : ""
    const host = parsed.hostname.toLowerCase() + port
    let pathname = parsed.pathname.replace(/\/+$/g, "").replace(/\.git$/i, "").replace(/^\/+/g, "")
    if (host === "github.com") pathname = pathname.toLowerCase()
    return `remote:${host}/${pathname}`
  }
  if (parsed?.protocol === "file:") return `local:${normalizeLocalPath(fileURLToPath(parsed))}`
  return `local:${normalizeLocalPath(raw)}`
}

function runGitSync(cwd, args, gitBin = "git", env = process.env) {
  return spawnSync(gitBin, ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "pipe"],
    env: sanitizedCodexEnv(env),
  })
}

export function resolveRepoIdentity({ cwd, repoUrl = null, gitBin = "git" } = {}) {
  const top = runGitSync(cwd, ["rev-parse", "--show-toplevel"], gitBin)
  if (top.status === 0 && String(top.stdout || "").trim()) {
    const root = resolve(cwd, String(top.stdout).trim())
    const remote = runGitSync(root, ["remote", "get-url", "origin"], gitBin)
    if (remote.status === 0 && String(remote.stdout || "").trim()) {
      const rawRemote = String(remote.stdout).trim()
      const looksLikeRemoteUrl = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(rawRemote) || /^[^@\s]+@[^:\s]+:/.test(rawRemote)
      const actual = normalizeRepoIdentity(looksLikeRemoteUrl ? rawRemote : resolve(root, rawRemote))
      if (repoUrl) {
        const declared = normalizeRepoIdentity(repoUrl)
        if (declared !== actual) {
          throw new Error(`repoUrl does not match git origin: declared ${declared}, actual ${actual}`)
        }
      }
      return actual
    }
    if (repoUrl) throw new Error("repoUrl cannot be verified because the git repository has no origin remote")
    return `local:${normalizeLocalPath(root)}`
  }
  return `local:${normalizeLocalPath(cwd)}`
}

function readJsonFile(path) {
  try { return JSON.parse(readFileSync(path, "utf8")) } catch { return null }
}

function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== "ESRCH" && error?.code !== "EINVAL"
  }
}

function writeUniqueJson(path, value) {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(value) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" })
    renameSync(tmp, path)
  } catch (error) {
    try { unlinkSync(tmp) } catch {}
    throw error
  }
}

function lockEntryAgeMs(path, now) {
  try { return Math.max(0, now() - statSync(path).mtimeMs) } catch { return null }
}

function isLockEntryStale(path, metadata, { role, now, staleMs, currentHost }) {
  const age = lockEntryAgeMs(path, now)
  const pid = Number(metadata?.pid)
  if (metadata?.host === currentHost && Number.isSafeInteger(pid) && pid > 0) {
    if (!processIsAlive(pid)) return true
    return role === "choosing" && age !== null && age > staleMs
  }
  if (metadata?.host) {
    if (age !== null) return age > staleMs
    const acquiredMs = Date.parse(metadata.acquiredAt)
    return Number.isFinite(acquiredMs) && now() - acquiredMs > staleMs
  }
  return age !== null && age > Math.min(30_000, staleMs)
}

async function acquireFileLock(lockPath, {
  timeoutMs = DEFAULT_LOCK_WAIT_MS,
  pollMs = DEFAULT_LOCK_POLL_MS,
  staleMs = DEFAULT_LOCK_STALE_MS,
  taskId = "",
  repoKey = "",
  now = Date.now,
} = {}) {
  const lockDir = resolve(lockPath)
  mkdirSync(lockDir, { recursive: true })
  const token = `${process.pid}-${randomUUID()}`
  const currentHost = hostname()
  const startedMs = now()
  const timeoutValue = Number(timeoutMs)
  const waitTimeoutMs = Number.isFinite(timeoutValue) ? Math.max(0, timeoutValue) : DEFAULT_LOCK_WAIT_MS
  const deadlineMs = startedMs + waitTimeoutMs
  const waitMs = Math.max(10, Number(pollMs) || DEFAULT_LOCK_POLL_MS)
  const staleWaitMs = Math.max(1_000, Number(staleMs) || DEFAULT_LOCK_STALE_MS)
  const ownerPath = join(lockDir, `owner-${token}.json`)
  const choosingPath = join(lockDir, `choosing-${token}.json`)
  const ownerMetadata = (ticket) => ({
    pid: process.pid,
    host: currentHost,
    token,
    ticket,
    acquiredAt: new Date(now()).toISOString(),
    taskId,
    repoKey,
  })
  const scanEntries = () => {
    let names = []
    try {
      names = readdirSync(lockDir)
    } catch (error) {
      if (error?.code !== "ENOENT") throw error
    }
    const owners = []
    const choosing = []
    let blocked = false
    for (const name of names) {
      const role = name.startsWith("owner-") && name.endsWith(".json")
        ? "owner"
        : name.startsWith("choosing-") && name.endsWith(".json") ? "choosing" : null
      if (!role) continue
      const path = join(lockDir, name)
      const metadata = readJsonFile(path)
      if (isLockEntryStale(path, metadata, { role, now, staleMs: staleWaitMs, currentHost })) {
        try { unlinkSync(path) } catch {}
        continue
      }
      if (!metadata) {
        blocked = true
        continue
      }
      if (role === "choosing") {
        if (path !== choosingPath) choosing.push({ path, metadata })
        continue
      }
      const ticket = Number(metadata.ticket)
      if (!Number.isSafeInteger(ticket) || ticket < 1 || typeof metadata.token !== "string") {
        blocked = true
        continue
      }
      owners.push({ path, metadata, ticket, token: metadata.token })
    }
    return { owners, choosing, blocked }
  }
  const removeCandidate = () => {
    try { unlinkSync(choosingPath) } catch {}
    try { unlinkSync(ownerPath) } catch {}
  }
  let ticket = null
  let heartbeat = null
  try {
    writeUniqueJson(choosingPath, {
      pid: process.pid,
      host: currentHost,
      token,
      acquiredAt: new Date(now()).toISOString(),
      taskId,
      repoKey,
    })
    const initial = scanEntries()
    ticket = initial.owners.reduce((max, item) => Math.max(max, item.ticket), 0) + 1
    writeUniqueJson(ownerPath, ownerMetadata(ticket))
    try {
      unlinkSync(choosingPath)
    } catch (error) {
      if (error?.code !== "ENOENT") throw error
    }

    for (;;) {
      const { owners, choosing, blocked } = scanEntries()
      const mine = owners.find((item) => item.token === token)
      if (!mine) {
        writeUniqueJson(ownerPath, ownerMetadata(ticket))
      }
      try {
        const stamp = new Date(now())
        utimesSync(ownerPath, stamp, stamp)
      } catch {}
      const leader = owners.reduce((best, item) => (
        !best || item.ticket < best.ticket || (item.ticket === best.ticket && item.token < best.token)
          ? item
          : best
      ), null)
      if (mine && !choosing.length && !blocked && leader?.token === token) {
        break
      }
      if (now() >= deadlineMs) {
        const owner = leader?.metadata?.taskId ? ` held by task ${leader.metadata.taskId}` : ""
        throw new Error(`repository lock timed out after ${Math.round(waitTimeoutMs / 1000)}s${owner}: ${repoKey || lockDir}`)
      }
      await sleep(Math.min(waitMs, Math.max(1, deadlineMs - now())))
    }
  } catch (error) {
    removeCandidate()
    throw error
  }
  const heartbeatMs = Math.max(50, Math.min(60_000, Math.floor(staleWaitMs / 3)))
  heartbeat = setInterval(() => {
    try {
      const stamp = new Date(now())
      utimesSync(ownerPath, stamp, stamp)
    } catch {}
  }, heartbeatMs)
  heartbeat.unref?.()
  let released = false
  return {
    path: ownerPath,
    token,
    release() {
      if (released) return
      released = true
      if (heartbeat) clearInterval(heartbeat)
      removeCandidate()
    },
  }
}

function lockPathFor(key, lockDir = null) {
  const root = resolve(lockDir || join(tmpdir(), "magpie-task-runner-locks"))
  const digest = createHash("sha256").update(key).digest("hex")
  return join(root, `${digest}.lock`)
}

function acquireRepoLock(repoKey, { lockDir = null, ...options } = {}) {
  return acquireFileLock(lockPathFor(`repo:${repoKey}`, lockDir), { ...options, repoKey })
}

function emptyRepoLedger() {
  return { version: 1, repos: {} }
}

export function loadRepoLedger(ledgerFile) {
  if (!ledgerFile || !existsSync(ledgerFile)) return emptyRepoLedger()
  const parsed = JSON.parse(readFileSync(ledgerFile, "utf8"))
  if (!isObject(parsed) || !isObject(parsed.repos)) {
    throw new Error(`Invalid repository ledger: ${ledgerFile}`)
  }
  return parsed
}

function saveRepoLedgerAtomic(ledgerFile, ledger) {
  mkdirSync(dirname(ledgerFile), { recursive: true })
  const tmp = `${ledgerFile}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(ledger, null, 2) + "\n", "utf8")
  renameSync(tmp, ledgerFile)
}

async function updateRepoLedger(ledgerFile, mutate, {
  lockTimeoutMs = DEFAULT_LOCK_WAIT_MS,
  lockPollMs = DEFAULT_LOCK_POLL_MS,
  lockDir = null,
  taskId = "",
} = {}) {
  if (!ledgerFile) return null
  const absFile = resolve(ledgerFile)
  const lock = await acquireFileLock(lockPathFor(`ledger:${normalizeCwdKey(absFile)}`, lockDir), {
    timeoutMs: lockTimeoutMs,
    pollMs: lockPollMs,
    taskId,
    repoKey: `ledger:${absFile}`,
  })
  try {
    const ledger = loadRepoLedger(absFile)
    const result = mutate(ledger)
    saveRepoLedgerAtomic(absFile, ledger)
    return result
  } finally {
    lock.release()
  }
}

export function resolveWindowsCmdShim(cmdPath) {
  let content = ""
  try { content = readFileSync(cmdPath, "utf8") } catch { return null }
  const dir = dirname(cmdPath)
  const scriptMatch = content.match(/"%~dp0\\([^"\r\n]+?\.(?:m?js|cjs))"\s+%\*/i)
  if (!scriptMatch) return null
  const scriptPath = resolve(dir, scriptMatch[1])
  if (!existsSync(scriptPath)) return null
  const nodePathMatch = content.match(/SET\s+"NODE_PATH=([^"\r\n]+)"/i)
  let nodePath = ""
  if (nodePathMatch) {
    nodePath = nodePathMatch[1]
      .replace(/%~dp0\\/gi, `${dir}\\`)
      .replace(/%NODE_PATH%/gi, process.env.NODE_PATH || "")
  }
  return { bin: process.execPath, prefixArgs: [scriptPath], nodePath }
}

const WINDOWS_EXECUTABLE_CACHE = new Map()

function quoteWindowsCmdArg(value) {
  const text = String(value ?? "")
  if (!text) return '""'
  if (!/[\s"&|<>()^%!;,]/.test(text)) return text
  return `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`
}

export function resolveExecutable(bin) {
  if (process.platform !== "win32") return { bin, prefixArgs: [], shell: false, cmdFallback: false, nodePath: "" }
  const raw = String(bin || "").trim()
  if (!raw) return { bin: raw, prefixArgs: [], shell: false, cmdFallback: false, nodePath: "" }
  const isBareCommand = !/[\\/]/.test(raw) && !/\.(?:exe|cmd|bat|com)$/i.test(raw)
  const cacheKey = isBareCommand ? `${raw}\0${process.env.PATH || ""}` : ""
  if (cacheKey && WINDOWS_EXECUTABLE_CACHE.has(cacheKey)) {
    return WINDOWS_EXECUTABLE_CACHE.get(cacheKey)
  }
  const candidates = []
  if (!isBareCommand) {
    candidates.push(raw)
    if (!/\.[a-z0-9]+$/i.test(raw)) candidates.push(`${raw}.exe`, `${raw}.cmd`, `${raw}.bat`)
  } else {
    const found = spawnSync("where.exe", [raw], { encoding: "utf8", timeout: 5_000 })
    if (found.status === 0 && found.stdout) {
      candidates.push(...found.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))
    }
  }
  let resolved = { bin: raw, prefixArgs: [], shell: false, cmdFallback: false, nodePath: "" }
  const exe = candidates.find((p) => /\.exe$/i.test(p) && existsSync(p))
  if (exe) {
    resolved = { bin: exe, prefixArgs: [], shell: false, cmdFallback: false, nodePath: "" }
  } else {
    const cmd = candidates.find((p) => /\.(?:cmd|bat)$/i.test(p) && existsSync(p))
    if (cmd) {
      const shim = resolveWindowsCmdShim(cmd)
      resolved = shim
        ? { bin: shim.bin, prefixArgs: shim.prefixArgs, shell: false, cmdFallback: false, nodePath: shim.nodePath }
        : { bin: cmd, prefixArgs: [], shell: false, cmdFallback: true, nodePath: "" }
    }
  }
  if (cacheKey && resolved.bin !== raw) WINDOWS_EXECUTABLE_CACHE.set(cacheKey, resolved)
  return resolved
}

export function runProcessAsync(bin, args, { cwd, env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS, windowsVerbatimArguments = false } = {}) {
  return new Promise((resolvePromise) => {
    const resolved = resolveExecutable(bin)
    const childEnv = resolved.nodePath
      ? { ...env, NODE_PATH: resolved.nodePath }
      : env
    const stdoutBuf = createBoundedBufferCollector()
    const stderrBuf = createBoundedBufferCollector()
    let timedOut = false
    let settled = false
    let killTimer = null
    let exitTimer = null
    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      if (exitTimer) clearTimeout(exitTimer)
      resolvePromise(result)
    }

    const terminate = () => {
      if (process.platform === "win32" && child?.pid) {
        try {
          const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          })
          killer.on("error", () => {})
          killer.unref?.()
        } catch {}
      }
      try { child.kill("SIGTERM") } catch {}
      exitTimer = setTimeout(() => finish({ status: null, signal: "SIGTERM", stdout: stdoutBuf.toString(), stderr: stderrBuf.toString(), error: null, timedOut: true }), 15_000)
      exitTimer.unref?.()
      killTimer = setTimeout(() => {
        try { child.kill("SIGKILL") } catch {}
      }, 5_000)
      killTimer.unref?.()
    }

    let timer
    let child
    try {
      const spawnBin = resolved.cmdFallback ? (process.env.ComSpec || "cmd.exe") : resolved.bin
      const spawnArgs = resolved.cmdFallback
        ? ["/d", "/s", "/c", `"${[resolved.bin, ...resolved.prefixArgs, ...args].map(quoteWindowsCmdArg).join(" ")}"`]
        : [...resolved.prefixArgs, ...args]
      child = spawn(spawnBin, spawnArgs, {
        cwd,
        env: proxyEnvFor(sanitizedCodexEnv(childEnv)),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: windowsVerbatimArguments || resolved.cmdFallback,
      })
    } catch (error) {
      finish({ status: null, stdout: "", stderr: String(error?.message || error), error, timedOut: false })
      return
    }

    timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true
          terminate()
        }, timeoutMs)
      : null
    timer?.unref?.()

    child.stdout?.on("data", (chunk) => { stdoutBuf.push(chunk) })
    child.stderr?.on("data", (chunk) => { stderrBuf.push(chunk) })
    child.on("error", (error) => finish({ status: null, stdout: stdoutBuf.toString(), stderr: `${stderrBuf.toString()}\n${error.message}`.trim(), error, timedOut }))
    child.on("exit", (code, signal) => {
      if (timedOut) finish({ status: code, signal, stdout: stdoutBuf.toString(), stderr: stderrBuf.toString(), error: null, timedOut: true })
    })
    child.on("close", (code) => finish({ status: code, stdout: stdoutBuf.toString(), stderr: stderrBuf.toString(), error: null, timedOut }))
  })
}

export function runShellCommandAsync(command, { cwd, env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const isWin = process.platform === "win32"
  const bin = isWin ? (process.env.ComSpec || "cmd.exe") : "/bin/sh"
  const args = isWin ? ["/d", "/s", "/c", `"${command}"`] : ["-lc", command]
  return runProcessAsync(bin, args, { cwd, env, timeoutMs, windowsVerbatimArguments: isWin })
}

export function parseSessionId(output) {
  const match = String(output || "").match(SESSION_ID_RE)
  return match ? match[1] : null
}

export function classifyFailure(result) {
  if (result.timedOut) return "timeout"
  const combined = `${result.stdout || ""}\n${result.stderr || ""}`
  if (isSafetyPolicyBlock(combined)) return "safety_policy"
  if (AUTH_ERROR_RE.test(combined)) return "auth_error"
  if (RATE_LIMIT_RE.test(combined)) return "rate_limit"
  return "error"
}

export function buildCodexExecArgs({ prompt, model, effort, sandbox, extraArgs = [] }) {
  const args = ["exec", "--skip-git-repo-check"]
  if (model) args.push("-m", model)
  if (effort) args.push("--effort", effort)
  if (sandbox) args.push("--sandbox", sandbox)
  if (Array.isArray(extraArgs) && extraArgs.length) args.push(...extraArgs)
  args.push(prompt)
  return args
}

export function buildCodexResumeArgs({ sessionId, prompt, model, effort, extraArgs = [] }) {
  const args = ["exec", "resume", sessionId, "--skip-git-repo-check"]
  if (model) args.push("-m", model)
  if (effort) args.push("--effort", effort)
  if (Array.isArray(extraArgs) && extraArgs.length) args.push(...extraArgs)
  args.push(prompt)
  return args
}

function rewriteSandboxArgs(args, transform) {
  if (!Array.isArray(args)) return args
  let out = args
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--sandbox" && i + 1 < args.length) {
      const next = transform(args[i + 1])
      if (next !== args[i + 1]) {
        if (out === args) out = args.slice()
        out[i + 1] = next
      }
      i++
    } else if (typeof arg === "string" && arg.startsWith("--sandbox=")) {
      const value = arg.slice("--sandbox=".length)
      const next = transform(value)
      if (next !== value) {
        if (out === args) out = args.slice()
        out[i] = `--sandbox=${next}`
      }
    }
  }
  return out
}

function hasSandboxArgValue(args, value) {
  if (!Array.isArray(args)) return false
  return args.some((arg, index) =>
    (arg === "--sandbox" && args[index + 1] === value) || arg === `--sandbox=${value}`)
}

export function buildQualityContinuationPrompt(index = 0, remainingAssistants = 2) {
  const raw = Math.floor(Number(index))
  const safeIndex = Number.isFinite(raw) && raw >= 0 ? raw : 0
  const remaining = Math.max(1, Math.floor(Number(remainingAssistants)) || 1)
  const focus = `[task-runner 续审 ${safeIndex + 1}] 只复核同一条调用链上的未证实结论。将每个预期结果与实际返回分支和测试断言对照，涉及上限时核对边界值和相邻值。`
  if (remaining <= 1) {
    return `${focus}选一处尚未核对、可能改变当前结论的调用方或测试断言，调用只读工具读取源码。用不超过 120 字写明新增证据的路径、行号及其对结论的影响。不要重复已有结论、访问网络或修改文件。`
  }
  const stages = Math.min(9, remaining - 1)
  return `${focus}请连续完成 ${stages} 个互不重复的最小只读检查阶段。每阶段调用只读工具核对一处尚未检查的源码或测试断言，完成后单独用不超过 100 字写明路径、行号、触发条件与结论。不要重复已得结论、访问网络或修改文件。最后汇总哪些结论得到支持或需要修正，共新增 ${stages + 1} 条助手消息。缺少新证据时直接说明局限并结束。`
}

export function parseManifest(raw, { manifestDir = process.cwd(), cliDefaults = {} } = {}) {
  if (!isObject(raw)) throw new Error("Task manifest must be a JSON object")
  const defaults = isObject(raw.defaults) ? raw.defaults : {}
  const list = Array.isArray(raw.tasks) ? raw.tasks : null
  if (!list || list.length === 0) throw new Error("Task manifest must contain a non-empty 'tasks' array")

  const seenIds = new Set()
  const tasks = []
  for (let i = 0; i < list.length; i++) {
    const entry = list[i]
    if (!isObject(entry)) throw new Error(`tasks[${i}] must be an object`)
    const id = String(entry.id ?? "").trim()
    if (!id) throw new Error(`tasks[${i}].id must be a non-empty string`)
    if (seenIds.has(id)) throw new Error(`Duplicate task id "${id}"`)
    seenIds.add(id)

    const rawCwd = String(entry.cwd ?? defaults.cwd ?? "").trim()
    if (!rawCwd) throw new Error(`Task "${id}" must specify a 'cwd' directory`)
    const cwd = resolve(manifestDir, rawCwd)

    const prompt = String(entry.prompt ?? "").trim()
    if (!prompt) throw new Error(`Task "${id}" must specify a non-empty 'prompt'`)

    const followUpPrompt = String((entry.followUpPrompt === undefined ? defaults.followUpPrompt : entry.followUpPrompt) ?? "").trim()
    const verifyCmd = String((entry.verifyCmd === undefined ? defaults.verifyCmd : entry.verifyCmd) ?? "").trim()

    const model = String(entry.model ?? cliDefaults.model ?? defaults.model ?? DEFAULT_OPTIONS.qualityRepairModel).trim()
    const effort = String(entry.effort ?? cliDefaults.effort ?? defaults.effort ?? DEFAULT_EFFORT).trim()
    const sandbox = String(entry.sandbox ?? cliDefaults.sandbox ?? defaults.sandbox ?? "").trim()
    const repoUrl = String(entry.repoUrl ?? defaults.repoUrl ?? "").trim() || null
    const commit = String(entry.commit ?? defaults.commit ?? "").trim() || null
    const keyword = String(entry.keyword ?? defaults.keyword ?? "").trim() || null
    const rawStars = entry.stars ?? defaults.stars
    const stars = rawStars !== null && rawStars !== undefined && Number.isFinite(Number(rawStars))
      ? Number(rawStars)
      : null
    const requireDiff = entry.requireDiff ?? defaults.requireDiff ?? false
    if (typeof requireDiff !== "boolean") throw new Error(`Task "${id}" has invalid requireDiff`)
    const commitChanges = entry.commitChanges ?? cliDefaults.commitChanges ?? defaults.commitChanges ?? false
    if (typeof commitChanges !== "boolean") throw new Error(`Task "${id}" has invalid commitChanges`)
    const requireDiffFiles = Number(entry.requireDiffFiles ?? defaults.requireDiffFiles ?? 2)
    if (requireDiff && (!verifyCmd || !followUpPrompt)) {
      throw new Error(`Engineering task "${id}" requires verifyCmd and followUpPrompt`)
    }
    if (requireDiff && (!Number.isSafeInteger(requireDiffFiles) || requireDiffFiles < 2)) {
      throw new Error(`Engineering task "${id}" requires at least 2 files`)
    }
    const timeoutMs = Number(entry.timeoutMs ?? cliDefaults.timeoutMs ?? defaults.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000) {
      throw new Error(`Task "${id}" has invalid timeoutMs: ${timeoutMs}`)
    }

    tasks.push({
      id,
      cwd,
      prompt,
      followUpPrompt: followUpPrompt || null,
      verifyCmd: verifyCmd || null,
      model,
      effort,
      sandbox: sandbox || null,
      timeoutMs,
      repoUrl,
      commit,
      keyword,
      stars,
      requireDiff,
      commitChanges,
      requireDiffFiles,
    })
  }
  return { defaults, tasks }
}

export function loadState(stateFile) {
  if (!existsSync(stateFile)) return { version: 1, tasks: {} }
  const parsed = JSON.parse(readFileSync(stateFile, "utf8"))
  if (!isObject(parsed) || !isObject(parsed.tasks)) {
    throw new Error(`Invalid state file: ${stateFile}`)
  }
  return parsed
}

export function saveStateAtomic(stateFile, state) {
  mkdirSync(dirname(stateFile), { recursive: true })
  const tmp = `${stateFile}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8")
  renameSync(tmp, stateFile)
}

function captureGitDiffStat(cwd) {
  const result = spawnSync("git", ["-C", cwd, "diff", "--stat"], {
    encoding: "utf8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "ignore"],
  })
  if (result.status !== 0) return ""
  return String(result.stdout || "").trim()
}

function checkEngineeringRevision({ cwd, commit }) {
  if (!commit) return
  const head = spawnSync("git", ["-C", cwd, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 10_000 })
  if (head.status !== 0 || head.stdout.trim() !== commit) {
    throw new Error("engineering task HEAD differs from manifest commit: " + commit)
  }
}

const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?|go|pyi?|java|kt|kts|scala|groovy|cs|fs|vb|rb|php|swift|c|h|cc|cpp|cxx|hpp|hh|sql|sh|bash|zsh|lua|pl|pm|r)$/i
const TEST_PATH_RE = /(?:^|[/_.-])(?:__tests__|tests?|specs?|testdata|fixtures?|__snapshots__|snapshots?)(?:[/_.-]|$)/i
const VERIFY_CONFIG_RE = /\.config\.[^/]+$|(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|bun\.lockb|go\.(?:mod|sum|work|work\.sum)|pyproject\.toml|pytest\.ini|conftest\.py|setup\.cfg|tox\.ini|requirements(?:[^/]*)?\.txt|Pipfile|Pipfile\.lock|poetry\.lock|uv\.lock|Cargo\.toml|Cargo\.lock)$/i

function readGitStatusChanges(cwd, gitBin = "git") {
  const result = spawnSync(gitBin, ["-C", cwd, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], {
    encoding: "utf8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "ignore"],
  })
  if (result.status !== 0) throw new Error("engineering task could not read git status")
  const entries = result.stdout.split("\0").filter(Boolean)
  const files = entries.map(entry => entry.slice(3)).sort()
  return { entries, files }
}

function gitHeadState(root, gitBin = "git") {
  const headResult = runGitSync(root, ["rev-parse", "--verify", "HEAD"], gitBin)
  return headResult.status === 0 ? String(headResult.stdout || "").trim() || null : null
}

function engineeringChanges(cwd, gitBin = "git") {
  const { entries, files } = readGitStatusChanges(cwd, gitBin)
  const config = files.find(file => VERIFY_CONFIG_RE.test(file))
  if (config) throw new Error("engineering task changed verification configuration: " + config)
  const code = files.filter(file => CODE_FILE_RE.test(file))
  const tests = code.filter(file => TEST_PATH_RE.test(file))
  const sources = code.filter(file => !tests.includes(file))
  return { entries, files, tests, sources }
}

function classifyCommitChanges(files) {
  const allowed = []
  const unexpected = []
  for (const file of files) {
    if (VERIFY_CONFIG_RE.test(file)) unexpected.push(file)
    else if (CODE_FILE_RE.test(file) || TEST_PATH_RE.test(file)) allowed.push(file)
    else unexpected.push(file)
  }
  return { allowed: allowed.sort(), unexpected: unexpected.sort() }
}

function checkGoTests(cwd, stage, output, tests) {
  const packages = [...output.matchAll(/^(?:ok|\?|FAIL)[ \t]+(\S+)[ \t]+([^\r\n]+)$/gm)]
  if (!packages.length) return
  const ran = packages.filter(([, , result]) => !/\[no test(?:s to run| files)\]$/.test(result))
  const goTests = tests.filter(file => file.endsWith("_test.go"))
  if (goTests.length) {
    const mod = join(cwd, "go.mod")
    const moduleName = existsSync(mod) && readFileSync(mod, "utf8").match(/^module\s+"?([^"\s]+)/m)?.[1]
    for (const dir of new Set(goTests.map(posix.dirname))) {
      const pkg = dir === "." ? moduleName : [moduleName, dir].filter(Boolean).join("/")
      if (pkg && !ran.some(([, name]) => name === pkg || (!moduleName && name.endsWith("/" + pkg)))) {
        throw new Error("verifyCmd " + stage + " matched no Go tests in " + pkg)
      }
    }
  }
  if (!ran.length) throw new Error("verifyCmd " + stage + " matched no Go tests")
}

function changeDigest(cwd, files, gitBin = "git") {
  const top = runGitSync(cwd, ["rev-parse", "--show-toplevel"], gitBin)
  const root = top.status === 0 && String(top.stdout || "").trim()
    ? resolve(cwd, String(top.stdout).trim())
    : cwd
  const hash = createHash("sha256")
  for (const file of files) {
    hash.update(file).update("\0")
    const full = join(root, file)
    let info = null
    try { info = lstatSync(full) } catch {}
    if (!info) {
      hash.update("deleted\0")
    } else if (info.isDirectory()) {
      hash.update("dir\0")
    } else {
      hash.update(readFileSync(full)).update("\0")
    }
  }
  return hash.digest("hex")
}

function isRepoClean(cwd) {
  const result = spawnSync("git", ["-C", cwd, "status", "--porcelain"], {
    encoding: "utf8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "ignore"],
  })
  return result.status === 0 && !String(result.stdout || "").trim()
}

function inspectGitWorktree(cwd, gitBin = "git") {
  const top = runGitSync(cwd, ["rev-parse", "--show-toplevel"], gitBin)
  if (top.status !== 0 || !String(top.stdout || "").trim()) {
    return { ok: false, root: null, head: null, files: [], clean: false }
  }
  const root = resolve(cwd, String(top.stdout).trim())
  const head = gitHeadState(root, gitBin)
  const { files } = readGitStatusChanges(root, gitBin)
  return { ok: true, root, head, files, clean: files.length === 0 }
}

function worktreeDigest(root, files) {
  const hash = createHash("sha256")
  for (const file of files) {
    hash.update(file).update("\0")
    try {
      const stat = statSync(join(root, file))
      if (stat.isDirectory()) hash.update("<dir>")
      else hash.update(readFileSync(join(root, file)))
    } catch {
      hash.update("<missing>")
    }
    hash.update("\0")
  }
  return hash.digest("hex")
}

function snapshotWorktree(cwd, gitBin = "git") {
  const state = inspectGitWorktree(cwd, gitBin)
  if (!state.ok) return null
  return {
    root: state.root,
    head: state.head || null,
    files: state.files,
    digest: worktreeDigest(state.root, state.files),
  }
}

function snapshotCommitCandidate(cwd, gitBin = "git") {
  const state = inspectGitWorktree(cwd, gitBin)
  if (!state.ok) throw new Error("auto-commit requires a git repository")
  if (!state.files.length) {
    return { root: state.root, head: state.head || null, files: [], digest: null, tree: null, unexpected: [] }
  }
  const { allowed, unexpected } = classifyCommitChanges(state.files)
  return {
    root: state.root,
    head: state.head || null,
    files: allowed,
    digest: allowed.length ? worktreeDigest(state.root, allowed) : null,
    tree: allowed.length && !unexpected.length ? buildWorktreeTreeSync(state.root, state.head || null, allowed, gitBin) : null,
    unexpected,
  }
}

function defaultRunArtifactDir(baseDir) {
  const absBase = resolve(baseDir)
  const repo = inspectGitWorktree(absBase)
  if (!repo.ok) return absBase
  const digest = createHash("sha256").update(normalizeCwdKey(absBase)).digest("hex").slice(0, 16)
  return join(homedir(), ".codex", "task-runner", digest)
}

function defaultRepoLedgerFile(baseDir) {
  return join(defaultRunArtifactDir(baseDir), ".task-runner-repo-ledger.json")
}

export function resolveDefaultRunFiles(baseDir, identity) {
  const artifactDir = defaultRunArtifactDir(baseDir)
  const key = createHash("sha256").update(String(identity || baseDir)).digest("hex").slice(0, 12)
  const outputDir = join(artifactDir, key)
  return {
    artifactDir,
    outputDir,
    stateFile: join(outputDir, ".task-runner-state.json"),
    reportFile: join(outputDir, "task-runner-report.md"),
    repoLedgerFile: join(artifactDir, ".task-runner-repo-ledger.json"),
  }
}

async function runGitCommand(gitRunner, gitBin, args, { cwd, timeoutMs = 120_000 } = {}) {
  const result = await gitRunner(gitBin, args, { cwd, timeoutMs })
  let command = "command"
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "-C" || args[index] === "-c") { index++; continue }
    if (!args[index].startsWith("-")) { command = args[index]; break }
  }
  if (result.timedOut) throw new Error(`git ${command} timed out after ${Math.round(timeoutMs / 1000)}s`)
  if (result.status !== 0) {
    const detail = [result.stderr, result.stdout].filter(Boolean).join("\n").trim().slice(-400)
    throw new Error(`git ${command} failed (exit=${result.status})${detail ? `: ${detail}` : ""}`)
  }
  return String(result.stdout || "").trim()
}

function gitSyncChecked(cwd, args, gitBin, env = process.env) {
  const result = runGitSync(cwd, args, gitBin, env)
  if (result.timedOut) throw new Error(`git ${args[0]} timed out`)
  if (result.status !== 0) {
    const detail = [result.stderr, result.stdout].filter(Boolean).join("\n").trim().slice(-400)
    throw new Error(`git ${args[0]} failed (exit=${result.status})${detail ? `: ${detail}` : ""}`)
  }
  return String(result.stdout || "").trim()
}

function buildWorktreeTreeSync(root, head, files, gitBin) {
  if (!files.length) return null
  const indexFile = join(tmpdir(), `task-runner-index-${process.pid}-${randomUUID()}.tmp`)
  const env = { ...process.env, GIT_INDEX_FILE: indexFile }
  try {
    gitSyncChecked(root, head ? ["read-tree", head] : ["read-tree", "--empty"], gitBin, env)
    gitSyncChecked(root, ["add", "-A", "--", ...files], gitBin, env)
    return gitSyncChecked(root, ["write-tree"], gitBin, env)
  } finally {
    for (const path of [indexFile, `${indexFile}.lock`]) {
      try { rmSync(path, { force: true }) } catch {}
    }
  }
}

async function autoCommitTask({ task, record, gitBin, gitRunner }) {
  const expectedHead = record.baseCommit || null
  const verified = record.commitSnapshot
  if (!verified) throw new Error("auto-commit requires a verified worktree snapshot")
  const state = inspectGitWorktree(task.cwd, gitBin)
  if (!state.ok) throw new Error("auto-commit requires a git repository")
  if ((state.head || null) !== expectedHead) {
    throw new Error(`auto-commit expected HEAD ${expectedHead || "(unborn)"}, got ${state.head || "(unborn)"}`)
  }
  const current = snapshotCommitCandidate(task.cwd, gitBin)
  if (current.unexpected.length) {
    throw new Error(`auto-commit refused unexpected files: ${current.unexpected.join(", ")}`)
  }
  if (current.files.join("\0") !== verified.files.join("\0") ||
      current.digest !== verified.digest || current.tree !== verified.tree) {
    throw new Error("auto-commit refused changes made after verification")
  }
  if (!current.files.length) {
    return { committed: false, commitBefore: expectedHead, commitAfter: expectedHead, files: [] }
  }
  const nameProbe = await gitRunner(gitBin, ["-C", state.root, "config", "--get", "user.name"], { cwd: state.root, timeoutMs: 30_000 })
  const emailProbe = await gitRunner(gitBin, ["-C", state.root, "config", "--get", "user.email"], { cwd: state.root, timeoutMs: 30_000 })
  const identityArgs = []
  if (nameProbe.status !== 0 || !String(nameProbe.stdout || "").trim()) identityArgs.push("-c", "user.name=task-runner")
  if (emailProbe.status !== 0 || !String(emailProbe.stdout || "").trim()) {
    identityArgs.push("-c", "user.email=" + ["task-runner", "localhost"].join("@"))
  }
  const taskLabel = String(task.id).replace(/[\r\n]+/g, " ").trim()
  const message = `task-runner: ${taskLabel}`
  const commitArgs = ["-C", state.root, ...identityArgs, "commit-tree", current.tree]
  if (expectedHead) commitArgs.push("-p", expectedHead)
  commitArgs.push("-m", message)
  const newCommit = await runGitCommand(gitRunner, gitBin, commitArgs, { cwd: state.root })
  let zeroOid = expectedHead
  if (!zeroOid) {
    const format = await runGitCommand(gitRunner, gitBin, ["-C", state.root, "rev-parse", "--show-object-format"], { cwd: state.root, timeoutMs: 30_000 })
    zeroOid = "0".repeat(format === "sha256" ? 64 : 40)
  }
  await runGitCommand(
    gitRunner,
    gitBin,
    ["-C", state.root, "update-ref", "-m", message, "HEAD", newCommit, zeroOid],
    { cwd: state.root },
  )
  try {
    const committedHead = await runGitCommand(gitRunner, gitBin, ["-C", state.root, "rev-parse", "HEAD"], { cwd: state.root })
    if (committedHead !== newCommit) {
      const error = new Error(`git commit-tree moved HEAD to unexpected commit ${committedHead}`)
      error.commitAfter = committedHead
      throw error
    }
    await runGitCommand(gitRunner, gitBin, ["-C", state.root, "read-tree", newCommit], { cwd: state.root })
    const after = inspectGitWorktree(task.cwd, gitBin)
    if (!after.ok || !after.head || after.head !== newCommit || !after.clean) {
      const error = new Error("auto-commit completed but the repository was not left at a clean new commit")
      error.commitAfter = newCommit
      throw error
    }
    return {
      committed: true,
      commitBefore: expectedHead,
      commitAfter: newCommit,
      files: current.files,
      message,
    }
  } catch (error) {
    if (!error.commitAfter) error.commitAfter = newCommit
    throw error
  }
}

function hasCargoManifest(repoDir) {
  return existsSync(join(repoDir, "Cargo.toml"))
}

export function detectProjectStack(repoDir) {
  if (hasCargoManifest(repoDir)) return { stack: "rust", verifyCmd: "cargo test" }
  const pkgPath = join(repoDir, "package.json")
  if (existsSync(pkgPath)) {
    let verifyCmd = null
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
      const testScript = typeof pkg?.scripts?.test === "string" ? pkg.scripts.test.trim() : ""
      if (testScript && !/no test specified/i.test(testScript)) {
        verifyCmd = existsSync(join(repoDir, "pnpm-lock.yaml"))
          ? "pnpm test"
          : existsSync(join(repoDir, "bun.lock")) || existsSync(join(repoDir, "bun.lockb"))
            ? "bun test"
            : "npm test"
      }
    } catch {}
    return { stack: "node", verifyCmd }
  }
  if (existsSync(join(repoDir, "go.mod"))) {
    return { stack: "go", verifyCmd: "go test ./..." }
  }
  if (existsSync(join(repoDir, "pyproject.toml")) || existsSync(join(repoDir, "pytest.ini"))) {
    return { stack: "python", verifyCmd: "pytest" }
  }
  return { stack: "generic", verifyCmd: null }
}

function resolveGithubToken(explicitToken, env = process.env) {
  if (explicitToken !== undefined) return String(explicitToken || "").trim()
  if (env.GITHUB_TOKEN || env.GH_TOKEN) {
    return String(env.GITHUB_TOKEN || env.GH_TOKEN || "").trim()
  }
  const found = spawnSync("gh", ["auth", "token"], {
    encoding: "utf8",
    timeout: 5_000,
    stdio: ["ignore", "pipe", "ignore"],
    env,
  })
  return found.status === 0 ? String(found.stdout || "").trim() : ""
}

export function buildGithubSearchQuery(keyword, {
  minStars = DEFAULT_GITHUB_MIN_STARS,
  updatedWithinDays = DEFAULT_GITHUB_UPDATED_DAYS,
  language = "",
  maxSizeKb = DEFAULT_GITHUB_MAX_SIZE_KB,
  now = new Date(),
} = {}) {
  const rawKeyword = String(keyword || "").trim()
  if (!rawKeyword) throw new Error("GitHub keyword must not be empty")
  const term = rawKeyword.includes(":")
    ? rawKeyword
    : /^[A-Za-z0-9._-]+$/.test(rawKeyword)
      ? `topic:${rawKeyword}`
      : `${rawKeyword} in:name,description,readme`
  const parts = [term, "is:public", "archived:false", "fork:false", "mirror:false", "template:false"]
  const stars = Number(minStars)
  if (Number.isFinite(stars) && stars > 0) parts.push(`stars:>=${Math.floor(stars)}`)
  const days = Number(updatedWithinDays)
  if (Number.isFinite(days) && days > 0) {
    const date = now instanceof Date ? now : new Date(now)
    if (Number.isNaN(date.getTime())) throw new Error("Invalid GitHub search date")
    const since = new Date(date.getTime() - days * 86_400_000).toISOString().slice(0, 10)
    parts.push(`pushed:>=${since}`)
  }
  const lang = String(language || "").trim()
  if (lang.toLowerCase() === "rust") throw new Error("Rust projects are excluded; choose another --github-language")
  parts.push(lang ? `language:${lang}` : "-language:Rust")
  const size = Number(maxSizeKb)
  if (Number.isFinite(size) && size > 0) parts.push(`size:<${Math.floor(size)}`)
  return parts.join(" ")
}

function normalizeGithubRepo(item, keyword) {
  const fullName = String(item?.full_name || "").trim()
  if (!GITHUB_NAME_RE.test(fullName)) return null
  const [, name] = fullName.split("/")
  return {
    fullName,
    name,
    repoUrl: `https://github.com/${fullName}.git`,
    htmlUrl: String(item.html_url || `https://github.com/${fullName}`),
    defaultBranch: String(item.default_branch || ""),
    description: String(item.description || ""),
    stars: Number(item.stargazers_count || 0),
    language: String(item.language || ""),
    sizeKb: Number(item.size || 0),
    pushedAt: String(item.pushed_at || ""),
    license: String(item.license?.spdx_id || ""),
    keyword,
  }
}

function isEligibleGithubRepo(item, { minStars, updatedWithinDays, maxSizeKb, nowMs }) {
  if (!item || item.private || item.archived || item.fork || item.mirror || item.mirror_url || item.is_template) return false
  const licenseId = String(item.license?.spdx_id || "").trim()
  const language = String(item.language || "").trim().toLowerCase()
  if (!licenseId || licenseId === "NOASSERTION" || !language || language === "rust") return false
  if (Number(item.stargazers_count || 0) < minStars) return false
  if (maxSizeKb > 0 && Number(item.size || 0) > maxSizeKb) return false
  if (updatedWithinDays > 0 && item.pushed_at) {
    const pushed = Date.parse(item.pushed_at)
    if (Number.isFinite(pushed) && nowMs - pushed > updatedWithinDays * 86_400_000) return false
  }
  return true
}

export async function searchGithubRepos({
  keywords = GITHUB_KEYWORD_PRESETS.general,
  limit = DEFAULT_GITHUB_LIMIT,
  perKeyword = DEFAULT_GITHUB_PER_KEYWORD,
  minStars = DEFAULT_GITHUB_MIN_STARS,
  updatedWithinDays = DEFAULT_GITHUB_UPDATED_DAYS,
  language = "",
  maxSizeKb = DEFAULT_GITHUB_MAX_SIZE_KB,
  exclude = [],
  token,
  fetchImpl = null,
  now = new Date(),
  env = process.env,
  onLog = () => {},
} = {}) {
  const list = (Array.isArray(keywords) ? keywords : String(keywords || "").split(","))
    .map((item) => String(item || "").trim())
    .filter(Boolean)
  if (!list.length) throw new Error("At least one GitHub keyword is required")
  const maxResults = Math.max(1, Math.floor(Number(perKeyword)) || DEFAULT_GITHUB_PER_KEYWORD)
  const pages = Math.max(1, Math.min(10, Math.ceil(maxResults / 100)))
  const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : Infinity
  const minStarsValue = Math.max(0, Math.floor(Number(minStars)) || 0)
  const daysValue = Math.max(0, Math.floor(Number(updatedWithinDays)) || 0)
  const maxSizeValue = Math.max(0, Math.floor(Number(maxSizeKb)) || 0)
  const nowDate = now instanceof Date ? now : new Date(now)
  const nowMs = nowDate.getTime()
  const needles = (Array.isArray(exclude) ? exclude : String(exclude || "").split(","))
    .map((item) => String(item || "").trim().toLowerCase())
    .filter(Boolean)
  const githubToken = resolveGithubToken(token, env)
  const proxy = resolveProxyEnv({ env, platform: process.platform })
  const request = fetchImpl || ((url, init) => systemCurlRequest(url, {
    headers: init?.headers,
    proxy,
    timeoutMs: 30_000,
  }))
  const buckets = []
  for (const keyword of list) {
    const bucket = []
    for (let page = 1; page <= pages && bucket.length < maxResults; page++) {
      const pageSize = 100
      const query = buildGithubSearchQuery(keyword, {
        minStars: minStarsValue,
        updatedWithinDays: daysValue,
        language,
        maxSizeKb: maxSizeValue,
        now: nowDate,
      })
      const url = new URL(GITHUB_SEARCH_URL)
      url.searchParams.set("q", query)
      url.searchParams.set("sort", "stars")
      url.searchParams.set("order", "desc")
      url.searchParams.set("per_page", String(pageSize))
      url.searchParams.set("page", String(page))
      const headers = {
        Accept: "application/vnd.github+json",
        "User-Agent": GITHUB_USER_AGENT,
      }
      if (githubToken) headers.Authorization = `Bearer ${githubToken}`
      if (page === 1) onLog(`[task-runner] GitHub search (${keyword}): ${query}`)
      const response = await request(url, { headers })
      if (!response?.ok) {
        let detail = ""
        try { detail = typeof response?.text === "function" ? await response.text() : "" } catch {}
        const status = response?.status ?? "unknown"
        throw new Error(`GitHub search failed for "${keyword}" (HTTP ${status})${detail ? `: ${String(detail).slice(0, 200)}` : ""}`)
      }
      const payload = await response.json()
      const items = Array.isArray(payload?.items) ? payload.items : []
      if (!items.length) break
      for (const item of items) {
        if (bucket.length >= maxResults) break
        if (!isEligibleGithubRepo(item, {
          minStars: minStarsValue,
          updatedWithinDays: daysValue,
          maxSizeKb: maxSizeValue,
          nowMs,
        })) continue
        const repo = normalizeGithubRepo(item, keyword)
        if (!repo) continue
        const haystack = `${repo.fullName} ${repo.name} ${repo.description}`.toLowerCase()
        if (needles.some((needle) => haystack.includes(needle))) continue
        bucket.push(repo)
      }
      if (items.length < pageSize) break
    }
    buckets.push(bucket)
  }

  const selected = []
  const seen = new Set()
  let added = true
  while (added && selected.length < cap) {
    added = false
    for (const bucket of buckets) {
      while (bucket.length) {
        const repo = bucket.shift()
        if (seen.has(repo.fullName)) continue
        seen.add(repo.fullName)
        selected.push(repo)
        added = true
        break
      }
      if (selected.length >= cap) break
    }
  }
  return selected
}

function githubWorkdirName(fullName) {
  return String(fullName || "repo").replace(/[\\/]/g, "--").replace(/[^A-Za-z0-9._-]+/g, "-")
}

function normalizeGitRemoteUrl(value) {
  return String(value || "").trim().replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase()
}

export async function cloneGithubRepos(repos, {
  workDir,
  limit = null,
  requireVerify = false,
  gitBin = "git",
  runner = runProcessAsync,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onLog = () => {},
} = {}) {
  if (!workDir) throw new Error("GitHub workDir is required")
  const absWorkDir = resolve(workDir)
  mkdirSync(absWorkDir, { recursive: true })
  const prepared = []
  const skipped = []
  for (const repo of Array.isArray(repos) ? repos : []) {
    if (limit > 0 && prepared.length >= limit) break
    const target = join(absWorkDir, githubWorkdirName(repo.fullName))
    const repoUrl = String(repo.repoUrl || `https://github.com/${repo.fullName}.git`)
    let exists = false
    if (existsSync(join(target, ".git"))) {
      exists = true
    } else if (existsSync(target)) {
      skipped.push({ fullName: repo.fullName, reason: `target exists but is not a git repository: ${target}` })
      continue
    }
    if (exists) {
      const origin = await runner(gitBin, ["-C", target, "remote", "get-url", "origin"], {
        cwd: absWorkDir,
        timeoutMs: 30_000,
      })
      if (origin.status !== 0) {
        skipped.push({ fullName: repo.fullName, reason: `existing clone has no readable origin (exit=${origin.status})` })
        continue
      }
      if (normalizeGitRemoteUrl(origin.stdout) !== normalizeGitRemoteUrl(repoUrl)) {
        skipped.push({
          fullName: repo.fullName,
          reason: `existing clone origin mismatch: expected ${repoUrl}, got ${String(origin.stdout || "").trim()}`,
        })
        continue
      }
      const status = await runner(gitBin, ["-C", target, "status", "--porcelain"], {
        cwd: absWorkDir,
        timeoutMs: 30_000,
      })
      if (status.status !== 0) {
        skipped.push({ fullName: repo.fullName, reason: `existing clone status failed (exit=${status.status})` })
        continue
      }
      if (String(status.stdout || "").trim()) {
        skipped.push({
          fullName: repo.fullName,
          reason: "existing clone has uncommitted changes; clean or remove it before reuse",
        })
        continue
      }
    }
    if (!exists) {
      onLog(`[task-runner] cloning ${repo.fullName} -> ${target}`)
      const clone = await runner(gitBin, [
        "clone", "--depth", "1", "--single-branch", "--no-tags", repoUrl, target,
      ], { cwd: absWorkDir, timeoutMs })
      if (clone.status !== 0) {
        const detail = String(clone.stderr || clone.stdout || clone.error?.message || "unknown error").trim().slice(-300)
        try { rmSync(target, { recursive: true, force: true }) } catch {}
        skipped.push({ fullName: repo.fullName, reason: `git clone failed (exit=${clone.status}): ${detail}` })
        onLog(`[task-runner] clone skipped ${repo.fullName}: ${detail}`)
        continue
      }
    }
    const head = await runner(gitBin, ["-C", target, "rev-parse", "HEAD"], {
      cwd: absWorkDir,
      timeoutMs: 30_000,
    })
    if (head.status !== 0) {
      skipped.push({ fullName: repo.fullName, reason: `git rev-parse failed (exit=${head.status})` })
      continue
    }
    const detected = detectProjectStack(target)
    if (detected.stack === "rust") {
      skipped.push({ fullName: repo.fullName, reason: "Rust project (Cargo.toml)" })
      continue
    }
    if (requireVerify && !detected.verifyCmd) {
      skipped.push({ fullName: repo.fullName, reason: "no test command detected" })
      continue
    }
    prepared.push({
      ...repo,
      cwd: target,
      stack: detected.stack,
      verifyCmd: detected.verifyCmd,
      commit: String(head.stdout || "").trim(),
    })
  }
  return { repos: prepared, skipped }
}

export function inspectTaskSession(sessionId, {
  codexHome = process.env.CODEX_HOME || join(homedir(), ".codex"),
  expectFollowUp = false,
  minToolCalls = 1,
  minAssistants = null,
  maxAssistants = null,
} = {}) {
  const base = {
    ok: false,
    sessionId: sessionId || null,
    file: null,
    threadSource: "",
    userTurns: 0,
    meaningfulUserTurns: 0,
    assistantTurns: 0,
    assistantMessages: 0,
    toolCalls: 0,
    toolOutputs: 0,
    unmatchedToolCalls: 0,
    orphanToolOutputs: 0,
    toolErrors: 0,
    failedShellCalls: 0,
    successfulShellCalls: 0,
    pendingShellCalls: 0,
    successfulAlternativeCalls: 0,
    status: "missing",
    finishedAt: "",
    reasons: [],
  }
  if (!sessionId) return { ...base, reasons: ["missing session id"] }
  const files = findCodexSessionFiles(codexHome, sessionId)
  if (files.length !== 1) {
    return {
      ...base,
      reasons: [files.length === 0 ? `rollout not found for session ${sessionId}` : `multiple rollouts found for session ${sessionId}`],
    }
  }
  const hit = inspectCodexSessionFile(files[0])
  const rows = hit.rows
  const metrics = inspectSessionRows(rows)
  const { meaningfulUserTurns, recoveredSegments, incompleteSegments, status } = metrics
  const reasons = []
  if (hit.threadSource !== "user") reasons.push(`non-user thread: ${hit.threadSource || "unknown"}`)
  if (hit.badLines > 0) reasons.push(`invalid JSON lines=${hit.badLines}`)
  if (hit.forkedFrom) reasons.push(`forked session: ${hit.forkedFrom}`)
  if (hit.historyBase) reasons.push("continued rollout page")
  if (metrics.userTurns < 1) reasons.push("no real user turn")
  if (meaningfulUserTurns < 1) reasons.push("no meaningful user turn")
  if (expectFollowUp && metrics.userTurns < 2) reasons.push(`follow-up missing: userTurns=${metrics.userTurns}`)
  if (expectFollowUp && meaningfulUserTurns < 2) {
    reasons.push(`follow-up not meaningful: meaningfulUserTurns=${meaningfulUserTurns}`)
  }
  const requiredAssistants = Number.isFinite(Number(minAssistants)) && Number(minAssistants) > 0
    ? Math.max(DEFAULT_GITHUB_MIN_ASSISTANTS, Math.floor(Number(minAssistants)))
    : DEFAULT_GITHUB_MIN_ASSISTANTS
  if (metrics.assistantTurns < requiredAssistants) {
    reasons.push(`assistant turns=${metrics.assistantTurns} < ${requiredAssistants}`)
  }
  const requiredMaxAssistants = Number.isFinite(Number(maxAssistants)) && Number(maxAssistants) > 0
    ? Math.floor(Number(maxAssistants))
    : DEFAULT_GITHUB_MAX_ASSISTANTS
  if (metrics.assistantTurns > requiredMaxAssistants) {
    reasons.push(`assistant turns=${metrics.assistantTurns} > ${requiredMaxAssistants}`)
  }
  if (status !== "complete") reasons.push(`session status=${status}`)
  if (incompleteSegments.length) {
    reasons.push(`incomplete segments: ${[...new Set(incompleteSegments)].join(", ")}`)
  }
  if (metrics.unmatchedToolCalls > 0) reasons.push(`unmatched tool calls=${metrics.unmatchedToolCalls}`)
  if (metrics.orphanToolOutputs > 0) reasons.push(`orphan tool outputs=${metrics.orphanToolOutputs}`)
  const minTools = Math.max(0, Math.floor(Number(minToolCalls)) || 0)
  if (metrics.toolCalls < minTools) reasons.push(`tool calls=${metrics.toolCalls} < ${minTools}`)
  if ((metrics.failedShellCalls > 0 || metrics.pendingShellCalls > 0) && metrics.successfulShellCalls === 0 && metrics.successfulAlternativeCalls === 0) {
    reasons.push(`shell unavailable: failed=${metrics.failedShellCalls}, pending=${metrics.pendingShellCalls}, no successful shell or alternative tool`)
  }
  const closingText = closingAssistantText(rows, metrics)
  if (/证据不足|没有足够证据|(?:无法|未能)读取(?:到)?源码|未读取到源码|未读取核心实现[，,。 ]*(?:无法|不能|未能)|未取得源码证据|源码未被核验|工具环境限制|只读(?:检查|命令执行器|审查执行器)[^。\n]{0,12}失败|命令执行通道连续失败|无法完成(?:源码)?审查/i.test(closingText)) {
    reasons.push("assistant reported insufficient evidence")
  }
  return {
    ...base,
    ok: reasons.length === 0,
    file: hit.file,
    threadSource: hit.threadSource || "",
    userTurns: metrics.userTurns,
    meaningfulUserTurns,
    recoveredSegments,
    assistantTurns: metrics.assistantTurns,
    assistantMessages: metrics.assistantMessages,
    toolCalls: metrics.toolCalls,
    toolOutputs: metrics.toolOutputs,
    unmatchedToolCalls: metrics.unmatchedToolCalls,
    orphanToolOutputs: metrics.orphanToolOutputs,
    toolErrors: metrics.toolErrors,
    failedShellCalls: metrics.failedShellCalls,
    successfulShellCalls: metrics.successfulShellCalls,
    pendingShellCalls: metrics.pendingShellCalls,
    successfulAlternativeCalls: metrics.successfulAlternativeCalls,
    status,
    finishedAt: metrics.segments.at(-1)?.finishedAt || "",
    reasons,
  }
}

function closingAssistantText(rows, metrics) {
  const segment = metrics.segments?.at(-1)
  if (!segment) return ""
  const start = Math.max(0, Number(segment.start) || 0)
  const end = Math.min(rows.length, Number.isFinite(segment.end) ? segment.end : rows.length)
  let lastAgentMessage = ""
  let lastAssistantMessage = ""
  for (let index = start; index < end; index++) {
    const row = rows[index]
    if (row?.type === "event_msg" && row.payload?.type === "task_complete") {
      const text = String(row.payload.last_agent_message || "").trim()
      if (text) lastAgentMessage = text
    } else if (row?.type === "response_item" && row.payload?.type === "message" && row.payload.role === "assistant") {
      const text = String(row.payload?.content?.map((part) => part?.text || "").join("") || "").trim()
      if (text) lastAssistantMessage = text
    }
  }
  return lastAgentMessage || lastAssistantMessage
}

export function discoverLocalRepos(rootDir, {
  maxDepth = 2,
  exclude = [],
  cleanOnly = false,
  cleanChecker = isRepoClean,
} = {}) {
  const absRoot = resolve(rootDir)
  if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) {
    throw new Error(`scan-repos directory does not exist: ${absRoot}`)
  }
  const needles = exclude.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean)
  const matchesExclude = (dir) => {
    if (!needles.length) return false
    const rel = (relative(absRoot, dir) || basename(dir)).toLowerCase()
    const base = basename(dir).toLowerCase()
    return needles.some((n) => rel.includes(n) || base.includes(n))
  }

  const found = []
  const walk = (dir, depth) => {
    if (existsSync(join(dir, ".git"))) {
      if (matchesExclude(dir)) return
      if (cleanOnly && !cleanChecker(dir)) return
      const detected = detectProjectStack(dir)
      if (detected.stack === "rust") return
      found.push({
        name: basename(dir),
        cwd: dir,
        stack: detected.stack,
        verifyCmd: detected.verifyCmd,
      })
      return
    }
    if (depth >= maxDepth) return
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (SKIP_SCAN_DIRS.has(entry.name)) continue
      walk(join(dir, entry.name), depth + 1)
    }
  }
  walk(absRoot, 0)
  return found
}

function slugifyTaskId(raw) {
  return String(raw || "repo")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "repo"
}

export function buildPresetTasks(repos, { preset = "audit", cliDefaults = {}, allowRepoVerify = true } = {}) {
  if (!PRESETS.includes(preset)) {
    throw new Error(`Unknown preset "${preset}"; expected one of: ${PRESETS.join(", ")}`)
  }
  if (preset === "engineering" && !allowRepoVerify) {
    throw new Error("GitHub engineering requires --allow-github-verify-cmd or --out for review")
  }
  const usedIds = new Set()
  const model = String(cliDefaults.model ?? DEFAULT_OPTIONS.qualityRepairModel).trim()
  const effort = String(cliDefaults.effort ?? DEFAULT_EFFORT).trim()
  const timeoutMs = Number(cliDefaults.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const commitChanges = Boolean(cliDefaults.commitChanges)

  return repos.filter(repo => preset !== "engineering" || repo.verifyCmd?.trim()).map((repo) => {
    const verifyCmd = allowRepoVerify ? (repo.verifyCmd || null) : null
    const taskCommitChanges = preset === "audit" || !verifyCmd ? false : commitChanges
    const baseId = `${slugifyTaskId(repo.name)}-${preset}`
    let id = baseId
    let suffix = 2
    while (usedIds.has(id)) id = `${baseId}-${suffix++}`
    usedIds.add(id)

    const verifyHint = verifyCmd ? `，并运行 \`${verifyCmd}\` 确认全部通过` : ""
    if (preset === "audit") {
      return {
        id,
        cwd: repo.cwd,
        repoUrl: repo.repoUrl || null,
        commit: repo.commit || null,
        keyword: repo.keyword || null,
        stars: Number.isFinite(Number(repo.stars)) ? Number(repo.stars) : null,
        commitChanges: taskCommitChanges,
        prompt: `只读审查当前 ${repo.stack} 仓库（${repo.name}），在 2 分钟内选一个公开行为，沿同一条调用链做 5 项检查：入口函数、核心实现、关键分支、错误传播、对应测试。若终端初始化失败，停止重试，改用可用的只读文件工具。先读实现和调用方，目录、README、配置和测试通过都不能代替源码证据。每项只读一小段相关代码，完成后单独用一条不超过 100 字的消息写明路径、行号、触发条件与结论。最后总结已证实的行为及影响；没有可确认的问题就如实说明。不要全仓遍历、联网、修改或提交。`,
        followUpPrompt: "用 2 分钟复核首轮同一条调用链，只挑一个最可能推翻结论的反例。复用已读源码，合并读取相邻代码，只为缺失证据调用工具，最多 8 次。依次核对实际调用方、触发前提、提前返回、替代路径、边界输入、错误处理、现有测试断言和缺失的回归场景。每项完成后单独用一句话给出路径、行号和判断。证据足够或到达上限就收尾，修正过宽结论，给出最小验证步骤及预期结果，区分实测和推断。不要重复搜索、扩展到其他模块、联网、修改或提交。",
        verifyCmd: null,
        model,
        effort,
        sandbox: cliDefaults.sandbox || "workspace-write",
        timeoutMs,
      }
    }
    if (preset === "tests") {
      return {
        id,
        cwd: repo.cwd,
        repoUrl: repo.repoUrl || null,
        commit: repo.commit || null,
        keyword: repo.keyword || null,
        stars: Number.isFinite(Number(repo.stars)) ? Number(repo.stars) : null,
        commitChanges: taskCommitChanges,
        prompt: `用不超过 4 分钟检查当前 ${repo.stack} 仓库（${repo.name}）的核心模块，挑选 1 个高价值模块补齐少量边界与异常路径单元测试${verifyHint}。保持改动聚焦，不改无关代码；不要自行提交或推送。`,
        followUpPrompt: `简要复核当前 \`git diff\`：确认断言有效、无脆弱依赖、无范围外改动${verifyHint}；不要自行提交或推送。`,
        verifyCmd,
        model,
        effort,
        sandbox: cliDefaults.sandbox || null,
        timeoutMs,
      }
    }
    if (preset === "engineering") {
      return {
        id,
        cwd: repo.cwd,
        repoUrl: repo.repoUrl || null,
        commit: repo.commit || null,
        keyword: repo.keyword || null,
        stars: Number.isFinite(Number(repo.stars)) ? Number(repo.stars) : null,
        commitChanges: taskCommitChanges,
        prompt: `针对 ${repo.name}（${repo.stack}）的一处公开行为，核对实现、调用方与现有断言，找出有明确契约依据的缺陷。首轮约 90 秒，仅写最小回归测试，先不修实现。编排器已确认 \`${verifyCmd}\` 基线通过，将自动跑新测试并返回失败输出。合并读取相关文件，有新证据时简述位置、预期和实际差异。无可复现问题就停止。不要安装依赖、查缓存、联网、提交或重复跑全套测试。`,
        followUpPrompt: `先核实失败原因与预期一致，再修复源码或类型声明。保持回归测试原样，针对相邻边界或反例实测，复核 diff 和调用方影响，简述验证结果与局限。若是测试本身或环境出错，说明原因并停止。约 2 分钟，编排器负责最终运行 \`${verifyCmd}\`。不要联网、提交或调整验收配置。`,
        verifyCmd,
        requireDiff: true,
        requireDiffFiles: 2,
        model,
        effort,
        sandbox: cliDefaults.sandbox || "workspace-write",
        timeoutMs,
      }
    }
    return {
      id,
      cwd: repo.cwd,
      repoUrl: repo.repoUrl || null,
      commit: repo.commit || null,
      keyword: repo.keyword || null,
      stars: Number.isFinite(Number(repo.stars)) ? Number(repo.stars) : null,
      commitChanges: taskCommitChanges,
      prompt: `用不超过 4 分钟排查当前 ${repo.stack} 仓库（${repo.name}）中最明确的一类异常路径或资源泄漏隐患，实施最小化安全修复${verifyHint}。不要做无关重构或自行提交、推送。`,
      followUpPrompt: `简要复核当前 \`git diff\`：确认无行为回归并给出最小回退步骤${verifyHint}；不要自行提交或推送。`,
      verifyCmd,
      model,
      effort,
      sandbox: cliDefaults.sandbox || null,
      timeoutMs,
    }
  })
}

function localQualityStatus(rec) {
  if (rec.quality.ok) return "PASS"
  return rec.remoteQuality?.applicable ? "WARN" : "FAIL"
}

function isRemoteQualityWarning(remoteQuality) {
  if (!remoteQuality || remoteQuality.ok) return false
  if (remoteQuality.status === "ambiguous" || remoteQuality.status === "deferred") return true
  if (remoteQuality.status === "pending" && !remoteQuality.record?.reasonCode) return true
  return remoteQuality.status === "error" &&
    (remoteQuality.reasons || []).some((reason) => /timed out|timeout/i.test(String(reason)))
}

function remoteQualityFailure(remote, required) {
  if (isRemoteQualityWarning(remote)) return null
  if (!remote?.ok) {
    const detail = remote?.reasons?.join("; ") || remote?.status || "unknown remote quality failure"
    return `remote quality check failed: ${detail}`
  }
  const verdict = remote.verdict ?? remote.record?.verdict ?? remote.status
  if (required && (remote.applicable !== true || verdict !== "pass" || remote.record?.retracted)) {
    return "auto-commit requires an applicable passing remote quality check"
  }
  return null
}

function remoteQualityStatus(remoteQuality) {
  if (!remoteQuality) return "—"
  if (remoteQuality.applicable === false || remoteQuality.status === "skipped") return "SKIPPED"
  if (remoteQuality.ok) return "PASS"
  return isRemoteQualityWarning(remoteQuality) ? "WARN" : "FAIL"
}

export function renderMarkdownReport({ manifestPath, state, tasks, startedAt, finishedAt, stop = null }) {
  const lines = [
    "# Codex Multi-Repo Task Runner Report",
    "",
    `- Manifest: \`${manifestPath}\``,
    `- Started: ${startedAt}`,
    `- Finished: ${finishedAt}`,
    ...(stop ? [
      "- Status: `stopped_gracefully`",
      `- Stop reason: ${String(stop.reason || "stop requested").replace(/\s+/g, " ")}`,
      `- Started tasks: ${stop.startedTaskCount}`,
      `- Not started tasks: ${stop.notStartedTaskCount}${stop.notStartedTaskIds.length ? ` (${stop.notStartedTaskIds.join(", ")})` : ""}`,
    ] : []),
    "",
    "| Task ID | Status | Repo (`cwd`) | Model | Session ID | Local Quality | Remote Quality | Verify | Duration |",
    "| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | ---: |",
  ]
  for (const task of tasks) {
    const rec = state.tasks[task.id] || { status: "pending" }
    const session = rec.sessionId ? `\`${rec.sessionId}\`` : "—"
    const quality = rec.quality
      ? rec.quality.ok
        ? `PASS (u=${rec.quality.userTurns}, a=${rec.quality.assistantTurns}, t=${rec.quality.toolCalls})`
        : `${localQualityStatus(rec)} (${rec.quality.reasons?.[0] || "quality gate"})`
      : rec.qualityContinuations?.length
        ? `INCOMPLETE (a=${rec.qualityContinuations.at(-1)?.assistantTurns ?? "?"})`
        : "—"
    const verify = rec.verifyExitCode === undefined || rec.verifyExitCode === null
      ? "—"
      : rec.verifyExitCode === 0 ? "PASS" : `FAIL (${rec.verifyExitCode})`
    const remoteStatus = remoteQualityStatus(rec.remoteQuality)
    const remoteQuality = remoteStatus === "—"
      ? "—"
      : remoteStatus === "PASS"
        ? `PASS (${rec.remoteQuality.record?.verdict || "pass"})`
        : remoteStatus === "SKIPPED"
          ? "SKIPPED (not applicable)"
          : `${remoteStatus} (${(rec.remoteQuality.reasons?.[0] || rec.remoteQuality.status || "remote gate").replace(/\|/g, "\\|")})`
    const dur = Number.isFinite(rec.durationMs) ? `${(rec.durationMs / 1000).toFixed(1)}s` : "—"
    lines.push(`| \`${task.id}\` | ${rec.status} | \`${task.cwd}\` | ${task.model || "—"} | ${session} | ${quality} | ${remoteQuality} | ${verify} | ${dur} |`)
  }
  lines.push("")
  for (const task of tasks) {
    const rec = state.tasks[task.id]
    if (!rec) continue
    lines.push(`## ${task.id} (${rec.status})`)
    if (task.repoUrl) {
      lines.push(`- Repo: ${task.repoUrl}`)
    }
    if (task.commit) {
      lines.push(`- Commit: \`${task.commit}\``)
    }
    if (rec.repoKey) {
      lines.push(`- Repository: \`${rec.repoKey}\``)
    }
    if (rec.model) {
      lines.push(`- Model: \`${rec.model}\``)
    }
    if (rec.sessionId) {
      lines.push(`- Resume in Codex: \`codex resume ${rec.sessionId}\``)
    }
    if (task.requireDiff) {
      lines.push(`- Engineering: \`${task.verifyCmd}\` (baseline=${rec.baselineExitCode ?? "—"}, regression=${rec.regressionExitCode ?? "—"}, fixed=${rec.verifyExitCode ?? "—"})`)
    }
    if (rec.quality) {
      lines.push(
        `- Session quality: ${localQualityStatus(rec)} ` +
        `(users=${rec.quality.userTurns}, meaningful=${rec.quality.meaningfulUserTurns}, ` +
        `assistants=${rec.quality.assistantTurns}, tools=${rec.quality.toolCalls}, ` +
        (rec.quality.assistantMessages == null ? "" : `textMessages=${rec.quality.assistantMessages}, `) +
        `status=${rec.quality.status})`,
      )
      for (const reason of rec.quality.reasons || []) lines.push(`  - ${reason}`)
      if (rec.quality.recoveredSegments) lines.push(`  - Recovered after interruption: ${rec.quality.recoveredSegments}`)
    }
    if (rec.remoteQuality) {
      const remoteStatus = remoteQualityStatus(rec.remoteQuality)
      const details = []
      if (rec.remoteQuality.status) details.push(`status=${rec.remoteQuality.status}`)
      if (rec.remoteQuality.record?.verdict) details.push(`verdict=${rec.remoteQuality.record.verdict}`)
      if (rec.remoteQuality.record?.userTurns != null) details.push(`remoteUsers=${rec.remoteQuality.record.userTurns}`)
      if (rec.remoteQuality.record?.assistantTurns != null) details.push(`remoteAssistants=${rec.remoteQuality.record.assistantTurns}`)
      if (rec.remoteQuality.record?.recordedAt) details.push(`recordedAt=${rec.remoteQuality.record.recordedAt}`)
      if (Number.isFinite(rec.remoteQuality.matchDeltaMs)) details.push(`delta=${rec.remoteQuality.matchDeltaMs}ms`)
      lines.push(`- Remote quality: ${remoteStatus}${details.length ? ` (${details.join(", ")})` : ""}`)
      for (const reason of rec.remoteQuality.reasons || []) lines.push(`  - ${reason}`)
    }
    if (rec.qualityContinuations?.length) {
      const totalMs = rec.qualityContinuations.reduce((sum, item) => sum + (Number(item.durationMs) || 0), 0)
      lines.push(`- Quality continuations (attempt ${rec.attempts || 1}): ${rec.qualityContinuations.length} (${(totalMs / 1000).toFixed(1)}s)`)
    }
    if (rec.commitStatus) {
      const detail = rec.commitStatus === "committed"
        ? ` (\`${rec.commitAfter || "unknown"}\`)`
        : rec.commitStatus === "deferred"
          ? ` (${rec.commitDeferredReason || "quality result unresolved"})`
          : rec.commitStatus === "failed"
            ? ` (${rec.error || "unknown auto-commit failure"})`
            : ""
      lines.push(`- Auto commit: ${rec.commitStatus}${detail}`)
    }
    if (rec.status === "done" && rec.attempts === 1 && rec.remoteQuality?.ok &&
        (rec.remoteQuality.applicable || rec.quality?.ok) &&
        Date.parse(rec.quality?.finishedAt) <= Date.parse(rec.finishedAt) &&
        Number.isFinite(rec.durationMs) && rec.durationMs >= 0) {
      lines.push("- 5m target: " + (rec.durationMs <= 300_000 ? "met" : "exceeded"))
    }
    if (rec.error) {
      lines.push(`- Error: ${rec.error}`)
    }
    if (rec.gitDiffStat) {
      lines.push("", "```text", rec.gitDiffStat, "```")
    }
    lines.push("")
  }
  return lines.join("\n")
}

export function createSampleManifest() {
  return {
    defaults: {
      model: DEFAULT_OPTIONS.qualityRepairModel,
      effort: DEFAULT_EFFORT,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    },
    tasks: [
      {
        id: "repo-a-unit-tests",
        cwd: "D:\\workspace\\my-repo-a",
        prompt: "检查当前仓库核心模块的边界条件，补齐缺失的单元测试并运行测试确认通过。",
        followUpPrompt: "请复核刚才新增的测试与代码改动，总结最值得关注的回归风险；如发现问题直接修复并重跑测试。",
        verifyCmd: "npm test",
      },
      {
        id: "repo-b-refactor",
        cwd: "D:\\workspace\\my-repo-b",
        prompt: "排查并修复构建或类型检查中的告警，保持行为不变并运行全量验证。",
        verifyCmd: "npm test",
      },
    ],
  }
}

export function createGracefulStop({ stopFile = null, onLog = () => {} } = {}) {
  let requested = false
  let reason = null
  let requestedAt = null
  const readStopFile = () => {
    try {
      const raw = readFileSync(stopFile, "utf8").trim()
      if (!raw) return {}
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
      return {
        reason: typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason.trim() : null,
        requestedAt: typeof parsed.requestedAt === "string" && parsed.requestedAt.trim() ? parsed.requestedAt.trim() : null,
      }
    } catch {
      return {}
    }
  }
  const request = (why = "stop requested", at = null) => {
    if (requested) return false
    requested = true
    reason = String(why || "stop requested")
    requestedAt = typeof at === "string" && at.trim() ? at.trim() : new Date().toISOString()
    onLog(`[task-runner] graceful stop requested (${reason}); active tasks will finish their full workflow`)
    return true
  }
  const check = () => {
    if (!requested && stopFile && existsSync(stopFile)) {
      const meta = readStopFile()
      request(meta.reason || `stop file detected: ${stopFile}`, meta.requestedAt)
    }
    return requested
  }
  return {
    request,
    check,
    get reason() { return reason },
    get requestedAt() { return requestedAt },
  }
}

export async function runTasks(options = {}) {
  const { stateFile, lockTimeoutMs = DEFAULT_LOCK_WAIT_MS, lockPollMs = DEFAULT_LOCK_POLL_MS } = options
  if (!stateFile || !options.apply) return runTasksUnlocked(options)
  const stateKey = normalizeCwdKey(stateFile)
  const stateLock = await acquireFileLock(lockPathFor(`state:${stateKey}`, options.lockDir ?? null), {
    timeoutMs: lockTimeoutMs,
    pollMs: lockPollMs,
    taskId: "state",
    repoKey: `state:${stateKey}`,
  })
  try {
    return await runTasksUnlocked(options)
  } finally {
    stateLock.release()
  }
}

async function runTasksUnlocked({
  manifestPath,
  tasks,
  stateFile,
  reportFile,
  repoLedgerFile = null,
  apply = false,
  commitChanges = false,
  concurrency = 1,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
  retryFailed = false,
  onlyIds = null,
  stopFile = null,
  stopController = null,
  codexBin = "codex",
  execRunner = runProcessAsync,
  shellRunner = runShellCommandAsync,
  diffReader = captureGitDiffStat,
  gitBin = "git",
  gitRunner = runProcessAsync,
  lockDir = null,
  lockTimeoutMs = DEFAULT_LOCK_WAIT_MS,
  lockPollMs = DEFAULT_LOCK_POLL_MS,
  sessionInspector = null,
  remoteQualityInspector = null,
  maxQualityContinuations = DEFAULT_QUALITY_MAX_CONTINUATIONS,
  minQualityAssistants = DEFAULT_GITHUB_MIN_ASSISTANTS,
  maxQualityAssistants = DEFAULT_GITHUB_MAX_ASSISTANTS,
  qualityTimeBudgetMs = null,
  onLog = () => {},
} = {}) {
  const startedAt = new Date().toISOString()
  const gracefulStop = stopController || createGracefulStop({ stopFile, onLog })
  const state = stateFile ? loadState(stateFile) : { version: 1, tasks: {} }
  const persist = () => {
    if (stateFile) saveStateAtomic(stateFile, state)
  }
  const shouldCommitTask = (task) => Boolean(task.commitChanges ?? commitChanges)
  const anyCommitChanges = Boolean(commitChanges) || tasks.some((task) => task.commitChanges === true)
  const effectiveLedgerFile = repoLedgerFile
    ? resolve(repoLedgerFile)
    : (anyCommitChanges
        ? resolve(defaultRepoLedgerFile(stateFile ? dirname(resolve(stateFile)) : process.cwd()))
        : null)
  const ledgerStateKey = stateFile ? normalizeCwdKey(resolve(stateFile)) : null
  const existingClaimBlocks = (existing, task) => {
    if (!existing) return false
    const sameTask = existing.taskId === task.id && (existing.stateKey || null) === (ledgerStateKey || null)
    return !sameTask || existing.status === "done"
  }
  const duplicateRepositoryReason = (repoKey, existing) => (
    `duplicate repository ${repoKey}: already assigned to task ${existing?.taskId || "unknown"} (${existing?.status || "recorded"})`
  )
  const inheritedQualityGates = (prev) => ({
    session: Boolean(prev?.requiresSessionQuality || prev?.quality || prev?.remoteQuality || prev?.commitStatus === "deferred"),
    remote: Boolean(prev?.requiresRemoteQuality || prev?.commitStatus === "deferred" || prev?.remoteQuality?.applicable === true),
  })

  const selected = tasks.filter((t) => !onlyIds || onlyIds.has(t.id))
  const planned = []
  const skipped = []
  const seenRepoKeys = new Set()

  for (const task of selected) {
    const prev = state.tasks[task.id]
    const dirExists = existsSync(task.cwd) && statSync(task.cwd).isDirectory()
    if (!dirExists) {
      skipped.push({ id: task.id, reason: `cwd does not exist: ${task.cwd}` })
      continue
    }
    if (hasCargoManifest(task.cwd)) {
      skipped.push({ id: task.id, reason: "Rust project (Cargo.toml)" })
      continue
    }
    const repoKey = resolveRepoIdentity({ cwd: task.cwd, repoUrl: task.repoUrl, gitBin })
    if (seenRepoKeys.has(repoKey)) {
      skipped.push({ id: task.id, reason: `duplicate repository ${repoKey}: already selected in this manifest` })
      continue
    }
    seenRepoKeys.add(repoKey)
    const deferredCommit = prev?.status === "done" && prev.commitStatus === "deferred" && shouldCommitTask(task)
    if (prev?.status === "done" && !deferredCommit) {
      skipped.push({ id: task.id, reason: "already done" })
      continue
    }
    if (prev?.status === "failed" && !retryFailed) {
      skipped.push({ id: task.id, reason: "previously failed (pass --retry-failed to re-run)" })
      continue
    }
    if (shouldCommitTask(task)) {
      const inherited = inheritedQualityGates(prev)
      if (inherited.session && !sessionInspector) {
        skipped.push({ id: task.id, reason: "auto-commit retry requires session quality verification (--verify-session)" })
        continue
      }
      if (inherited.remote && !remoteQualityInspector) {
        skipped.push({ id: task.id, reason: "auto-commit retry requires remote quality verification (--verify-session)" })
        continue
      }
      if (inherited.remote && prev?.model && prev.model !== task.model) {
        skipped.push({ id: task.id, reason: "auto-commit retry requires the original model for remote quality verification" })
        continue
      }
    }
    planned.push({ task, repoKey })
  }

  if (!apply) {
    return {
      mode: "dry-run",
      startedAt,
      finishedAt: new Date().toISOString(),
      total: selected.length,
      wouldRun: planned.map(({ task: t, repoKey }) => ({
        id: t.id,
        cwd: t.cwd,
        repoKey,
        repoUrl: t.repoUrl || null,
        model: t.model,
        effort: t.effort,
        hasFollowUp: Boolean(t.followUpPrompt),
        hasVerify: Boolean(t.verifyCmd),
        commitChanges: shouldCommitTask(t),
      })),
      skipped,
      done: 0,
      failed: 0,
    }
  }

  const maxWorkers = Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(concurrency) || 1))
  const settled = []
  let failed = 0

  const claimRepository = async (task, repoKey, baseCommit) => {
    if (!effectiveLedgerFile) return { allowed: true, token: null }
    const token = `${process.pid}-${randomUUID()}`
    return updateRepoLedger(effectiveLedgerFile, (ledger) => {
      const existing = ledger.repos[repoKey]
      if (existingClaimBlocks(existing, task)) {
        return { allowed: false, existing }
      }
      ledger.repos[repoKey] = {
        repoKey,
        repoUrl: task.repoUrl || existing?.repoUrl || null,
        cwd: task.cwd,
        taskId: task.id,
        stateFile: stateFile ? resolve(stateFile) : null,
        stateKey: ledgerStateKey,
        status: "running",
        baseCommit: baseCommit || null,
        commit: baseCommit || null,
        sessionId: null,
        claimToken: token,
        error: null,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }
      return { allowed: true, token, repoKey }
    }, { lockPollMs, lockTimeoutMs, lockDir, taskId: task.id })
  }

  const updateRepositoryClaim = async (claim, patch) => {
    if (!effectiveLedgerFile || !claim?.allowed || !claim.token) return
    await updateRepoLedger(effectiveLedgerFile, (ledger) => {
      const entry = ledger.repos[claim.repoKey]
      if (!entry || entry.claimToken !== claim.token) return
      Object.assign(entry, patch, { updatedAt: new Date().toISOString() })
    }, { lockPollMs, lockTimeoutMs, lockDir })
  }

  const runCodexWithBackoff = async (args, { cwd, timeoutMs, taskId, stage, deadlineMs = null }) => {
    const deadlineResult = () => ({
      status: null,
      stdout: "",
      stderr: "task time budget exhausted",
      timedOut: true,
    })
    let attempt = 0
    for (;;) {
      if (deadlineMs !== null && Date.now() >= deadlineMs) return deadlineResult()
      attempt++
      const attemptTimeoutMs = deadlineMs === null
        ? timeoutMs
        : Math.min(timeoutMs, Math.max(1, deadlineMs - Date.now()))
      onLog(`[task-runner] ${taskId} (${stage}, attempt ${attempt}) -> ${cwd}`)
      const result = await execRunner(codexBin, args, { cwd, timeoutMs: attemptTimeoutMs })
      if (result.status === 0) {
        return result
      }
      const kind = classifyFailure(result)
      if (kind === "auth_error") {
        onLog(`[task-runner] ${taskId} hit auth error (401/403); failing this task only`)
        return result
      }
      if (kind === "safety_policy") {
        onLog(`[task-runner] ${taskId} hit safety policy block; keeping other tasks running`)
        return result
      }
      if (kind === "rate_limit" && attempt <= maxRetries) {
        const waitMs = Math.min(MAX_COOLDOWN_MS, cooldownMs * (2 ** Math.min(4, attempt - 1)))
        if (deadlineMs !== null && Date.now() + waitMs >= deadlineMs) {
          onLog(`[task-runner] ${taskId} hit 429/rate-limit; backoff ${Math.ceil(waitMs / 1000)}s exceeds task time budget`)
          return {
            ...result,
            stderr: `${String(result.stderr || "").trim()}\nrate-limit backoff exceeds task time budget`.trim(),
            timedOut: true,
          }
        }
        onLog(`[task-runner] ${taskId} hit 429/rate-limit; backing off ${Math.ceil(waitMs / 1000)}s`)
        await sleep(waitMs)
        continue
      }
      return result
    }
  }

  const failTask = async ({ task, record, claim, autoCommit, startMs }, error) => {
    record.status = "failed"
    record.error = String(error?.message || error)
    record.finishedAt = new Date().toISOString()
    record.durationMs = Date.now() - startMs
    record.gitDiffStat ??= diffReader(task.cwd)
    if (autoCommit && claim?.allowed && record.workspaceClaimed) {
      try { record.workspaceSnapshot = snapshotWorktree(task.cwd, gitBin) } catch {}
    }
    failed++
    state.tasks[task.id] = record
    persist()
    onLog(`[task-runner] ${task.id} FAILED: ${record.error}`)
    if (claim?.allowed) {
      try {
        await updateRepositoryClaim(claim, {
          status: "failed",
          error: record.error,
          sessionId: record.sessionId || null,
          commit: record.commitAfter || record.baseCommit || null,
        })
      } catch (ledgerError) {
        onLog(`[task-runner] ${task.id} repository ledger update failed: ${ledgerError?.message || ledgerError}`)
      }
    }
  }

  const executeOne = async (task, repoKey) => {
    const startMs = Date.now()
    const qualityContinuations = []
    const prev = state.tasks[task.id] || {}
    const resumeFirst = task.requireDiff && prev.sessionId && !prev.stage && prev.baselineExitCode === 0
    const resume = prev.sessionId && (resumeFirst || prev.stage === "turn1_done" || prev.stage === "followup_done")
    const autoCommit = shouldCommitTask(task)
    const inheritedGates = autoCommit ? inheritedQualityGates(prev) : { session: false, remote: false }
    const requiresSessionQuality = autoCommit && (Boolean(sessionInspector) || inheritedGates.session)
    const requiresRemoteQuality = autoCommit && (
      inheritedGates.remote || Boolean(remoteQualityInspector && isPirtenModelRef(task.model))
    )
    const record = {
      ...(resume ? {
        sessionId: prev.sessionId, stage: prev.stage, baselineExitCode: prev.baselineExitCode,
        regressionExitCode: prev.regressionExitCode, regressionDigest: prev.regressionDigest,
      } : {}),
      id: task.id,
      cwd: task.cwd,
      repoKey,
      model: task.model,
      status: "running",
      startedAt: new Date(startMs).toISOString(),
      attempts: (prev.attempts || 0) + 1,
      error: null,
      quality: null,
      remoteQuality: null,
      qualityContinuations,
      baseCommit: prev.baseCommit ?? task.commit ?? null,
      commitBefore: null,
      commitAfter: null,
      commitStatus: null,
      workspaceClaimed: false,
      ...(autoCommit ? { requiresSessionQuality, requiresRemoteQuality } : {}),
    }
    let lock = null
    let claim = null
    let keepLock = false

    try {
      if (requiresSessionQuality && !sessionInspector) {
        throw new Error("auto-commit requires session quality verification (--verify-session)")
      }
      if (requiresRemoteQuality && !(sessionInspector && remoteQualityInspector)) {
        throw new Error("auto-commit requires remote quality verification (--verify-session)")
      }
      if (requiresRemoteQuality && prev.model && prev.model !== task.model) {
        throw new Error("auto-commit retry must keep the original model for remote quality verification")
      }
      lock = await acquireRepoLock(repoKey, {
        lockDir,
        timeoutMs: Math.max(lockTimeoutMs, task.timeoutMs + 60_000),
        pollMs: lockPollMs,
        taskId: task.id,
      })
      if (effectiveLedgerFile) {
        const existing = loadRepoLedger(effectiveLedgerFile).repos[repoKey]
        if (existingClaimBlocks(existing, task)) {
          skipped.push({ id: task.id, reason: duplicateRepositoryReason(repoKey, existing) })
          return
        }
      }
      if (autoCommit) {
        if (!task.verifyCmd) throw new Error("auto-commit requires verifyCmd")
        const gitState = inspectGitWorktree(task.cwd, gitBin)
        if (!gitState.ok) throw new Error("auto-commit requires a git repository")
        if (task.commit && gitState.head !== task.commit) {
          throw new Error("auto-commit HEAD differs from manifest commit: " + task.commit)
        }
        const ownDirtyRetry = prev.status === "failed" && retryFailed && prev.workspaceClaimed === true
        if (!resume && !gitState.clean && !ownDirtyRetry) throw new Error("auto-commit requires a clean git working tree")
        if (ownDirtyRetry && (gitState.head || null) !== (prev.baseCommit || null)) {
          throw new Error(`auto-commit expected base commit ${prev.baseCommit || "(unborn)"}, got ${gitState.head || "(unborn)"}`)
        }
        if (ownDirtyRetry) {
          const currentSnapshot = snapshotWorktree(task.cwd, gitBin)
          if (!prev.workspaceSnapshot || !currentSnapshot ||
              currentSnapshot.head !== prev.workspaceSnapshot.head ||
              currentSnapshot.digest !== prev.workspaceSnapshot.digest) {
            throw new Error("auto-commit workspace changed since the failed attempt")
          }
        }
        if (resume && prev.baseCommit !== undefined && (gitState.head || null) !== (prev.baseCommit || null)) {
          throw new Error(`auto-commit expected base commit ${prev.baseCommit || "(unborn)"}, got ${gitState.head || "(unborn)"}`)
        }
        record.baseCommit = gitState.head || null
      }
      const claimed = await claimRepository(task, repoKey, record.baseCommit)
      if (!claimed.allowed) {
        skipped.push({ id: task.id, reason: duplicateRepositoryReason(repoKey, claimed.existing) })
        return
      }
      claim = claimed
      record.workspaceClaimed = true
      state.tasks[task.id] = record
      persist()
      let sessionId = record.sessionId
      const stageTimeoutError = (message) => Object.assign(new Error(message), { timedOut: true })
      const checkTurn = async (result, stage, timeoutMs) => {
        if (!result.timedOut && result.status === 0) return
        // A stopped process may already have written a partial rollout. Inspect it without resuming the task.
        if (sessionInspector && sessionId) {
          try {
            record.quality = await sessionInspector(sessionId, task)
          } catch (error) {
            record.quality = null
            onLog(`[task-runner] ${task.id} could not inspect interrupted session: ${error?.message || error}`)
          }
        }
        if (result.timedOut) throw stageTimeoutError(`${stage} timed out after ${Math.round(timeoutMs / 1000)}s`)
        const detail = (result.stderr || result.stdout || "unknown error").trim().slice(-300)
        throw new Error(`${stage} failed (exit=${result.status}): ${detail}`)
      }
      const budgetMs = Number.isFinite(Number(qualityTimeBudgetMs)) && Number(qualityTimeBudgetMs) > 0
        ? Number(qualityTimeBudgetMs)
        : null
      const qualityDeadlineMs = task.requireDiff ? startMs + (budgetMs ?? DEFAULT_QUALITY_TIME_BUDGET_MS)
        : sessionInspector && budgetMs !== null ? startMs + budgetMs : null
      const useRemoteQuality = Boolean(remoteQualityInspector && isPirtenModelRef(task.model))
      const totalBudgetMs = budgetMs ?? DEFAULT_QUALITY_TIME_BUDGET_MS
      const reserveCandidate = qualityDeadlineMs === null
        ? 0
        : Math.min(DEFAULT_QUALITY_WRAPUP_RESERVE_MS, Math.floor(totalBudgetMs / 4))
      const wrapupReserveMs = useRemoteQuality && reserveCandidate >= MIN_QUALITY_WRAPUP_RESERVE_MS ? reserveCandidate : 0
      const workDeadlineMs = qualityDeadlineMs === null ? null : qualityDeadlineMs - wrapupReserveMs
      const minContinuationMs = qualityDeadlineMs === null
        ? 0
        : Math.min(MIN_QUALITY_CONTINUATION_MS, Math.floor(totalBudgetMs / 4))
      const stageTimeout = (phase = "work") => {
        if (qualityDeadlineMs === null) return task.timeoutMs
        const deadline = phase === "work" ? workDeadlineMs : qualityDeadlineMs
        const remainingMs = deadline - Date.now()
        if (remainingMs <= 0) {
          const error = new Error("task timed out: quality time budget exhausted")
          if (phase === "work" && wrapupReserveMs > 0) error.code = "work_budget_exhausted"
          throw error
        }
        return Math.min(task.timeoutMs, remainingMs)
      }
      const verify = async (stage, tests = [], phase = "work") => {
        onLog(`[task-runner] ${task.id} ${stage}: ${task.verifyCmd}`)
        const timeoutMs = stageTimeout(phase)
        const result = await shellRunner(task.verifyCmd, { cwd: task.cwd, timeoutMs })
        record[`${stage}ExitCode`] = result.status
        if (result.timedOut) throw stageTimeoutError(`verifyCmd ${stage} timed out after ${timeoutMs}ms`)
        const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim()
        const detail = output.length <= 4000 ? output : output.slice(0, 2800) + "\n…\n" + output.slice(-1200)
        if (task.requireDiff) {
          checkEngineeringRevision(task)
          if (/^FAIL\s+\S+\s+\[(?:build|setup) failed\]$/m.test(output)) {
            throw new Error("verifyCmd " + stage + " failed before tests: " + detail)
          }
          checkGoTests(task.cwd, stage, output, tests)
        }
        if (stage === "regression" && result.status === 0) throw new Error("regression already passes before the fix")
        if (stage === "regression" && result.status === 1 && detail) return detail
        if (result.status !== 0) throw new Error(`verifyCmd ${stage} failed (exit=${result.status}): ${detail}`)
      }

      const continuationLimit = Math.max(0, Math.floor(Number(maxQualityContinuations)) || 0)
      const localContinuationLimit = useRemoteQuality ? 0 : continuationLimit
      let continuationCount = 0
      let quality = null
      const continueSession = async (remainingAssistants, trigger) => {
        if (qualityDeadlineMs !== null) {
          const remainingMs = qualityDeadlineMs - Date.now()
          if (remainingMs < minContinuationMs) return { started: false, remainingMs, minMs: minContinuationMs }
        }
        const contTimeoutMs = stageTimeout("wrapup")
        const prompt = buildQualityContinuationPrompt(continuationCount, remainingAssistants)
        const continuationArgs = buildCodexResumeArgs({
          sessionId,
          prompt,
          model: task.model,
          effort: task.effort,
        })
        const contStartedAt = Date.now()
        onLog(`[task-runner] ${task.id} quality continuation ${continuationCount + 1} (${trigger})`)
        const contResult = await runCodexWithBackoff(continuationArgs, {
          cwd: task.cwd,
          timeoutMs: contTimeoutMs,
          taskId: task.id,
          stage: `quality-continuation-${continuationCount + 1}`,
          deadlineMs: qualityDeadlineMs,
        })
        continuationCount++
        const entry = {
          index: continuationCount,
          prompt,
          trigger,
          durationMs: Date.now() - contStartedAt,
          status: contResult.status,
          timedOut: Boolean(contResult.timedOut),
          attempt: record.attempts,
        }
        qualityContinuations.push(entry)
        record.qualityContinuations = qualityContinuations
        persist()
        if (contResult.timedOut && qualityDeadlineMs !== null && contTimeoutMs < Number(task.timeoutMs)) {
          return { started: true, budgetCut: true, timeoutMs: contTimeoutMs }
        }
        await checkTurn(contResult, `quality continuation ${continuationCount}`, contTimeoutMs)
        return { started: true, budgetCut: false }
      }
      const inspectQuality = async ({ force = false } = {}) => {
        if (!sessionInspector || (quality?.ok && !force)) return
        for (;;) {
          onLog(`[task-runner] ${task.id} checking session quality: ${sessionId || "unknown"}`)
          quality = await sessionInspector(sessionId, task)
          record.quality = quality
          persist()
          if (quality?.ok) break
          const qualityReasons = Array.isArray(quality?.reasons) ? quality.reasons : []
          const shortReason = qualityReasons.find((reason) => /assistant turns=\d+ < \d+/.test(reason))
          const toolReason = qualityReasons.some((reason) => /tool calls=\d+ < \d+/.test(reason))
          const hasUserFailure = qualityReasons.some((reason) => /user turn|follow-up (?:missing|not meaningful)/i.test(reason))
          const hardFailure = qualityReasons.some((reason) =>
            /not found|multiple rollouts|non-user|forked|continued rollout|invalid JSON|session status|incomplete segments|reported insufficient evidence/i.test(reason),
          )
          const countOnly = qualityReasons.every((reason) => /assistant turns=\d+ < \d+|tool calls=\d+ < \d+/.test(reason))
          if ((!shortReason && !toolReason) || hardFailure || hasUserFailure || !sessionId || !countOnly) break
          if (continuationCount >= localContinuationLimit) break
          const targetMatch = shortReason?.match(/assistant turns=\d+ < (\d+)/)
          const target = Math.min(maxQualityAssistants, Math.max(
            Number(targetMatch?.[1]) || minQualityAssistants,
            QUALITY_CONTINUATION_TARGET_ASSISTANTS,
          ))
          const remainingAssistants = Math.max(1, target - (Number(quality?.assistantTurns) || 0))
          const outcome = await continueSession(remainingAssistants, shortReason ? "local_short_trajectory" : "local_tool_shortfall")
          if (!outcome.started) break
          if (outcome.budgetCut) {
            throw new Error(`quality continuation ${continuationCount} timed out after ${Math.round(outcome.timeoutMs / 1000)}s`)
          }
        }
      }
      const runVerification = async (phase = "work") => {
        if (task.requireDiff) {
          const { entries, tests, sources } = engineeringChanges(task.cwd)
          record.gitDiffStat = entries.join("\n")
          if (!sources.length || tests.length + sources.length < task.requireDiffFiles) {
            throw new Error("engineering requires a source fix alongside the regression test")
          }
          if (record.baselineExitCode !== 0 || record.regressionExitCode !== 1 || !tests.length ||
              changeDigest(task.cwd, tests) !== record.regressionDigest) {
            throw new Error("engineering requires the same failing regression test after the fix")
          }
          const beforeVerify = changeDigest(task.cwd, [...tests, ...sources])
          await verify("verify", tests, phase)
          const after = engineeringChanges(task.cwd)
          if (changeDigest(task.cwd, [...after.tests, ...after.sources]) !== beforeVerify) {
            throw new Error("engineering verification changed the tested code or regression tests")
          }
        } else if (task.verifyCmd) {
          await verify("verify", [], phase)
        }
      }
      const isWorkBudgetCut = (error) => wrapupReserveMs > 0 && (
        error?.code === "work_budget_exhausted"
        || (error?.timedOut && Date.now() >= workDeadlineMs - 1_500)
      )
      try {
        if (task.requireDiff) checkEngineeringRevision(task)
        if (task.requireDiff && !resume) {
          if (!isRepoClean(task.cwd)) throw new Error("engineering task requires a clean git working tree")
          await verify("baseline")
          if (!isRepoClean(task.cwd)) throw new Error("baseline changed the git working tree")
          persist()
        }
        if (!resume || resumeFirst) {
          const { prompt, model, effort, sandbox } = task
          const execArgs = resumeFirst
            ? buildCodexResumeArgs({ prompt, model, effort, sessionId })
            : buildCodexExecArgs({ prompt, model, effort, sandbox })
          const turn1TimeoutMs = stageTimeout("work")
          const res1 = await runCodexWithBackoff(execArgs, {
            cwd: task.cwd,
            timeoutMs: turn1TimeoutMs,
            taskId: task.id,
            stage: "turn1",
            deadlineMs: workDeadlineMs,
          })
          sessionId ??= parseSessionId(`${res1.stdout}\n${res1.stderr}`)
          record.sessionId = sessionId
          await checkTurn(res1, "turn1", turn1TimeoutMs)
          record.stage = "turn1_done"
          persist()
        }

        // Stage 2 (optional, user-authored followUpPrompt): resume same session for review/verification
        if (task.followUpPrompt && record.stage !== "followup_done") {
          if (!sessionId) {
            throw new Error("turn1 succeeded but no Codex session id was parsed for followUpPrompt")
          }
          let prompt = task.followUpPrompt
          if (task.requireDiff && record.regressionDigest && record.regressionExitCode === 1) {
            const { tests } = engineeringChanges(task.cwd)
            if (changeDigest(task.cwd, tests) !== record.regressionDigest) {
              throw new Error("engineering requires the same failing regression test on resume")
            }
            prompt += RESUME_FIX
          } else if (task.requireDiff) {
            const { files, tests } = engineeringChanges(task.cwd)
            if (record.baselineExitCode !== 0 || !tests.length || tests.length !== files.length) {
              throw new Error("engineering requires a clean baseline and test-only regression before the fix")
            }
            const digest = changeDigest(task.cwd, tests)
            const failure = await verify("regression", tests)
            if (changeDigest(task.cwd, engineeringChanges(task.cwd).files) !== digest) {
              throw new Error("regression command changed the working tree")
            }
            record.regressionDigest = digest
            persist()
            prompt += REGRESSION_OUTPUT + failure
          }
          const resumeArgs = buildCodexResumeArgs({
            sessionId,
            prompt,
            model: task.model,
            effort: task.effort,
          })
          const followTimeout = stageTimeout("work")
          const res2 = await runCodexWithBackoff(resumeArgs, {
            cwd: task.cwd,
            timeoutMs: followTimeout,
            taskId: task.id,
            stage: "followUp",
            deadlineMs: workDeadlineMs,
          })
          await checkTurn(res2, "followUp", followTimeout)
          record.stage = "followup_done"
          persist()
        }
        await runVerification("work")
      } catch (error) {
        if (!isWorkBudgetCut(error)) throw error
        record.workBudgetCut = String(error?.message || error)
        onLog(`[task-runner] ${task.id} work budget reached; continuing to quality wrap-up: ${record.workBudgetCut}`)
      }
      await inspectQuality()
      if (continuationCount > 0) await runVerification("wrapup")
      const captureCommitSnapshot = () => {
        if (!autoCommit) return
        const snapshot = snapshotCommitCandidate(task.cwd, gitBin)
        if (snapshot.unexpected.length) {
          throw new Error(`auto-commit refused unexpected files: ${snapshot.unexpected.join(", ")}`)
        }
        record.commitSnapshot = snapshot
        persist()
      }
      captureCommitSnapshot()

      if (sessionInspector && remoteQualityInspector) {
        const deferRemoteQuality = (remoteQuality, reason) => ({
          ...(remoteQuality || {}),
          ok: false,
          applicable: remoteQuality?.applicable !== false,
          status: "deferred",
          verdict: remoteQuality?.verdict ?? null,
          reasons: [reason],
          deferred: true,
        })
        const planRemoteContinuation = (remoteQuality) => {
          if (!remoteQuality?.applicable || remoteQuality.ok) return null
          const localTurns = Number(quality?.assistantTurns)
          const remoteTurns = Number(remoteQuality.record?.assistantTurns)
          const turns = Number.isFinite(localTurns) ? localTurns : (Number.isFinite(remoteTurns) ? remoteTurns : null)
          const shortTrajectory = remoteQuality.record?.reasonCode === "short_trajectory"
          if (shortTrajectory) {
            const hintTarget = String(remoteQuality.record?.reasonHint || "").match(/至少需要\s*(\d+)\s*轮/)
            const hint = Number(hintTarget?.[1]) || minQualityAssistants
            const target = Math.min(maxQualityAssistants, Math.max(hint, QUALITY_CONTINUATION_TARGET_ASSISTANTS))
            const current = turns ?? minQualityAssistants
            return { trigger: "remote_short_trajectory", remainingAssistants: Math.max(1, target - current) }
          }
          const status = String(remoteQuality.status || "")
          const timedOut = status === "error" &&
            (remoteQuality.reasons || []).some((reason) => /timed out|timeout/i.test(String(reason)))
          if (status !== "ambiguous" && status !== "pending" && !timedOut) return null
          if (!Number.isFinite(localTurns) || localTurns >= minQualityAssistants) return null
          const target = Math.min(maxQualityAssistants, QUALITY_CONTINUATION_TARGET_ASSISTANTS)
          return { trigger: `remote_${status}_local_shortfall`, remainingAssistants: Math.max(1, target - localTurns) }
        }
        for (;;) {
          if (qualityDeadlineMs !== null && Date.now() >= qualityDeadlineMs) {
            const reason = "quality time budget exhausted before remote quality check"
            record.remoteQuality = deferRemoteQuality(record.remoteQuality, reason)
            persist()
            onLog(`[task-runner] ${task.id} WARN remote quality deferred: ${reason}`)
            break
          }
          onLog(`[task-runner] ${task.id} checking remote Pirten quality: ${sessionId || "unknown"}`)
          const remoteQuality = await remoteQualityInspector({
            sessionId,
            task,
            quality,
            record,
            deadlineMs: qualityDeadlineMs,
          })
          record.remoteQuality = remoteQuality
          persist()
          const plan = planRemoteContinuation(remoteQuality)
          if (plan && sessionId && continuationCount < continuationLimit) {
            const beforeTurns = Number(quality?.assistantTurns)
            onLog(`[task-runner] ${task.id} remote quality ${remoteQuality.record?.reasonCode || remoteQuality.status} (${Number.isFinite(beforeTurns) ? beforeTurns : "unknown"} turns); continuing in session`)
            const outcome = await continueSession(plan.remainingAssistants, plan.trigger)
            if (!outcome.started) {
              const reason = `quality continuation deferred: ${Math.max(0, Math.round(outcome.remainingMs))}ms left, need ${outcome.minMs}ms`
              record.remoteQuality = deferRemoteQuality(remoteQuality, reason)
              persist()
              onLog(`[task-runner] ${task.id} WARN remote quality deferred: ${reason}`)
              break
            }
            if (outcome.budgetCut) {
              const reason = `quality continuation ${continuationCount} timed out after ${Math.round(outcome.timeoutMs / 1000)}s at the task budget`
              record.remoteQuality = deferRemoteQuality(remoteQuality, reason)
              persist()
              onLog(`[task-runner] ${task.id} WARN remote quality deferred: ${reason}`)
              break
            }
            await inspectQuality({ force: true })
            await runVerification("wrapup")
            captureCommitSnapshot()
            const afterTurns = Number(quality?.assistantTurns)
            if (Number.isFinite(beforeTurns) && Number.isFinite(afterTurns) && afterTurns <= beforeTurns) {
              onLog(`[task-runner] ${task.id} quality continuation added no assistant turns (${afterTurns}); stopping`)
              break
            }
            continue
          }
          break
        }
        const failure = remoteQualityFailure(record.remoteQuality, requiresRemoteQuality)
        if (failure) throw new Error(failure)
      }

      if (sessionInspector && !record.remoteQuality?.applicable && !quality?.ok) {
        throw new Error(`session quality check failed: ${(quality?.reasons || ["unknown quality failure"]).join("; ")}`)
      }

      record.gitDiffStat ??= diffReader(task.cwd)
      const finishedMs = Date.now()
      const remoteSettled = Boolean(record.remoteQuality?.ok) || isRemoteQualityWarning(record.remoteQuality)
      if (qualityDeadlineMs !== null && finishedMs > qualityDeadlineMs && !remoteSettled) {
        throw new Error("task timed out: quality time budget exhausted")
      }
      record.workFinishedAt = new Date(finishedMs).toISOString()
      settled.push({ task, record, repoKey, lock, claim, autoCommit, startMs })
      keepLock = true
    } catch (error) {
      await failTask({ task, record, claim, autoCommit, startMs }, error)
    } finally {
      if (!keepLock && lock) lock.release()
    }
  }

  const pending = planned.map(({ task, repoKey }) => ({ task, repoKey }))
  const startedTaskIds = []
  const workers = Array.from({ length: Math.min(maxWorkers, planned.length) }, async () => {
    while (pending.length && !gracefulStop.check()) {
      const { task, repoKey } = pending.shift()
      startedTaskIds.push(task.id)
      await executeOne(task, repoKey)
    }
  })
  await Promise.all(workers)

  // 汇总同一批次的候选记录，避免多个任务重复使用同一条远程结算。
  const remoteBatchQueries = []
  const remoteBatchRecords = []
  for (const { task, record } of settled) {
    const remote = record.remoteQuality
    if (!remote?.applicable) continue
    const finishedAt = record.quality?.finishedAt
    if (!Number.isFinite(parseFinishedAtMs(finishedAt))) continue
    remoteBatchQueries.push({
      id: task.id,
      sessionId: record.sessionId || "",
      finishedAt,
      assistantTurns: record.quality?.assistantTurns,
      userTurns: record.quality?.userTurns,
    })
    if (remote.record) remoteBatchRecords.push(remote.record)
    for (const candidate of remote.candidates || []) remoteBatchRecords.push(candidate)
  }
  const remoteBatch = remoteBatchQueries.length > 1
    ? matchRemoteQualityBatch(remoteBatchRecords, remoteBatchQueries, { toleranceMs: DEFAULT_REMOTE_MATCH_TOLERANCE_MS })
    : null
  const resolveRemoteQuality = (task, record) => {
    const remote = record.remoteQuality
    if (!remote?.applicable) return remote
    if (remote.status === "deferred" || remote.status === "retracted") return remote
    if (remote.verdict === "fail" || remote.status === "fail") return remote
    const resolved = remoteBatch?.[task.id]
    if (!resolved) return remote
    if (resolved.status === "matched" && resolved.record) {
      return { ...remote, ...evaluateRemoteQualityRecord(resolved.record), matchDeltaMs: resolved.deltaMs }
    }
    if (resolved.status === "ambiguous") {
      const reason = "multiple sessions near remote quality record; cannot uniquely match"
      return { ...remote, ok: false, status: "ambiguous", verdict: null, record: null, matchDeltaMs: null, reasons: [reason] }
    }
    return remote
  }
  let done = 0
  try {
    for (const item of settled) {
      const { task, record, claim, autoCommit, startMs } = item
      record.remoteQuality = resolveRemoteQuality(task, record)
      // 批次匹配可能把待核结果改判为失败，提交前必须按最终记录重新检查。
      if (record.remoteQuality || record.requiresRemoteQuality) {
        const failure = remoteQualityFailure(record.remoteQuality, record.requiresRemoteQuality)
        if (failure) {
          await failTask(item, failure)
          continue
        }
      }
      const remote = record.remoteQuality
      const warning = isRemoteQualityWarning(remote) ? remote.reasons?.join("; ") || remote.status : null
      if (warning) onLog(`[task-runner] ${task.id} WARN remote quality: ${warning}`)

      let ledgerStatus = "done"
      let ledgerCommit = record.baseCommit || null
      if (autoCommit) {
        const deferReasons = []
        if (record.workBudgetCut) deferReasons.push(`work time budget reached: ${record.workBudgetCut}`)
        if (warning) deferReasons.push(warning)
        if (deferReasons.length) {
          const reason = deferReasons.join("; ")
          record.commitStatus = "deferred"
          record.commitBefore = record.baseCommit || null
          record.commitAfter = null
          record.commitDeferredReason = reason
          ledgerStatus = "unresolved"
          onLog(`[task-runner] ${task.id} WARN auto-commit deferred: ${reason}`)
        } else {
          try {
            const committed = await autoCommitTask({ task, record, gitBin, gitRunner })
            record.commitBefore = committed.commitBefore
            record.commitAfter = committed.commitAfter
            record.commitStatus = committed.committed ? "committed" : "no_changes"
            record.commitFiles = committed.files
            ledgerCommit = committed.commitAfter
          } catch (error) {
            record.commitStatus = "failed"
            record.commitBefore = record.baseCommit || null
            record.commitAfter = error?.commitAfter || null
            await failTask(item, `auto-commit failed: ${error?.message || error}`)
            continue
          }
        }
      }

      const workFinishedMs = Number.isFinite(Date.parse(record.workFinishedAt))
        ? Date.parse(record.workFinishedAt)
        : Date.now()
      record.status = "done"
      record.error = null
      record.finishedAt = new Date(workFinishedMs).toISOString()
      record.durationMs = Math.max(0, workFinishedMs - startMs)
      done++
      onLog(`[task-runner] ${task.id} DONE (${(record.durationMs / 1000).toFixed(1)}s, session=${record.sessionId || "unknown"})`)
      try {
        await updateRepositoryClaim(claim, {
          status: ledgerStatus,
          error: null,
          sessionId: record.sessionId || null,
          commit: ledgerCommit,
        })
      } catch (error) {
        onLog(`[task-runner] ${task.id} repository ledger update failed: ${error?.message || error}`)
      }
      persist()
    }
  } finally {
    for (const item of settled) item.lock?.release?.()
  }

  if (settled.length) persist()
  const finishedAt = new Date().toISOString()
  const stopped = gracefulStop.check()
  const notStartedTaskIds = pending.map(({ task }) => task.id)
  const stopInfo = stopped
    ? {
        reason: gracefulStop.reason,
        requestedAt: gracefulStop.requestedAt,
        startedTaskCount: startedTaskIds.length,
        notStartedTaskCount: notStartedTaskIds.length,
        notStartedTaskIds,
      }
    : null
  if (stopped) {
    onLog(`[task-runner] graceful stop complete: active tasks finished; notStarted=${notStartedTaskIds.length}${notStartedTaskIds.length ? ` (${notStartedTaskIds.join(", ")})` : ""}`)
  }
  if (reportFile) {
    mkdirSync(dirname(reportFile), { recursive: true })
    writeFileSync(reportFile, renderMarkdownReport({
      manifestPath: manifestPath || "",
      state,
      tasks: selected,
      startedAt,
      finishedAt,
      stop: stopInfo,
    }), "utf8")
  }

  return {
    mode: "apply",
    status: stopped ? "stopped_gracefully" : "completed",
    startedAt,
    finishedAt,
    total: selected.length,
    done,
    failed,
    skipped,
    stopped,
    stopReason: gracefulStop.reason,
    stopRequestedAt: gracefulStop.requestedAt,
    startedTaskCount: startedTaskIds.length,
    notStartedTaskCount: notStartedTaskIds.length,
    notStartedTaskIds,
    stateFile: stateFile || null,
    reportFile: reportFile || null,
  }
}

export function createRemoteQualityInspector({
  env = process.env,
  authTokenFile = "",
  authTokenFiles = [],
  browserProfile = "",
  allAccounts = false,
  pluginOptionsFile = "",
  stateDir = "",
  timeoutMs = DEFAULT_REMOTE_QUALITY_TIMEOUT_MS,
  minRequestMs = DEFAULT_REMOTE_MIN_REQUEST_MS,
  now = Date.now,
  resolveAuth = resolvePirtenAuthToken,
  resolveAllAuth = resolveAllPirtenAuthTokens,
  resolveSessionProfile = resolveProfileForSession,
  check = checkRemoteQuality,
  onLog = () => {},
} = {}) {
  let cachedAuth = null
  const cachedAuthByProfile = new Map()
  let cachedAuths = null
  const useMulti = Boolean(allAccounts || (Array.isArray(authTokenFiles) && authTokenFiles.length > 1))
  const authUsable = (auth) => Boolean(auth?.token) && (!auth.exp || auth.exp * 1000 > now() + 5_000)
  return async ({ sessionId, task, quality, deadlineMs }) => {
    if (!isPirtenModelRef(task?.model)) {
      return {
        ok: true,
        applicable: false,
        status: "skipped",
        sessionId: sessionId || null,
        finishedAt: quality?.finishedAt || null,
        verdict: null,
        record: null,
        matchDeltaMs: null,
        attempts: 0,
        durationMs: 0,
        reasons: [],
        note: "non-Pirten model has no Pirten remote quality record",
      }
    }
    const finishedAt = quality?.finishedAt ?? null
    const failure = (status, reason) => ({
      ok: false,
      applicable: true,
      status,
      sessionId: sessionId || null,
      finishedAt,
      verdict: null,
      record: null,
      matchDeltaMs: null,
      attempts: 0,
      durationMs: 0,
      checkedAt: new Date(now()).toISOString(),
      reasons: [reason],
    })
    if (!Number.isFinite(parseFinishedAtMs(finishedAt))) {
      return failure("invalid", finishedAt
        ? `invalid session completion time: ${finishedAt}`
        : "session completion time unavailable for remote quality match")
    }
    let effectiveProfile = browserProfile
    if (!useMulti && !effectiveProfile && !authTokenFile && !(Array.isArray(authTokenFiles) && authTokenFiles.length)
      && !env?.PIRTEN_AUTH_TOKEN && sessionId && typeof resolveSessionProfile === "function") {
      try {
        const hit = resolveSessionProfile(sessionId, { pluginOptionsFile, stateDir, env })
        if (hit?.profile) effectiveProfile = hit.profile
      } catch {}
    }
    let activeAuth = cachedAuth
    if (useMulti) {
      if (!Array.isArray(cachedAuths) || !cachedAuths.length || cachedAuths.some((item) => !authUsable(item))) {
        cachedAuths = null
        try {
          cachedAuths = resolveAllAuth({ authTokenFile, authTokenFiles, browserProfile: effectiveProfile, allAccounts, env, now: now() })
          onLog(`[task-runner] remote Pirten quality auth (${cachedAuths.length} account(s)): ${cachedAuths.map((a) => a.source).join(", ")}`)
        } catch (error) {
          return failure("error", String(error?.message || error))
        }
      }
    } else if (effectiveProfile && effectiveProfile !== browserProfile) {
      activeAuth = cachedAuthByProfile.get(effectiveProfile) || null
      if (!authUsable(activeAuth)) {
        cachedAuthByProfile.delete(effectiveProfile)
        try {
          activeAuth = resolveAuth({ authTokenFile, browserProfile: effectiveProfile, env })
          cachedAuthByProfile.set(effectiveProfile, activeAuth)
          onLog(`[task-runner] remote Pirten quality auth (session-bound): ${activeAuth.source} (expires ${activeAuth.expiresAt || "unknown"})`)
        } catch (error) {
          return failure("error", String(error?.message || error))
        }
      }
    } else if (!authUsable(cachedAuth)) {
      cachedAuth = null
      try {
        cachedAuth = resolveAuth({ authTokenFile, ...(effectiveProfile ? { browserProfile: effectiveProfile } : {}), env })
        activeAuth = cachedAuth
        onLog(`[task-runner] remote Pirten quality auth: ${cachedAuth.source} (expires ${cachedAuth.expiresAt || "unknown"})`)
      } catch (error) {
        return failure("error", String(error?.message || error))
      }
    }
    const result = await check({
      sessionId,
      finishedAt,
      model: task.model,
      timeoutMs,
      minRequestMs,
      deadlineMs,
      ...(useMulti ? { resolvedAuths: cachedAuths, allAccounts, authTokenFiles } : { resolvedAuth: activeAuth }),
      authTokenFile,
      ...(effectiveProfile ? { browserProfile: effectiveProfile } : {}),
      env,
    })
    if (!result?.ok && /authentication|unauthorized|expired|\b401\b|\b403\b|no Pirten auth_token/i.test((result?.reasons || []).join(" "))) {
      if (effectiveProfile && effectiveProfile !== browserProfile) cachedAuthByProfile.delete(effectiveProfile)
      else cachedAuth = null
      cachedAuths = null
    }
    return result
  }
}

export function parseCliArgs(argv) {
  const opts = {
    tasks: null,
    scanRepos: null,
    githubSearch: false,
    githubKeywords: null,
    githubKeywordPreset: "general",
    githubMinStars: DEFAULT_GITHUB_MIN_STARS,
    githubUpdatedDays: DEFAULT_GITHUB_UPDATED_DAYS,
    githubLanguage: "",
    githubMaxSizeKb: DEFAULT_GITHUB_MAX_SIZE_KB,
    githubWorkdir: null,
    allowGithubVerify: false,
    githubPerKeyword: DEFAULT_GITHUB_PER_KEYWORD,
    githubMinAssistants: DEFAULT_GITHUB_MIN_ASSISTANTS,
    githubMaxAssistants: DEFAULT_GITHUB_MAX_ASSISTANTS,
    githubMaxContinuations: DEFAULT_QUALITY_MAX_CONTINUATIONS,
    githubQualityTimeBudgetMs: null,
    preset: "audit",
    exclude: [],
    cleanOnly: false,
    maxDepth: 2,
    limit: null,
    out: null,
    initSample: null,
    state: null,
    report: null,
    repoLedger: null,
    apply: false,
    commitChanges: null,
    concurrency: 1,
    model: null,
    effort: null,
    sandbox: null,
    isolation: "off",
    containerEngine: "auto",
    containerImage: DEFAULT_SANDBOX_IMAGE,
    containerMemory: "4g",
    containerCpus: "2",
    timeoutMs: null,
    cooldownMs: DEFAULT_COOLDOWN_MS,
    maxRetries: DEFAULT_MAX_RETRIES,
    retryFailed: false,
    only: null,
    stopFile: null,
    codex: process.env.CODEX_BIN || "codex",
    codexHome: null,
    verifySession: null,
    minSessionToolCalls: 1,
    remoteQualityTimeoutMs: DEFAULT_REMOTE_QUALITY_TIMEOUT_MS,
    authTokenFile: null,
    authTokenFiles: [],
    browserProfile: "",
    accountKey: "",
    pluginOptionsFile: "",
    allAccounts: false,
    json: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`)
      return argv[++i]
    }
    const nextInteger = (min = 0) => {
      const raw = next()
      const value = Number(raw)
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min) {
        if (min > 1) throw new Error(`${arg} must be an integer of at least ${min}`)
        throw new Error(`${arg} must be ${min === 1 ? "a positive" : "a non-negative"} integer`)
      }
      return value
    }
    if (arg === "-h" || arg === "--help") opts.help = true
    else if (arg === "--tasks") opts.tasks = next()
    else if (arg === "--scan-repos") opts.scanRepos = next()
    else if (arg === "--github-search") opts.githubSearch = true
    else if (arg === "--github-keywords") opts.githubKeywords = next().split(",").map((s) => s.trim()).filter(Boolean)
    else if (arg === "--github-keyword-preset") opts.githubKeywordPreset = next().trim()
    else if (arg === "--github-min-stars") opts.githubMinStars = nextInteger(0)
    else if (arg === "--github-updated-days") opts.githubUpdatedDays = nextInteger(0)
    else if (arg === "--github-language") opts.githubLanguage = next().trim()
    else if (arg === "--github-max-size-kb") opts.githubMaxSizeKb = nextInteger(0)
    else if (arg === "--github-workdir") opts.githubWorkdir = next()
    else if (arg === "--allow-github-verify-cmd") opts.allowGithubVerify = true
    else if (arg === "--github-per-keyword") opts.githubPerKeyword = nextInteger(1)
    else if (arg === "--github-min-assistants") opts.githubMinAssistants = nextInteger(DEFAULT_GITHUB_MIN_ASSISTANTS)
    else if (arg === "--github-max-assistants") opts.githubMaxAssistants = nextInteger()
    else if (arg === "--github-max-continuations") opts.githubMaxContinuations = nextInteger()
    else if (arg === "--github-quality-time-budget-ms") opts.githubQualityTimeBudgetMs = nextInteger(1_000)
    else if (arg === "--preset") opts.preset = next().trim()
    else if (arg === "--exclude") opts.exclude.push(...next().split(",").map((s) => s.trim()).filter(Boolean))
    else if (arg === "--clean-only") opts.cleanOnly = true
    else if (arg === "--max-depth") opts.maxDepth = nextInteger(0)
    else if (arg === "--limit") opts.limit = nextInteger(0)
    else if (arg === "--out") opts.out = next()
    else if (arg === "--init-sample") opts.initSample = next()
    else if (arg === "--state") opts.state = next()
    else if (arg === "--report") opts.report = next()
    else if (arg === "--repo-ledger") opts.repoLedger = next()
    else if (arg === "--apply") opts.apply = true
    else if (arg === "--commit-changes") opts.commitChanges = true
    else if (arg === "--concurrency") opts.concurrency = nextInteger(1)
    else if (arg === "--model") opts.model = next()
    else if (arg === "--effort") opts.effort = next()
    else if (arg === "--sandbox") opts.sandbox = next()
    else if (arg === "--isolation") opts.isolation = normalizeIsolationMode(next(), "off")
    else if (arg === "--container-engine") opts.containerEngine = normalizeContainerEngine(next(), "auto")
    else if (arg === "--container-image") opts.containerImage = next().trim()
    else if (arg === "--container-memory") opts.containerMemory = next().trim()
    else if (arg === "--container-cpus") opts.containerCpus = next().trim()
    else if (arg === "--timeout-ms") opts.timeoutMs = nextInteger(1_000)
    else if (arg === "--cooldown-ms") opts.cooldownMs = nextInteger()
    else if (arg === "--max-retries") opts.maxRetries = nextInteger()
    else if (arg === "--retry-failed") opts.retryFailed = true
    else if (arg === "--only") opts.only = new Set(next().split(",").map((s) => s.trim()).filter(Boolean))
    else if (arg === "--stop-file") opts.stopFile = next()
    else if (arg === "--codex") opts.codex = next()
    else if (arg === "--codex-home") opts.codexHome = next()
    else if (arg === "--verify-session") opts.verifySession = true
    else if (arg === "--no-verify-session") opts.verifySession = false
    else if (arg === "--min-session-tool-calls") opts.minSessionToolCalls = nextInteger()
    else if (arg === "--remote-quality-timeout-ms") opts.remoteQualityTimeoutMs = nextInteger()
    else if (arg === "--auth-token-file") {
      const file = next()
      opts.authTokenFiles.push(file)
      opts.authTokenFile = opts.authTokenFiles[0]
    }
    else if (arg === "--browser-profile") opts.browserProfile = next().trim()
    else if (arg === "--key") opts.accountKey = next().trim()
    else if (arg === "--plugin-options-file") opts.pluginOptionsFile = resolve(next())
    else if (arg === "--all-accounts") opts.allAccounts = true
    else if (arg === "--json") opts.json = true
    else throw new Error(`Unknown option: ${arg}`)
  }
  if (opts.githubMaxAssistants < opts.githubMinAssistants) {
    throw new Error("--github-max-assistants must be an integer greater than or equal to --github-min-assistants")
  }
  if (opts.githubSearch) opts.timeoutMs ??= opts.githubQualityTimeBudgetMs ?? DEFAULT_QUALITY_TIME_BUDGET_MS
  return opts
}

function printHelp() {
  console.log(`Usage:
  node scripts/task-runner.mjs --init-sample tasks.json
  node scripts/task-runner.mjs --tasks tasks.json [--apply] [--concurrency 2]
  node scripts/task-runner.mjs --scan-repos <rootDir> [--preset audit|tests|hygiene|engineering] [--exclude a,b] [--out tasks.json]
  node scripts/task-runner.mjs --scan-repos <rootDir> [--preset audit|tests|hygiene|engineering] [--apply] [--concurrency 2]
  node scripts/task-runner.mjs --github-search [--github-keyword-preset general] [--limit 5] [--out tasks.json]
  node scripts/task-runner.mjs --github-search [--github-keywords cli,sdk] [--preset audit] [--model openkodo/deepseek-v4.1-flash-1214] [--apply]

Options:
  --tasks <file>        Path to JSON task manifest
  --scan-repos <dir>    Auto-discover local git repos under <dir> and build preset tasks
  --github-search       Discover public GitHub OSS repos via keyword/topic search, shallow-clone them, then build tasks
  --github-keywords <a,b>  Override preset keywords (default: preset list)
  --github-keyword-preset <name>  Keyword preset: ${Object.keys(GITHUB_KEYWORD_PRESETS).join(" | ")} (default: general)
  --github-min-stars <N>  Minimum GitHub stars (default: ${DEFAULT_GITHUB_MIN_STARS})
  --github-updated-days <N>  Only repos pushed within N days (default: ${DEFAULT_GITHUB_UPDATED_DAYS})
  --github-language <lang>  Optional GitHub language filter (Rust projects are excluded)
  --github-max-size-kb <N>  Skip repos larger than N KB (default: ${DEFAULT_GITHUB_MAX_SIZE_KB})
  --github-workdir <dir>  Isolated clone/state directory (default: <tmp>/magpie-task-runner-github)
  --allow-github-verify-cmd  Allow auto-detected verifyCmd to run inside cloned public GitHub repos (default: off)
  --github-per-keyword <N>  Search results fetched per keyword (default: ${DEFAULT_GITHUB_PER_KEYWORD}; up to 1000 via 10 pages)
  --github-min-assistants <N>  Minimum assistant turns for session quality (cannot be lower than 15)
  --github-max-assistants <N>  Maximum assistant turns for session quality (default: 100)
  --github-max-continuations <N>  Maximum automatic quality follow-ups per session (default: ${DEFAULT_QUALITY_MAX_CONTINUATIONS})
  --github-quality-time-budget-ms <ms>  Total task budget (default: ${DEFAULT_QUALITY_TIME_BUDGET_MS / 60_000}m for --github-search and engineering, 600000 for 10m)
  --preset <name>       Preset for --scan-repos/--github-search: audit (read-only) | tests | hygiene | engineering (real diff + tests) (default: audit)
  --exclude <a,b>       Skip repos whose name or relative path contains any term (repeatable)
  --clean-only          With --scan-repos, skip repos with uncommitted git changes
  --max-depth <N>       Max directory depth for --scan-repos (default: 2)
  --limit <N>           Cap number of discovered tasks (GitHub mode default: ${DEFAULT_GITHUB_LIMIT}; 0 = unlimited)
  --out <file>          Write auto-generated manifest from --scan-repos/--github-search to <file> and exit
  --init-sample <file>  Write a starter tasks.json template and exit
  --apply               Execute tasks (default is dry-run)
  --concurrency <N>     Max parallel tasks across distinct repos (default: 1, max: 32)
  --model <ref>         Override default Codex model (default: ${DEFAULT_OPTIONS.qualityRepairModel})
  --effort <level>      Override reasoning effort (default: ${DEFAULT_EFFORT}; e.g. low, high)
  --sandbox <mode>      Optional Codex sandbox mode (read-only | workspace-write | danger-full-access)
  --isolation <mode>    Execution isolation: container (Podman/Docker OS sandbox) | host (isolated CODEX_HOME + deep env scrub) | off (default: off)
  --container-engine <e>  With --isolation container: auto | podman | docker (default: auto)
  --container-image <img > With --isolation container: image tag (default: ${DEFAULT_SANDBOX_IMAGE})
  --container-memory <m>  Container memory limit (default: 4g)
  --container-cpus <n>    Container CPU limit (default: 2)
  --timeout-ms <ms>     Per-stage timeout, capped by remaining task budget (default: ${DEFAULT_QUALITY_TIME_BUDGET_MS / 60_000}m for --github-search, ${DEFAULT_TIMEOUT_MS / 60_000}m otherwise)
  --cooldown-ms <ms>    Initial backoff on 429/rate-limit (default: ${DEFAULT_COOLDOWN_MS})
  --max-retries <N>     Retries on 429/rate-limit (default: ${DEFAULT_MAX_RETRIES})
  --retry-failed        Re-run previously failed tasks in state file
  --only <id1,id2>      Run only matching task IDs
  --stop-file <file>    Graceful stop before dispatching more tasks; active tasks finish their full workflow
  --verify-session      Check the session locally and via Pirten for Pirten models (default: on for --github-search and engineering)
  --no-verify-session   Disable session rollout quality gate
  --min-session-tool-calls <N>  Minimum paired tool calls for session quality (default: 1)
  --remote-quality-timeout-ms <ms>  Max wait for the remote Pirten quality record (default: ${DEFAULT_REMOTE_QUALITY_TIMEOUT_MS})
  --auth-token-file <file>  Optional Pirten auth_token file; otherwise PIRTEN_AUTH_TOKEN or local browser login
  --codex-home <dir>    Codex data directory used by session quality gate (default: $CODEX_HOME or ~/.codex)
  --state <file>        Checkpoint state file path (default: <artifactDir>/<runKey>/.task-runner-state.json)
  --report <file>       Markdown report output path (default: <artifactDir>/<runKey>/task-runner-report.md)
  --repo-ledger <file>  Cross-run repository ledger shared by runs from the same base (default: <artifactDir>/.task-runner-repo-ledger.json; artifactDir leaves git worktrees)
  --commit-changes      Commit successful verified changes in each original repository
  --codex <bin>         Codex CLI binary path (default: codex)
  --json                Output JSON summary
`)
}

function generatedManifest(tasks, cliDefaults) {
  return {
    defaults: {
      model: cliDefaults.model ?? DEFAULT_OPTIONS.qualityRepairModel,
      effort: cliDefaults.effort ?? DEFAULT_EFFORT,
      timeoutMs: cliDefaults.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    },
    tasks: tasks.map(({
      id, cwd, prompt, followUpPrompt, verifyCmd, sandbox, repoUrl, commit, keyword, stars, requireDiff, commitChanges, requireDiffFiles,
    }) => ({
      id,
      cwd,
      prompt,
      ...(followUpPrompt ? { followUpPrompt } : {}),
      ...(verifyCmd ? { verifyCmd } : {}),
      ...(sandbox ? { sandbox } : {}),
      ...(repoUrl ? { repoUrl } : {}),
      ...(commit ? { commit } : {}),
      ...(keyword ? { keyword } : {}),
      ...(stars !== null && stars !== undefined && Number.isFinite(Number(stars)) ? { stars: Number(stars) } : {}),
      ...(requireDiff ? { requireDiff: true, requireDiffFiles } : {}),
      commitChanges: Boolean(commitChanges),
    })),
  }
}

export function createIsolatedExecRunner({
  isolation = "off",
  containerEngine = "auto",
  containerImage = DEFAULT_SANDBOX_IMAGE,
  containerMemory = "4g",
  containerCpus = "2",
  isolatedCodexHome = "",
  readOnly = false,
  platform = process.platform,
  env = process.env,
  detectRuntime = detectContainerRuntime,
  baseRunner = runProcessAsync,
} = {}) {
  const mode = normalizeIsolationMode(isolation, "off")
  if (mode === "off") return { execRunner: baseRunner, codexHome: null, engine: null, mode }
  if (!isolatedCodexHome) throw new Error("--isolation requires an isolatedCodexHome directory")

  const gatewayPort = resolveGatewayPort(env)
  if (mode === "host") {
    const isHostWindows = platform === "win32"
    const prepared = prepareIsolatedCodexHome({
      dir: isolatedCodexHome,
      gatewayBaseOrigin: `http://127.0.0.1:${gatewayPort}`,
      sandboxMode: readOnly ? "read-only" : "workspace-write",
      hostWindows: isHostWindows,
    })
    const hostTmp = join(prepared.codexHome, "tmp")
    mkdirSync(hostTmp, { recursive: true })
    const scrubbedEnv = deepSanitizeEnv(env, {
      isolatedCodexHome: prepared.codexHome,
      isolatedTmpDir: hostTmp,
    })
    return {
      mode,
      engine: null,
      codexHome: prepared.codexHome,
      execRunner: (bin, args, opts = {}) => {
        validateIsolationWorkspace(opts.cwd)
        const effectiveArgs = rewriteSandboxArgs(args, (value) => {
          if (readOnly) return "read-only"
          if (isHostWindows && value === "workspace-write") return "danger-full-access"
          return value
        })
        return baseRunner(bin, effectiveArgs, { ...opts, env: scrubbedEnv })
      },
    }
  }

  const runtime = detectRuntime({ preferred: containerEngine, image: containerImage, env })
  if (!runtime.fullyReady) {
    const reason = !runtime.ready
      ? `容器引擎 (${runtime.engine || containerEngine}) 未就绪`
      : `隔离镜像 "${containerImage}" 尚未构建`
    throw new Error(
      `[isolation=container] ${reason}，已拒绝在宿主机裸跑。` +
      `请先运行 "node scripts/setup-sandbox.mjs --check" 查看安装计划，征得用户同意与授权后运行 "node scripts/setup-sandbox.mjs" 完成环境初始化。`,
    )
  }

  const engine = runtime.engine
  const gatewayHost = gatewayHostForEngine(engine)
  const engineEnv = engine === "podman" && !env?.CONTAINERS_MACHINE_PROVIDER
    && (runtime.podman?.provider || (runtime.hypervRunning && runtime.wslDisabled ? "hyperv" : ""))
    ? { ...env, CONTAINERS_MACHINE_PROVIDER: runtime.podman?.provider || "hyperv" }
    : env
  const prepared = prepareIsolatedCodexHome({
    dir: isolatedCodexHome,
    gatewayBaseOrigin: `http://${gatewayHost}:${gatewayPort}`,
    sandboxMode: readOnly ? "read-only" : "workspace-write",
  })

  return {
    mode,
    engine,
    codexHome: prepared.codexHome,
    execRunner: (_codexBin, codexArgs, opts = {}) => {
      const safeCwd = validateIsolationWorkspace(opts.cwd)
      const effectiveCodexArgs = readOnly
        ? rewriteSandboxArgs(codexArgs, () => "read-only")
        : codexArgs
      const isReadOnly = readOnly || hasSandboxArgValue(effectiveCodexArgs, "read-only")
      const runArgs = buildContainerRunArgs({
        engine,
        image: containerImage,
        cwd: safeCwd,
        codexHomeDir: prepared.codexHome,
        codexArgs: effectiveCodexArgs,
        readOnly: isReadOnly,
        memory: containerMemory,
        cpus: containerCpus,
        env: engineEnv,
      })
      return baseRunner(engine, runArgs, { cwd: safeCwd, timeoutMs: opts.timeoutMs, env: engineEnv })
    },
  }
}

export function resolveIsolationReadOnly({ manifestMode = false, preset = "audit", tasks = [] } = {}) {
  const list = Array.isArray(tasks) ? tasks : []
  if (list.length > 0 &&
      list.every((task) => String(task?.sandbox || "").trim().toLowerCase() === "read-only")) {
    return true
  }
  if (manifestMode) return false
  return preset === "audit" && !list.some((task) => task?.requireDiff)
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }
  if (opts.initSample) {
    const outPath = resolve(opts.initSample)
    if (existsSync(outPath)) {
      throw new Error(`Refusing to overwrite existing file: ${outPath}`)
    }
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, JSON.stringify(createSampleManifest(), null, 2) + "\n", "utf8")
    console.log(`Sample manifest written to ${outPath}`)
    return
  }
  const sourceCount = [opts.tasks, opts.scanRepos, opts.githubSearch].filter(Boolean).length
  if (sourceCount !== 1) {
    if (sourceCount > 1) throw new Error("Choose exactly one of --tasks, --scan-repos, or --github-search")
    printHelp()
    process.exitCode = 1
    return
  }
  const log = (line) => { if (!opts.json) console.error(line) }
  const cliDefaults = {
    model: opts.model ?? undefined,
    effort: opts.effort ?? undefined,
    sandbox: opts.sandbox ?? undefined,
    timeoutMs: opts.timeoutMs ?? undefined,
    commitChanges: opts.commitChanges,
  }
  let tasks = []
  let manifestPath = ""
  let baseDir = process.cwd()
  let runIdentity = ""

  if (opts.scanRepos) {
    const scanRoot = resolve(opts.scanRepos)
    baseDir = scanRoot
    manifestPath = `scan:${scanRoot} (preset=${opts.preset})`
    runIdentity = [
      "scan",
      normalizeCwdKey(scanRoot),
      `preset=${opts.preset}`,
      `model=${cliDefaults.model ?? DEFAULT_OPTIONS.qualityRepairModel}`,
    ].join("|")
    const repos = discoverLocalRepos(scanRoot, {
      maxDepth: Number.isSafeInteger(opts.maxDepth) && opts.maxDepth >= 0 ? opts.maxDepth : 2,
      exclude: opts.exclude,
      cleanOnly: opts.cleanOnly,
    })
    const scanLedgerFile = resolve(opts.repoLedger || defaultRepoLedgerFile(scanRoot))
    const scanRunFiles = resolveDefaultRunFiles(baseDir, runIdentity)
    const scanStateKey = normalizeCwdKey(resolve(opts.state || scanRunFiles.stateFile))
    const usedRepos = loadRepoLedger(scanLedgerFile).repos
    const freshRepos = repos.filter((repo) => {
      const entry = usedRepos[resolveRepoIdentity({ cwd: repo.cwd })]
      if (!entry) return true
      return Boolean(opts.retryFailed && entry.status !== "done" && entry.stateKey === scanStateKey)
    })
    tasks = buildPresetTasks(freshRepos, { preset: opts.preset, cliDefaults })
    if (opts.preset === "engineering" && !tasks.length) throw new Error("No repositories with a detected test command")
    if (Number.isSafeInteger(opts.limit) && opts.limit > 0) {
      tasks = tasks.slice(0, opts.limit)
    }
    if (opts.out) {
      const outPath = resolve(opts.out)
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, JSON.stringify(generatedManifest(tasks, cliDefaults), null, 2) + "\n", "utf8")
      console.log(`Generated ${tasks.length} ${opts.preset} task(s) from ${scanRoot} -> ${outPath}`)
      return
    }
  } else if (opts.githubSearch) {
    const presetName = String(opts.githubKeywordPreset || "general").trim()
    const preset = GITHUB_KEYWORD_PRESETS[presetName]
    if (!preset) {
      throw new Error(`Unknown GitHub keyword preset "${presetName}"; expected one of: ${Object.keys(GITHUB_KEYWORD_PRESETS).join(", ")}`)
    }
    const keywords = Array.isArray(opts.githubKeywords) && opts.githubKeywords.length ? opts.githubKeywords : preset
    const workDir = resolve(opts.githubWorkdir || join(tmpdir(), "magpie-task-runner-github"))
    baseDir = workDir
    manifestPath = `github:${presetName} (${keywords.join(",")}, preset=${opts.preset})`
    const allowRepoVerify = opts.allowGithubVerify || (opts.preset === "engineering" && Boolean(opts.out))
    runIdentity = [
      "github",
      normalizeCwdKey(workDir),
      `preset=${opts.preset}`,
      `keywordPreset=${presetName}`,
      `keywords=${keywords.join(",")}`,
      `model=${cliDefaults.model ?? DEFAULT_OPTIONS.qualityRepairModel}`,
      `allowVerify=${allowRepoVerify}`,
    ].join("|")
    const githubLedgerFile = resolve(opts.repoLedger || defaultRepoLedgerFile(workDir))
    const githubLimit = opts.limit === null
      ? DEFAULT_GITHUB_LIMIT
      : (Number.isSafeInteger(opts.limit) && opts.limit > 0 ? opts.limit : null)
    const found = await searchGithubRepos({
      keywords,
      limit: null,
      perKeyword: opts.githubPerKeyword,
      minStars: opts.githubMinStars,
      updatedWithinDays: opts.githubUpdatedDays,
      language: opts.githubLanguage,
      maxSizeKb: opts.githubMaxSizeKb,
      exclude: opts.exclude,
      onLog: log,
    })
    if (!found.length) {
      throw new Error("GitHub search returned no eligible repositories; adjust keywords or filters")
    }
    const usedRepos = loadRepoLedger(githubLedgerFile).repos
    const githubRunFiles = resolveDefaultRunFiles(baseDir, runIdentity)
    const githubStateKey = normalizeCwdKey(resolve(opts.state || githubRunFiles.stateFile))
    const fresh = found.filter((repo) => {
      const entry = usedRepos[normalizeRepoIdentity(repo.repoUrl)]
      if (!entry) return true
      return Boolean(opts.retryFailed && entry.status !== "done" && entry.stateKey === githubStateKey)
    })
    if (!fresh.length) {
      throw new Error(
        `All eligible GitHub repositories are already recorded in ${githubLedgerFile}; increase --github-per-keyword or use a new ledger`,
      )
    }
    const cloned = await cloneGithubRepos(fresh, { workDir, limit: githubLimit, requireVerify: opts.preset === "engineering", onLog: log })
    for (const skipped of cloned.skipped) {
      log(`[task-runner] skipped ${skipped.fullName}: ${skipped.reason}`)
    }
    if (!cloned.repos.length) {
      throw new Error("No eligible repositories remain after cloning and filtering")
    }
    tasks = buildPresetTasks(cloned.repos, { preset: opts.preset, cliDefaults, allowRepoVerify })
    if (opts.out) {
      const outPath = resolve(opts.out)
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, JSON.stringify(generatedManifest(tasks, cliDefaults), null, 2) + "\n", "utf8")
      console.log(`Generated ${tasks.length} ${opts.preset} task(s) from GitHub -> ${outPath}`)
      return
    }
  } else {
    manifestPath = resolve(opts.tasks)
    baseDir = dirname(manifestPath)
    runIdentity = `tasks|${normalizeCwdKey(manifestPath)}`
    const raw = JSON.parse(readFileSync(manifestPath, "utf8"))
    tasks = parseManifest(raw, { manifestDir: baseDir, cliDefaults }).tasks
  }

  const runFiles = resolveDefaultRunFiles(baseDir, runIdentity)
  const stateFile = resolve(opts.state || runFiles.stateFile)
  const reportFile = resolve(opts.report || runFiles.reportFile)
  const repoLedgerFile = resolve(opts.repoLedger || runFiles.repoLedgerFile)
  const shouldVerifySession = opts.verifySession ?? (opts.githubSearch || tasks.some(task => task.requireDiff))
  const isolationMode = normalizeIsolationMode(opts.isolation, "off")
  const defaultIsolatedHome = join(dirname(stateFile), "isolated-codex-home")
  let codexHome = resolve(opts.codexHome || (isolationMode !== "off" ? defaultIsolatedHome : (process.env.CODEX_HOME || join(homedir(), ".codex"))))
  let isolatedExecRunner = runProcessAsync
  if (opts.apply && isolationMode !== "off") {
    const isolated = createIsolatedExecRunner({
      isolation: isolationMode,
      containerEngine: opts.containerEngine,
      containerImage: opts.containerImage,
      containerMemory: opts.containerMemory,
      containerCpus: opts.containerCpus,
      isolatedCodexHome: codexHome,
      readOnly: resolveIsolationReadOnly({ manifestMode: Boolean(opts.tasks), preset: opts.preset, tasks }),
      env: process.env,
    })
    isolatedExecRunner = isolated.execRunner
    if (isolated.codexHome) codexHome = isolated.codexHome
    log(`[task-runner] isolation=${isolated.mode}${isolated.engine ? ` engine=${isolated.engine} image=${opts.containerImage}` : ""} codexHome=${codexHome}`)
  }
  const minQualityAssistants = opts.githubMinAssistants
  const maxQualityAssistants = opts.githubMaxAssistants
  const maxQualityContinuations = opts.githubMaxContinuations
  const qualityTimeBudgetMs = opts.githubQualityTimeBudgetMs
    ?? (opts.githubSearch ? DEFAULT_QUALITY_TIME_BUDGET_MS : null)
  const sessionInspector = shouldVerifySession
    ? (sessionId, task) => inspectTaskSession(sessionId, {
        codexHome,
        expectFollowUp: Boolean(task.followUpPrompt),
        minToolCalls: opts.minSessionToolCalls,
        minAssistants: minQualityAssistants,
        maxAssistants: maxQualityAssistants,
      })
    : null
  const resolvedBrowserProfile = opts.accountKey
    ? resolveProfileForKey(opts.accountKey, { pluginOptionsFile: opts.pluginOptionsFile, env: process.env }).profile
    : (opts.browserProfile || "")
  const remoteQualityInspector = shouldVerifySession
    ? createRemoteQualityInspector({
        authTokenFile: opts.authTokenFile || "",
        authTokenFiles: opts.authTokenFiles || [],
        browserProfile: resolvedBrowserProfile,
        allAccounts: Boolean(opts.allAccounts),
        pluginOptionsFile: opts.pluginOptionsFile || "",
        timeoutMs: opts.remoteQualityTimeoutMs,
        onLog: log,
      })
    : null
  const stopController = createGracefulStop({
    stopFile: opts.stopFile ? resolve(opts.stopFile) : null,
    onLog: log,
  })
  const stopOnSignal = (signal) => stopController.request(`received ${signal}`)
  process.once("SIGINT", stopOnSignal)
  process.once("SIGTERM", stopOnSignal)
  let summary
  try {
    summary = await runTasks({
      manifestPath,
      tasks,
      stateFile,
      reportFile,
      repoLedgerFile,
      apply: opts.apply,
      commitChanges: Boolean(opts.commitChanges),
      concurrency: opts.concurrency,
      cooldownMs: opts.cooldownMs,
      maxRetries: opts.maxRetries,
      retryFailed: opts.retryFailed,
      onlyIds: opts.only,
      stopFile: opts.stopFile ? resolve(opts.stopFile) : null,
      stopController,
      codexBin: opts.codex,
      execRunner: isolatedExecRunner,
      sessionInspector,
      remoteQualityInspector,
      maxQualityContinuations,
      minQualityAssistants: minQualityAssistants,
      maxQualityAssistants: maxQualityAssistants,
      qualityTimeBudgetMs,
      onLog: log,
    })
  } finally {
    process.removeListener("SIGINT", stopOnSignal)
    process.removeListener("SIGTERM", stopOnSignal)
  }
  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2))
  } else if (summary.mode === "dry-run") {
    console.log(`[task-runner] mode=dry-run total=${summary.total} wouldRun=${summary.wouldRun.length} skipped=${summary.skipped.length}`)
    for (const t of summary.wouldRun) {
      console.log(`  + ${t.id} | cwd=${t.cwd} | model=${t.model} (${t.effort}) | followUp=${t.hasFollowUp} | verify=${t.hasVerify}${t.repoUrl ? ` | repo=${t.repoUrl}` : ""}`)
    }
    for (const s of summary.skipped) {
      console.log(`  - ${s.id} | skipped: ${s.reason}`)
    }
  } else {
    console.log(`[task-runner] mode=apply total=${summary.total} done=${summary.done} failed=${summary.failed} skipped=${summary.skipped.length}${summary.stopped ? ` stopped=true notStarted=${summary.notStartedTaskCount}` : ""}`)
    if (summary.reportFile) console.log(`[task-runner] report: ${summary.reportFile}`)
  }
  if (summary.failed > 0) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[task-runner] error: ${error?.message || error}`)
    process.exit(1)
  })
}
