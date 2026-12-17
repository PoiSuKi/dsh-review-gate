# 验收对照（需求 1–6 → 代码 → 运行路径）

包：`dsh-review-gate@0.1.7` · 命名空间 `dsh-review-gate` · 入口 `index.js`（Host）+ `client.js`（Browser）

## 1. 触发：主 agent 派 agent 写完代码后，插件按设置里的模型独立派 agent 审查

| 环节 | 代码位置 | 运行路径 |
| --- | --- | --- |
| 观察写文件 | `index.js` → `apply()` 里 `ctx.on('tools/post-execute', …)` → `engine.onToolExecuted` → `readToolExecution()` + `extractPaths()` → `noteWrite()` | 任何 `write`/`edit`/`multi_edit`/`apply_patch` 工具执行后，把路径记进该根会话的 `gate.dirty` |
| 记录改动归属（仅日志） | `noteWrite()` 里 `if (sessionId !== root) gate.fromSubagent = true` | `fromSubagent` 只写进流水账与进度面板，默认不参与触发判定 |
| 等一轮结束 | `engine.onAgentStatus` ← `ctx.on('agent/status', …)`；只处理根会话 `idle` | 子 agent 的空闲被 `parents.has(id)` 过滤 |
| 决定派遣（与谁写的无关） | `maybeDispatch()` → `dispatch()`；`onAgentStatus` 里 `if (prefs.triggerScope === 'subagent' && !gate.fromSubagent) return;` | 默认 `triggerScope='any'`：`phase ∈ {idle,passed,failed}` + 本轮有未审改动即派遣（`blocked` 只接受手动「立即审查」，并记一行日志说明），主 agent 亲手写、子 agent 写都算。只有显式改成 `subagent` 才要求改动来自子 agent |
| 用设置里的模型 | `resolveRoute(prefs, agent)`：①设置里填了 provider+model → 用它；②否则 `sessionRouteOf(agent)` 读 `agent.model.current()`，即**本会话正在用的模型**；③都拿不到才退回 `llm.listProviders()` / `listModels()` 目录首项 | 设置里留空（默认）＝跟随本会话模型，`reasoningEffort` 也继承会话的；`model.source` 记下这一轮用的是哪条路径，UI 与日志都显示 |
| 独立派遣 | `subagents.startActivation({ provider:'spawn', parent:rootAgent, agentOptions:{provider,model,reasoningEffort}, delivery:'parent' })` | `spawn` = `dsh-subagent-spawn-in-process`，`inheritsParentContext === false`，全新会话 |

自测记录（本机，2026-12-14）：派 `smoke-writer` 子 agent 写入 `_probe/review-smoke/user-store.js` → 流水账出现 `子 agent 写入 1 个文件` → 本轮结束进入派遣。

## 2. 维度与产出：多维度全量审查，P0/P1/P2 分级 + 修复建议，回传当前会话 agent

| 要求 | 落点 |
| --- | --- |
| 维度 | `prompt-default.mjs` → `【维度清单】`：逻辑正确性、功能实现、安全、BUG 与鲁棒性、UI 与可用性、性能、可维护性（7 组） |
| 全量 | 提示词 `【方法】` 第 1 条要求逐文件从头读到尾、看调用方；第 3 条要求跑仓库已声明的检查命令（`npm run check` / `tsc --noEmit` / `pytest -q` / `go vet`），并区分"代码缺陷"与"环境缺失" |
| 分级 | `【分级】`：P0 阻断 / P1 重要 / P2 建议；每条必须带编号、`文件:行号`、触发路径、修复建议，禁止"建议检查一下" |
| 结构化 | `REPORT_CONTRACT` 要求在末尾输出 ```json 块：`verdict` / `counts` / `findings[{id,severity,file,line,title,detail,suggestion,status}]` |
| 回传 | `delivery: 'parent'` → 审查员最终回复作为消息投递给当前会话主 agent（与主 agent 自己派的子 agent 报告同一通道，不抢位） |
| 计数 | `extractJsonBlock()` 三级解析：围栏 ```json → 以 `"findings"`/`"verdict"`/`"reviewId"` 为锚点找裸 JSON → 括号配平切片；再 `normalizeFindings()` → `countOpen()` 重算计数，不信任模型自报 |
| 解析失败不放行 | `parsedCount === 0` → `verdict = 'unparsed'`（有原文）或 `'empty'`，闸门置 `failed`，`lastError` 提示检查提示词里的 `{{reportContract}}`；原文留在 `records[].reports` 里可查 |

## 3. 可配置：自定义提示词（默认已预填）、推理等级、团队协作开关

| 配置项 | 默认 | 读取 | 写入 |
| --- | --- | --- | --- |
| `prompt` | `DEFAULT_PROMPT`（1604 字符，7 维度 + 分级 + 契约） | `readPrefs()` → `ctx.fiber.entry.options.config.prompt`，空则回退默认 | `POST /api/review-gate/settings {patch:{prompt}}` → `settings.update(ns, patch)` |
| `reasoningEffort` | `""`（模型默认） | 同上；`resolveRoute()` 里按 `reasoning.efforts` 校验 | 同上；切换模型时 `GET /api/review-gate/efforts?provider&model` 重新拉选项 |
| `team` | `false` | `readPrefs().team` | 同上 |
| 其它 | `enabled=true`、`provider/model=""`、`blockOn="P0,P1"`、`maxRounds=3`、`autoRecheck=true` | `DEFAULTS` 常量 | 同上 |

设置页字段全部 `.volatile()`（settings 服务只投影 volatile 字段），命名空间用 `ctx.fiber.entry.options.id`（短 id）——与参考插件 `dsh-prompt-rewriter` 的写法一致；错误文案在 `describeSettingsFailure()` 里翻译（"请重启 Harness" / "插件缺陷" / "已在别处修改"）。

## 4. 时机与不冲突

| 约束 | 实现 |
| --- | --- |
| 交付前 | 只在根会话 `idle` 派；`awaiting-fix` 期间不算完成 |
| 不抢资源 | `waitForCapacity()`：`subagents.capacityOf(agent)`，只在 `running < max(1, limit-1)` 时派（留一个空位给主 agent），不足则 2.5s 退避、90s 上限 |
| 不互相阻塞 | 派遣是 `void dispatch(...)`，不阻塞事件循环；HTTP 的 `run` 在 `inflight` 存在时直接 409 |
| 不覆盖别人结论 | 不调用 `interrupt` / `selectModel` / 不写别人的会话；`reviewerIds` 登记自己的 childId，三个事件入口都过滤；审查员只读（提示词硬约束），产物是文本 |
| 不审半成品 | 子 agent 结束只记账；真正派遣要等根会话空闲 |
| 不重复烧钱 | `awaiting-fix` 且 `dirty.size === 0` 时跳过；`RECHECK_COOLDOWN_MS = 15s` |

## 5. 复审闭环

1. 第 N 轮报告 `verdict: fail` / 阻断级 `open` → `finalizeRound()` 置 `phase = 'awaiting-fix'`，保留 `findings`；
2. 主 agent 按清单修改 → 新一轮写文件 → 本轮 `idle` → `onAgentStatus` 命中 `awaiting-fix` 分支 → `maybeDispatch()`；
3. 第 N+1 轮提示词注入 `RECHECK_BLOCK`：上一轮 `findings` JSON + 三条 `status` 定义（`fixed` / `open` / `unverified`）+ "旧问题沿用原 id，新问题用新编号"；
4. **"修改完成"的判定**：`status !== 'fixed'` 的条目按严重度计数，`blockOn` 里任意一级 > 0 → 不放行；全 0 → `passed`（**保留**这一轮的非阻断问题供 UI 展示，下一批改动开始时才清空）。`status` 由审查员在核对过改动后给出（`fixed` 必须能指出改在哪、跑了什么验证），插件只做计数与闸门，不替模型宣布完成；
5. `round >= maxRounds`（默认 3）仍有阻断问题 → `blocked`，停止自动复审；审查自身失败（无模型 / 并发满 / 超时 / 中止）→ `failed` + `lastError`，不推进轮次。

补齐的三条硬规则（0.1.6，均为第 2 轮复审查出的真实缺口）：

- **只认最后一个结论块**：`extractJsonBlock()` 只看报告末尾的 ```json 块，且要求对象、含 `findings`/`verdict`、非数组；该块损坏时不再回退到更早的块（复审提示里会回显旧问题数组，退回去等于拿旧 JSON 当结论）。
- **失败不消费改动**：`finalizeRound()` 仅在 `stopReason === 'completed'` 时才写 `findings/counts/round` 并清 `dirty`；`failed` / 超时 / 截断 / `unparsed` 一律保留，主 agent 下次空闲自动重试。`blocked` 之后只有手动「立即审查」能再派。
- **漏报即未修**：复审轮里上一轮未 `fixed` 且本轮报告未提及的条目，补记 `status: "unverified"` 并计入阻断（本地小模型漏条很常见，漏一条就等于放行一条没修的问题）。

## 6. 进度可视化

| 入口 | 位置 | 刷新 |
| --- | --- | --- |
| 会话头部胶囊 | `conversation.session.header.utilities`（order 45），「对话 / 轨迹 / 上下文」这一行右侧 | 1.5s 轮询 `GET /api/review-gate/state?sessionId=…` |
| 浮层 | 点胶囊 → portal 到 `body`：阶段、轮次、P0/P1/P2、审查范围、逐条问题、历史轮次、事件日志、立即审查/重开/中止 | 同上 |
| 设置页进度区 | 设置 →「交付前审查」底部 | 2s 轮询 `GET /api/review-gate/state` |
| 流水账 | `review-gate.journal.jsonl`（`apply` / `log` / `idle`） | 文件追加，无鉴权也能看 |

`GET /api/review-gate/state` 返回：`gates[]`（`rootSessionId`、`phase`、`round/maxRounds`、`counts`、`blockOn`、`scope`、`dirtyFiles`、`model`、`findings[]`、`records[]`、`lastError`、`updatedAt`、`inflight`）、`log[]`、`prefs`、`inflight`。报告全文不进 `state`（只带 `reportChars`），需要原文时按需取 `GET /api/review-gate/report?id=<reviewId>`。

## 开箱可用 / 可运行性证据

- 宿主加载：`C:\Users\75333\.dsh\logs\desktop-next.log` → `Plugin enable dsh-review-gate: applied`，`plugins.summary … "failed":0`；`review-gate.journal.jsonl` 首行 `{"kind":"apply","ns":"dsh-review-gate","enabled":true}`。
- 默认提示词：`node -e "import('./prompt-default.mjs')"` → 1604 字符，含 `{{reportContract}}`、`{{files}}` 等占位符；设置页 GET 返回的 `values.prompt` 即该文本，`defaults.prompt` 供"恢复默认"。
- 语法/加载：`node --check index.js`、`node --check client.js`、`node --check prompt-default.mjs` 全部 exit 0。

## 0.1.7：第 4 轮复审后补的运行路径

| 行为 | 代码位置 | 可验证方式 |
| --- | --- | --- |
| 失败的写文件调用不进闸门 | `index.js`：`ctx.on('tools/post-execute', (exec, result, next) => { engine.onToolExecuted(exec, Boolean(result?.isError)); … })` → `onToolExecuted()` 的 `if (failed) { … return; }` | 让 `edit` 用不存在的 `old_string` 失败一次，日志出现「工具 edit 调用失败（result.isError），这次没有文件被改动」而不增加待审计数 |
| shell 改文件也能触发复审 | `snapshotScope()`（成功后对送审文件做 mtime/size 快照）→ `changedSinceScope()`（`awaiting-fix` 且 `dirty` 为空时比对）→ `addDirty()` | 复审阶段用 `win_bash` 跑 `sed -i` 改一个送审文件，主 agent 空闲后日志出现「检测到 N 个文件在磁盘上被改动（shell / 外部工具），继续复审」并真的派第 N+1 轮 |
| `todo_write` / `schedule_edit` 不算写文件 | `NOT_FILE_TOOLS` + `isWriteTool()` 首行判断 | 更新待办后 `reviewScope=all` 下也不会出现 `memory` 这个"文件" |
| 「立即审查」在预备期有明确反馈 | `handleRun()`：`if (pending.has(...)) return 409`；`client.js` 的 `GateEntry.run/abort` 的 `catch` → `setNotice()` → `GateModal(notice)` | 派遣预备期（解析模型 / 等空位）点立即审查，浮层顶部出现「触发失败：正在准备本轮审查…」 |
| 中止后不自动重派 | `handleAbort()` 置 `gate.holdUntilManual = true`；`onAgentStatus()` 的 `if (gate.holdUntilManual) return;` | 点中止 → 继续对话若干轮 → 不再自动派遣；点「立即审查」后恢复 |
| blocked 只接受手动触发且留痕 | `onAgentStatus()`：`if (gate.phase === 'blocked') { if (!gate.blockedNotified) pushLog('轮次已用尽…') ; return; }` | 达到 `maxRounds` 后再写代码并空闲，日志出现一次该提示，不派遣 |
| 浮层键盘可达 | `client.js` `GateModal`：`role:"dialog"` / `aria-modal` / `aria-label` / `ref` 聚焦关闭按钮 / `window.addEventListener('keydown', …, true)` 处理 Esc | Tab 进浮层后按 Esc 关闭 |
| 轮询不重叠 | `client.js` `usePoll` 的 `busy` ref | 宿主慢响应时，Network 面板里 `/api/review-gate/state` 不出现并发堆积 |
| 同一文件多写法去重 | `pathKey()` / `addDirty()` / `dropDirty()` | 子 agent 用绝对路径写 `app/index.js`、主 agent 用 `apply_patch` 的相对路径再改，待审计数仍为 1 |

## 0.1.41：会话审查控制（「本会话开启审查」）

需求：会话右上角插件面板里新增「本会话开启审查」，**默认关闭**（所有新会话默认不审），只有打开才在交付前审查；已开启并审过的会话再关掉，后续不再审，除非重新打开。

| 行为 | 代码位置 | 可验证方式 |
| --- | --- | --- |
| 新会话默认关闭 | `index.js` 的 `sessionReview = new Map()`（缺省不在表里）→ `onAgentStatus()` 的 `if (!sessionReview.has(id)) return;`、`maybeDispatch()` 的 `if (!sessionReview.has(gate.rootSessionId)) return;` | 开一个新会话写一个代码文件 → 回合结束，日志只有 `idle`，不派遣；卡片显示「本会话未开启审查」 |
| 浮层里打开 / 关闭 | `client.js` `GateModal` 顶部 checkbox → `GateEntry.toggleSession` → `POST /api/review-gate/session` → `index.js` `handleSession` | 点头部胶囊 → 勾选「本会话开启审查」→ 立刻刷新，卡片状态变为待审；`state.json` 的 `sessions` 出现该会话 id |
| 关闭后不再审、正在跑的轮次被中止 | `handleSession` 的 disabled 分支：`pending` → `pendingAbort.add(root)`，`inflight` → `entry.controller.abort(new Error('用户关闭了本会话审查'))`，清 `recheckTimer`；`onAgentStatus` / `maybeDispatch` / `handleRun` 的门禁 | 开启后审一轮 → 取消勾选 → 再写代码，回合结束不再派遣；日志「已关闭本会话审查：后续不再自动审查，历史结果与待审清单保留」 |
| 关闭保留历史、重新开启续跑 | 关闭只动会话开关，不清 `gate.dirty` / `findings` / `records`；开启时清 `holdUntilManual` / `failStreak` 并在条件满足时立刻 `maybeDispatch` | 关掉再打开 → 卡片恢复同一轮的问题与待审清单，自动派遣继续 |
| 会话开关与闸门解耦 | `sessionReview` 独立于 `gates`，落盘 `state.json.sessions`；重载后 `hydrateState` 回填 | 重启 DSH → `sessions` 仍在，之前开启过的会话继续开、没开过的仍关 |
| 全局 `enabled` 仍是最外层门禁 | `onAgentStatus` 先检查 `prefs.enabled` 再检查 `sessionReview`；`handleRun` 在会话未开启时返回 409 并在浮层 `notice` 显示中文原因 | 全局关 → 即使会话开着也不审；会话关 → 点「立即审查」得到 409 提示 |
| 手动触发的门禁 | `handleRun`：`if (!sessionReview.has(rootSessionId)) return Response.json({ ok:false, error:'本会话尚未开启审查…' }, { status:409 })` | 新会话直接点「立即审查」→ 提示先打开「本会话开启审查」 |
| 浮层与设置页的可见性 | `stateFor` 返回顶层 `session` 与每个 gate 的 `sessionEnabled`；`client.js` `GateCard` 显示 `sessionOffHint` | 关闭会话审查后，设置页对应卡片出现「本会话未开启审查」提示 |
