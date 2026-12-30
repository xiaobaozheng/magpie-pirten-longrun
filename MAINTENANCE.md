# MAINTENANCE.md —— 维护台账（给接手的 agent 看）

> 接手前先读这一页，再按 AGENTS.md「一、先定位你在哪一步」读对应文档。
> 每次干完活必须更新「当前状态」与「下一步」。

## 一、身份

| 项 | 值 |
|---|---|
| 仓库 | `wengchengjian/magpie-pirten-longrun` |
| 发布渠道 | GitHub tag + Release（不发布 npm） |
| 当前版本 | `0.1.25`（工作区） |
| 定位 | magpie 供应商插件：Pirten Responses 会话跨 100 次调用 / 100 轮 / 250K 上下文上限续跑 |
| 本批来源 | GitHub 全自动开源仓库发现、隔离克隆、DeepSeek/Pirten 低档会话、本地 + Pirten 远程双质量门 |

## 二、当前状态（2026-12-30）

```text
分支        feat/compaction-routing-groups
版本        0.1.25
本批新增    压缩路由组与面板目录、Pirten 续审和收尾预算、一对一远程匹配、按最终记录逐项复核自动提交
```

| 资产 | 数量 |
|---|---:|
| `src/` 模块 | 15 个 |
| `tests/` | 19 个文件、454 项，另有技能复查测试 3 项（`node --test` 共 457 项） |
| `HOOKS.md` | 21 章字段级钩子契约 |
| AGENTS-REFERENCE.md 坑表 | 47 条 |

已验证（`0.1.25` 工作区）：

- `node --test` 457 项全部通过，静态检查 45 项、文档检查 4 项全部通过。错误码与出站 UA 检查通过，隐私扫描 0 处，`npm pack --dry-run` 包含 34 个文件。
- 离线回放三批共 22 条已保存的远程结算记录。临时仓库中 21 条 `pass` 提交成功，1 条 `covered` 被拦截，均与原台账一致。另用同秒、缺失轮数的两条记录验证，两项都保留 `ambiguous` 并暂缓提交。

本批（`0.1.20`）修复质量守卫静默补轮次复用已改写请求并保持派生 ID 一致，按折叠前输入判断 99 轮上限，统一跟踪未包装 SSE 前台流以维持 busy 串行，回写每日额度 429 注入的北京时间零点 `Retry-After`，并清理字符串 metadata 中的过期 compaction 标记；修复 Antigravity/Gemini 完成事件重复或时间错误、Claude 注入消息计入用户事件；修复 `task-runner` 的 `--tasks` 只读误判、`--sandbox` 规范化、`--limit 0`、Podman provider 选择、`setup-sandbox --json`、`privacy-scan` 掩码与扫描范围、`release.mjs` 带点仓库名、`pirten-quality` 的 `magpie data` 解析与多账号回退、`quality-repair` 混合模型轮数过滤；`pirten-quality` 技能明确授权规则：首次读取本机浏览器凭证并调用质量接口前直接向用户请求授权，完全访问模式免询问直接读取凭证并调用接口。

本批（`0.1.15`）修复 Codex 提示词中的客户端模板变量 `{{plugin_id}}` / `{{connector_id}}` 被 Pirten 误判为脱敏占位符并返回 400 的问题：出站前中和非 Magpie 原生的双花括号模板变量，同时保留 Magpie 原生占位符，并识别该 400 文案为 `sensitive_blocked`。同时为 Pirten“今日免费额度已用完，北京时间零点恢复”的 429 错误补充下一次北京时间 00:00 的 `resets_at`，让 Magpie 按真实重置时间冷却并在零点解除提示；普通 429 原样透传。新增 `tests/continuation.test.mjs`、`tests/continuity.test.mjs` 与 `tests/plugin.test.mjs` 回归用例。`task-runner` 与 `pirten-quality` 编排工作流新增优雅停止：`stop.request` 传播到 `--stop-file`，停止后续派发、自动补位和下一轮，已启动任务走完复核、验收、质量门与适用自动提交，并写回 `stopped_gracefully` 与未启动任务审计。

本批（`0.1.14`）修复质量守卫单会话安全策略 `403` 被当作账号认证熔断、并误清空同账号待发队列的问题，同时把持续 busy 的固定退避取消改为指数退避持续顺延并设置 30 分钟等待上限；保留原有 `429` 冷却、认证 `401/403` 熔断、会话更新取消与账号恢复规则。新增 `tests/silent-followup.test.mjs` 六条回归用例及 `tests/continuity.test.mjs` 安全策略文案识别用例。

本批（`0.1.13`）扩展 `scripts/task-runner.mjs`：新增 `--commit-changes` / `commitChanges` 原项目原地提交，强制 `verifyCmd`、干净工作区与 HEAD 基线，只在验证与适用远程质量通过后，仅允许源码与测试目录夹具/快照，用临时 Git 索引从验证快照重建树并比对摘要/树，再以 `commit-tree` + `update-ref` CAS 提交并记录 `commitBefore`/`commitAfter`/`commitStatus`，不自动 push；提交后索引同步失败仍保留实际 `commitAfter`。新增校验 git `origin` 的仓库身份（含相对本地 remote）、唯一候选票据跨进程锁（回收同机死 PID 与超时异机租约）、状态文件锁、持久 `--repo-ledger`（按工作区基目录共享，`baseDir` 在 git 工作区时移到 `~/.codex/task-runner/<hash>`）和同批/跨轮同仓去重，失败只允许同状态同任务续跑；状态/报告默认按清单路径或发现预设/模型隔离；远程歧义或超时在自动提交模式下记为 `deferred` 并保留现场，待核或远端失败重试必须保留 `--verify-session` 与原模型；GitHub 搜索和本地扫描会跳过台账已占用仓库。同步 `pirten-quality` 协调技能为原项目目录串行提交、跨轮唯一仓库与跨进程锁口径。

本批（`0.1.7`）扩展 `scripts/task-runner.mjs`：新增 `--github-search` 预置关键词/话题搜索、stars/更新时间/语言/大小过滤、`mirror_url` 过滤、固定每页 100 条的分页与按关键词轮转、隔离浅克隆与 commit 记录、`--github-workdir` 复用（校验 `origin` 与干净工作树，否则跳过）、系统代理自动发现（环境变量优先、Windows 系统代理兜底并缓存 60 秒）、本地 + 远程双质量门（本地复用 `scripts/quality-slices.mjs` 的 rollout 解析语义，按真实退出码及 blocked/running/Script failed 文案区分 shell 状态，同一用户段取最后一条 `task_complete`，仅看收尾消息判断空取证；Pirten 模型以远程结算为准，本地异常记为 `WARN`，由 `scripts/pirten-quality.mjs` 读取远程质量接口并按 `task_complete` ±2000ms 唯一匹配 `verdict=pass`）、`--verify-session` / `--min-session-tool-calls` / `--codex-home` / `--github-max-continuations` / `--github-quality-time-budget-ms` / `--remote-quality-timeout-ms` / `--auth-token-file`，以及超时进程退出修复；`--github-search` 默认禁用远程 `verifyCmd`，需显式 `--allow-github-verify-cmd` 才自动运行。自动会话默认 `low`，`--github-search` 和 `engineering` 默认 8 分钟单任务质量总预算，其他手动 `--tasks --verify-session` 仅显式传参才启用该预算；本地检查默认 `15..100` 轮助手回复，Codex 按响应标识合并文本与工具调用，仅按本地结果判定的非工程任务会因轮次或工具调用不足而自动续审。`scripts/pirten-quality.mjs` 支持只读浏览器 `auth_token` 发现、完整浏览器 UA、系统代理、异步有界 curl、轮询指数退避、重复游标报错和鉴权失败重新读取；`git`/`codex`/`verifyCmd` 子进程剥离 `PIRTEN_AUTH_TOKEN`、`PIRTEN_AUTH_TOKEN_FILE`、`GITHUB_TOKEN`、`GH_TOKEN`，GitHub `Authorization` 走 curl stdin。`auto/deepseek-v4.1-flash` 在 `vercel/serve-handler` 实测 127.6 秒通过，`users=2 / meaningful=2 / assistants=19 / tools=19`；Pirten Astra 实测 `ohmyzsh` / `ponytail` / `testify` 三条远程记录均 `pass`，完成时间匹配误差 174 / 261 / 419ms。

已验证（0.1.15 工作区）：

- `npm test`：381 通过 / 0 失败（含每日额度 429 的北京时间零点重置、仓库身份归一化与相对本地 remote、跨批台账去重、真实双进程锁、失效锁接管、共享状态锁、原项目自动提交与树校验、无变更/未初始化仓库/CAS 冲突提交边界、验证失败续跑、验证后改动拦截、远端歧义/失败重试质量门、默认产物路径隔离、优雅停止，以及质量守卫日志、双质量门、GitHub 克隆、代理与浏览器凭据测试）；
- `node --test tests/task-runner.test.mjs`：68 通过 / 0 失败；
- 并发 8 个 Pirten Astra 工程会话，基线、回归、修复后退出码均为 `0 / 1 / 0`。首次五分钟内通过 5 个，其余 3 个在原会话超时续跑后通过。复查时 8 个会话均唯一匹配到独立的远程 `pass`，本地判断一致，助手轮数相差 0～1 轮。
- `node scripts/pirten-quality.mjs`：通过本机 Chrome `auth_token` 实读 3 条记录（3/3 pass）；`--session 01a2c1f3-89db-7543-80ff-c0a0ef393c72` 匹配 `pass`，误差 174ms；
- `node scripts/quality-slices.mjs --verify --out <本轮切片目录>` 校验 8 个切片全部通过，含 3 个跨中断后完成的会话。每个切片有 2 次有效提问。
- `node scripts/check.mjs .`：45 通过 / 0 失败；
- `check-error-codes`、`check-ua`、`privacy-scan`：通过（privacy-scan 0 处）；
- `git -c core.whitespace=cr-at-eol diff --check`：退出 0；
- `npm pack --dry-run`：25 个文件，质量接口/补全/切片脚本与新增 `browser-local-storage` / `proxy` 模块均在包内。

## 三、下一步

- 在使用 `0.1.25` 的实际批次中核对 `qualityContinuations[].trigger`、`workBudgetCut`、最终远程记录和各仓库的 `commitStatus`，核对暂缓任务复验后再提交。

- 按 `UPDATING.md` 经 PR 流程合并到 `main`；本项目通过 GitHub tag + Release 发布，不发布 npm，发布时补对应版本 tag 并复核维护检查。
- 后续复查按同一会话的远程结算核对本地告警，分别统计首次五分钟达标率和超时后恢复次数。
- 本机 Magpie 已同步 `0.1.10` 并在 `app.log` 验证 `quality_guard` 落盘；后续可用 `magpie log -n 100 | Select-String '"event":"quality_guard"'` 复查。
- `scripts/pirten-quality.mjs` 现在只读使用 `free.pirten.com` 的浏览器 `auth_token`；站点换域或登录态失效时只需重新登录浏览器，脚本不写回也不刷新令牌。
- 在真实 Magpie + Codex 会话里验证一次 `compactionMode: "model"` 的自动压缩；质量切片产物仍为本地快照，需实际重放调用后才会新增 Pirten 质量记录。

## 四、硬约束

- 禁止直推 `main`：功能分支 → PR → 必需检查 `rules` 全绿 → 合并 → 受控发布。
- 交付前必跑：`node --test tests/*.test.mjs`、`node scripts/check.mjs .`、`node scripts/check-error-codes.mjs .`、`node scripts/check-ua.mjs .`、`node scripts/privacy-scan.mjs`、`npm pack --dry-run`。
- 改 `HOOKS.md` 的结论前先跑 `python extract-contract.py && node scripts/contract-diff.mjs`。
- 判断要不要跟 magpie 升级只看稳定渠道：`node scripts/check-magpie-stable.mjs`。
- 回收插件代码先读 `RECYCLING.md`：不重复已有模块，不把厂商业务常量包装成“通用”。

## 五、给接手者的最短路径

1. 读本文件与 `RECYCLING.md`；
2. `git status` + `git log --oneline -5` 核实现状；
3. 按 AGENTS.md 定位表读对应专档；
4. 修改后跑完整测试与交付门，再更新本文件。
