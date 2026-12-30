import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  createRoutingGroupCatalog,
  parseRoutingGroupCatalog,
  routingGroupCatalogScript,
  routingGroupCatalogUrl,
} from "../src/routing-groups.mjs"

test("routing catalog URL accepts loopback only", () => {
  assert.equal(routingGroupCatalogUrl("127.0.0.1:3425"), "http://127.0.0.1:3425/v1/models")
  assert.equal(routingGroupCatalogUrl("http://localhost:3425/base"), "http://localhost:3425/v1/models")
  assert.equal(routingGroupCatalogUrl("[::1]:3425"), "http://[::1]:3425/v1/models")
  assert.equal(routingGroupCatalogUrl("127.1.2.3:3425"), "http://127.1.2.3:3425/v1/models")
  for (const value of ["", "https://example.com:3425", "localhost.example.com:3425",
    "http://127.0.0.1@example.com:3425", "file:///tmp/magpie"]) {
    assert.equal(routingGroupCatalogUrl(value), "", value)
  }
})

test("routing catalog keeps only valid group and auto references", () => {
  const parsed = parseRoutingGroupCatalog([
    { id: "group/fast", display_name: " Fast " },
    { id: "auto/flash", name: "Flash" },
    { id: "provider/model", display_name: "Not a group" },
    { id: "group/" },
    { id: "group/a/b" },
    { id: "group/<svg/onload=alert(1)>" },
    { id: "auto/bidi\u202eevil" },
    { id: "group/safe", display_name: "Safe\u202eName\u0000" },
    { id: "group/fast", display_name: "Fast 2" },
  ])
  assert.deepEqual(parsed, [
    { id: "group/fast", name: "Fast 2" },
    { id: "auto/flash", name: "Flash" },
    { id: "group/safe", name: "SafeName" },
  ])
  assert.deepEqual(parseRoutingGroupCatalog([{ id: "auto/fast" }]), [{ id: "auto/fast", name: "" }])
  assert.deepEqual(parseRoutingGroupCatalog(null), [])
})

test("generated catalog script escapes HTML and line separators", () => {
  const script = routingGroupCatalogScript([
    { id: "group/x", name: "</script>\u2028\u2029" },
  ], new Date("2026-12-30T00:00:00.000Z"))
  assert.ok(!script.includes("</script>"))
  assert.ok(script.includes("\\u003c/script>"))
  assert.ok(script.includes("\\u2028"))
  assert.ok(script.includes("\\u2029"))
  assert.match(script, /globalThis\.__LONGRUN_ROUTING_GROUPS__ = \{"version":1/)
})

test("catalog fetch writes the panel file and backs off after failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-pirten-routing-"))
  try {
    let now = 1_000_000
    const calls = []
    const catalog = createRoutingGroupCatalog({
      panelDir: dir,
      addr: "127.0.0.1:3425",
      userAgent: "test-agent/1.0",
      now: () => now,
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        return {
          ok: true,
          status: 200,
          json: async () => ([{ id: "group/fast", display_name: "Fast" }]),
        }
      },
    })
    const first = await catalog.refresh()
    assert.deepEqual(first.groups, [{ id: "group/fast", name: "Fast" }])
    assert.equal(calls[0].url, "http://127.0.0.1:3425/v1/models")
    assert.equal(calls[0].init.headers["user-agent"], "test-agent/1.0")
    assert.equal(calls[0].init.headers.accept, "application/json")
    const written = await readFile(join(dir, "routing-groups.js"), "utf8")
    assert.match(written, /group\/fast/)
    assert.match(written, /__LONGRUN_ROUTING_GROUPS__/)

    await catalog.refresh()
    assert.equal(calls.length, 1)
    now += 60_001
    await catalog.refresh()
    assert.equal(calls.length, 2)
    await catalog.refresh({ force: true })
    assert.equal(calls.length, 3)

    let remoteCalls = 0
    const remote = createRoutingGroupCatalog({
      panelDir: dir,
      addr: "https://example.com:3425",
      fetchImpl: async () => { remoteCalls++; throw new Error("must not fetch") },
    })
    assert.equal(await remote.refresh(), null)
    assert.equal(remoteCalls, 0)

    let failingCalls = 0
    let failingNow = 2_000_000
    const failing = createRoutingGroupCatalog({
      panelDir: dir,
      addr: "127.0.0.1:3425",
      now: () => failingNow,
      fetchImpl: async () => {
        failingCalls++
        throw new Error("offline")
      },
    })
    assert.equal(await failing.refresh(), null)
    assert.equal(await failing.refresh(), null)
    assert.equal(failingCalls, 1)
    failingNow += 10_001
    assert.equal(await failing.refresh(), null)
    assert.equal(failingCalls, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
