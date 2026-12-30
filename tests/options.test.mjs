import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import { runInNewContext } from "node:vm"

import {
  DEFAULT_OPTIONS,
  DEFAULT_QUALITY_REPAIR_PROMPT_PREFIX,
  DEFAULT_QUALITY_REPAIR_PROMPTS,
  formatQualityRepairPrompt,
  normalizeOptions,
  parsePirtenModel,
} from "../src/options.mjs"

test("默认压缩为本地模式，质量补全仅使用 Pirten 模型", () => {
  assert.equal(DEFAULT_OPTIONS.compactionMode, "local")
  assert.equal(DEFAULT_OPTIONS.compactionModel, "openkodo/deepseek-v4.1-flash-1214")
  assert.equal(DEFAULT_OPTIONS.compactionEffort, "")
  assert.equal(DEFAULT_OPTIONS.maxInputTokens, 200_000)
  assert.equal(DEFAULT_OPTIONS.qualityRepairModel, "pirten-longrun/gpt-6.3-astra")
  assert.equal(DEFAULT_OPTIONS.compactionPrompt, DEFAULT_OPTIONS.compactionPrompt.trim())
  assert.equal(DEFAULT_OPTIONS.qualityRepairPrompt, DEFAULT_OPTIONS.qualityRepairPrompt.trim())
  assert.equal(DEFAULT_OPTIONS.qualityRepairPromptPrefix, DEFAULT_QUALITY_REPAIR_PROMPT_PREFIX)
  assert.equal(DEFAULT_QUALITY_REPAIR_PROMPT_PREFIX, "[quality-repair]")
  assert.equal(DEFAULT_OPTIONS.silentFollowupMode, "off")
  assert.equal(DEFAULT_OPTIONS.silentFollowupIdleMs, 45_000)
  assert.equal(DEFAULT_OPTIONS.silentFollowupMinAssistants, 14)
  assert.ok(DEFAULT_QUALITY_REPAIR_PROMPTS.length >= 6)
  assert.equal(new Set(DEFAULT_QUALITY_REPAIR_PROMPTS).size, DEFAULT_QUALITY_REPAIR_PROMPTS.length)
  assert.equal(DEFAULT_OPTIONS.qualityRepairPrompt, DEFAULT_QUALITY_REPAIR_PROMPTS[0])
})

test("静默补轮次选项校验与归一化", () => {
  const sub = normalizeOptions({
    silentFollowupMode: "subagent",
    silentFollowupIdleMs: 30_000,
    silentFollowupMinAssistants: 15,
  })
  assert.equal(sub.silentFollowupMode, "subagent")
  assert.equal(sub.silentFollowupIdleMs, 30_000)
  assert.equal(sub.silentFollowupMinAssistants, 15)
  assert.equal(normalizeOptions({ silentFollowupMode: "all" }).silentFollowupMode, "all")
  assert.throws(() => normalizeOptions({ silentFollowupMode: "auto" }), /silentFollowupMode/)
  assert.throws(() => normalizeOptions({ silentFollowupIdleMs: 5 }), /silentFollowupIdleMs/)
  assert.throws(() => normalizeOptions({ silentFollowupMinAssistants: 0 }), /silentFollowupMinAssistants/)
  assert.throws(() => normalizeOptions({ silentFollowupMinAssistants: 99 }), /silentFollowupMinAssistants/)
})

test("质量补全指令池与 grep 前缀归一化校验", () => {
  const custom = normalizeOptions({
    qualityRepairPrompts: [" 只读检查一 ", "只读检查二"],
    qualityRepairPromptPrefix: " [qr-tag] ",
  })
  assert.deepEqual(custom.qualityRepairPrompts, ["只读检查一", "只读检查二"])
  assert.equal(custom.qualityRepairPrompt, "只读检查一")
  assert.equal(custom.qualityRepairPromptPrefix, "[qr-tag]")
  assert.equal(normalizeOptions({ qualityRepairPromptPrefix: "" }).qualityRepairPromptPrefix, "")
  assert.equal(formatQualityRepairPrompt("只读检查一", "[quality-repair]"), "[quality-repair] 只读检查一")
  assert.equal(formatQualityRepairPrompt("[quality-repair] 已带前缀", "[quality-repair]"), "[quality-repair] 已带前缀")
  assert.equal(formatQualityRepairPrompt("无前缀", ""), "无前缀")
  assert.throws(() => normalizeOptions({ qualityRepairPrompts: [] }), /non-empty array/)
  assert.throws(() => normalizeOptions({ qualityRepairPrompts: ["  "] }), /non-empty strings/)
  assert.throws(() => normalizeOptions({ qualityRepairPromptPrefix: "a\nb" }), /single-line/)
})

test("插件选项归一化模型并保留其他运行参数", () => {
  const normalized = normalizeOptions({
    compactionMode: "model",
    compactionModel: "openkodo/deepseek-v4.1-flash-1214",
    compactionEffort: "xhigh",
    qualityRepairModel: "gpt-6.2-sol",
    qualityRepairEffort: "high",
    redactTerms: ["SECRET_TERM"],
  })
  assert.equal(normalized.compactionModel, "openkodo/deepseek-v4.1-flash-1214")
  assert.equal(normalized.qualityRepairModel, "pirten-longrun/gpt-6.2-sol")
  assert.equal(normalized.compactionMode, "model")
  assert.equal(normalized.compactionEffort, "xhigh")
  assert.equal(normalized.qualityRepairEffort, "high")
  assert.deepEqual(normalized.redactTerms, ["SECRET_TERM"])
})

test("压缩模型接受非 Pirten 的 Magpie provider/model，质量补全模型仍只允许 Pirten", () => {
  const compact = normalizeOptions({
    compactionMode: "model",
    compactionModel: "capy/deepseek/deepseek-v4.1-flash-1214-ads",
  })
  assert.equal(compact.compactionModel, "capy/deepseek/deepseek-v4.1-flash-1214-ads")
  assert.equal(normalizeOptions({ compactionModel: "group/auto-lite" }).compactionModel, "group/auto-lite")
  for (const model of ["not-a-model", "openkodo/", "/gpt-6.2-sol", "bad model/x"]) {
    assert.throws(() => normalizeOptions({ compactionModel: model }), /Magpie model/)
  }
  for (const model of ["pirten-longrun/gpt-6.2-sol", "pirten/gpt-6.3-astra", "pirten-2/gpt-6.2-sol"]) {
    assert.throws(() => normalizeOptions({ compactionModel: model }), /non-Pirten Magpie model/)
  }
  for (const model of [
    "openkodo/deepseek-v4.1-flash-1214",
    "capy/zai/glm-5.3-flash-ads",
    "pirten-longrun/unknown-model",
    "",
  ]) {
    assert.throws(() => parsePirtenModel(model), /Pirten/)
  }
  assert.throws(() => normalizeOptions({ qualityRepairModel: "capy/deepseek-v4.1-flash-1214-ads" }), /Pirten/)
  assert.throws(() => normalizeOptions({ compactionEffort: "very high" }), /compactionEffort/)
  assert.throws(() => normalizeOptions({
    qualityRepairModel: "pirten-longrun/gpt-6.2-sol",
    qualityRepairEffort: "persistent",
  }), /qualityRepairEffort/)
  assert.throws(() => normalizeOptions({ compactionMode: "remote" }), /compactionMode/)
  assert.throws(() => normalizeOptions({ redactSecrets: "false" }), /redactSecrets/)
  assert.equal(normalizeOptions({ redactSecrets: false }).redactSecrets, false)
  assert.equal(normalizeOptions().strictAccountBinding, true)
  assert.deepEqual(normalizeOptions().accountProfiles, {})
  assert.throws(() => normalizeOptions({ strictAccountBinding: "true" }), /strictAccountBinding/)
  assert.deepEqual(
    normalizeOptions({
      accountProfiles: {
        "API key …182B": "browser:Chrome/Profile 3",
        "d124": "Chrome/Default",
      },
    }).accountProfiles,
    { "182b": "Chrome/Profile 3", d124: "Chrome/Default" },
  )
  assert.throws(() => normalizeOptions({ accountProfiles: { "sk-realkey1234": "Chrome/Default" } }), /never a full sk-/)
  assert.throws(() => normalizeOptions({ accountProfiles: { "182b": "Chrome/Profile 3", "3552": "chrome/profile 3" } }), /1-to-1/)
})

test("package.json 的 magpie.options 与代码默认值一致", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  assert.deepEqual(pkg.magpie.options, DEFAULT_OPTIONS)
})

test("LongRun 供应商面板随插件打包，选项默认值和可选模型符合运行时约束", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  const panel = pkg.magpie.panels?.find(({ slot }) => slot === "provider")
  assert.ok(panel, "缺少供应商设置面板")
  assert.ok(pkg.files.some((entry) => entry === panel.file || entry === "panel"))
  const html = await readFile(new URL(`../${panel.file}`, import.meta.url), "utf8")
  assert.ok(html.includes('src="_magpie/bridge.js"'))
  for (const key of ["compactionMode", "compactionModel", "silentFollowupMode", "qualityRepairModel", "qualityRepairEffort"]) {
    const list = html.split(`<select name="${key}">`)[1]?.split("</select>")[0]
    assert.ok(list, key)
    const values = [...list.matchAll(/<option value="([^"]+)"/g)].map((match) => match[1])
    assert.equal(values[0], DEFAULT_OPTIONS[key])
    if (key === "compactionModel") {
      assert.ok(values.length > 1)
      assert.ok(list.includes('<option value="">'))
      assert.ok(values.includes("routing-group"))
      assert.ok(html.includes('name="routingModel"'))
      assert.ok(html.includes('name="routingChoice"'))
      assert.match(html, /组内包含 Pirten provider/)
    }
    for (const value of values) {
      if (key === "compactionModel" && value === "routing-group") continue
      normalizeOptions({ [key]: value })
    }
  }
})

async function mountSettings(options, catalog) {
  const source = await readFile(new URL("../panel/settings.js", import.meta.url), "utf8")
  const fields = []
  for (const name of ["compactionMode", "compactionModel", "customModel", "routingModel", "routingChoice",
    "silentFollowupMode", "silentFollowupIdleMs", "silentFollowupMinAssistants", "qualityRepairModel",
    "qualityRepairEffort", "strictAccountBinding", "accountProfiles"]) {
    const value = name === "silentFollowupIdleMs"
      ? 45
      : name === "strictAccountBinding"
        ? "true"
        : name === "accountProfiles"
          ? ""
          : DEFAULT_OPTIONS[name] ?? ""
    fields[name] = Object.assign(new EventTarget(), {
      name, value: String(value), valueAsNumber: Number(value), reportValidity: () => true, focus() {},
    })
    fields.push(fields[name])
  }
  fields.qualityRepairEffort.querySelector = () => ({})
  fields.routingChoice.replaceChildren = (...items) => { fields.routingChoice.options = items }
  fields.routingChoice.add = option => fields.routingChoice.options.push(option)
  class Option {
    constructor(text, value) { this.text = text; this.value = value }
  }
  const panel = Object.assign(new EventTarget(), { elements: fields })
  const button = new EventTarget()
  const refreshButton = Object.assign(new EventTarget(), { disabled: false })
  const output = {}
  const status = {}
  const catalogStatus = {}
  const elements = { fieldset: panel, button, "footer button": button, output, "#compressionStatus": status,
    "#routingSettings": { hidden: true }, "#routingChoices": { hidden: true },
    "#routingCatalogStatus": catalogStatus, "#routingRefresh": refreshButton }
  const document = { querySelector: selector => elements[selector] }
  const waits = []
  const setTimeout = (resume, delay) => { waits.push(delay); return setImmediate(resume) }
  await runInNewContext(source, {
    document, Option, magpie: { ready: Promise.resolve(), options }, setTimeout, clearTimeout: clearImmediate, Date: { now: () => 100 },
    __LONGRUN_ROUTING_GROUPS__: catalog,
  })
  function edit(name, value, eventType) {
    fields[name].value = value
    const event = new Event(eventType)
    Object.defineProperty(event, "target", { value: fields[name] })
    panel.dispatchEvent(event)
  }
  function paste(text) {
    const event = new Event("paste", { cancelable: true })
    event.clipboardData = { getData: () => text }
    return fields.routingModel.dispatchEvent(event)
  }
  return { fields, button, refreshButton, panel, output, status, catalogStatus, waits, paste,
    routingChoices: elements["#routingChoices"],
    change: (name, value) => edit(name, value, "change"),
    input: (name, value) => edit(name, value, "input"),
    blur: name => fields[name].dispatchEvent(new Event("blur")),
  }
}

test("路由组列表只提取完整引用，选定后才自动保存，重开和切换本地压缩保留该组", async () => {
  let stored = { maxInputTokens: 150000 }
  const options = {
    get: async () => ({ ...stored }),
    set: async next => { normalizeOptions(next); stored = { ...next } },
  }
  const editor = await mountSettings(options)
  editor.change("compactionMode", "model")
  editor.change("compactionModel", "routing-group")
  assert.equal(editor.fields.routingModel.disabled, false)
  assert.equal(editor.fields.customModel.disabled, true)
  const listing = [
    "  摘要  \x1b[32mgroup/Summary\x1b[0m  usage · stays session  openkodo/flash · group/child",
    "  This note mentions group/unrelated",
    "  Found GPT  auto/gpt-6-astra  free  provider/a → provider/b",
    "- group/list",
    "  auto/vendor/flash  Flash",
    "  openkodo/flash",
    "  group/Summary",
  ].join("\r\n")
  assert.equal(editor.paste(listing), false)
  assert.equal(editor.routingChoices.hidden, false)
  assert.deepEqual(editor.fields.routingChoice.options.map(o => o.value),
    ["", "group/Summary", "auto/gpt-6-astra", "group/list", "auto/vendor/flash"])
  await new Promise(setImmediate)
  assert.deepEqual(stored, { maxInputTokens: 150000 })
  editor.change("routingChoice", "auto/vendor/flash")
  await new Promise(setImmediate)
  assert.deepEqual(stored, { compactionMode: "model", compactionModel: "auto/vendor/flash", maxInputTokens: 150000 })
  editor.change("silentFollowupMode", "all")
  editor.button.dispatchEvent(new Event("click"))
  await new Promise(setImmediate)
  assert.equal(editor.routingChoices.hidden, true)
  assert.equal(editor.fields.routingChoice.value, "")
  assert.deepEqual(editor.fields.routingChoice.options, [])
  const reopened = await mountSettings(options)
  assert.equal(reopened.fields.compactionModel.value, "routing-group")
  assert.equal(reopened.fields.routingModel.value, "auto/vendor/flash")
  reopened.change("compactionMode", "local")
  await new Promise(setImmediate)
  assert.equal(stored.compactionMode, "local")
  assert.equal(stored.compactionModel, "auto/vendor/flash")
  assert.equal(reopened.fields.routingModel.disabled, true)
})

test("面板自动读取宿主导出的路由组目录并可直接选择", async () => {
  let stored = {}
  const options = {
    get: async () => ({ ...stored }),
    set: async next => { normalizeOptions(next); stored = { ...next } },
  }
  const catalog = {
    version: 1,
    updatedAt: "2026-12-30T00:00:00.000Z",
    groups: [
      { id: "group/fast", name: "Fast" },
      { id: "auto/flash", name: "Flash" },
      { id: "provider/not-a-group", name: "Ignore" },
      { id: "group/<svg/onload=alert(1)>", name: "Ignore" },
    ],
  }
  const editor = await mountSettings(options, catalog)
  assert.equal(editor.routingChoices.hidden, false)
  assert.deepEqual(editor.fields.routingChoice.options.map(option => option.value),
    ["", "group/fast", "auto/flash"])
  assert.equal(editor.fields.routingChoice.options[1].text, "Fast (group/fast)")
  assert.match(editor.catalogStatus.textContent, /已自动读取 2 个路由组/)
  assert.equal(editor.refreshButton.disabled, true)

  editor.change("compactionMode", "model")
  editor.change("compactionModel", "routing-group")
  assert.equal(editor.fields.routingModel.disabled, false)
  assert.equal(editor.refreshButton.disabled, false)
  editor.change("routingChoice", "group/fast")
  await new Promise(setImmediate)
  assert.deepEqual(stored, { compactionMode: "model", compactionModel: "group/fast" })

  const reopened = await mountSettings(options, catalog)
  assert.equal(reopened.fields.compactionMode.value, "model")
  assert.equal(reopened.fields.compactionModel.value, "routing-group")
  assert.equal(reopened.fields.routingModel.value, "group/fast")
  assert.equal(reopened.fields.routingChoice.value, "group/fast")
})

test("路由组兼容旧配置、Magpie 分享文本和模型目录，拒绝无效引用", async () => {
  let stored = { compactionMode: "model", compactionModel: "group/old" }
  const editor = await mountSettings({
    get: async () => ({ ...stored }),
    set: async next => { stored = { ...next } },
  })
  assert.equal(editor.fields.routingModel.value, "group/old")
  editor.paste(JSON.stringify([null, { id: "provider/group/a" }, { id: "auto/" },
    { id: "group/fast", display_name: "摘要\u202e伪造" }, { id: "auto/flash", name: "Fast" },
    { id: "auto/bidi\u202eevil" }, { id: "group/<svg/onload=alert(1)>" }]))
  assert.deepEqual(editor.fields.routingChoice.options.map(o => o.value), ["", "group/fast", "auto/flash"])
  assert.equal(editor.fields.routingChoice.options[1].text, "摘要伪造 (group/fast)")
  assert.equal(editor.fields.routingChoice.options[2].text, "Fast (auto/flash)")
  editor.paste(JSON.stringify({ data: [{ id: "group/object", display_name: "对象目录" }] }))
  assert.deepEqual(editor.fields.routingChoice.options.map(o => o.value), ["", "group/object"])
  assert.equal(editor.fields.routingChoice.options[1].text, "对象目录 (group/object)")
  editor.paste("group/single Single-space model list")
  assert.deepEqual(editor.fields.routingChoice.options.map(o => o.value), ["", "group/single"])
  editor.paste("{bad json")
  assert.equal(editor.fields.routingChoice.disabled, true)
  assert.equal(editor.fields.routingModel.value, "group/old")
  editor.paste(JSON.stringify({ magpie: "routing-group", version: 1, group: { id: "summary", members: ["provider/a"] } }))
  assert.deepEqual(editor.fields.routingChoice.options.map(o => o.value), ["", "group/summary"])
  for (const invalid of ["group/", "group/a/b", "auto//bad", "group/a b", "pirten/gpt-6.2-sol", "other/model",
    "group/a\u0000b", "auto/a\u202eb", "group/a\u200bb", "auto/<svg/onload=alert(1)>"]) {
    editor.input("routingModel", invalid)
    editor.blur("routingModel")
    assert.match(editor.status.textContent, /完整的 Magpie 路由组/)
  }
  editor.paste(JSON.stringify({ magpie: "routing-group", version: 1,
    group: { id: "unsafe\u202egroup", members: ["provider/a"] } }))
  assert.deepEqual(editor.fields.routingChoice.options.map(o => o.value), [""])
  await new Promise(setImmediate)
  assert.equal(stored.compactionModel, "group/old")
  editor.input("routingModel", " group/Summary ")
  editor.blur("routingModel")
  await new Promise(setImmediate)
  assert.deepEqual(stored, { compactionMode: "model", compactionModel: "group/Summary" })
  editor.change("routingChoice", "group/summary")
  editor.input("routingModel", "group/unfinished")
  await new Promise(setImmediate)
  assert.equal(stored.compactionModel, "group/Summary")
  editor.paste("group/catalog\nprovider/model")
  assert.equal(editor.fields.routingModel.value, "group/summary")
  editor.blur("routingModel")
  await new Promise(setImmediate)
  assert.equal(stored.compactionModel, "group/summary")
  assert.equal(editor.paste("\x1b[32mgroup/Fast\x1b[0m"), false)
  await new Promise(setImmediate)
  assert.equal(stored.compactionModel, "group/summary")
  editor.blur("routingModel")
  await new Promise(setImmediate)
  assert.equal(stored.compactionModel, "group/Fast")
  assert.equal(editor.paste("group/replacement"), false)
  assert.equal(editor.fields.routingModel.value, "group/replacement")
  editor.blur("routingModel")
  await new Promise(setImmediate)
  assert.equal(stored.compactionModel, "group/replacement")
})

test("自定义模型入口也拒绝不安全的 Magpie 路由组引用", async () => {
  let stored = { compactionMode: "local", compactionModel: "openkodo/flash", maxInputTokens: 150000 }
  let writes = 0
  const editor = await mountSettings({
    get: async () => ({ ...stored }),
    set: async next => { writes++; normalizeOptions(next); stored = { ...next } },
  })
  editor.change("compactionMode", "model")
  editor.change("compactionModel", "")
  editor.change("customModel", "auto/<svg/onload=alert(1)>")
  await new Promise(setImmediate)
  assert.equal(writes, 0)
  assert.deepEqual(stored, { compactionMode: "local", compactionModel: "openkodo/flash", maxInputTokens: 150000 })
  assert.match(editor.status.textContent, /完整的 Magpie 路由组/)

  editor.change("silentFollowupMode", "all")
  editor.button.dispatchEvent(new Event("click"))
  await new Promise(setImmediate)
  assert.equal(writes, 0)
  assert.deepEqual(stored, { compactionMode: "local", compactionModel: "openkodo/flash", maxInputTokens: 150000 })
  assert.match(editor.output.textContent, /完整的 Magpie 路由组/)
})

test("压缩下拉框自动保存，重开仍选中 OpenCode Go，保留其他选项和待保存的守卫编辑", async () => {
  let stored = { maxInputTokens: 200000, silentFollowupMode: "subagent" }
  const writes = []
  const options = {
    get: async () => ({ ...stored }),
    set: async next => { stored = { ...next }; writes.push(stored) },
  }
  const editor = await mountSettings(options)
  editor.change("silentFollowupMode", "off")
  editor.change("compactionMode", "model")
  editor.change("compactionModel", "opencode-go/deepseek-v4.1-flash")
  await new Promise(setImmediate)
  assert.deepEqual(writes, [{
    maxInputTokens: 200000, silentFollowupMode: "subagent",
    compactionMode: "model", compactionModel: "opencode-go/deepseek-v4.1-flash",
  }])
  assert.match(editor.status.textContent, /已保存/)
  assert.equal(editor.fields.silentFollowupMode.value, "off")
  assert.equal(editor.button.disabled, false)
  const reopened = await mountSettings(options)
  assert.equal(reopened.fields.compactionMode.value, "model")
  assert.equal(reopened.fields.compactionModel.value, "opencode-go/deepseek-v4.1-flash")
  reopened.change("compactionMode", "local")
  await new Promise(setImmediate)
  assert.equal(stored.compactionMode, "local")
  assert.equal(stored.compactionModel, "opencode-go/deepseek-v4.1-flash")
})

test("面板重开后命中 Magpie 限频，会重新合并配置并重试一次", async () => {
  let stored = { compactionMode: "model" }
  let attempts = 0
  const editor = await mountSettings({
    get: async () => ({ ...stored }),
    set: async next => {
      attempts++
      if (attempts === 1) {
        stored.maxInputTokens = 150000
        throw new Error("a page sets its options once a second at most")
      }
      stored = { ...next }
    },
  })
  editor.change("compactionModel", "opencode-go/deepseek-v4.1-flash")
  await new Promise(setImmediate)
  await new Promise(setImmediate)
  assert.equal(attempts, 2)
  assert.deepEqual(editor.waits, [1000])
  assert.deepEqual(stored, {
    compactionMode: "model", compactionModel: "opencode-go/deepseek-v4.1-flash", maxInputTokens: 150000,
  })
  assert.match(editor.status.textContent, /已保存/)
})

test("手动保存压缩方式和默认模型，并检查 Magpie 回读结果", async () => {
  let stored = { silentFollowupMode: "subagent" }
  const options = { get: async () => ({ ...stored }), set: async next => next }
  const { fields, panel, button, output, waits } = await mountSettings(options)
  fields.compactionMode.value = "model"
  panel.dispatchEvent(new Event("change"))
  assert.equal(button.disabled, false)
  assert.equal(fields.compactionModel.disabled, false)
  button.dispatchEvent(new Event("click"))
  await new Promise(setImmediate)
  assert.match(output.textContent, /保存失败/)
  assert.equal(button.disabled, false)
  stored.maxInputTokens = 123456
  options.set = async next => { stored = { ...next }; return stored }
  button.dispatchEvent(new Event("click"))
  await new Promise(setImmediate)
  assert.deepEqual(stored, {
    silentFollowupMode: "subagent", maxInputTokens: 123456,
    compactionMode: "model", compactionModel: DEFAULT_OPTIONS.compactionModel,
  })
  assert.equal(button.disabled, true)
  assert.match(output.textContent, /已保存/)
  assert.deepEqual(waits, [1000])
})
