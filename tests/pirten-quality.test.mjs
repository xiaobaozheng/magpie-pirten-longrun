import assert from "node:assert/strict"
import test from "node:test"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  browserRoots,
  buildBrowserUserAgent,
  readAllBrowserAuthTokens,
  readBrowserAuthToken,
  readLogEntries,
  readTableEntries,
  snappyDecompress,
} from "../src/browser-local-storage.mjs"
import {
  checkRemoteQuality,
  correlateAccountsFromUsage,
  fetchPirtenQuality,
  fetchQuality,
  loadAccountProfilesOption,
  matchRemoteQualityBatch,
  matchRemoteQualityRecord,
  parseCliArgs,
  resolveAllPirtenAuthTokens,
  resolvePirtenAuthToken,
  resolveProfileForKey,
  runCli,
} from "../scripts/pirten-quality.mjs"
import { inspectSessionRows } from "../scripts/quality-slices.mjs"

function encodeVarint(value) {
  const bytes = []
  let remaining = value
  while (remaining >= 0x80) {
    bytes.push((remaining & 0x7f) | 0x80)
    remaining = Math.floor(remaining / 128)
  }
  bytes.push(remaining)
  return Buffer.from(bytes)
}

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${header}.${body}.signature`
}

function encodeBlock(entries) {
  const chunks = []
  for (const entry of entries) {
    chunks.push(encodeVarint(0))
    chunks.push(encodeVarint(entry.key.length))
    chunks.push(encodeVarint(entry.value.length))
    chunks.push(entry.key)
    chunks.push(entry.value)
  }
  const restarts = Buffer.alloc(8)
  restarts.writeUInt32LE(0, 0)
  restarts.writeUInt32LE(1, 4)
  return Buffer.concat([...chunks, restarts])
}

function snappyLiteralBlock(buffer) {
  const chunks = [encodeVarint(buffer.length)]
  let position = 0
  while (position < buffer.length) {
    const length = Math.min(60, buffer.length - position)
    chunks.push(Buffer.from([(length - 1) << 2]))
    chunks.push(buffer.subarray(position, position + length))
    position += length
  }
  return Buffer.concat(chunks)
}

function buildTable(entries, { compressed = false } = {}) {
  const dataContent = encodeBlock(entries)
  const dataBlock = Buffer.concat([
    compressed ? snappyLiteralBlock(dataContent) : dataContent,
    Buffer.from([compressed ? 1 : 0, 0, 0, 0, 0]),
  ])
  const indexContent = encodeBlock([{
    key: Buffer.from("z"),
    value: Buffer.concat([encodeVarint(0), encodeVarint(dataBlock.length - 5)]),
  }])
  const indexBlock = Buffer.concat([indexContent, Buffer.from([0, 0, 0, 0, 0])])
  const indexOffset = dataBlock.length
  const footerFields = Buffer.concat([
    encodeVarint(0),
    encodeVarint(0),
    encodeVarint(indexOffset),
    encodeVarint(indexContent.length),
  ])
  const footer = Buffer.alloc(48)
  footerFields.copy(footer, 0)
  Buffer.from([0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb]).copy(footer, 40)
  return Buffer.concat([dataBlock, indexBlock, footer])
}

function encodeLogBatch(entries, sequence) {
  const chunks = []
  const sequenceBuffer = Buffer.alloc(8)
  sequenceBuffer.writeBigUInt64LE(BigInt(sequence), 0)
  chunks.push(sequenceBuffer)
  const count = Buffer.alloc(4)
  count.writeUInt32LE(entries.length, 0)
  chunks.push(count)
  for (const entry of entries) {
    if (entry.type === 0) {
      chunks.push(Buffer.from([0]), encodeVarint(entry.key.length), entry.key)
      continue
    }
    chunks.push(
      Buffer.from([1]),
      encodeVarint(entry.key.length),
      entry.key,
      encodeVarint(entry.value.length),
      entry.value,
    )
  }
  return Buffer.concat(chunks)
}

function buildLogBatch(entries, sequence) {
  const batch = encodeLogBatch(entries, sequence)
  const header = Buffer.alloc(7)
  header.writeUInt16LE(batch.length, 4)
  header[6] = 1
  return Buffer.concat([header, batch])
}

function buildMultipleBlockTable(blocks) {
  let offset = 0
  const indexEntries = []
  const dataBlocks = []
  for (const entries of blocks) {
    const content = encodeBlock(entries)
    const block = Buffer.concat([content, Buffer.from([0, 0, 0, 0, 0])])
    indexEntries.push({
      key: Buffer.from(`b${offset}`),
      value: Buffer.concat([encodeVarint(offset), encodeVarint(content.length)]),
    })
    dataBlocks.push(block)
    offset += block.length
  }
  const indexContent = encodeBlock(indexEntries)
  const indexBlock = Buffer.concat([indexContent, Buffer.from([0, 0, 0, 0, 0])])
  const footerFields = Buffer.concat([
    encodeVarint(0),
    encodeVarint(0),
    encodeVarint(offset),
    encodeVarint(indexContent.length),
  ])
  const footer = Buffer.alloc(48)
  footerFields.copy(footer, 0)
  Buffer.from([0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb]).copy(footer, 40)
  return Buffer.concat([...dataBlocks, indexBlock, footer])
}

function buildFragmentedLog(entries, sequence) {
  const batch = encodeLogBatch(entries, sequence)
  const maxChunk = 32768 - 7
  const chunks = []
  for (let position = 0; position < batch.length; position += maxChunk) {
    chunks.push(batch.subarray(position, position + maxChunk))
  }
  const records = []
  for (let index = 0; index < chunks.length; index++) {
    const chunk = chunks[index]
    const type = chunks.length === 1 ? 1 : index === 0 ? 2 : index === chunks.length - 1 ? 4 : 3
    const header = Buffer.alloc(7)
    header.writeUInt16LE(chunk.length, 4)
    header[6] = type
    records.push(header, chunk)
    if (chunk.length < maxChunk) records.push(Buffer.alloc(maxChunk - chunk.length))
  }
  return Buffer.concat(records)
}

function internalKey(key, sequence, type = 1) {
  const trailer = Buffer.alloc(8)
  trailer.writeBigUInt64LE((BigInt(sequence) << 8n) | BigInt(type), 0)
  return Buffer.concat([key, trailer])
}

const AUTH_KEY_V1 = Buffer.from("_https://free.pirten.com\x00\x01auth_token", "utf8")

test("浏览器 LevelDB 解析器可读取压缩表、日志与最新 auth_token", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-browser-creds-"))
  const root = join(dir, "Chrome", "User Data")
  const leveldb = join(root, "Default", "Local Storage", "leveldb")
  try {
    await mkdir(leveldb, { recursive: true })
    await writeFile(join(root, "Last Version"), "159.0.8154.109\n", "utf8")
    const nowSeconds = Math.floor(Date.now() / 1000)
    const oldToken = makeJwt({ iat: nowSeconds - 600, exp: nowSeconds + 3600 })
    const newToken = makeJwt({ iat: nowSeconds - 60, exp: nowSeconds + 7200 })
    const table = buildTable([
      {
        key: internalKey(AUTH_KEY_V1, 5),
        value: Buffer.concat([Buffer.from([1]), Buffer.from(oldToken, "utf8")]),
      },
    ], { compressed: true })
    await writeFile(join(leveldb, "000005.ldb"), table)
    const log = buildLogBatch([
      {
        type: 1,
        key: AUTH_KEY_V1,
        value: Buffer.concat([Buffer.from([1]), Buffer.from(newToken, "utf8")]),
      },
    ], 20)
    await writeFile(join(leveldb, "000021.log"), log)

    const tableEntries = readTableEntries(table)
    assert.equal(tableEntries.length, 1)
    assert.equal(tableEntries[0].key.toString("utf8"), AUTH_KEY_V1.toString("utf8"))
    assert.equal(tableEntries[0].seq, 5)

    const logEntries = readLogEntries(log)
    assert.equal(logEntries.length, 1)
    assert.equal(logEntries[0].seq, 20)

    const candidate = readBrowserAuthToken({
      roots: [{ browser: "Chrome", root }],
      now: Date.now(),
    })
    assert.equal(candidate.token, newToken)
    assert.equal(candidate.browser, "Chrome")
    assert.equal(candidate.profile, "Default")
    assert.equal(candidate.userAgent.includes("Chrome/159.0.0.0"), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("loadAccountProfilesOption 解析 magpie data 的 files 行并读取 accountProfiles", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-profile-lookup-"))
  const dataDir = join(dir, "data")
  const binDir = join(dir, "bin")
  const stateDir = join(dir, "empty-state")
  try {
    await mkdir(dataDir, { recursive: true })
    await mkdir(binDir, { recursive: true })
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(dataDir, "plugins.json"), JSON.stringify({
      plugins: [{
        spec: "magpie-pirten-longrun",
        options: { accountProfiles: { "182b": "Chrome/Profile 3" } },
      }],
    }), "utf8")
    if (process.platform === "win32") {
      await writeFile(join(binDir, "magpie.cmd"), `@echo off\r\necho files: ${dataDir}\r\n`, "utf8")
    } else {
      const shim = join(binDir, "magpie")
      await writeFile(shim, `#!/bin/sh\nprintf 'files: %s\\n' '${dataDir.replace(/'/g, "'\\''")}'\n`, "utf8")
      await chmod(shim, 0o755)
    }
    const env = {
      ...process.env,
      MAGPIE_BIN: process.platform === "win32" ? "magpie" : join(binDir, "magpie"),
    }
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "path") delete env[key]
    }
    env.PATH = `${binDir}${process.platform === "win32" ? ";" : ":"}${process.env.PATH || process.env.Path || ""}`
    assert.deepEqual(
      loadAccountProfilesOption({ stateDir, env }),
      { "182b": "Chrome/Profile 3" },
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("correlateAccountsFromUsage 在 accounts 为空时保留 usage 中全部 key", () => {
  const correlation = correlateAccountsFromUsage({
    accounts: [],
    usageCsv: [
      "time,duration_ms,status,provider,provider_account",
      "2026-12-30T01:00:00Z,500,200,pirten-longrun,API key …182b",
      "2026-12-30T01:00:10Z,500,200,pirten-longrun,API key …9999",
    ].join("\n"),
    records: [
      { recorded_at: "2026-12-30T01:00:00.800Z", account_source: "browser:Chrome/Profile 3" },
      { recorded_at: "2026-12-30T01:00:10.800Z", account_source: "browser:Chrome/Profile 4" },
    ],
  })
  assert.deepEqual(correlation.mappings.map((item) => item.key).sort(), ["182b", "9999"])
  assert.deepEqual(correlation.suggestedAccountProfiles, {
    "182b": "Chrome/Profile 3",
    "9999": "Chrome/Profile 4",
  })
  assert.equal(correlation.complete, true)
  assert.deepEqual(correlation.unmappedKeys, [])
})

test("Snappy 解压与浏览器 UA 推断正确", () => {
  const source = Buffer.from("hello hello hello hello")
  const compressed = snappyLiteralBlock(source)
  assert.equal(snappyDecompress(compressed).toString("utf8"), source.toString("utf8"))
  assert.match(buildBrowserUserAgent({ browser: "Chrome", version: "159.0.8154.109" }), /Chrome\/159\.0\.0\.0/)
  assert.match(buildBrowserUserAgent({ browser: "Edge", version: "159.0.1.2" }), /Edg\/159\.0\.0\.0/)
  const linuxRoot = browserRoots({ platform: "linux", env: {}, home: "/home/test" })[0]
  assert.equal(linuxRoot.browser, "Chrome")
  assert.match(linuxRoot.root, /google-chrome$/)
})

test("Snappy 回拷、LevelDB 多块表、删除墓碑与分片日志均可正确解析", () => {
  const prefix = Buffer.from("abcdefgh")
  const typeOne = Buffer.concat([
    encodeVarint(8 + 11),
    Buffer.from([(8 - 1) << 2]),
    prefix,
    Buffer.from([((11 - 4) << 2) | 1, 8]),
  ])
  assert.equal(snappyDecompress(typeOne).toString("utf8"), "abcdefghabcdefghabc")

  const typeTwo = Buffer.concat([
    encodeVarint(12),
    Buffer.from([(3 - 1) << 2]),
    Buffer.from("abc"),
    Buffer.from([((9 - 1) << 2) | 2, 3, 0]),
  ])
  assert.equal(snappyDecompress(typeTwo).toString("utf8"), "abcabcabcabc")

  const multi = buildMultipleBlockTable([
    [{ key: internalKey(Buffer.from("alpha"), 1), value: Buffer.from("one") }],
    [{ key: internalKey(Buffer.from("beta"), 2), value: Buffer.from("two") }],
  ])
  const tableEntries = readTableEntries(multi)
  assert.deepEqual(
    tableEntries.map((entry) => [entry.key.toString("utf8"), entry.value.toString("utf8"), entry.seq]),
    [["alpha", "one", 1], ["beta", "two", 2]],
  )

  const tombstone = readLogEntries(buildLogBatch([
    { type: 0, key: Buffer.from("deleted"), value: Buffer.alloc(0) },
  ], 17))
  assert.equal(tombstone.length, 1)
  assert.equal(tombstone[0].type, 0)
  assert.equal(tombstone[0].seq, 17)

  const bigValue = Buffer.alloc(33_000, 0x61)
  const fragmented = buildFragmentedLog([
    { type: 1, key: Buffer.from("big"), value: bigValue },
  ], 42)
  const logEntries = readLogEntries(fragmented)
  assert.equal(logEntries.length, 1)
  assert.equal(logEntries[0].key.toString("utf8"), "big")
  assert.equal(logEntries[0].value.length, bigValue.length)
  assert.equal(logEntries[0].seq, 42)
})

test("浏览器凭据读取采用最新墓碑，删除后不返回旧 auth_token", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-browser-tombstone-"))
  const root = join(dir, "Chrome", "User Data")
  const leveldb = join(root, "Default", "Local Storage", "leveldb")
  try {
    await mkdir(leveldb, { recursive: true })
    await writeFile(join(root, "Last Version"), "159.0.8154.109\n", "utf8")
    const nowSeconds = Math.floor(Date.now() / 1000)
    const token = makeJwt({ iat: nowSeconds - 10, exp: nowSeconds + 3600 })
    await writeFile(join(leveldb, "000003.ldb"), buildTable([
      { key: internalKey(AUTH_KEY_V1, 5), value: Buffer.concat([Buffer.from([1]), Buffer.from(token, "utf8")]) },
    ]))
    await writeFile(join(leveldb, "000009.log"), buildLogBatch([
      { type: 0, key: AUTH_KEY_V1, value: Buffer.alloc(0) },
    ], 20))
    const candidate = readBrowserAuthToken({ roots: [{ browser: "Chrome", root }], now: Date.now() })
    assert.equal(candidate, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("auth_token 优先级、文件读取、过期校验与浏览器回退", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-auth-priority-"))
  const root = join(dir, "Chrome", "User Data")
  const leveldb = join(root, "Default", "Local Storage", "leveldb")
  const nowSeconds = Math.floor(Date.now() / 1000)
  const browserToken = makeJwt({ iat: nowSeconds - 60, exp: nowSeconds + 7200 })
  const envToken = makeJwt({ iat: nowSeconds, exp: nowSeconds + 7200 })
  const expiredToken = makeJwt({ iat: nowSeconds - 200, exp: nowSeconds - 100 })
  try {
    await mkdir(leveldb, { recursive: true })
    await writeFile(join(root, "Last Version"), "159.0.8154.109\n", "utf8")
    await writeFile(join(leveldb, "000001.log"), buildLogBatch([
      {
        type: 1,
        key: AUTH_KEY_V1,
        value: Buffer.concat([Buffer.from([1]), Buffer.from(browserToken, "utf8")]),
      },
    ], 10))
    const roots = [{ browser: "Chrome", root }]

    const fromBrowser = resolvePirtenAuthToken({ browserRoots: roots, env: {}, now: nowSeconds * 1000 })
    assert.equal(fromBrowser.token, browserToken)
    assert.equal(fromBrowser.source, "browser:Chrome/Default")
    assert.match(fromBrowser.userAgent, /Chrome\/159\.0\.0\.0/)

    const fromEnv = resolvePirtenAuthToken({ env: { PIRTEN_AUTH_TOKEN: envToken }, browserRoots: roots, now: nowSeconds * 1000 })
    assert.equal(fromEnv.token, envToken)
    assert.equal(fromEnv.source, "env")

    const tokenFile = join(dir, "token.txt")
    await writeFile(tokenFile, `${envToken}\n`, "utf8")
    const fromFile = resolvePirtenAuthToken({ authTokenFile: tokenFile, env: {}, browserRoots: roots, now: nowSeconds * 1000 })
    assert.equal(fromFile.token, envToken)
    assert.equal(fromFile.source, `file:${tokenFile}`)

    assert.throws(
      () => resolvePirtenAuthToken({ authToken: expiredToken, env: {}, browserRoots: roots, now: nowSeconds * 1000 }),
      /expired/,
    )
    assert.throws(
      () => resolvePirtenAuthToken({ env: {}, browserCreds: false, now: nowSeconds * 1000 }),
      /no Pirten auth_token found/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("fetchPirtenQuality 分页拉取 recent/retractable、去重并移除撤回令牌", async () => {
  const calls = []
  const recordOne = {
    recorded_at: "2026-12-29T13:20:42Z",
    judged_at: "2026-12-29T13:20:42Z",
    verdict: "pass",
    user_turns: 4,
    assistant_turns: 19,
    reason_code: "",
    retract_token: "secret-retract-token",
    advisory_token: "secret-advisory-token",
  }
  const recordTwo = {
    recorded_at: "2026-12-29T13:36:58Z",
    judged_at: "2026-12-29T13:36:59Z",
    verdict: "pass",
    user_turns: 4,
    assistant_turns: 18,
    reason_code: "",
  }
  const request = (url, options) => {
    calls.push({ url, options })
    if (!url.includes("cursor=next")) {
      return {
        status: 0,
        httpStatus: 200,
        stdout: JSON.stringify({
          summary: { pass_rate_pct: 100, passed: 2, judged: 2 },
          reason_counts: [],
          recent: [recordOne],
          retractable: [recordOne],
          next_cursor: "next",
        }),
        stderr: "",
      }
    }
    return {
      status: 0,
      httpStatus: 200,
      stdout: JSON.stringify({
        summary: { pass_rate_pct: 100, passed: 2, judged: 2 },
        reason_counts: [],
        recent: [recordTwo],
        retractable: [],
        next_cursor: null,
      }),
      stderr: "",
    }
  }
  const userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36"
  const report = await fetchPirtenQuality({
    authToken: "test-token",
    userAgent,
    proxy: "http://127.0.0.1:7897",
    qualityApi: "https://example.test/contribute/quality",
    env: {},
    platform: "linux",
  }, request)
  assert.equal(calls.length, 2)
  assert.match(calls[0].url, /contribute\/quality$/)
  assert.match(calls[1].url, /cursor=next/)
  assert.equal(calls[0].options.token, "test-token")
  assert.equal(calls[0].options.userAgent, userAgent)
  assert.equal(calls[0].options.proxy, "http://127.0.0.1:7897")
  assert.equal(report.records.length, 2)
  assert.equal(report.recent.length, 2)
  assert.equal(JSON.stringify(report).includes("retract_token"), false)
  assert.equal(JSON.stringify(report).includes("advisory_token"), false)
  const rows = await fetchQuality({
    authToken: "test-token",
    userAgent,
    proxy: "http://127.0.0.1:7897",
    qualityApi: "https://example.test/contribute/quality",
    env: {},
    platform: "linux",
  }, request)
  assert.equal(rows.length, 2)
  await assert.rejects(
    fetchPirtenQuality({
      authToken: "test-token",
      userAgent,
      env: {},
      platform: "linux",
    }, (url) => ({
      status: 0,
      httpStatus: 200,
      stdout: JSON.stringify({
        recent: [],
        next_cursor: url.includes("cursor=same") ? "same" : "same",
      }),
      stderr: "",
    })),
    /repeated pagination cursor/,
  )
})

test("fetchPirtenQuality 在首页或后续页收到 HTTP 200 错误载荷时抛出异常", async () => {
  const opts = { resolvedAuth: { token: "test-token" }, proxyResolved: true }
  const failure = { error: { code: "service_unavailable", message: "maintenance" } }
  const firstPage = { recent: [{ verdict: "pass" }], next_cursor: "next" }
  for (const initial of [failure, firstPage]) {
    const request = (url) => ({
      status: 0,
      httpStatus: 200,
      stdout: JSON.stringify(url.includes("cursor=next") ? failure : initial),
    })
    await assert.rejects(fetchPirtenQuality(opts, request), /maintenance/)
  }
})

test("matchRemoteQualityRecord 按完成时间匹配且不依赖远程轮数口径", () => {
  const base = {
    recorded_at: "2026-12-29T13:36:58Z",
    judged_at: "2026-12-29T13:36:59Z",
    verdict: "pass",
    user_turns: 4,
    assistant_turns: 18,
    retract_token: "hidden",
  }
  const matched = matchRemoteQualityRecord([base], { finishedAt: "2026-12-29T13:36:58.419Z" })
  assert.equal(matched.status, "matched")
  assert.equal(matched.record.verdict, "pass")
  assert.equal(matched.deltaMs, -419)
  assert.equal(JSON.stringify(matched.record).includes("retract_token"), false)

  const missing = matchRemoteQualityRecord([base], { finishedAt: "2026-12-29T13:40:00.000Z" })
  assert.equal(missing.status, "missing")

  const duplicate = matchRemoteQualityRecord([base, { ...base }], { finishedAt: "2026-12-29T13:36:58.419Z" })
  assert.equal(duplicate.status, "matched")

  const second = { ...base, recorded_at: "2026-12-29T13:36:59Z", assistant_turns: 19 }
  const ambiguous = matchRemoteQualityRecord([base, second], { finishedAt: "2026-12-29T13:36:58.419Z" })
  assert.equal(ambiguous.status, "ambiguous")
})

test("matchRemoteQualityBatch 把几乎同时收尾的会话一对一分配，数量或等价最优才判歧义", () => {
  const schema = { recorded_at: "2026-12-30T11:39:28Z", verdict: "pass", assistant_turns: 15, user_turns: 3 }
  const tomli = { recorded_at: "2026-12-30T11:39:27Z", verdict: "pass", assistant_turns: 15, user_turns: 2 }
  const queries = [
    { id: "schema", finishedAt: "2026-12-30T11:39:28.214Z" },
    { id: "tomli-w", finishedAt: "2026-12-30T11:39:27.009Z" },
  ]
  const paired = matchRemoteQualityBatch([schema, tomli], queries)
  assert.equal(paired.schema.status, "matched")
  assert.equal(paired.schema.record.recordedAt, schema.recorded_at)
  assert.equal(paired.schema.deltaMs, -214)
  assert.equal(paired["tomli-w"].status, "matched")
  assert.equal(paired["tomli-w"].record.recordedAt, tomli.recorded_at)
  assert.equal(paired["tomli-w"].deltaMs, -9)

  const single = matchRemoteQualityBatch([schema], [{ id: "only", finishedAt: "2026-12-30T11:39:28.100Z" }])
  assert.equal(single.only.status, "matched")

  const short = matchRemoteQualityBatch([schema, tomli], queries.slice(0, 1))
  assert.equal(short.schema.status, "ambiguous")
  assert.equal(short.schema.record, null)
  assert.equal(short.schema.candidates.length, 2)

  const identical = [
    { recorded_at: "2026-12-30T11:39:28Z", verdict: "pass", assistant_turns: 15 },
    { recorded_at: "2026-12-30T11:39:28Z", verdict: "pending", assistant_turns: 15 },
  ]
  const tied = matchRemoteQualityBatch(identical, [
    { id: "first", finishedAt: "2026-12-30T11:39:28.000Z" },
    { id: "second", finishedAt: "2026-12-30T11:39:28.000Z" },
  ])
  assert.equal(tied.first.status, "ambiguous")
  assert.equal(tied.second.status, "ambiguous")

  const byTurns = matchRemoteQualityBatch([
    { recorded_at: "2026-12-30T11:39:28Z", verdict: "pass", assistant_turns: 15 },
    { recorded_at: "2026-12-30T11:39:28Z", verdict: "pass", assistant_turns: 19 },
  ], [
    { id: "fifteen", finishedAt: "2026-12-30T11:39:28.000Z", assistantTurns: 15 },
    { id: "nineteen", finishedAt: "2026-12-30T11:39:28.000Z", assistantTurns: 19 },
  ])
  assert.equal(byTurns.fifteen.status, "matched")
  assert.equal(byTurns.fifteen.record.assistantTurns, 15)
  assert.equal(byTurns.nineteen.record.assistantTurns, 19)

  const anchorRecords = [
    { recorded_at: "2026-12-30T11:39:26Z", session_id: "sid-b", verdict: "pass" },
    { recorded_at: "2026-12-30T11:39:28Z", session_id: "sid-a", verdict: "pass" },
  ]
  const { candidates } = matchRemoteQualityRecord(anchorRecords, { finishedAt: "2026-12-30T11:39:27.900Z" })
  const anchored = matchRemoteQualityBatch(candidates, [
    { id: "a", sessionId: "sid-a", finishedAt: "2026-12-30T11:39:27.900Z" },
    { id: "b", sessionId: "sid-b", finishedAt: "2026-12-30T11:39:27.900Z" },
  ])
  assert.equal(anchored.a.record.recordedAt, "2026-12-30T11:39:28Z")
  assert.equal(anchored.b.record.recordedAt, "2026-12-30T11:39:26Z")

  const invalid = matchRemoteQualityBatch([schema], [{ id: "bad", finishedAt: "not-a-date" }])
  assert.equal(invalid.bad.status, "invalid")
  const missing = matchRemoteQualityBatch([schema], [{ id: "late", finishedAt: "2026-12-30T12:00:00.000Z" }])
  assert.equal(missing.late.status, "missing")
})

test("checkRemoteQuality 的 minRequestMs 在剩余时间不足时不发注定超时的请求", async () => {
  let requests = 0
  const result = await checkRemoteQuality({
    sessionId: "session-min-request",
    model: "pirten-longrun/gpt-6.3-astra",
    finishedAt: "2026-12-29T13:36:58.419Z",
    timeoutMs: 5_000,
    minRequestMs: 1_000,
    deadlineMs: 1_500,
    now: () => 1_000,
    fetchReport: async () => {
      requests++
      return { records: [] }
    },
  })
  assert.equal(requests, 0)
  assert.equal(result.attempts, 0)
  assert.equal(result.ok, false)
  assert.equal(result.status, "error")
  assert.match(result.reasons.join("; "), /timed out/)

  let polled = 0
  let nowMs = 1_000
  const waited = await checkRemoteQuality({
    sessionId: "session-min-request-ok",
    model: "pirten-longrun/gpt-6.3-astra",
    finishedAt: "2026-12-29T13:36:58.419Z",
    timeoutMs: 5_000,
    minRequestMs: 1_000,
    pollIntervalMs: 1_000,
    now: () => nowMs,
    sleepImpl: async (ms) => { nowMs += ms },
    fetchReport: async () => {
      polled++
      if (polled === 1) return { records: [] }
      return { records: [{ recorded_at: "2026-12-29T13:36:58Z", verdict: "pass" }] }
    },
  })
  assert.equal(polled, 2)
  assert.equal(waited.ok, true)

  const lastReport = await checkRemoteQuality({
    finishedAt: "2026-12-29T13:36:58.419Z",
    timeoutMs: 1_500,
    minRequestMs: 1_000,
    pollIntervalMs: 1_000,
    now: () => nowMs,
    sleepImpl: async (ms) => { nowMs += ms },
    fetchReport: async () => ({ records: [
      { recorded_at: "2026-12-29T13:36:58Z", verdict: "pass" },
      { recorded_at: "2026-12-29T13:36:59Z", verdict: "pending" },
    ] }),
  })
  assert.equal(lastReport.attempts, 1)
  assert.equal(lastReport.status, "ambiguous")
  assert.equal(lastReport.candidates.length, 2)
})

test("checkRemoteQuality 轮询到 pass，遇 fail 或缺失失败，非 Pirten 跳过", async () => {
  const reports = [
    { records: [] },
    {
      records: [{
        recorded_at: "2026-12-29T13:36:58Z",
        judged_at: "2026-12-29T13:36:59Z",
        verdict: "pass",
        user_turns: 4,
        assistant_turns: 18,
        retract_token: "hidden",
      }],
    },
  ]
  let pollIndex = 0
  let nowMs = 1_000
  const passed = await checkRemoteQuality({
    sessionId: "session-pass",
    model: "pirten-longrun/gpt-6.3-astra",
    finishedAt: "2026-12-29T13:36:58.419Z",
    timeoutMs: 5_000,
    pollIntervalMs: 100,
    now: () => nowMs,
    sleepImpl: async (ms) => { nowMs += ms },
    fetchReport: async () => reports[Math.min(pollIndex++, reports.length - 1)],
  })
  assert.equal(passed.ok, true)
  assert.equal(passed.status, "pass")
  assert.equal(passed.attempts, 2)
  assert.equal(passed.record.assistantTurns, 18)
  assert.equal(JSON.stringify(passed).includes("retract_token"), false)

  let failCalls = 0
  const failed = await checkRemoteQuality({
    sessionId: "session-fail",
    model: "pirten-longrun/gpt-6.3-astra",
    finishedAt: "2026-12-29T13:36:58.419Z",
    timeoutMs: 5_000,
    pollIntervalMs: 100,
    now: () => nowMs,
    sleepImpl: async () => {},
    fetchReport: async () => {
      failCalls++
      return {
        records: [{
          recorded_at: "2026-12-29T13:36:58Z",
          verdict: "fail",
          user_turns: 4,
          assistant_turns: 9,
          reason_code: "short_trajectory",
          reason_label: "助手回复不足",
          reason_hint: "补充完整轮次",
        }],
      }
    },
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.status, "fail")
  assert.equal(failCalls, 1)
  assert.match(failed.reasons.join("; "), /助手回复不足/)

  const missing = await checkRemoteQuality({
    sessionId: "session-missing",
    model: "pirten-longrun/gpt-6.3-astra",
    finishedAt: "2026-12-29T13:36:58.419Z",
    timeoutMs: 0,
    fetchReport: async () => ({ records: [] }),
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.status, "missing")

  let authAttempts = 0
  const authFailed = await checkRemoteQuality({
    sessionId: "session-auth",
    model: "pirten-longrun/gpt-6.3-astra",
    finishedAt: "2026-12-29T13:36:58.419Z",
    timeoutMs: 5_000,
    pollIntervalMs: 100,
    sleepImpl: async () => {},
    fetchReport: async () => {
      authAttempts++
      throw new Error("Pirten quality API authentication failed (HTTP 401): expired")
    },
  })
  assert.equal(authFailed.ok, false)
  assert.equal(authAttempts, 1)

  const skipped = await checkRemoteQuality({
    sessionId: "session-other",
    model: "openkodo/deepseek-v4.1-flash-1214",
    finishedAt: "2026-12-29T13:36:58.419Z",
    fetchReport: async () => { throw new Error("must not fetch for non-Pirten model") },
  })
  assert.equal(skipped.ok, true)
  assert.equal(skipped.applicable, false)
  assert.equal(skipped.status, "skipped")
})

test("checkRemoteQuality 在 finishedAt 无法解析时返回 invalid 且不读取报告", async () => {
  let fetchCalls = 0
  const result = await checkRemoteQuality({
    model: "pirten-longrun/gpt-6.3-astra",
    finishedAt: "not-a-date",
    timeoutMs: 0,
    fetchReport: async () => {
      fetchCalls++
      throw new Error("remote report unavailable")
    },
  })
  assert.equal(fetchCalls, 0)
  assert.equal(result.ok, false)
  assert.equal(result.status, "invalid")
  assert.equal(result.attempts, 0)
  assert.equal(result.record, null)
  assert.equal(result.verdict, null)
  assert.equal(result.matchDeltaMs, null)
})

test("缺少收尾时间与无效时间统一为 invalid", async () => {
  const result = await checkRemoteQuality({ fetchReport: () => assert.fail("不应读取报告") })
  assert.equal(result.status, "invalid")
  assert.equal(result.attempts, 0)
})

test("远程结算晚于轮询或任务截止时间时拒绝迟到的 pass", async () => {
  for (const options of [{ timeoutMs: 50 }, { timeoutMs: 0, deadlineMs: 50 }]) {
    let time = 0
    const result = await checkRemoteQuality({
      ...options,
      finishedAt: 0,
      now: () => time,
      fetchReport: async () => {
        time += 75
        return [{ recorded_at: new Date(0).toISOString(), verdict: "pass" }]
      },
    })
    assert.equal(result.ok, false)
    assert.equal(result.status, "error")
    assert.match(result.reasons[0], /timed out/)
    assert.equal(result.record, null)
  }
})

test("checkRemoteQuality 零等待只查询一次，分页仍受任务剩余时间约束", async () => {
  for (const deadlineMs of [null, 1500]) {
    const budgets = []
    let time = 1000
    const result = await checkRemoteQuality({
      finishedAt: "2026-12-29T13:36:58Z",
      timeoutMs: 0,
      deadlineMs,
      now: () => time,
      resolvedAuth: { token: "fixture" },
      proxy: "http://127.0.0.1:1",
      request: async (_url, { timeoutMs }) => {
        budgets.push(timeoutMs)
        time += 100
        const next_cursor = budgets.length === 1 ? "next" : ""
        return { status: 0, httpStatus: 200, stdout: JSON.stringify({ recent: [], next_cursor }) }
      },
    })
    assert.deepEqual(budgets, deadlineMs ? [500, 400] : [30_000, 29_900])
    assert.equal(result.attempts, 1)
    assert.equal(result.status, "missing")
  }
})

test("checkRemoteQuality 跨页同键记录撤回优先，顺序无关，普通重复记录仍通过", async () => {
  const finishedAt = "2026-12-29T13:36:58Z"
  const pass = { recorded_at: finishedAt, verdict: "pass" }
  const retracted = { ...pass, retracted: true }
  for (const [first, second, expected] of [
    [pass, pass, "pass"],
    [pass, retracted, "retracted"],
    [retracted, pass, "retracted"],
  ]) {
    const result = await checkRemoteQuality({
      finishedAt,
      timeoutMs: 0,
      resolvedAuth: { token: "fixture" },
      proxy: "http://127.0.0.1:1",
      request: (url) => {
        const page = url.includes("cursor=next")
          ? { recent: [second] }
          : { recent: [first], next_cursor: "next" }
        return { status: 0, httpStatus: 200, stdout: JSON.stringify(page) }
      },
    })
    assert.equal(result.status, expected)
    assert.equal(result.ok, expected === "pass")
    assert.equal(result.record.retracted, expected === "retracted")
  }
})

test("同秒同轮次的会话保留各自的记录，精确匹配区分撤回，缺少会话号则待核", async () => {
  const finishedAt = "2026-12-30T11:39:27Z"
  const shared = { recorded_at: finishedAt, verdict: "pass", user_turns: 2, assistant_turns: 15 }
  const recent = [
    { ...shared, session_id: "a", retracted: true },
    { ...shared, session_id: "b" },
  ]
  const check = sessionId => checkRemoteQuality({
    sessionId, finishedAt, timeoutMs: 0,
    fetchReport: async () => ({ recent }),
  })
  const unbound = await check("")
  assert.equal(unbound.status, "ambiguous")
  assert.equal(unbound.candidates.length, 2)
  const a = await check("a")
  const b = await check("b")
  assert.equal(a.status, "retracted")
  assert.equal(a.record.session_id, "a")
  assert.equal(b.status, "pass")
  assert.equal(b.record.session_id, "b")
  const unrelated = await check("c")
  assert.equal(unrelated.status, "missing")
  assert.equal(unrelated.ok, false)
  const withAnonymous = matchRemoteQualityBatch([recent[1], shared], [
    { id: "b", sessionId: "b", finishedAt },
    { id: "c", sessionId: "c", finishedAt },
  ])
  assert.equal(withAnonymous.b.record.session_id, "b")
  assert.equal(withAnonymous.c.status, "matched")
  assert.equal(withAnonymous.c.record.session_id, undefined)
})

test("同秒记录缺少轮数时，轮询摘要与原记录都保留分配歧义", async () => {
  const finishedAt = "2026-12-30T11:39:27Z"
  const queries = [
    { id: "first", finishedAt, assistantTurns: 13, userTurns: 2 },
    { id: "second", finishedAt, assistantTurns: 17, userTurns: 4 },
  ]
  for (const counts of [{ assistant_turns: 15 }, { user_turns: 3 }]) {
    const records = [
      { recorded_at: finishedAt, verdict: "pass", ...counts },
      { recorded_at: finishedAt, verdict: "fail" },
    ]
    const poll = await checkRemoteQuality({ finishedAt, timeoutMs: 0, fetchReport: async () => records })
    assert.equal(poll.status, "ambiguous")
    for (const input of [records, poll.candidates]) {
      const batch = matchRemoteQualityBatch(input, queries)
      assert.equal(batch.first.status, "ambiguous")
      assert.equal(batch.second.status, "ambiguous")
    }
  }
})

test("checkRemoteQuality 接受时间戳零值", async () => {
  const result = await checkRemoteQuality({
    finishedAt: 0,
    timeoutMs: 0,
    fetchReport: async () => [{ recorded_at: new Date(0).toISOString(), verdict: "pass" }],
  })
  assert.equal(result.status, "pass")
  assert.equal(result.finishedAt, 0)
})

test("checkRemoteQuality 首轮 pending 后只返回最新一轮的匹配结果", async () => {
  const first = { recorded_at: "2026-12-29T13:36:58Z", verdict: "pending" }
  const second = { ...first, recorded_at: "2026-12-29T13:36:59Z" }
  const poll = async (records) => {
    let nowMs = 0
    const result = await checkRemoteQuality({
      finishedAt: "2026-12-29T13:36:58.419Z",
      timeoutMs: 200,
      pollIntervalMs: 100,
      now: () => nowMs,
      sleepImpl: async (ms) => { nowMs += ms },
      fetchReport: async () => ({ records: nowMs === 0 ? [first] : records }),
    })
    assert.equal(result.attempts, 2)
    assert.equal(result.ok, false)
    return result
  }

  const pending = await poll([second])
  assert.equal(pending.status, "pending")
  assert.equal(pending.verdict, "pending")
  assert.equal(pending.record.recordedAt, second.recorded_at)
  assert.equal(pending.matchDeltaMs, 581)

  const ambiguous = await poll([first, second])
  assert.equal(ambiguous.status, "ambiguous")
  const missing = await poll([])
  assert.equal(missing.status, "missing")
  for (const result of [ambiguous, missing]) {
    assert.equal(result.verdict, null)
    assert.equal(result.record, null)
    assert.equal(result.matchDeltaMs, null)
  }
})

test("checkRemoteQuality 离线会话核对跳过登录、代理与网络，只接受唯一匹配", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-offline-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const qualityFile = join(dir, "quality.json")
  const finishedAt = "2026-12-29T13:36:58Z"
  const pass = { recorded_at: finishedAt, verdict: "pass" }
  const check = () => checkRemoteQuality({
    sessionId: "offline", model: "pirten", finishedAt, timeoutMs: 0, qualityFile,
    authTokenFile: join(dir, "missing-token.txt"), browserCreds: false,
    env: { get HTTP_PROXY() { assert.fail("离线核对不应读取代理") } },
    request: () => assert.fail("离线核对不应发起请求"),
  })

  await writeFile(qualityFile, JSON.stringify({ records: [pass] }))
  const matched = await check()
  assert.equal(matched.status, "pass", matched.reasons.join("; "))
  assert.equal(matched.matchDeltaMs, 0)

  await writeFile(qualityFile, JSON.stringify({ records: [pass, { ...pass, verdict: "pending" }] }))
  const ambiguous = await check()
  assert.equal(ambiguous.status, "ambiguous")
  assert.equal(ambiguous.ok, false)
})

test("checkRemoteQuality 临时多条记录时等到唯一匹配，超时仍歧义则拒绝", async () => {
  const finishedAt = "2026-12-29T13:36:58Z"
  const pass = { recorded_at: finishedAt, verdict: "pass" }
  const both = [pass, { ...pass, verdict: "pending" }]
  for (const records of [[pass], both]) {
    let time = 0
    const result = await checkRemoteQuality({
      finishedAt, timeoutMs: 200, pollIntervalMs: 100,
      now: () => time,
      sleepImpl: async ms => { time += ms },
      fetchReport: async () => time === 0 ? both : records,
    })
    assert.equal(result.attempts, 2)
    assert.equal(result.status, records === both ? "ambiguous" : "pass")
    assert.equal(result.ok, records !== both)
  }
})

test("checkRemoteQuality 轮询指数退避且不越过总超时", async () => {
  let nowMs = 0
  const sleeps = []
  const result = await checkRemoteQuality({
    sessionId: "session-backoff",
    model: "pirten-longrun/gpt-6.3-astra",
    finishedAt: "2026-12-29T13:36:58.419Z",
    timeoutMs: 10_000,
    pollIntervalMs: 1_000,
    now: () => nowMs,
    sleepImpl: async (ms) => {
      sleeps.push(ms)
      nowMs += ms
    },
    fetchReport: async () => ({ records: [] }),
  })
  assert.equal(result.ok, false)
  assert.equal(result.status, "missing")
  assert.equal(result.attempts, 4)
  assert.deepEqual(sleeps, [1_000, 2_000, 4_000, 3_000])
  assert.equal(nowMs, 10_000)
})

test("pirten-quality CLI 参数解析与校验", () => {
  const parsed = parseCliArgs(["--json", "--session", "abc", "--wait-ms", "1000", "--no-browser-creds"])
  assert.equal(parsed.json, true)
  assert.equal(parsed.session, "abc")
  assert.equal(parsed.waitMs, 1_000)
  assert.equal(parsed.browserCreds, false)
  assert.throws(() => parseCliArgs(["--wait-ms", "-1"]), /non-negative/)
  assert.throws(() => parseCliArgs(["--unknown"]), /Unknown option/)
})

test("pirten-quality 等待时间参数 --wait-ms 只接受非负安全整数，0 表示单次检查", () => {
  for (const ms of [0, 1500, Number.MAX_SAFE_INTEGER]) {
    assert.equal(parseCliArgs(["--wait-ms", String(ms)]).waitMs, ms)
  }
  assert.throws(() => parseCliArgs(["--wait-ms"]), /--wait-ms/)
  for (const value of ["", "   ", "1.0", "1.5", "-1", "Infinity", "9007199254740992"]) {
    assert.throws(() => parseCliArgs(["--wait-ms", value]), /--wait-ms/, JSON.stringify(value))
  }
})

test("--locate 按卡片四项筛选，按录制秒反查进行中的 Pirten 会话，保留歧义", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "pirten-locate-"))
  t.after(() => rm(home, { recursive: true, force: true }))
  const report = join(home, "quality.json")
  const record = {
    verdict: "pending", deadline: "2026-12-30T16:30:59Z", recorded_at: "2026-12-29T16:25:09Z",
    user_turns: 6, assistant_turns: 15, all_reasons: [{ label: "助手的回复中途结束了" }],
  }
  const args = ["--locate", "--status", "判定中", "--deadline", "2026-12-31 00:30+08:00",
    "--user-turns", "6", "--assistant-turns", "15", "--quality-file", report, "--codex-home", home, "--json"]
  const lookup = async (argv = args) => {
    let output = ""
    const { exitCode } = await runCli(argv, { stdout: text => { output += text } })
    return { exitCode, ...JSON.parse(output) }
  }
  const writeSession = async (folder, id, model) => {
    const dir = join(home, folder)
    await mkdir(dir, { recursive: true })
    const rows = [
      { type: "session_meta", payload: { id, thread_source: "user" } },
      { type: "token_usage_record", timestamp: "2026-12-29T16:25:08.696Z", payload: { model, session_id: id } },
      { type: "event_msg", timestamp: "2026-12-29T16:40:00Z", payload: { type: "task_complete" } },
    ]
    await writeFile(join(dir, id + ".jsonl"), rows.map(row => JSON.stringify(row)).join("\n"))
  }
  await writeFile(report, JSON.stringify({ records: [record, { ...record, verdict: "pass" },
    { ...record, user_turns: 5 }, { ...record, assistant_turns: 16 }, { ...record, deadline: "2026-12-30T16:31:00Z" }] }))
  await writeSession("sessions", "first", "pirten-longrun/gpt-6.3-astra")
  await writeSession("sessions", "other-model", "auto/deepseek-v4.1-flash")
  const found = await lookup()
  assert.equal(found.exitCode, 1)
  assert.equal(found.status, "ambiguous")
  assert.equal(found.sessionId, null)
  assert.equal(found.candidates[0].sessionId, "first")
  assert.equal(found.records[0].reasonLabel, "助手的回复中途结束了")
  assert.equal(found.candidates[0].deltaMs, 304)
  await writeSession("archived_sessions", "second", "pirten/gpt-6.3-astra")
  const collision = await lookup()
  assert.equal(collision.status, "ambiguous")
  assert.equal(collision.sessionId, null)
  assert.equal(collision.candidates.length, 2)
  assert.equal(collision.exitCode, 1)
  const missed = await lookup(args.map(value => value === "6" ? "42" : value))
  assert.equal(missed.status, "missing")
  assert.equal(missed.exitCode, 1)
  await writeFile(report, JSON.stringify({ recent: [record, { ...record, recorded_at: "2026-12-29T16:25:10Z" }] }))
  const duplicate = await lookup()
  assert.equal(duplicate.status, "ambiguous")
  assert.equal(duplicate.records.length, 2)
  assert.equal(duplicate.sessionId, null)
})

test("--locate 用结算时间筛选不计入卡片，仍用录制时间匹配本地会话", async t => {
  const home = await mkdtemp(join(tmpdir(), "pirten-settled-"))
  t.after(() => rm(home, { recursive: true, force: true }))
  const file = join(home, "quality.json")
  const card = {
    verdict: "covered", reason_code: "unverified_history", user_turns: 10, assistant_turns: 17,
    recorded_at: "2026-12-29T16:12:59Z", judged_at: "2026-12-29T16:13:03Z",
  }
  await writeFile(file, JSON.stringify({ records: [card, { ...card, user_turns: 4, assistant_turns: 15 },
    { ...card, judged_at: "2026-12-29T16:14:00Z" }, { ...card, verdict: "pass" }] }))
  await mkdir(join(home, "sessions"))
  const rows = [
    { type: "session_meta", payload: { id: "original" } },
    { type: "token_usage_record", timestamp: "2026-12-29T16:12:58.466Z", payload: { model: "pirten/gpt-6.3-astra" } },
    { type: "event_msg", timestamp: "2026-12-29T16:12:58.676Z", payload: { type: "task_complete" } },
  ]
  await writeFile(join(home, "sessions", "original.jsonl"), rows.map(row => JSON.stringify(row)).join("\n"))
  const args = ["--locate", "--status", "不计入", "--judged-at", "2026-12-30 00:13+08:00",
    "--user-turns", "10", "--assistant-turns", "17", "--quality-file", file, "--codex-home", home]
  let output = ""
  const { result, exitCode } = await runCli(args, { stdout: text => { output += text } })
  assert.equal(exitCode, 0)
  assert.equal(result.sessionId, "original")
  assert.equal(result.records[0].reasonCode, "unverified_history")
  assert.equal(result.candidates[0].deltaMs, 324)
  assert.match(output, /结算=2026-12-29T16:13:03Z/)
  assert.match(output, /早于录制324ms/)
  const later = [
    { type: "session_meta", payload: { id: "other" } },
    { ...rows[1], timestamp: "2026-12-29T16:13:00.745Z" },
  ]
  await writeFile(join(home, "sessions", "other.jsonl"), later.map(row => JSON.stringify(row)).join("\n"))
  const collision = await runCli(args, { stdout: text => { output += text } })
  assert.equal(collision.result.status, "ambiguous")
  assert.match(output, /晚于录制1745ms/)
  assert.throws(() => parseCliArgs([...args, "--recorded-at", card.recorded_at]), /--judged-at/)
})

test("--locate 旧卡已消失时只列出截止前 24 小时的本地快照，不认定远端判定", async t => {
  const home = await mkdtemp(join(tmpdir(), "pirten-local-"))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, "sessions"))
  const report = join(home, "quality.json")
  await writeFile(report, "[]")
  const user = { type: "response_item", payload: { type: "message", role: "user", content: "核实变更" } }
  const usage = { type: "token_usage_record", payload: { model: "pirten-longrun/gpt-6.3-astra" } }
  const rows = [
    { type: "session_meta", payload: { id: "resumed" } },
    user,
    { ...usage, timestamp: "2026-12-29T16:44:57Z" },
    { ...usage, timestamp: "2026-12-29T16:45:08.918Z" },
    user,
    { ...usage, timestamp: "2026-12-29T16:46:00Z" },
  ]
  await writeFile(join(home, "sessions", "resumed.jsonl"), rows.map(row => JSON.stringify(row)).join("\n"))
  const args = ["--locate", "--status", "判定中", "--deadline", "2026-12-31 00:45+08:00",
    "--user-turns", "1", "--assistant-turns", "2", "--quality-file", report, "--codex-home", home]
  let output = ""
  const { result, exitCode } = await runCli(args, { stdout: text => { output += text } })
  assert.equal(exitCode, 1)
  assert.equal(result.status, "missing")
  assert.equal(result.sessionId, null)
  assert.equal(result.candidates.length, 1)
  assert.equal(result.candidates[0].sessionId, "resumed")
  assert.equal(result.candidates[0].userTurns, 1)
  assert.equal(result.candidates[0].calls, 2)
  assert.match(output, /仅本地候选/)
  assert.match(output, /用户1轮.*调用2次/)
})

test("--locate 拒绝无效时间、轮数及与正向核对混用", () => {
  const args = ["--locate", "--status", "pending", "--user-turns", "6", "--assistant-turns", "15"]
  assert.throws(() => parseCliArgs([...args, "--deadline", "2026-02-30 00:30"]), /--deadline/)
  assert.throws(() => parseCliArgs([...args, "--recorded-at", "2026-12-30 00:30", "--user-turns", "-1"]), /--user-turns/)
  assert.throws(() => parseCliArgs([...args, "--recorded-at", "2026-12-30 00:30", "--session", "id"]), /--session/)
})

test("pirten-quality --session 读取最终 task_complete 并在坏令牌文件上快速失败", async () => {
  const home = await mkdtemp(join(tmpdir(), "pirten-quality-cli-"))
  const sid = "01a2c1f5-e5a0-7bd1-a102-20641531bdce"
  const dir = join(home, "sessions", "2026", "12", "29")
  try {
    await mkdir(dir, { recursive: true })
    const rows = [
      { timestamp: "2026-12-29T10:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: sid, thread_source: "user" } },
      { timestamp: "2026-12-29T10:00:01.000Z", ordinal: 1, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "审查当前仓库" }] } },
      ...Array.from({ length: 15 }, (_, index) => ({
        timestamp: `2026-12-29T10:00:${String(2 + index).padStart(2, "0")}.000Z`,
        ordinal: 2 + index,
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `结论 ${index + 1}` }] },
      })),
      { timestamp: "2026-12-29T10:00:20.000Z", ordinal: 17, type: "event_msg", payload: { type: "task_complete" } },
      { timestamp: "2026-12-29T10:00:24.500Z", ordinal: 18, type: "event_msg", payload: { type: "task_complete" } },
    ]
    const file = join(dir, `rollout-2026-12-29T10-00-00-${sid}.jsonl`)
    await writeFile(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
    assert.equal(inspectSessionRows(rows).segments.at(-1).finishedAt, "2026-12-29T10:00:24.500Z")

    let output = ""
    const startedAt = Date.now()
    const result = await runCli([
      "--session", sid,
      "--codex-home", home,
      "--auth-token-file", join(home, "missing-token.txt"),
      "--wait-ms", "5000",
      "--json",
    ], { stdout: (text) => { output += text } })
    assert.equal(result.exitCode, 1)
    assert.ok(Date.now() - startedAt < 1_500)
    assert.match(output, /cannot read Pirten auth_token file/)
    assert.equal(JSON.parse(output).local.assistantTurns, 15)
    assert.equal(result.result.status, "error")
    assert.equal(result.result.finishedAt, "2026-12-29T10:00:24.500Z")

    const snapshot = join(home, "quality.json")
    await writeFile(snapshot, JSON.stringify([{ recorded_at: result.result.finishedAt, verdict: "pass" }]))
    const resumed = [...rows.slice(0, 3), { type: "event_msg", payload: { type: "task_started" } }, ...rows.slice(1)]
    await writeFile(file, resumed.map(row => JSON.stringify(row)).join("\n"))
    output = ""
    await runCli(["--session", sid, "--codex-home", home, "--quality-file", snapshot, "--json"], {
      stdout: text => { output += text },
    })
    const { local } = JSON.parse(output)
    assert.equal(local.status, "complete")
    assert.equal(local.recoveredSegments, 1)
    assert.equal(local.assistantTurns, 16)

    delete rows.at(-1).timestamp
    await writeFile(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
    await assert.rejects(runCli([
      "--session", sid, "--codex-home", home, "--auth-token-file", join(home, "missing-token.txt"),
    ], { stdout: () => {} }), /task_complete/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("LocalStorage 空串值不会误解为有效 token，截断尾批不丢弃前置记录，且支持 data.records", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-ls-edge-"))
  try {
    const leveldb = join(dir, "Chrome", "Default", "Local Storage", "leveldb")
    await mkdir(leveldb, { recursive: true })
    const key = Buffer.from("_https://free.pirten.com\x00\x01auth_token", "utf8")

    // 1. Valid batch followed by a truncated trailing WriteBatch (13 bytes: seq+count+tag, missing varint)
    const validBatch = Buffer.concat([
      Buffer.alloc(8), // seq 0
      Buffer.from([1, 0, 0, 0]), // count 1
      Buffer.from([1]), // Put
      Buffer.from(encodeVarint(key.length)),
      key,
      Buffer.from(encodeVarint(1)),
      Buffer.from([0x01]), // empty Latin-1 string ""
    ])
    const truncatedBatch = Buffer.concat([
      Buffer.from([2, 0, 0, 0, 0, 0, 0, 0]),
      Buffer.from([1, 0, 0, 0]),
      Buffer.from([1]), // tag with no keyLength varint
    ])
    const makeRecord = (type, payload) => {
      const hdr = Buffer.alloc(7)
      hdr.writeUInt16LE(payload.length, 4)
      hdr[6] = type
      return Buffer.concat([hdr, payload])
    }
    const logBuf = Buffer.concat([makeRecord(1, validBatch), makeRecord(1, truncatedBatch)])
    const entries = readLogEntries(logBuf)
    assert.equal(entries.length, 1)

    await writeFile(join(leveldb, "000001.log"), logBuf)
    const token = readBrowserAuthToken({
      roots: [{ browser: "Chrome", root: join(dir, "Chrome") }],
      platform: "win32",
    })
    assert.equal(token, null)

    // 2. Fragmented WAL record crossing a padded 32KB block boundary (remaining < 7 bytes)
    const padSize = 32768 - 4
    const firstPayload = validBatch.subarray(0, 8)
    const lastPayload = validBatch.subarray(8)
    const firstRec = makeRecord(2, firstPayload) // FIRST
    const padFillerLen = padSize - firstRec.length - 7
    const padRec = makeRecord(3, Buffer.alloc(padFillerLen)) // MIDDLE filler? Better: put full dummy record first to land near 32764
    // Build: dummy FULL record that leaves exactly 4 bytes before 32768 after a FIRST record
    const dummyTarget = 32768 - 4 - firstRec.length - 7
    const dummyRec = makeRecord(1, Buffer.alloc(dummyTarget))
    const fragLog = Buffer.concat([
      dummyRec,
      firstRec,
      Buffer.alloc(4), // 4-byte block trailer (< 7 bytes)
      makeRecord(4, lastPayload), // LAST in next block
    ])
    assert.equal(readLogEntries(fragLog).length, 1)
    assert.ok(padRec.length > 0)

    // 3. fetchPirtenQuality accepts `records` field in HTTP response
    const report = await fetchPirtenQuality(
      { authToken: "tok_test", proxy: "http://127.0.0.1:8080" },
      async () => ({
        status: 0,
        httpStatus: 200,
        stdout: JSON.stringify({ records: [{ id: "r1", recorded_at: "2026-12-30T00:00:00Z", verdict: "pass" }] }),
        stderr: "",
        error: null,
        timedOut: false,
      }),
    )
    assert.equal(report.records.length, 1)
    assert.equal(report.records[0].id, "r1")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("多浏览器 Profile 发现、--browser-profile 筛选与 --all-accounts 聚合质量核对", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pirten-multi-profile-"))
  try {
    const nowSeconds = Math.floor(Date.now() / 1000)
    const makeJwt = (sub, iat) => [
      Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
      Buffer.from(JSON.stringify({ sub, iat, exp: nowSeconds + 3600 })).toString("base64url"),
      "sig",
    ].join(".")
    const tokenA = makeJwt("user-a", nowSeconds - 10)
    const tokenB = makeJwt("user-b", nowSeconds - 20)

    const writeProfileToken = async (profile, token) => {
      const leveldb = join(dir, "Chrome", profile, "Local Storage", "leveldb")
      await mkdir(leveldb, { recursive: true })
      const key = Buffer.from("_https://free.pirten.com\x00\x01auth_token", "utf8")
      const val = Buffer.concat([Buffer.from([0x01]), Buffer.from(token, "utf8")])
      const batch = Buffer.concat([
        Buffer.alloc(8),
        Buffer.from([1, 0, 0, 0]),
        Buffer.from([1]),
        Buffer.from(encodeVarint(key.length)),
        key,
        Buffer.from(encodeVarint(val.length)),
        val,
      ])
      const hdr = Buffer.alloc(7)
      hdr.writeUInt16LE(batch.length, 4)
      hdr[6] = 1
      await writeFile(join(leveldb, "000001.log"), Buffer.concat([hdr, batch]))
    }

    await writeFile(join(dir, "Chrome", "Last Version"), "159.0.0.0").catch(async () => {
      await mkdir(join(dir, "Chrome"), { recursive: true })
      await writeFile(join(dir, "Chrome", "Last Version"), "159.0.0.0")
    })
    await writeProfileToken("Default", tokenA)
    await writeProfileToken("Profile 1", tokenB)

    const roots = [{ browser: "Chrome", root: join(dir, "Chrome") }]
    const allTokens = readAllBrowserAuthTokens({ roots, platform: "win32", now: nowSeconds * 1000 })
    assert.equal(allTokens.length, 2)
    assert.equal(allTokens[0].profile, "Default")
    assert.equal(allTokens[1].profile, "Profile 1")

    const onlyP1 = resolvePirtenAuthToken({
      browserRoots: roots,
      browserProfile: "Profile 1",
      env: {},
      now: nowSeconds * 1000,
    })
    assert.equal(onlyP1.token, tokenB)
    assert.equal(onlyP1.source, "browser:Chrome/Profile 1")

    const resolvedAll = resolveAllPirtenAuthTokens({
      browserRoots: roots,
      allAccounts: true,
      env: {},
      now: nowSeconds * 1000,
    })
    assert.equal(resolvedAll.length, 2)

    const mockReq = async (_url, { token }) => {
      if (token === tokenA) {
        return {
          status: 0,
          httpStatus: 200,
          stdout: JSON.stringify({
            summary: { passed: 2, judged: 2, failed: 0, in_progress: 0, pass_rate_pct: 100 },
            recent: [{ recorded_at: "2026-12-30T01:00:00Z", verdict: "pass", user_turns: 2, assistant_turns: 16 }],
          }),
          stderr: "",
          error: null,
          timedOut: false,
        }
      }
      return {
        status: 0,
        httpStatus: 200,
        stdout: JSON.stringify({
          summary: { passed: 1, judged: 2, failed: 1, in_progress: 0, pass_rate_pct: 50 },
          recent: [{ recorded_at: "2026-12-30T02:00:00Z", verdict: "pass", user_turns: 3, assistant_turns: 20 }],
        }),
        stderr: "",
        error: null,
        timedOut: false,
      }
    }

    const combined = await fetchPirtenQuality({
      browserRoots: roots,
      allAccounts: true,
      env: {},
      proxy: "http://127.0.0.1:8080",
      now: nowSeconds * 1000,
    }, mockReq)
    assert.equal(combined.accounts.length, 2)
    assert.equal(combined.records.length, 2)
    assert.equal(combined.summary.passed, 3)
    assert.equal(combined.summary.judged, 4)
    assert.equal(combined.summary.pass_rate_pct, 75)

    // checkRemoteQuality across all accounts matches the session from Profile 1 and reports accountSource
    const matchB = await checkRemoteQuality({
      finishedAt: "2026-12-30T02:00:00.500Z",
      model: "pirten-longrun/gpt-6.3-astra",
      browserRoots: roots,
      allAccounts: true,
      env: {},
      proxy: "http://127.0.0.1:8080",
      timeoutMs: 0,
      now: () => nowSeconds * 1000,
      request: mockReq,
    })
    assert.equal(matchB.ok, true)
    assert.equal(matchB.status, "pass")
    assert.equal(matchB.record.accountSource, "browser:Chrome/Profile 1")

    const parsedCli = parseCliArgs([
      "--all-accounts",
      "--browser-profile", "Profile 1",
      "--key", "182b",
      "--map-accounts",
      "--days", "7",
      "--auth-token-file", "a.txt",
      "--auth-token-file", "b.txt",
    ])
    assert.equal(parsedCli.allAccounts, true)
    assert.equal(parsedCli.browserProfile, "Profile 1")
    assert.equal(parsedCli.key, "182b")
    assert.equal(parsedCli.mapAccounts, true)
    assert.equal(parsedCli.days, 7)
    assert.equal(parsedCli.authTokenFiles.length, 2)

    assert.equal(
      resolveProfileForKey("API key …182B", { accountProfiles: { "182b": "Chrome/Profile 3" } }).profile,
      "Chrome/Profile 3",
    )
    assert.throws(
      () => resolveProfileForKey("9999", { accountProfiles: { "182b": "Chrome/Profile 3" } }),
      /no mapped browser profile/,
    )

    const corr = correlateAccountsFromUsage({
      accounts: [{ user: "API key …182b", active: true, on: true }, { user: "API key …9999", active: false, on: true }],
      usageCsv: [
        "time,duration_ms,status,provider,provider_account",
        "2026-12-30T01:00:00Z,500,200,pirten-longrun,API key …182b",
      ].join("\n"),
      records: [
        { recorded_at: "2026-12-30T01:00:00.800Z", account_source: "browser:Chrome/Profile 3" },
      ],
    })
    assert.equal(corr.complete, false)
    assert.deepEqual(corr.suggestedAccountProfiles, { "182b": "Chrome/Profile 3" })
    assert.deepEqual(corr.unmappedKeys, ["9999"])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
