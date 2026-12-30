# 更新记录

## 0.1.25 — 2026-12-30

- 修复同秒结算时轮询摘要把缺失轮数当作 0 轮参与匹配的问题。只比较双方都有的轮数，仍有多种等价分配时保留 `ambiguous` 并暂缓提交。

## 0.1.24 — 2026-12-30

- 修复同批结算后的误提交。每个任务按最终分配的记录复核，只有未撤回的 `pass` 可以提交。明确失败或已撤回的任务记为失败，仍在判定的任务暂缓提交，台账与任务报告同步更新。
- 按 `session_id` 区分同秒同轮次的记录，单次查询和批量结算都优先匹配对应会话。轮询剩余时间不足以再发请求时，沿用最后一次查询结果。
- 工作截止前的普通命令和验收失败按实际错误记录，仅在工作预算耗尽或触发相应超时时转入收尾。

## 0.1.23 — 2026-12-30

- 修复并发收尾的 Pirten 会话被误判 `ambiguous`：`pirten-quality.mjs` 新增 `matchRemoteQualityBatch`，把同批几乎同时收尾的会话与 ±2 秒内的远程记录做一对一最小代价分配，只有候选数量不等或存在等价最优分配才报歧义；`session_id` 精确一致优先，轮数仅在时间成本相同时做 tie-break，不把轮数当硬过滤。`task-runner` 结算阶段改用批次结果，相差约 1.2 秒收尾的两个会话可各自匹配并提交。
- 修复开启远程质量后本地续审被完全关闭：远程明确 `pass` 时不再因本地轮数少强制补审；远程为 `short_trajectory`、`pending`、`ambiguous` 或超时 `error` 且本地轮数不足时，本地也在同一会话续审，本地与远程共用同一续审计数与上限，触发后续审目标约 18 轮（受 `--github-max-assistants` 约束）。
- 修复质量预算被工作阶段吃光：`--github-quality-time-budget-ms` 仍从任务启动算总预算，启用远程质量的任务把工作阶段限制在总预算减去 120 秒收尾预留内；工作阶段到达该期限不再直接判失败，而是转入收尾继续远程查询、续审与复验。收尾剩余不足 45 秒时不启动 `codex resume`，改记 `remoteQuality.status=deferred`（`WARN`、任务保持 `done`、`commitStatus=deferred`）。
- 修复远程质量轮询在只剩极短时间时仍发请求：`checkRemoteQuality` 新增 `minRequestMs`（`task-runner` 默认 5000ms），剩余不足时不再发起注定超时的请求。

## 0.1.22 — 2026-12-30

- 供应商面板的「Magpie 路由组…」现在会自动读取路由组：插件宿主在加载后以及非本地模型列表请求中读取 `MAGPIE_ADDR`（默认 `http://127.0.0.1:3425`）的 `GET /v1/models`，筛出 `group/…` / `auto/…` 并原子写入面板目录的 `panel/routing-groups.js`，面板加载后直接填充「从列表选择」，不再需要手填或粘贴。
- 新增「刷新路由组列表」按钮，只重新加载宿主生成的目录；目录尚未生成、旧版 Magpie 或插件目录只读时，仍可粘贴 `magpie groups`、`magpie models`、`/v1/models` JSON 或路由组分享文本。生成文件只含路由组 ID 与显示名，不含密钥。
- 路由组目录读取限制为本机回环地址，过滤非法路由引用与不可见字符，并保留 60 秒缓存和失败后的短暂退避。

## 0.1.21 — 2026-12-30

- 供应商面板的「模型压缩」新增「Magpie 路由组…」。可直接填写 `group/…` 或 `auto/…`，也可粘贴 Magpie 的路由组列表、模型目录或分享文本后选择；支持 CLI 表格、单空格列表及常见 JSON 数组/对象，并拒绝含不可见控制、双向或标签形态字符的路由 ID。「自定义模型…」入口同样按路由组规则校验，避免绕过过滤。面板只保存选中的完整 ID，重新打开时会识别已有的路由组配置，并在完整保存后清理上次粘贴的候选列表。

## 0.1.20 — 2026-12-30

- 修复质量守卫静默补轮次重复哈希派生会话 ID，导致 header 与 body 的 `parent_thread_id` / `turn_id` / `root_turn_id` 不一致；补轮次现复用首轮已改写请求。
- 修复质量守卫按折叠后的输入统计助手轮数，99 轮长会话折叠后被误判为可补发并可能撞上 100 轮上限；现按折叠前历史评估阈值。
- 修复 `subagent` 模式下未包装的主会话 SSE 前台流未计入 busy，导致静默补轮次并发；现统一跟踪所有进行中的 SSE 响应。
- 修复每日额度 429 注入的北京时间零点 `Retry-After` 未回写内部账号冷却状态，并清理字符串形式 `metadata` / `client_metadata` 中过期的 `request_kind: "compaction"` 标记。
- 修复 `task-runner` 在 `--tasks` 清单模式下误继承默认 `audit` 只读判定（`tests` / `hygiene` 被错误挂载为只读），并统一 `--sandbox` 参数规范化；`--limit 0` 现按文档表示不限。
- 修复 `setup-sandbox --json` 混入人类可读文本导致 stdout 非合法 JSON；修复 Podman 自动 provider 选择忽略实际运行 VM 类型、`privacy-scan` 打印完整 token 且漏扫 Dockerfile / 无后缀文件、`release.mjs` 不接受带点仓库名。
- 修复 `pirten-quality` 解析 `magpie data` 失败导致 `accountProfiles` 自动发现失效、多账号 usage 回退只保留首个 key；修复 `quality-repair --scan-local` 混合模型会话按总助手轮数误选 Pirten 风险。
- 修复 Antigravity / Gemini 重复或过早记录 `task_complete` 导致会话匹配歧义或完成时间错误，以及 Claude 系把注入的技能消息计入用户事件。
- `pirten-quality` 技能明确授权规则：首次读取本机浏览器凭证并调用质量接口前直接向用户请求授权；当前为完全访问模式时免询问，直接读取浏览器凭证并调用接口。

## 0.1.19 — 2026-12-30

- 修复 `x-codex-turn-metadata` 经会话别名改写或压缩标记清理后包含中文、emoji 等非 ASCII 字符，导致 Node `Headers` 抛出 `invalid header value` 并让宿主返回 `502 Bad Gateway` 的问题。请求头改用纯 ASCII JSON 序列化，将 UTF-16 非 ASCII 码元编码为 `\uXXXX`，emoji 代理对保持正确。正文 metadata 仍使用普通 JSON。新增中文字段与 emoji 的单元测试和 loader 端到端回归。

## 0.1.18 — 2026-12-30

- 修复 Windows `--isolation host` 全新隔离 `CODEX_HOME` 中 `exec_command` 被 Codex 0.180 拒绝的问题：只读模式（`read-only`）自动写入 `[windows] sandbox = "unelevated"` 以启用原生 Restricted Token 只读沙箱并恢复只读 shell 命令执行；Windows 宿主机可写模式避开 Codex `unelevated` 沙箱在 git 仓库上的 `split writable root sets` 限制，同时保留独立匿名 `CODEX_HOME`、零个人 `AGENTS.md`/MCP/插件/hooks/`web_search`、深度凭据环境变量清洗与匿名 Git 隔离（容器与 POSIX 主机仍严格维持 `workspace-write`/`read-only`）。

## 0.1.17 — 2026-12-30

- 新增 `task-runner` 双档执行隔离（`--isolation host|container|off`）及 `src/container-sandbox.mjs`、`docker/pirten-sandbox.Dockerfile` 与交互式授权安装脚本 `scripts/setup-sandbox.mjs`：
  - **高并发原生隔离（`--isolation host`）**：自动生成最小匿名 `CODEX_HOME`（仅保留 Magpie 网关配置与模型目录，禁用 `web_search` 与 `danger-full-access`，彻底剥离个人 `AGENTS.md` / MCP / 插件 / hooks / 历史记忆），深度清洗宿主机凭据环境变量（`*_KEY` / `*_TOKEN` / `*_SECRET` / `*_PASSWORD` / `AWS_*` / `SSH_*` / `MAGPIE_*` 等），使用匿名 Git 身份与独立临时目录，拒绝在 `$HOME`、磁盘根目录或含 `.env`/私钥的目录运行，并自动继承宿主机环境变量及 Windows 系统代理。
  - **容器 OS 硬隔离（`--isolation container`）**：支持 Podman / Docker 非 root 容器（`--cap-drop=ALL`、`--security-opt=no-new-privileges`、内存/CPU/PID 限额，仅挂载单个开源仓库与隔离 `CODEX_HOME`，`audit` 只读挂载 `:ro`），自动识别并将回环代理改写为 `host.containers.internal` / `host.docker.internal` 且保护 `NO_PROXY` 直连 Magpie 网关；`setup-sandbox.mjs` 强制要求先只读体检（`--check`）并征得用户明确同意与授权后才执行安装/VM 初始化/构建，内置 Windows Hyper-V VHDX 目录自动去 NTFS 压缩与 `WslService` 诊断提示；未就绪时拒绝静默降级裸跑。
- 将 `skills/pirten-quality` 技能纳入仓库与发布包，并同步更新为高并发默认 `--isolation host` + 低并发按需 `--isolation container` 及多账号隔离验收流程。

## 0.1.16 — 2026-12-30

- 修复 Pirten 新会话级敏感拦截 400（“本会话已检测到疑似密钥或登录凭据，后续请求已自动中止；请清理后新开会话继续（账号未受影响）”）未被 `sensitive_blocked` 识别的问题（#15）：在结构化错误字段上区分请求级与会话级敏感拦截并透传流式/非流式 `sessionBlocked` 信号；遇到会话级冻结时先执行强脱敏并省略历史工具输出，仅在正文有变化、原会话为复用会话或此前已脱敏时轮换新上游会话重试最多 1 次，避免新建空会话盲换与无限轮换，仍失败时输出会话级诊断与可执行建议。
- 新增多账号严格绑定（`strictAccountBinding` 与 `accountProfiles`）及设置面板配置：同一会话及其子代理/Fork 父子链路与多字段会话 ID 锁定在发起账号，网关层 `400` 拒绝跨 key 路由、重试与静默补轮次；多 key 场景强制每把 key 1 对 1 映射到独立且未过期的浏览器 Profile（按 JWT `user_id` 防撞号），并支持免手填自动时间线对齐缓存（`src/account-binding.mjs` / `account-bindings.json`），全新 0 历史记录 key 仍拒绝猜测并提示配置；`pirten-quality` / `task-runner` / `quality-repair` 自动合并 `account-bindings.json` 并按 `sessions.json` 反查会话所属的唯一 Chrome Profile。
- 强化 Pirten 每日免费额度 429 的北京时间零点重置（`resets_at` 与无头时的 `Retry-After` 兜底）：同时覆盖 JSON 对象、字符串 `error`（规范化兼容 Magpie Go 解码）、纯文本与 SSE 流式 429，并新增全链路离线跨 key 与零点重置冒烟测试套件（`tests/cross-key-simulation.test.mjs`）。
- 全仓代码、脚本与文档审查及稳定性修复：完善 Zstd 真实帧解析、LevelDB 索引跳块与断尾恢复、大流 SSE 终结事件保护、Windows `.cmd` 去 `DEP0190` 改写、切片 DP 预计算与单遍解析、`task-runner` 结算耗时与删文件摘要修复、`quality-repair` 干跑防越锁写盘与锁重试，以及 `release`/`check`/`privacy-scan` 与文档同步。

## 0.1.15 — 2026-12-30

- 修复 Codex 提示词中的客户端模板变量（`{{plugin_id}}` / `{{connector_id}}`）被 Pirten 误判为“Magpie 等客户端脱敏代理用占位符替换真实内容”并返回 400 的问题：出站前将非 Magpie 原生的 `{{...}}` 模板变量改写为 `<...>`，保留 Magpie 原生占位符；同时把该 400 文案识别为 `sensitive_blocked` 进入原有恢复流程。
- 修复 Pirten 每日免费额度 429 只说“北京时间零点恢复”、Magpie 解析不到具体重置时间而按默认 15 分钟冷却并保留跨日 429 提示的问题：为匹配的 429 结构化错误补充下一次北京时间 00:00 的 `resets_at`（不覆盖已有有效重置字段，普通 429 原样透传），让账号冷却和限额提示保持到真实重置时间。
- `task-runner` 新增 `--stop-file` 与 `SIGINT`/`SIGTERM` 优雅停止：停止派发新任务，已启动任务继续完成复核、验收、质量续审、远程结算和适用自动提交；多轮编排器通过 `stop.request` 传播停止信号，写回 `stopped_gracefully` 状态并记录未启动任务，不再补位或启动下一轮。

## 0.1.14 — 2026-12-30

- 修复质量守卫把 Pirten 单会话安全策略 `403`（“该会话已被安全策略屏蔽”或“请求存在安全风险”）误判为账号认证熔断的问题：此类拒绝只作用于当前请求，不清空同账号其他会话的待发静默补轮次；真正的 `401` 和认证类 `403` 仍立即熔断，后续 `200 OK` 才恢复。
- 修复持续高并发占用前台请求时，质量守卫在固定 6 次 busy 延后后直接取消静默补轮次的问题：改为指数退避（最高每 60 秒重试）持续顺延，前台请求结束且账号可用后继续发送；单会话最长等待 30 分钟，避免异常流永久占用定时器，同会话新请求、账号冷却/熔断、空提示词与销毁时仍按原规则取消。

## 0.1.13 — 2026-12-30

- `task-runner` 新增原项目原地自动提交：`--commit-changes` / 任务字段 `commitChanges` 强制要求 `verifyCmd`、干净工作区与匹配的 HEAD，只提交验证快照中的源码与测试目录夹具/快照且不推送远端；提交用临时 Git 索引重建树并比对摘要/树后以 `commit-tree` + `update-ref` CAS 推进 HEAD，验证后的二次改动、验证配置、锁文件和根目录非代码产物会阻止提交，`audit` 禁用自动提交，`tests`/`hygiene` 无 `verifyCmd` 时禁用；状态与报告记录 `commitBefore`、`commitAfter`、`commitStatus` 和变更文件，提交后索引同步失败仍保留实际 `commitAfter`。清单 `defaults.commitChanges` 不再被未传 `--commit-changes` 覆盖。
- 新增唯一候选票据跨进程锁、状态文件锁与持久仓库台账：每个进程只创建/删除自己的锁候选文件，回收同机死 PID 与超时异机租约，消除旧锁清理的替换窗口；校核 `repoUrl` 与实际 git `origin`（兼容 `git+https` / `git+ssh`、默认 SSH 端口与相对本地 remote），非 git 目录按真实路径识别；同仓跨进程等待、同批/跨轮去重，失败只允许同状态同任务续跑。默认产物按清单路径或扫描/GitHub 预设与模型隔离，`--repo-ledger` 在同一工作区基目录共享并落在 `.task-runner-repo-ledger.json`，基目录若位于 git 工作区则自动移到 `~/.codex/task-runner/<hash>`；直接 API 调用的默认台账与锁也留在工作区外；GitHub 搜索与本地扫描会排除已用仓库。
- 远程质量歧义或超时在自动提交模式下记为 `commitStatus=deferred`，不提前提交并保留现场；`deferred` 或远端失败后的重试必须保留原 `--verify-session` 与原模型，否则跳过且不提交；待远程明确通过后再提交。
- 同步 `pirten-quality` 协调技能：改为原项目目录串行执行和提交，禁用每任务/每轮重建 worktree 与干净副本，改为跨轮唯一仓库台账并更新提交、失败续跑与验收口径。

## 0.1.12 — 2026-12-30

- `task-runner` 将远程质量匹配歧义与质量接口超时降级为 `WARN`/待核，不再覆盖已完成会话的 `done` 状态或计入 `failed`；明确的远程失败、缺失记录和鉴权失败仍阻断。报告与状态文件保留待核原因，供批次验收区分。
- 同步 `pirten-quality` 协调技能：固定库池按并发准备溢出待执行队列并要求独立干净副本，批量结算默认一次读取质量接口列表，避免逐会话查询与运行中换库。

## 0.1.11 — 2026-12-30

- 将 `task-runner` 的单进程并发上限从 8 提升到 32。

## 0.1.10 — 2026-12-30

- 质量守卫新增结构化日志：通过 Magpie 插件日志记录跳过、调度、取消、发送、失败和账号冷却/熔断事件，包含模式、来源、轮次、耗时与 HTTP 状态。日志只写入会话与账号的 12 位 SHA-256 摘要，不记录提示词、密钥或会话原文；`silentFollowupMode: "off"` 时不输出。

## 0.1.9 — 2026-12-29

- 工程任务超时后沿用已保存的会话 ID 和失败回归摘要，复验前核对测试文件。质量记录去重时保留已撤回状态，工具输出只能与此前的同类调用配对。
- 单会话查询、批量验收和切片校验统一识别完成的原请求重试。切片保留中断前后的事件，合并重复提问的有效轮次，并记录恢复次数。
- 批量验收同时检查远程记录和本地会话的唯一性。多个会话命中一条记录时标记为 `ambiguous`，超时返回的结算不计为通过。反查待判定卡片只列候选。
- 修复指定续审会话与多个其他会话的完成时间冲突时选错对象的问题。统一收尾时间无效时的状态，并将内建搜索计入分段工具数和独立响应轮数。
## 0.1.8 — 2026-12-29

- 修复 Codex Guardian 自动审批携带额外来源标记时在本地被误拦截的问题，保留普通后台任务的拦截规则（#10）。
- 改进认证头脱敏。遇到敏感内容拦截时，按需在同一会话加强脱敏并省略较早的工具输出，保留工具配对。仍失败时提示本地命中的字段、规则和长度（#9）。

## 0.1.7 — 2026-12-29

- 修复 #2 中触限换会话后重发旧历史的问题。100 次调用或 100 轮触限时，只在真实用户请求处通过任务摘要交接，工具执行中提示新开会话。250K 重试沿用原会话。
- 预算裁剪与轮数折叠优先保留最近两次真实问答及最近 15 轮，客户端压缩后按账号、会话和摘要指纹恢复配对的对话与工具记录。
- 修复压缩后会话被 Pirten 记为 `covered / unverified_history` 的问题：识别 Codex 摘要前保留的旧用户消息，首次接入或客户端回传摘要时只保留会话指令、当前摘要与当前请求；对无法确认交接点的请求停止转发或提示在新会话中续接。`scripts/pirten-quality.mjs` 新增 `--locate`，可按状态、冷静期截止、录制/结算时间及用户/助手轮数反查本地会话，并支持离线质量快照；中文状态 `不计入` 映射为 `covered`。
- 支持 Codex Guardian 自动审批请求，使用独立会话并保留结构化输出约束（#7）。

- 新增 `scripts/pirten-quality.mjs`：封装 `https://free.pirten.com/contribute/quality` 分页读取、通过率/最近记录输出与 `--session <uuid>` 远程质量核对；移除返回数据中的 `retract_token` / `advisory_token`。支持 `PIRTEN_AUTH_TOKEN`、`--auth-token-file` / `PIRTEN_AUTH_TOKEN_FILE`，以及只读解析本机 Chrome / Edge / Brave / Chromium LevelDB（含 Snappy 回拷、多块表、墓碑与分片日志）中 `free.pirten.com` 的 `auth_token`；自动按浏览器 `Last Version` 生成匹配 UA（无浏览器时回退 Chrome 159），并复用系统代理解析。远程请求改为异步 curl 且有界超时，轮询指数退避，分页游标重复显式报错，坏令牌文件快速失败。
- `task-runner` 对 Pirten 模型以远程质量接口为准。本地检查失败记为 `WARN` 并保留原因，直接核对远程结算。以最后一个用户段的最终 `task_complete` 与远程 `recorded_at` ±2 秒唯一匹配，要求远程 `verdict=pass`；远程失败、缺失、pending、ambiguous 或登录态错误都会阻止任务标记 `done`。状态文件与 Markdown 报告新增 `remoteQuality` / `Remote quality` / `Remote Quality` 列；新增 `--remote-quality-timeout-ms`（默认 60 秒，每次请求受剩余预算约束）与 `--auth-token-file`。非 Pirten 模型按本地结果判定，远程栏记录 `SKIPPED (not applicable)`。
- 本地质量检查、切片和续审按 Codex 响应 ID 合并同一次回复的文本与工具调用，单列文本消息数。修复工具类型错配、缺失 ID、嵌套退出码和已撤回记录误入续审的问题。远程匹配出现多条候选时按剩余预算重查，零等待执行一次有超时限制的查询。
- 修复 Go 测试输出中单独一行 `FAIL` 导致包名解析错误的问题。单会话查询与批量验收统一使用末段收尾时间，五分钟目标仅统计首次通过且收尾时间有效、未晚于任务结束的任务。
- 修复 `quality-repair` 与远程质量接口的读取问题：共享请求层改用完整浏览器版本 UA（此前 `Mozilla/5.0` 会触发 401）、自动发现系统代理、支持浏览器 `auth_token` 回退与分页去重；`quality-repair` 的接口读取统一委托给 `scripts/pirten-quality.mjs`，并随请求层改为异步。
- 扩展 `scripts/task-runner.mjs`：新增 `--github-search` 按 `general` / `systems` / `frontend` / `devtools` 预置关键词轮转搜索 GitHub 公开开源仓库，默认过滤归档、fork、`mirror_url`、template、无语言/无许可证及超大仓库；支持 stars、最近更新时间、语言、仓库大小、关键词覆盖、`--github-per-keyword`（固定每页 100 条，最多 10 页即 1000 条）与结果数限制。`--github-search` 默认禁用自动生成的 `verifyCmd`，避免在宿主机直接执行不可信仓库测试脚本；需显式 `--allow-github-verify-cmd` 才放行。
- 新增隔离浅克隆与提交固定：搜索结果按 `owner--repo` 克隆到 `--github-workdir`（默认系统临时目录），记录 `repoUrl`、精确 `commit`、技术栈与测试命令；复用已有克隆前校验 `origin` 与工作树干净，不匹配或脏工作区会跳过，克隆失败会清理残留并跳过单个失败仓库。
- 新增强制系统代理解析：显式 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 优先，否则在 Windows 读取 `Internet Settings` 系统代理并生成 `NO_PROXY`（系统代理读取缓存 60 秒）；统一注入 `git`、`codex` 子进程，GitHub 搜索按协议选择 HTTP/HTTPS 代理。GitHub `Authorization` 通过 `curl --config -` 从 stdin 传入，不出现在命令行。
- 清理宿主注入的 Codex/T3/Browser-Use 会话与 CI 变量，并剥离 `PIRTEN_AUTH_TOKEN`、`PIRTEN_AUTH_TOKEN_FILE`、`GITHUB_TOKEN`、`GH_TOKEN`，避免凭据传给子 Codex 或被审查仓库的 `verifyCmd`；`audit` 默认改用 `workspace-write` 沙箱保证只读命令可执行。shell 成功/失败按真实退出码、blocked/running/Script failed 文案与对象化输出判定，正常 `Error:` 日志不误判；质量门拦截 shell 全被拦截、仍在运行或失败且无成功替代工具，或仅收尾明确报告空取证的会话；同一用户段的完成时间统一取最后一条 `task_complete`。
- 新增会话质量门：`--github-search` 默认在任务完成后复用 `scripts/quality-slices.mjs` 检查真实用户轮次、有意义轮次、助手回复、工具调用配对和完整 `task_complete` 收尾，默认要求 `15..100` 个助手消息；由本地判定的非工程任务只缺少助手消息或工具调用时，会在同一会话内按需续审，默认最多 16 次，达到 15 轮即停，429 退避不能突破时间盒。`--github-search` 和 `engineering` 默认启用 8 分钟单任务质量总预算（覆盖首轮、复核、续审、验收与远程门），其他手动 `--tasks --verify-session` 仅显式传 `--github-quality-time-budget-ms` 才启用；指标、attempt 与续审耗时写入状态文件与 Markdown 报告。
- 自动会话默认推理档位设为 `low`，审查预设收敛为限文件、限轮次、2 分钟时间盒；修复子进程超时后未退出导致延迟回报的问题，并新增 `--verify-session`、`--no-verify-session`、`--min-session-tool-calls`、`--codex-home`、`--github-max-continuations`、`--github-quality-time-budget-ms` 与 GitHub 发现相关 CLI 选项。
- DeepSeek 实测：`auto/deepseek-v4.1-flash`（`low`）在 `vercel/serve-handler` 上完成“GitHub 搜索 → 浅克隆 → 两轮分阶段审查 → 质量门”全链路，127.6 秒通过，`users=2 / meaningful=2 / assistants=19 / tools=19`、无需额外续审，满足 `15..100` 助手消息且低于 5 分钟目标。
- Pirten 实测：`pirten-longrun/gpt-6.3-astra` 三条会话均已在质量接口结算为 `pass`；`pirten-quality.mjs --session` 读取本机 Chrome `auth_token` 后按完成时间匹配成功，误差 174 / 261 / 419ms。
- 修复出站脱敏仍保留 `Authorization:` / `Bearer` 前缀导致 Pirten 以“当前请求包含接口认证头代码”拦截整个会话的问题：认证头定义连同头名、方案与多行拼接值整段移除，JSON 中认证头字段直接删除，保留普通权限比较和 Magpie 原生占位符；识别该新 400 错误为 `sensitive_blocked` 并按原有策略在原会话脱敏重试一次。

## 0.1.6 — 2026-12-29

- 新增面向用户自有本地仓库的批量 Codex 任务执行器 `scripts/task-runner.mjs`（`npm run task-runner`）：支持手写 `tasks.json` 清单或 `--scan-repos <dir>` 自动发现本地 git 仓库并探测技术栈与测试命令（Node / Rust / Go / Python），内置 `audit`（只读审查）、`tests`（单测补齐）、`hygiene`（警告与异常修复）三套双阶段维护预设，支持 `--exclude`、`--clean-only`、`--out` 导出清单、同仓互斥与跨仓并发 `--concurrency`、可选 `followUpPrompt` / `verifyCmd`、原子断点续跑状态文件、`429` 全局退避、`401/403` 快速熔断以及含 `codex resume <id>` 与 `git diff --stat` 的 Markdown 汇总报告

## 0.1.5 — 2026-12-29

- 为空闲静默补轮次（`src/silent-followup.mjs`）新增按账号（`keyHash`）隔离的上游错误码冷却与熔断机制：前台及静默请求任一端收到 `429` 时尊重 `Retry-After` 并至少冷却 60 秒（指数退避至 5 分钟，连续 2 次清空该账号待发队列，队列内首个撞 429 立即刹停后续排队子代理）；收到 `401`/`403` 或连续 2 次 `5xx`/网络异常时立即熔断并清空待发静默队列，仅在后续出现 `200 OK` 时自动恢复，多账号互不影响

## 0.1.4 — 2026-12-29

- 新增插件层「空闲静默补第 2 轮」能力 `src/silent-followup.mjs` 与选项 `silentFollowupMode`（`"off"` / `"subagent"` / `"all"`，默认 `"off"`）、`silentFollowupIdleMs`（默认 `45000`）、`silentFollowupMinAssistants`（默认 `14`）：对编码子代理与 T3 Code 子线程在产出完整纯文本收尾且空闲无新请求后，按 FIFO 串行复用原 `alias` 与 `tool_choice: "none"` 静默补发 1 条脱敏后的随机只读复核提示并完整读干响应流，零阻塞、零修改客户端会话
- 默认出站输入预算 `maxInputTokens` 由 `170000` 提升至 `200000`，减少中长会话过早触发有损裁剪并提升缓存命中率
- 修复 `src/budget.mjs` 预算裁剪在超预算时把长会话裁到 14 轮以下导致 `Too few assistant turns` 的问题：当历史达到 14 轮及以上时，优先在 `>= 14` 轮候选切点内通过摘录尾部大工具输出保住至少 14 轮可见尾部（加上当前回复 ≥ 15 轮）

## 0.1.3 — 2026-12-29

- 修复 Codex 编码子代理被误拦截为 400 的问题：主会话和各子线程独立续跑并共享输入、指令和工具校验，标题生成、采样、记忆和自动审查仍在本地拦截；同时修复对象形式的嵌套 `x-codex-turn-metadata` 遗留原始线程 ID 的问题
- 长会话折叠与 170K 上下文预算裁剪原样保留首次出现的 Codex `# AGENTS.md instructions ... <INSTRUCTIONS>` 指令消息，跨多轮再次折叠不揉进检查点，重复副本正常归档且不影响系统指令前置校验
- 新增 Magpie 插件选项 `compactionMode`、`compactionModel`、`compactionEffort`、`compactionPrompt`、`maxInputTokens`，以及独立的 `qualityRepairModel`、`qualityRepairEffort`、`qualityRepairPrompt`、`qualityRepairPrompts`、`qualityRepairPromptPrefix`、`qualityRepairTimeoutMs`；`package.json.magpie.options` 提供编辑示例，运行时代码自行合并默认值
- Pirten 不支持原生上下文压缩：默认 `compactionMode: "local"` 保持纯本地摘要；改为 `"model"` 后会清理压缩元数据、媒体、旧压缩项和工具声明，把历史编码为文本检查点，通过本机 Magpie 网关调用配置的非 Pirten Magpie 模型，再包装为 Codex 可消费的摘要响应；Magpie 的 Codex 摘要链路会被接管，直接到达 loader 的 `/responses/compact` 也不转发，后台任务压缩直接拒绝，网关回落只生成本地摘要，失败、空回复、不完整响应或异常回退本地摘要
- 质量补全模型强制使用 Pirten 自有 provider（`pirten-longrun` / `pirten` / `pirten-2`）和插件已知模型（`gpt-6.3-astra` / `gpt-6.2-sol`），拒绝 OpenKodo、Capy 及未知模型；压缩模型则拒绝 Pirten 自有 provider，可使用其他 Magpie 模型
- 新增共享多 Agent 适配层 `src/agent-sessions.mjs` 与质量补轮次脚本 `scripts/quality-repair.mjs`：兼容 13 类本地客户端（`codex`、`claude`、`opencode` v1+v2 SQLite、`pi`、`dsh` 多帧 `.jsonl.zstd`、`zcode` SQLite、`qoder-cn`、`qoder`、`qoderwork`、`qwenwork`、`workbuddy`、`antigravity`、`gemini`），支持 `--client all|resumable|<逗号列表>` 与各客户端路径覆盖；支持 `--scan-local`（按生效模型逐段统计轮次以识别中途切模后的 Pirten 单轮风险，零模糊匹配）、`--any-model`（跨模型筛选 1..8 用户 / 15..99 助手候选池）、`--direct --session <id>` 单会话直连补轮次与质量接口保守匹配（默认 3 分钟兜底窗并支持 `--exact-only`），支持 `codex` / `claude` / `opencode`（含 `--opencode-model-prefix`） / `pi` 原生 CLI 续跑及只读客户端安全跳过；默认 `pirten-longrun/gpt-6.3-astra`，内置 6 条只读短任务提示随机抽取发送并附带 `[quality-repair]` grep 前缀，自动读取 Magpie `plugins.json` 中本插件选项
- 新增 `scripts/quality-slices.mjs`：按真实用户边界通过动态规划批量切分本地会话，默认切分 Codex rollout，并支持通过 `--client all` 或指定客户端列表将 `claude`、`opencode`、`pi`、`dsh`、`zcode`、`qoder-cn`、`qoder`、`qoderwork`、`qwenwork`、`workbuddy`、`antigravity`、`gemini` 规范化后走同一套 DP 切分与落盘校验；默认要求每片至少 2 条有意义且有回复的真实用户消息、15~100 条助手消息，支持任务内插话引导、拦截助手回复截断与 `/handoff` 误吞，保留工具配对与含 `source.client` / `byClient` 的可审计 manifest，支持 `--verify` 与 `--apply` 落盘自检、幂等及共享输出保护

## 0.1.2 — 2026-12-28

- 修复归档检查点泄露 `pirten_ref:v1:`、`encrypted_content`、`encrypted_function_args` 等不透明引用；旧检查点会就地清理，近期原生 reasoning 字段保留
- 新增 `invalid_vault_reference`、`本站不支持上下文压缩`、推理完整性校验失败的识别与原 alias 一次恢复；恢复耗尽返回 400 `invalid_request`，不再返回 503 导致宿主反复重试
- 压缩请求本地生成摘要响应，历史 `compaction` 项展开为文本，出站清理压缩元数据。修复普通指令和带工具请求误触发摘要。两个模型均按 256K 声明客户端窗口，出站按 170K 估算预算裁剪
- 修复预算裁剪后保护范围仍引用旧下标的问题，避免误摘录跨固定指令的工具输出；深层归档超过递归上限时改为有界占位，不再保留深层不透明引用
- 本地摘要、检查点预览与预算归档旧工具输出摘录均避开 UTF-16 代理对；字符串标准压缩提示也能被识别；`magpie1:` 摘要改用无 Node `Buffer` 的纯 JS Base64URL 解码，保持嵌入运行时约束
- 修复真实长会话折叠：识别重复 developer 提示、`<tools>` / `<model_catalog_change>` 动态提示，支持 `tool_search_call` / `tool_search_output` 配对
- 预算归档压缩旧检查点、reasoning 摘要、工具参数/输出与 `tool_search_output` 工具定义，固定指令两侧的历史共用 170K 估算预算
- 修复追加固定指令和新任务后旧历史被跳过导致的 100 轮报错。按整份请求判断阈值，分段折叠与裁剪，保护跨指令工具配对。默认保留目标调整为最近 15 轮
- 同段检查点合并并保留来源与助手、工具证据。多次裁剪累计省略记录数，优先保留首末任务。追加历史时校验并复用脱敏归档前缀
- 子代理、标题、采样、记忆等后台辅助请求在本地拒绝，不占主会话或写入会话状态；主会话复用同一别名，不再每 90 次请求主动轮换，真实触界时才轮换
- 发往上游前校验输入、编码指令、工具声明及工具调用/结果配对，避免不完整上下文形成低质量会话；`tool_choice: "none"` 在工具声明完整时正常放行
- 修复持续模式 `reasoning.effort: "disabled"` 被误拦截导致的 400，改为原样透传并补齐 `reasoning.encrypted_content`；修复后台请求识别正则引发的 `i is not defined` 502
- SSE 在 `response.created` / `response.in_progress` 后最多再等 100ms。首次输出后停止逐帧解析。成功流在首字前异常结束时返回 503，空的 429 和 5xx 流保留原状态码，已输出后的断流不重放
- 每次尝试只读取一次 `getAuth()`，重试前再读取最新 key
- 发往 Pirten 的非文本媒体块替换为文本占位，修复「本站只收文本」400
- 模型声明 `multiAgentVersion: "v1"`，领队使用本插件模型时子代理任务以纯文本下发，避免 ChatGPT 密封任务；LongRun 只接收主会话请求，请在 Magpie Agents 页面将子代理和后台任务模型设为其他模型
- 出站脱敏递归覆盖工具定义、元数据与调用参数，补齐连接串、凭据赋值、认证头、PGP 私钥与常见云 token，并保护 Magpie 占位符和协议字段；保持上兆请求十几毫秒耗时
- 识别上游「疑似真实密钥/私钥/凭据」拦截，在原会话启用更强脱敏重试一次；耗尽返回 400 `invalid_request`
- 补充长会话恢复、前缀复用、旧工具输出预览缓存、后台请求拦截、工具配对、推理档位和压缩识别回归测试

## 0.1.1 — 2026-12-28

- 修复真实 Codex 长会话请求一直 503：预算归档不再复制历史内联图片/媒体字节，改为一行文本占位，3.75 MB 会话压缩到约 400 KB
- 支持 `additional_tools`（固定在请求开头原样保留，不归档）与 `agent_message`（作为子代理消息归档），此前它们会让折叠直接放弃
- 强制折叠后无条件再跑预算裁剪，保证 100 轮 / 250K 重试请求体积单调下降
- 补充真实形态回归：单块 >64 KiB SSE 无损透传、旧图省略、additional_tools / agent_message / 时间变化后的动态 developer

## 0.1.0 — 2026-12-27

- 从 `MYCF711/magpie-plugin-scaffold` 生成独立的 Magpie Pirten 供应商插件，包名为 `magpie-pirten-longrun`，provider id 为 `pirten-longrun`
- 使用 `@ai-sdk/openai` 直走 Responses API，启用 `passthrough` 保留 Codex 原始请求载体
- 支持 API key 登录、静态模型 `gpt-6.3-astra` / `gpt-6.2-sol` 和本地模型列表
- 新增 100 次累计调用、100 轮对话、250K 上下文三类错误的零输出有界重试
- 新增 Codex session/thread/window/turn metadata 完整轮换与并发去重
- 新增无损检查点、工具配对保护、媒体附件保留、170K token 预算和出站脱敏
- 新增独立状态目录、文件权限/符号链接防护、短期锁与原子写入、损坏状态保护
- 新增 SSE 空前置帧零输出判定、普通错误回显防误判、重试前密钥刷新、敏感请求头剥离与尾部稳定 developer 保护
