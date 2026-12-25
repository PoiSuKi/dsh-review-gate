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

## 0.1.46：审查周期连续性 + 分层解耦

需求（m05598，m05677 确认无 P3）：闸门放行但仍有 P2 时，主 agent 改完再派不能把计数从第 1 轮重算，也不能丢掉前几轮的问题；把项目依赖梳理成分层结构；审核通过后经 `gh` CLI 推送。

| 行为 | 代码位置 | 可验证方式 |
| --- | --- | --- |
| 放行但仍有未关闭问题时，下一轮仍是复审、轮次接着数 | `lib/domain/cycle.js` `isRecheckReview(gate)`（`phase !== 'passed' || hasOpenFindings(findings)`）/ `planRound(gate)`；`lib/engine.js` `runReview` 开头用 `planRound` 的结果决定是否清空与轮次号 | `node --test test/cycle.test.mjs`「放行但仍有 open P2：下一轮是复审，轮次接着数…」；真机：放行后修 P2 → 下一轮 `round` 递增、`counts` 不清零 |
| 前几轮未关闭的问题带给独立审查员 | `previousFindingsFor(gate, recheck)` 只留 `status !== 'fixed'` → `renderPrompt({ previousFindings })` 的 `{{recheckBlock}}` | `test/cycle.test.mjs` 断言提示词含 `P2-1` / 旧问题标题、不含已 `fixed` 的旧问题；审查员报告里的旧问题被逐条核对 |
| 审查员漏报旧问题时不会静默消失 | `carriedFindings(previous, findings, cwd)` 补录为 `unverified`；`countOpen` 计入 `open`/`unverified` | `test/cycle.test.mjs` 的 `silent` 断言 `countOpen(silent).P2 === 1` |
| 只有全部 fixed 且已放行才开新周期（轮次归 1、清旧清单） | `planRound` 的 `reset = !recheck && phase === 'passed'`；`runReview` 只读计划，真正清空 `findings / counts / round` 推迟到成功收尾的 `finalizeRound`（准备期失败或被中止不丢上一轮清单） | `test/cycle.test.mjs`「已放行且上一轮问题全部 fixed…」；整条闭环用例最后一步 |
| 放行 / 阻断 / awaiting-fix 的阶段推导集中到纯函数 | `phaseAfterRound({ counts, blockOn, round, maxRounds })`（`finalizeRound` 成功分支唯一的阶段赋值） | `test/cycle.test.mjs`「phaseAfterRound…」 |
| 分层依赖：组合根只组装、routes 只注册、engine 编排、config 管配置、infra 管宿主与磁盘、domain 纯函数 | `index.js`（无 `node:fs`、≤140 行）；`lib/routes.js`（零 import）；`lib/engine.js` 只 import `./domain/*`、`./config.js`、`./infra/*`；`lib/config.js` 只 import schema 库 / 默认提示词 / `./domain/*`；`lib/domain/*` 只允许同目录 + `prompt-default.mjs` + `node:path`；`lib/infra/storage.js` 是唯一碰 `node:fs` 的模块 | `node --test test/layers.test.mjs`（8 条静态断言）；`npm run check` 逐个 `node --check` 全部服务端模块 |
| 持久化边界收口到 `lib/infra/storage.js` | `readStateText` / `writeStateText` / `statFile` / `readTextFile` / `readReportFile`；`lib/engine.js` 不再 import `node:fs` | `test/layers.test.mjs`「分层结果：fs 只出现在 storage」 |
| 重构后行为不变（旧回归全绿） | `test/parse.test.mjs` 改为直接 import `lib/domain/*`，不再从 `index.js` 切片；`test/i18n.test.mjs` 改为扫描 `lib/` 全部模块抽枚举 | `node --test`：parse / i18n / cycle / layers 四组全过 |
| 引擎可在宿主模块解析链下加载并处理开关请求 | 冒烟脚本在 profile 的 `node_modules` 内：`createEngine(ctx)` → `handleSession` 开启 → `handleRun` 未开开关 409 → 关闭 → 持久化 `sessions` 往返 | `SMOKE_OK`（15 个 engine API 齐全，新会话默认 `session.enabled !== true`） |
### 0.1.46 第 1 轮独立复审修复（`rg-1-93rhc`：P1 ×2、P2 ×5）

| 问题 | 修复 | 回归 |
| --- | --- | --- |
| P1-1 团队报告去重时先到 `fixed` 后到 `open` 被丢掉 | `mergeTeamFindings(list, cwd)` 按 `severity|file|line|title` 合并，`fixed` 遇到 `open`/`unverified` 升级为未修并保留 `previous`/`detail`/`suggestion` | `test/cycle.test.mjs`「团队审查合并…」 |
| P1-2 `dispose()` 不拦 pending，旧引擎卸载后仍派审查员 / 回写 | `disposed` 标志拦 `pushLog`/`touch`/`persist`/`dispatch`/`maybeDispatch`；`runReview` 每个 await 之后复查；catch 中 `allSettled` 收掉已派 activation；`dispose` 先置标志再 `persistNow()` | `test/engine.test.mjs`「dispose 落在预备期…」 |
| P2-1 `repairBareValues` 数字/true/false 只看首字符 | 数字整段正则 + 后接分隔符；`true/false/null` 整词比对 | `test/parse.test.mjs`「数字前缀与后接中文的 true/false…」 |
| P2-2 闸门第二梯队淘汰会删掉「已放行但仍有 open 问题」的闸门 | `pickStaleGate(items, currentId, busy)` 排除有 open 问题、awaiting-fix、hold、busy 的闸门 | `test/cycle.test.mjs`「闸门淘汰第二梯队…」 |
| P2-3 `plan.reset` 在异步准备前就清空 findings/counts/round | 清空挪进 `finalizeRound` 成功分支 | `test/cycle.test.mjs` 整条闭环 |
| P2-4/P2-5 预备期关闭后立刻开启：`pendingAbort` 残留误杀旧轮且无人补发 | `pendingAbort` 改按轮次代号（`dispatchSeq` token）比对的 Map；`handleSession` 开启时撤销旧标记并登记 `retryAfterPending`，`dispatch` 的 finally 按最新状态补发 | `test/engine.test.mjs`「预备期里关闭再立刻开启…」 |

**第 2 轮复审（`rg-2-heoun`，pass）：** 新增 P2-6「审查员已派出后关闭再立刻开启，补发被 `!run.finished` 挡住」。`dispatch` 的 finally 只按 `retry && !disposed && sessionReview.has(id)` 判断，再核对最新闸门的 dirty / phase / inflight / pending；`engine.test.mjs` 第 3 条覆盖（旧轮 abort 后 60ms reject → 补发一轮，`activated === 2`、`phase === 'passed'`）。`node --test`：**54 / 54 通过**（parse / i18n / cycle / layers / engine 五组；第 3 轮后为 58 / 58）。

**第 3 轮独立复审（`rg-3-gcefg`，fail，P0 0 / P1 1 / P2 3）：**

| 问题 | 修复 | 回归 |
| --- | --- | --- |
| P1-1 审查期间再次改写的文件被当成已审清掉 | `addDirty` 记写入代次 `writeSeq`/`dirtyGen`；`runReview` 拍 `reviewedVersions`/`dispatchStat` 写进 record；`finalizeRound` 只对代次未变的文件 `dropDirty`，变了的保留并记日志 | `test/engine.test.mjs`「审查期间对同一文件的再次改写不会被静默吞掉…」 |
| P2-1 冷却定时器不复查自动复审开关 | 回调里重新 `readPrefs` 并检查 `enabled/autoRecheck/sessionReview/holdUntilManual/phase`；`handleSettings` 关掉开关时清 `recheckTimer` | `test/engine.test.mjs`「冷却期内关掉自动复审…」 |
| P2-2 JSON null / 数组请求体抛 TypeError | `handleSettings` 先校验 `body` 与 `body.patch` 是普通对象，否则 400 | `test/engine.test.mjs`「设置接口：JSON null / 数组请求体返回 400…」 |
| P2-3 实时与历史 findings 无上限 | `stateFor` 各截 60 条并给出 `findingsTotal`；前端按全量算「还有 N 条」 | `test/engine.test.mjs`「状态投影：实时与历史清单都截到 60 条…」 |

`node --test`：**58 / 58 通过**（parse / i18n / cycle / layers / engine 五组）。

**第 4 轮独立复审（`rg-4-hibkm`，pass，P0 0 / P1 0 / P2 1）：** 第 3 轮 4 条全部 fixed。新增 **P2-4**：`serializeGate` 的 records 截断前落盘 `findingsTotal`；`stateFor` 历史投影优先用落盘的 `findingsTotal`；`test/engine.test.mjs`「状态投影」用例追加落盘重载往返断言。`node --test`：**58 / 58 通过**。

**第 5 轮独立复审（`rg-5-xelsr`，fail，P0 0 / P1 2 / P2 4；上轮 P2-4 fixed）：** 本轮修 **P1-1**（新周期首轮失败后重试被判成复审、轮次跳号、提前 `blocked`；`cycleResetPending` 落盘标记：`lib/domain/cycle.js` 的 `isRecheckReview`/`planRound`，`lib/engine.js` 的 `runReview` 置位、`finalizeRound` 成功清、`handleRun` reset 清）、**P1-2**（`repairBareValues` 裸值结束条件补 `]`，数组末项字段不再吞掉右方括号）、**P2-3**（裸值转义改 `JSON.stringify(raw)`）、**P2-5**（`client.js` 焦点陷阱选择器抽成 `FOCUSABLE`，补 `summary`/`audio,video[controls]`/`contenteditable`）、**P2-6**（`stateFor` 新增 `dirtyTotal`，卡片显示全量、「仅列出前 N 个」）、**P2-7**（`looksLikeReport` 要求 `findings` 缺省或为数组）。回归：`test/parse.test.mjs` +2 条、`test/engine.test.mjs` +2 条，全量 62 / 62 通过。
**第 6 轮独立复审（`rg-6-8cs1e`，fail，P0 0 / P1 1 / P2 1；第 5 轮 6 条全部 fixed）：** 新增 **P1-1**（第 5 轮修法引入的回归）：`repairBareValues` 在裸值正文出现 `}]` 时于内部 `}` 提前截断，吞掉右花括号导致整份报告 unparsed；`lib/domain/report.js` 改为维护裸值内部的 `{}` / `[]` 嵌套深度，深度未归零的括号只当正文，深度为 0 的 `}` 后接 `]` 时再向后看一眼确认真的是结构收尾（`}` / `]` / `,` / 结尾）。新增 **P2-2**：浮层焦点陷阱未过滤未渲染元素，折叠 `details` 里的重试按钮会使首尾索引失真；`client.js` 抽出 `getFocusable(root)` 并追加 `getClientRects().length > 0`，两处焦点逻辑共用。

| 行为 | 代码位置 | 可验证方式 |
| --- | --- | --- |
| 裸值含 `}]` / 成对括号仍能解析 | `lib/domain/report.js` `repairBareValues` 的深度跟踪 | `test/parse.test.mjs`「裸值正文里的 `}]` 与成对括号不会被当成对象收尾」 |
| 焦点陷阱只收录已渲染元素 | `client.js` `getFocusable(root)`（`FOCUSABLE` 下方） | `test/client.test.mjs` 两条用例 |
| 全量回归 | — | `node --test`：65 / 65 通过 |

**重启后复审（`rg-1-15rnm`，fail，P0 0 / P1 1 / P2 1）：** 新增 **P1-2**：`repairBareValues` 裸值含未闭合左括号且位于对象最后字段时（`缺少 [ 未闭合`、`代码 if (x) { return;` 等）会吞掉结构收尾；`sliceBalancedObject` 遇到裸值里的未配平 `{` 也会提前截断。`lib/domain/report.js` 改为「候选结尾最近优先 + JSON.parse 验证」的递归修补（`bareEnds` / `closesStructure` / `looksLikeJson` / `repairKeys`），并在切片前先修补裸值。新增 **P2-3**：`renderPrompt` 的连续 `replaceAll` 让上一轮问题正文里的 `{{reportContract}}` 字面量被二次展开；改为对原始模板单次正则扫描。

| 行为 | 代码位置 | 可验证方式 |
| --- | --- | --- |
| 裸值含未闭合 `[` / `{` 且为最后字段仍可解析 | `lib/domain/report.js` `bareEnds` / `repairKeys` | `test/parse.test.mjs`「裸值里有未闭合的 [ 或 { 且是对象最后一个字段」 |
| 上一轮问题里的占位符字面量不被二次展开 | `lib/domain/prompt.js` `renderPrompt` 单次正则替换 | `test/cycle.test.mjs`「{{reportContract}} / {{recheckBlock}} 字面量不会被二次展开」 |
| 全量回归 | — | `npm run check` 通过；`node --test`：67 / 67 通过 |


## 0.1.46 第 2 轮独立复审修复 + 返回文案调整

| 项 | 代码位置 | 运行路径 / 怎么验 |
| --- | --- | --- |
| P1-2 括号开头的裸值按完整 token 判定 | `lib/domain/report.js` `jsonValueEnd()` / `isDelimiterAt()` / `repairKeys()` | 审查员输出 `detail:[0 未校验`、`detail:{a: 1 未校验`、`detail:[0] 未校验` → `repairBareValues` 包成字符串 → `extractJsonBlock` 返回对象；`test/parse.test.mjs` |
| P1-3 逗号加引号不再提前终止候选 | `lib/domain/report.js` `bareEnds()` | `detail` 含 `遍历"a", "b"两个字段` 且位于最后字段 → 整轮照常解析；`test/parse.test.mjs` |
| P1-4 成对括号收尾取净深度为 0 的边界 | `lib/domain/report.js` `balancedBody()` / `repairKeys()` | `detail:数组 [{a}]`、`detail:嵌套 [{a:{b:1}}]` → detail 逐字保留；`test/parse.test.mjs` |
| P2-1 团队降级后日志与历史记录一致 | `lib/engine.js` `runReview()`（派遣日志移到降级判断之后）/ `finalizeRound` 两处 `team: teamCount > 1` | 并发上限 2 + 团队开关 → 日志不含「团队协作」、含「并发上限 2 …按单审查员审查」、`state.json` 该记录 `team=false`；`test/engine.test.mjs` |
| 返回文案：放行后遗留问题交主 agent 自判 | `prompt-default.mjs` `REPORT_CONTRACT` 新增第 3 条 / `DEFAULT_PROMPT` 第 79 行与【分级】新条目 | 默认提示词渲染结果含「给主 agent 的下一步」与三种分支句式；未放行仍要求必须修复阻断问题；`test/cycle.test.mjs` |
| 回传通道不变 | `lib/engine.js` `startActivation({ delivery: 'parent' })`；`lib/domain/prompt.js` `renderPrompt` 单次注入 `{{reportContract}}` | 审查员最终回复原文投递给当前会话主 agent；插件未新增拼装反馈消息的逻辑，放行判定 / 计数 / 检测 / 修复代码未改 |

## 0.1.46 第 3 轮独立复审修复（`rg-3-wbqci`）

| 项 | 代码位置 | 运行路径 / 怎么验 |
| --- | --- | --- |
| P1-5 裸值修补不再指数回溯 | `lib/domain/report.js` `repairBareValues()` / `repairKeys()` / `REPAIR_STEP_BUDGET` / `REPAIR_TIME_BUDGET_MS` / `plausibleEnd()` | 4 个裸字段各含 15 处「逗号加引号」的完整 json 报告 → `extractJsonBlock` 300ms 内返回、四个字段逐字保留；`test/parse.test.mjs` |
| P2-2 超过 240 个成对括号仍保留真实收尾 | `lib/domain/report.js` `bareEnds()`（强候选优先：后跟 `}`/`]`/文末/`, "key":` 的成对括号、逗号加键名；弱候选：后跟 `, {` 的成对括号） | 241 个 `{a:i}` 逗号连接加「 未校验」作 detail 最后字段 → `extractJsonBlock` 返回且 detail 逐字保留；`test/parse.test.mjs` |

## 0.1.46 第 4 轮独立复审修复（`rg-4-3jqhw`）

| 项 | 代码位置 | 运行路径 / 怎么验 |
| --- | --- | --- |
| P1-6 修补预算整篇共享、次数封顶 | `lib/domain/report.js` `newRepairState()` / `REPAIR_CALL_BUDGET` / `canRepair()` / `repairBareValues(text, shared)` / `extractJsonBlock()` / `repairKeys()` 的 `exhausted()` | 60 个 js 围栏 + 3 个高候选裸字段的畸形报告 → `extractJsonBlock` 返回 `undefined` 且 `< 300ms`；`test/parse.test.mjs` |
| P1-7 `previous` 只核销同文件同问题 | `lib/domain/findings.js` `carriedFindings()`（`prev:` 键带 `fileKey` + `sameIssue`） | 团队模式 `a.js`/`b.js` 同 `P1-1`，只核销 `a.js` → `b.js` 以 `unverified` 补录；`test/parse.test.mjs` |
| P2-2 强候选超 240 时保尾 | `lib/domain/report.js` `bareEnds()`（头 200 + 强尾 30 + 弱尾 4 + 原始尾 4） | 241 个 `x{i}, "k{i}": v` 候选的裸 detail → `extractJsonBlock` 返回且 `detail` 逐字保留；`test/parse.test.mjs` |
| P2-3 最多复审输入 0 钳到 1 | `client.js` `clampRoundsDraft()`（`onBlur` 调用） | `clampRoundsDraft("0") === 1`、空串/非数字为 3、`"10"` 为 6；`test/client.test.mjs` |

## 0.1.46 第 5 轮独立复审：pass + 3 条 P2 顺手修复（`rg-5-f9hve`）

| 项 | 代码位置 | 运行路径 / 怎么验 |
| --- | --- | --- |
| 第 4 轮 4 条 fixed | `lib/domain/report.js`、`lib/domain/findings.js`、`client.js` | 审查员实测 60/120/240/480 个围栏 50–71ms，`npm test` 76/76 |
| P2-4 删除不可达分支 | `lib/engine.js` `runReview` 里 `mergeVerdict` 之后的 `verdict === 'unparsed' && openCount === 0 && anyFail` 日志 | 自述 fail 却 0 条未修问题时记日志并按 unparsed 处理 |
| P2-5 设置开关只收布尔 | `lib/engine.js` `handleSettings` 的 `enabled`/`team`/`autoRecheck` 校验 | POST 字符串 `"false"` → 400 且设置不变；`test/engine.test.mjs` |
| P2-6 空标题回退与同题判定 | `lib/domain/findings.js` `normalizeFindings` / `carriedFindings` 的 `sameIssue` | 空标题 + 行号漂移的旧问题仍以 `unverified` 补录；`test/parse.test.mjs` |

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

## 0.1.47：第 6 轮独立复审（`rg-6-5bfxc`，verdict pass）后的 3 条 P2

| 行为 | 代码位置 | 可验证方式 |
| --- | --- | --- |
| 标题回退的注释与实现一致 | `lib/domain/findings.js` `normalizeFindings`（title 为空串或纯空白时回退到 detail） | 读第 40 行注释；`test/parse.test.mjs`「空标题不能当作同一问题」断言 title 回退为 detail |
| 裸值修补第二遍不重试已试过的平衡候选 | `lib/domain/report.js` `repairKeys`：`const tried = new Set()`，第一遍 `tried.add(end)`，第二遍 `if (tried.has(end)) continue;` | `test/parse.test.mjs`「第二遍只补试不配平的候选」：假收尾只试 1 次、总步数 2、detail 逐字保留 |
| 团队部分报告不可解析时失败记录不带放行标签 | `lib/engine.js` 改判 `unparsed` 的团队部分报告 / 空输出两处 `nonBlockingOnly = false`；`finalizeRound` 失败分支 `record.nonBlockingOnly = false` | `test/engine.test.mjs`「团队部分报告不可解析」：1 份仅 P2 的 fail + 2 份非 JSON → `record.verdict === 'unparsed'`、`nonBlockingOnly === false`、不放行，落盘重载后一致 |
| 全量回归 | `node --check` 14 个文件；`node --test` 六个测试文件 | `npm run check` 退出码 0；`node --test` **80 / 80** |

## 0.1.48：第 7 轮独立复审（`rg-7-a3bx7`）修复

| 行为 | 代码位置 | 可验证方式 |
| --- | --- | --- |
| 内嵌 js 代码围栏不消耗修补次数 | `lib/domain/report.js` `tryStartRepaired`：跳过空白后第一个非空白字符不是 `{` 直接 `return undefined`（在 `canRepair()` / `repairCalls += 1` 之前） | `test/parse.test.mjs`「内嵌 js 代码围栏不消耗修补次数」：20 条 findings、每条 detail 内含一个 js 代码块（全文围栏标记 > 40）、首条 detail 为裸值 → 解析出 20 条、首条 detail 以「第 1 条」开头且逐字相等 |
| 2xx 非 JSON 不再当成功 | `client.js` `request()`：`badJson = response.ok && response.status !== 204`，解析失败时抛 `响应不是合法 JSON（HTTP n）`；204 与 5xx 行为不变 | `test/client.test.mjs`「request：2xx 但响应体不是 JSON 时报错」：200 非 JSON reject、204 返回 `{}`、500 非 JSON 仍报 `HTTP 500` |
| unparsed 失败文案按原因区分 | `lib/domain/findings.js` `roundErrorText({ …, reason })` 的 `contradictory` / `partial` / `empty` / 默认分支；`lib/engine.js` `unparsedReason` 在三处改判时赋值并传入 `roundErrorText` | `test/parse.test.mjs`「roundErrorText：unparsed 的失败文案按原因区分」；`test/engine.test.mjs`「单审查员自述 fail 却没有任何未修问题」断言 `record.verdict === "unparsed"`、`record.error` 含「自相矛盾」且不含「没解析出结论 JSON」 |
| 全量回归 | `node --check` 14 个文件；`node --test` 六个测试文件 | `npm run check` 退出码 0；`node --test` **84 / 84**；本机安装 0.1.48 后副本内同样 84 / 84 |
