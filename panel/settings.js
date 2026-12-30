const settings = document.querySelector("fieldset")
const fields = settings.elements
const save = document.querySelector("footer button")
const feedback = document.querySelector("output")
const compressionStatus = document.querySelector("#compressionStatus")
const routingSettings = document.querySelector("#routingSettings")
const routingChoices = document.querySelector("#routingChoices")
const routingCatalogStatus = document.querySelector("#routingCatalogStatus")
const routingRefresh = document.querySelector("#routingRefresh")
const compressionFields = [fields.compactionMode, fields.compactionModel, fields.customModel, fields.routingModel]
const modelReference = /^[^/\s]+(?:\/[^/\s]+)+$/
const routingReference = /^(?:group\/[^/\s]+|auto\/[^/\s]+(?:\/[^/\s]+)*)$/
const routingGroupOption = "routing-group"
const unsafeRoutingLabel = /[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g
const unsafeRoutingId = /[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff<>]/g
const defaults = values()
let initial
let nextSaveAt = 0
let saveTimer
let saving = false
let confirmedRoutingModel = ""
let pastedRoutingChoices = new Map()
let routingCatalogReloadScheduled = false

function parseProfilesText(raw) {
  const text = String(raw || "").trim()
  if (!text) return {}
  let entries
  if (text.startsWith("{")) {
    let parsed
    try { parsed = JSON.parse(text) } catch { throw new Error("accountProfiles JSON 格式无效。") }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("accountProfiles 必须是 JSON 对象或每行 key=Profile 格式。")
    }
    entries = Object.entries(parsed)
  } else {
    entries = []
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith("#")) continue
      const sep = trimmed.includes("=") ? "=" : trimmed.indexOf(":")
      const idx = typeof sep === "string" ? trimmed.indexOf(sep) : sep
      if (idx <= 0) throw new Error(`映射行格式无效：「${trimmed}」，应为 末4位=Chrome/Profile N`)
      entries.push([trimmed.slice(0, idx), trimmed.slice(idx + 1)])
    }
  }
  const out = {}
  const used = new Map()
  for (const [rawKey, rawProfile] of entries) {
    const key = String(rawKey ?? "").trim().replace(/^api\s*key\s*/i, "").replace(/^(?:\u2026|\.{2,})/, "").trim().toLowerCase()
    const profile = String(rawProfile ?? "").trim().replace(/^browser:/i, "").trim()
    if (!key || /^sk-/i.test(key) || !/^[a-z0-9_-]{4,64}$/.test(key)) {
      throw new Error(`无效的 key 标识「${rawKey}」：请只填末 4 位字符，切勿填写完整 sk- 密钥。`)
    }
    if (!profile || /[\r\n]/.test(profile)) {
      throw new Error(`账号 ${key} 的浏览器 Profile 不能为空。`)
    }
    const normProfile = profile.toLowerCase()
    if (used.has(normProfile) && used.get(normProfile) !== key) {
      throw new Error(`账号 ${used.get(normProfile)} 与 ${key} 重复绑定到了同一个 Profile「${profile}」。`)
    }
    used.set(normProfile, key)
    out[key] = profile
  }
  return out
}

function formatProfilesText(map) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return ""
  return Object.entries(map).map(([k, v]) => `${k}=${v}`).join("\n")
}

function sameValue(a, b) {
  if (a === b) return true
  if (a && b && typeof a === "object" && typeof b === "object") {
    return JSON.stringify(a) === JSON.stringify(b)
  }
  return false
}

function values() {
  const selected = fields.compactionModel.value
  const out = {
    compactionMode: fields.compactionMode.value,
    compactionModel: selected === routingGroupOption ? fields.routingModel.value.trim()
      : selected || fields.customModel.value.trim(),
    silentFollowupMode: fields.silentFollowupMode.value,
    silentFollowupIdleMs: Math.round(fields.silentFollowupIdleMs.valueAsNumber * 1000),
    silentFollowupMinAssistants: fields.silentFollowupMinAssistants.valueAsNumber,
    qualityRepairModel: fields.qualityRepairModel.value,
    qualityRepairEffort: fields.qualityRepairEffort.value,
  }
  if (fields.strictAccountBinding) {
    out.strictAccountBinding = fields.strictAccountBinding.value !== "false"
  }
  if (fields.accountProfiles) {
    try {
      out.accountProfiles = parseProfilesText(fields.accountProfiles.value)
    } catch {
      out.accountProfiles = fields.accountProfiles.value
    }
  }
  return out
}

function changes(compressionOnly = false) {
  const current = values()
  return Object.fromEntries(Object.entries(current).filter(([key, value]) =>
    (!compressionOnly || compressionFields.includes(fields[key])) && !fields[key].disabled && !sameValue(initial[key], value)))
}

function update() {
  fields.compactionModel.disabled = fields.compactionMode.value === "local"
  fields.customModel.hidden = Boolean(fields.compactionModel.value)
  fields.customModel.disabled = fields.compactionModel.disabled || fields.customModel.hidden
  routingSettings.hidden = fields.compactionModel.disabled || fields.compactionModel.value !== routingGroupOption
  fields.routingModel.disabled = routingSettings.hidden
  fields.routingChoice.disabled = fields.routingModel.disabled || routingChoices.hidden
  if (routingRefresh) routingRefresh.disabled = fields.routingModel.disabled
  const guardOff = fields.silentFollowupMode.value === "off"
  fields.silentFollowupIdleMs.disabled = guardOff
  fields.silentFollowupMinAssistants.disabled = guardOff
  const sol = fields.qualityRepairModel.value.endsWith("/gpt-6.2-sol")
  fields.qualityRepairEffort.querySelector('[value="persistent"]').disabled = sol
  if (sol && fields.qualityRepairEffort.value === "persistent") fields.qualityRepairEffort.value = "low"
  if (fields.accountProfiles && fields.strictAccountBinding) {
    fields.accountProfiles.disabled = false
  }
  save.disabled = saving || Object.keys(changes()).length === 0
  feedback.textContent = save.disabled ? "" : "有未保存的改动，请点击左侧按钮。"
}

function display(options) {
  fields.customModel.value = ""
  fields.routingModel.value = ""
  resetRoutingChoices()
  for (const key of Object.keys(defaults)) {
    const field = fields[key]
    if (!field) continue
    const rawValue = options[key] ?? defaults[key]
    if (key === "accountProfiles") {
      field.value = formatProfilesText(rawValue)
      continue
    }
    if (key === "strictAccountBinding") {
      field.value = rawValue === false ? "false" : "true"
      continue
    }
    const value = String(rawValue).trim()
    field.value = value
    if (key === "compactionModel" && isSafeRoutingReference(value)) {
      field.value = routingGroupOption
      fields.routingModel.value = value
    } else if (key === "compactionModel" && !field.value) {
      field.value = ""
      fields.customModel.value = value
    }
    if (key === "silentFollowupIdleMs") field.value = Number(value) / 1000
    if (key === "qualityRepairModel" && !field.value) field.value = "pirten-longrun/" + value
  }
  showRoutingCatalog()
  scheduleRoutingCatalogReload()
  confirmedRoutingModel = fields.routingModel.value
  initial = values()
  settings.disabled = false
  update()
}

settings.addEventListener("input", event => {
  if (event.target === fields.routingModel) editRoutingModel()
  else update()
})
settings.addEventListener("change", event => {
  if (event.target === fields.routingModel) return
  if (event.target === fields.routingChoice) {
    if (!fields.routingChoice.value) return
    fields.routingModel.value = fields.routingChoice.value
    confirmedRoutingModel = fields.routingChoice.value
  }
  update()
  if (compressionFields.includes(event.target) || event.target === fields.routingChoice) {
    scheduleCompression(event.target === fields.compactionMode)
  }
})
save.addEventListener("click", () => persist(false))

function editRoutingModel() {
  clearTimeout(saveTimer)
  fields.routingChoice.value = ""
  compressionStatus.textContent = "离开输入框后自动保存路由组。"
  update()
}

fields.routingModel.addEventListener("blur", () => {
  if (fields.routingModel.disabled) return
  const ref = fields.routingModel.value.trim()
  if (ref === confirmedRoutingModel && !Object.keys(changes(true)).length) return
  confirmedRoutingModel = ref
  scheduleCompression()
})

function resetRoutingChoices() {
  pastedRoutingChoices = new Map()
  fields.routingChoice.replaceChildren()
  fields.routingChoice.value = ""
  routingChoices.hidden = true
}

function routingChoiceLabel(name, id) {
  const label = String(name ?? "").replace(unsafeRoutingLabel, "").trim().slice(0, 200)
  return label && label !== id ? label + " (" + id + ")" : id
}

function isSafeRoutingReference(value) {
  const ref = String(value ?? "").trim()
  return routingReference.test(ref) && ref.replace(unsafeRoutingId, "") === ref
}

function routingToken(value) {
  const token = String(value ?? "").trim()
    .replace(/^[`"'([{<]+/, "")
    .replace(/[`"')\]}>.,;]+$/, "")
  return isSafeRoutingReference(token) ? token : ""
}

function routingCatalogGroups() {
  const catalog = globalThis.__LONGRUN_ROUTING_GROUPS__
  if (!catalog || catalog.version !== 1 || !Array.isArray(catalog.groups)) return new Map()
  const groups = new Map()
  for (const entry of catalog.groups) {
    const id = routingToken(entry?.id)
    if (!id) continue
    groups.set(id, routingChoiceLabel(entry?.name, id))
  }
  return groups
}

function showRoutingCatalog() {
  const catalog = routingCatalogGroups()
  const groups = new Map([...catalog, ...pastedRoutingChoices])
  if (groups.size > 0) {
    const selected = fields.routingModel.value.trim()
    fields.routingChoice.replaceChildren(new Option("请选择路由组…", ""))
    for (const [id, label] of groups) fields.routingChoice.add(new Option(label, id))
    fields.routingChoice.value = groups.has(selected) ? selected : ""
    routingChoices.hidden = false
  } else {
    fields.routingChoice.replaceChildren()
    fields.routingChoice.value = ""
    routingChoices.hidden = true
  }
  if (!routingCatalogStatus) return
  if (catalog.size > 0) {
    routingCatalogStatus.textContent = pastedRoutingChoices.size > 0
      ? `已自动读取 ${catalog.size} 个路由组，并合并了粘贴内容。`
      : `已自动读取 ${catalog.size} 个路由组。`
  } else if (pastedRoutingChoices.size > 0) {
    routingCatalogStatus.textContent = "当前列表来自粘贴内容。"
  } else {
    routingCatalogStatus.textContent = "尚未读取到路由组；打开一次 Magpie 模型列表后点“刷新路由组列表”。"
  }
}

function reloadRoutingCatalog() {
  if (typeof document.createElement !== "function" || !document.head) return
  if (routingCatalogStatus) routingCatalogStatus.textContent = "正在重新读取路由组列表…"
  const script = document.createElement("script")
  script.src = "routing-groups.js?t=" + Date.now()
  script.onload = () => showRoutingCatalog()
  script.onerror = () => {
    if (!routingCatalogStatus) return
    const count = routingCatalogGroups().size
    routingCatalogStatus.textContent = count > 0
      ? `已自动读取 ${count} 个路由组。`
      : "尚未读取到路由组；请打开一次 Magpie 模型列表或发起一次请求后再刷新。"
  }
  document.head.append(script)
}

function scheduleRoutingCatalogReload() {
  if (routingCatalogReloadScheduled || routingCatalogGroups().size > 0) return
  if (typeof document.createElement !== "function" || !document.head) return
  routingCatalogReloadScheduled = true
  setTimeout(reloadRoutingCatalog, 800)
}

function addModelCatalog(catalog, groups) {
  const entries = Array.isArray(catalog) ? catalog
    : Array.isArray(catalog?.data) ? catalog.data
      : []
  for (const model of entries) {
    const id = routingToken(model?.id)
    if (!id) continue
    const name = model?.display_name ?? model?.name
    groups.set(id, routingChoiceLabel(name, id))
  }
}

function routingIdInTextLine(line) {
  const clean = line.replace(/\x1b\[[0-9;]*m/g, "").trim()
  if (!clean) return ""
  const withoutBullet = clean.replace(/^[-*]\s+/, "")
  const first = withoutBullet.match(/^\S+/)?.[0]
  const direct = routingToken(first)
  if (direct) return direct
  for (const column of withoutBullet.split(/\s{2,}|\t/)) {
    const id = routingToken(column)
    if (id) return id
  }
  return ""
}

function pastedRoutingGroups(text) {
  const groups = new Map()
  if (text.startsWith("{") || text.startsWith("[")) {
    let catalog
    try { catalog = JSON.parse(text) } catch { return groups }
    if (catalog?.magpie === "routing-group" && catalog.version === 1) {
      const id = catalog.group?.id
      if (typeof id === "string" && /^[^/\s]+$/.test(id)) {
        const ref = "group/" + id
        if (isSafeRoutingReference(ref)) groups.set(ref, routingChoiceLabel(catalog.group?.name, ref))
      }
      return groups
    }
    addModelCatalog(catalog, groups)
  } else {
    // magpie models puts the ID in its first column. magpie groups puts it in
    // its second column, before the member list; its notes have no column break.
    for (const line of text.split(/\r?\n/)) {
      const id = routingIdInTextLine(line)
      if (id) groups.set(id, id)
    }
  }
  return groups
}

fields.routingModel.addEventListener("paste", event => {
  const raw = event.clipboardData?.getData("text/plain") ?? ""
  const text = raw.replace(/\x1b\[[0-9;]*m/g, "").trim()
  if (!text) return
  if (isSafeRoutingReference(text)) {
    event.preventDefault()
    fields.routingModel.value = text
    editRoutingModel()
    return
  }
  if (!text.startsWith("{") && !text.startsWith("[") && !/\s/.test(text)) return
  event.preventDefault()
  fields.routingModel.value = confirmedRoutingModel
  pastedRoutingChoices = pastedRoutingGroups(text)
  showRoutingCatalog()
  if (pastedRoutingChoices.size === 0 && routingCatalogGroups().size === 0) {
    fields.routingChoice.replaceChildren(new Option("请选择路由组…", ""))
    routingChoices.hidden = true
  }
  update()
  compressionStatus.textContent = pastedRoutingChoices.size > 0
    ? "请选择要用于模型压缩的路由组。"
    : "粘贴的内容里没有可用的路由组 ID。"
})

routingRefresh?.addEventListener("click", () => reloadRoutingCatalog())

function scheduleCompression(modeChanged = false) {
  clearTimeout(saveTimer)
  if (saving) return
  if (!fields.routingModel.disabled && fields.routingModel.value.trim() !== confirmedRoutingModel) return
  if (!fields.routingModel.disabled && !fields.routingModel.value.trim()) {
    compressionStatus.textContent = "请填写或选择路由组 ID。"
    return
  }
  if (!fields.customModel.disabled && !fields.customModel.value.trim()) {
    compressionStatus.textContent = "请输入自定义模型，离开输入框后自动保存。"
    return
  }
  if (!Object.keys(changes(true)).length) {
    compressionStatus.textContent = "压缩设置自动保存。"
    return
  }
  compressionStatus.textContent = "正在保存压缩设置…"
  const delay = Math.max(nextSaveAt - Date.now(), modeChanged && fields.compactionMode.value === "model" ? 600 : 0)
  if (delay > 0) saveTimer = setTimeout(() => persist(true), delay)
  else persist(true)
}

async function writeOptions(patch) {
  const latest = await magpie.options.get()
  await magpie.options.set({ ...latest, ...patch })
}

async function persist(compressionOnly) {
  if (compressionOnly && !fields.routingModel.disabled && fields.routingModel.value.trim() !== confirmedRoutingModel) return
  const status = compressionOnly ? compressionStatus : feedback
  for (const field of compressionOnly ? compressionFields : fields) {
    if (!field.reportValidity()) {
      status.textContent = field.validationMessage
      return
    }
  }
  const model = values().compactionModel
  const routingInputActive = !fields.routingModel.disabled
  const routingModel = /^(?:group|auto)\//.test(model)
  if ((routingInputActive || routingModel) && !isSafeRoutingReference(model)) {
    status.textContent = "请填写完整的 Magpie 路由组 ID（group/… 或 auto/…）。"
    const target = routingInputActive ? fields.routingModel : fields.customModel
    if (!compressionOnly) target.focus()
    return
  }
  if (!fields.customModel.disabled && (!modelReference.test(model)
    || /^(pirten|pirten-2|pirten-longrun)\//.test(model))) {
    status.textContent = "请填写非 Pirten 的压缩模型，格式为 供应商 ID/模型 ID。"
    fields.customModel.focus()
    return
  }
  if (!compressionOnly && fields.accountProfiles) {
    try {
      parseProfilesText(fields.accountProfiles.value)
    } catch (error) {
      status.textContent = error.message
      fields.accountProfiles.focus?.()
      return
    }
  }
  clearTimeout(saveTimer)
  const patch = changes(compressionOnly)
  if (patch.compactionMode === "model" || patch.compactionModel) {
    patch.compactionMode = "model"
    patch.compactionModel = model
  }
  if (!Object.keys(patch).length) {
    update()
    return
  }
  saving = true
  settings.disabled = !compressionOnly
  save.disabled = true
  status.textContent = "正在保存…"
  try {
    const delay = nextSaveAt - Date.now()
    if (!compressionOnly && delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
    try {
      await writeOptions(patch)
    } catch (error) {
      if (error.message !== "a page sets its options once a second at most") throw error
      await new Promise(resolve => setTimeout(resolve, 1000))
      await writeOptions(patch)
    }
    nextSaveAt = Date.now() + 1000
    const saved = await magpie.options.get()
    if (Object.entries(patch).some(([key, value]) => !sameValue(saved[key], value))) {
      throw new Error("Magpie 回读的设置与本次修改不一致。")
    }
    saving = false
    if (compressionOnly) {
      Object.assign(initial, patch)
      update()
    } else {
      display(saved)
      feedback.textContent = "已保存"
    }
    if (patch.compactionMode && (fields.routingModel.disabled || fields.routingModel.value.trim() === confirmedRoutingModel)) {
      compressionStatus.textContent = "压缩设置已保存。"
    }
    if (Object.keys(changes(true)).length) scheduleCompression()
  } catch (error) {
    saving = false
    settings.disabled = false
    update()
    status.textContent = "保存失败，请重试。" + error.message
  }
}

magpie.ready.then(() => magpie.options.get()).then(display).catch((error) => {
  feedback.textContent = "读取失败，请重新打开设置。" + error.message
})
