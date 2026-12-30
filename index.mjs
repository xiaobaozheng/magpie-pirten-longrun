import { BASE, ICON, MODELS, PROVIDER, PROVIDER_NAME, SDK, staticModels } from "./src/context.mjs"
import { createAliasStore } from "./src/continuity.mjs"
import { chooseUserAgent, createLoader } from "./src/loader.mjs"
import { createRoutingGroupCatalog } from "./src/routing-groups.mjs"

export const MagpiePirtenLongRunPlugin = async (_ctx = {}, options = {}) => {
  const stateDir = typeof options?.stateDir === "string" && options.stateDir.trim() ? options.stateDir : undefined
  const store = createAliasStore({ stateDir })
  const loader = createLoader({ store, options })
  const host = _ctx && typeof _ctx === "object" ? _ctx : {}
  const routingGroups = createRoutingGroupCatalog({ userAgent: chooseUserAgent("") })

  if (host.magpie && String(process.env.MAGPIE_ADDR ?? "").trim()) {
    const timer = setTimeout(() => { void routingGroups.refresh() }, 0)
    timer.unref?.()
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const current = cfg.provider[PROVIDER] && typeof cfg.provider[PROVIDER] === "object"
        ? { ...cfg.provider[PROVIDER] }
        : {}
      current.name = PROVIDER_NAME
      current.npm = SDK
      current.api ??= BASE
      current.passthrough = true
      if (!current.models || Object.keys(current.models).length === 0) current.models = staticModels()
      cfg.provider[PROVIDER] = current
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,
      methods: [
        {
          type: "api",
          label: "Pirten API 密钥",
          placeholder: "粘贴 sk-…",
        },
      ],
      loader,
    },

    provider: {
      id: PROVIDER,
      localModels: true,
      async models(_input, context) {
        if (host.magpie && !context?.local && String(process.env.MAGPIE_ADDR ?? "").trim()) {
          await routingGroups.refresh()
        }
        return staticModels()
      },
    },
  }
}

export const _internal = {
  PROVIDER,
  PROVIDER_NAME,
  BASE,
  SDK,
  ICON,
  MODELS,
  staticModels,
}
