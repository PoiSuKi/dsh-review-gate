# dsh-review-gate · 交付前独立审查闸门

主 agent 在会话里派出子 agent 写完代码之后，插件用**设置里选定的模型**另派一个**独立上下文的审查 agent**，按 P0 / P1 / P2 分级审一遍（逻辑、功能、安全、BUG、UI、性能、可维护性），把可执行的问题清单**直接投递给当前会话的主 agent**；主 agent 修完、本轮结束，插件自动带上一轮的清单**复审**，直到没有阻断级问题（放行）或到达轮数上限（阻塞）。全程进度在会话头部和设置页里实时可见。

设计目标不是"再包一个能调模型的工具"，而是把"交付前的最后一道闸"做成宿主里的一等公民：触发、派遣、回传、复审、放行/阻塞、可视化，都在插件的状态机里，主 agent 不需要额外记得调用什么。

---

## 1. 目录结构

```
dsh-review-gate/                 ← 仓库根（同时就是插件包根）
├── package.json                 # 包声明：type:module、dsh.bundle.patch、dsh.client（web 半边）
├── cordis.patch.yml             # bundle patch 层：插入一行 dsh-review-gate
├── index.js                     # Host 半边：事件监听、闸门状态机、派遣、HTTP 路由
├── prompt-default.mjs           # 默认提示词 + 复审块 + 输出契约（设置页预填的就是它）
├── client.js                    # Browser 半边：设置页整页 + 会话头部进度入口 + 浮层
├── icon.svg                     # 插件图标
├── INSTALL.md                   # 安装 / 启用 / 冒烟 / 卸载 / 排错
├── README.md                    # 本文
├── LICENSE                      # MIT
└── docs/
    ├── ACCEPTANCE.md            # 需求 1–6 与代码/运行路径的逐条对照
    └── MESSAGE-FORMAT.md        # 回传消息与 JSON 契约的完整样例
```

仓库里**不含**运行时产物：`review-gate.journal.jsonl`（流水账，装好后生成在 profile 的包目录下）和 `dsh-review-gate-*.tgz`（`npm pack` 产物，走 Releases 下载）。

宿主里落地的位置（本机已安装）：

| 文件 | 作用 |
| --- | --- |
| `C:\Users\75333\.dsh\profiles\desktop\package.json` | 依赖 `"dsh-review-gate": "file:D:/DSH WORK/dsh-review-gate/dsh-review-gate-0.1.3.tgz"`，`dsh.profile.bundles` 末尾追加 `dsh-review-gate` |
| `…\profiles\desktop\node_modules\dsh-review-gate` | 包实体（源码目录的 Junction / 安装包副本） |
| `…\.dsh\logs\desktop-next.log` | 加载日志：`Plugin enable dsh-review-gate: applied` |

## 2. 安装

### 2.1 本机（已装好，无需再操作）

```powershell
# 宿主内置的插件管理器（GUI 里「插件」页同一个通道）
plugin_manager install_bundle  target="D:\DSH WORK\dsh-review-gate\dsh-review-gate-0.1.3.tgz"
# → {stage:"enable", enabled:true, application:"applied", bundle:"dsh-review-gate", version:"0.1.3"}
```

装完刷新页面即可：设置侧栏出现「交付前审查」，会话头部的 `对话 / 轨迹 / 上下文` 标签行右侧出现「审查」胶囊。

### 2.2 换一台机器 / 分发给别人

1. 把 `dsh-review-gate-0.1.3.tgz`（或整个 `dsh-review-gate` 目录打成的 zip）拷过去；
2. 在那台机器的 Harness 里执行同一条 `install_bundle`（target 指到文件或目录）；
3. 或者手工两步：把包解到 `<profile>\node_modules\dsh-review-gate`，在 `<profile>\package.json` 的 `dependencies` 加 `"dsh-review-gate": "file:…"`、`dsh.profile.bundles` 加 `"dsh-review-gate"`，重启 Harness。

> 依赖：只用到 `@deepseek-ai/schemastery`（由宿主 profile 提供）。`engines.dsh >= 0.1.0`，Node ≥ 22。

## 3. 设置页新增的配置项

设置 → 侧栏「交付前审查」（`settings.section`，order 55）。所有字段都声明为 `.volatile()`，通过 `settings.update(<短 ns>, patch)` 落盘，命名空间就是 loader 行的短 id `dsh-review-gate`。

| 配置项 | 类型 / 取值 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | 交付前审查总开关。关掉后不再自动派遣，手动「立即审查」也会被拦。 |
| `provider` | string | `""`（自动） | 审查模型供应商，选项来自 `llm.listProviders()`。 |
| `model` | string | `""`（自动） | 审查模型，选项来自 `llm.listModels(provider)`。**两个都留空 = 跟随当前会话正在用的模型**（读 `agent.model.current()`，与主 agent 派子 agent 时继承模型走的是同一条路）；只有读不到会话模型，才退回目录首项。`gate.model.source` 会记下这一轮用的是哪条路径。 |
| `reasoningEffort` | string | `""`（模型默认） | 推理等级，选项来自 `llm.resolveModelInfo(provider, model).reasoning.efforts`；换了模型会重新拉。 |
| `team` | boolean | `false` | **智能体团队协作**：并行派 3 名审查员，分别侧重「逻辑/功能/BUG」「安全/性能」「UI/可维护性」，再由插件按 `severity+file+line+title` 合并去重。 |
| `blockOn` | string | `"P0,P1"` | 阻断等级。选中的等级只要还有 `open`/`unverified` 条目就不放行。 |
| `maxRounds` | number 1–6 | `3` | 最多复审几轮；到上限仍有阻断问题 → `blocked`，停止自动复审。 |
| `prompt` | string ≤ 24000 | `DEFAULT_PROMPT` | 审查提示词模板，开箱即用的完整提示词已预填（7 个维度 + 分级标准 + 输出契约）。 |
| `autoRecheck` | boolean | `true` | 主 agent 改完、本轮结束时是否自动复审。关掉就只能手动点「立即审查」。 |
| `triggerScope` | string | `"any"` | 触发范围。`any`＝本轮结束时有未审改动就审，**不看代码是谁写的**；`subagent`＝只有改动来自子 agent 才开闸（旧行为）。 |

页面上还有「填入默认提示词 / 恢复默认并保存 / 保存提示词」三个按钮，以及一个**实时刷新的审查进度区**（每 2 秒）：每个闸门的阶段徽标、第几轮、P0/P1/P2 计数、审查范围、逐条问题与建议、历史轮次可展开、插件事件日志。

## 4. 触发条件

不是"调一次模型"，是三条宿主事件串起来的判定：

1. **记录写入**：`tools/post-execute` 观察 `write` / `edit` / `multi_edit` / `apply_patch` / `patch` 等写文件工具，从参数里抠 `file_path` / `path` / `files[]`，把文件记到该会话所属的闸门（`dirty` 集合）。**谁写的都记**——主 agent 自己写的、它派的子 agent 写的，一视同仁；`fromSubagent` 只作为日志字段，默认不参与判定。
   - 插件自己派的审查员（`reviewerIds` 里登记的会话）写入一律忽略，否则审查员的产物会再触发审查，形成回环。
2. **等主 agent 这一轮结束**：监听 `agent/status`，只在**根会话**转 `idle` 时决策。子 agent 的空闲事件被忽略（`parents.has(id)` 直接 return），所以不会审到半成品。
3. **按闸门阶段分派**：
   - `idle` / `passed` / `blocked` / `failed` + 有未审改动 → **首轮审查**；
   - `awaiting-fix` + `autoRecheck` + 距上轮 > 15s + 本轮确实有新写入 → **复审**（没改就重审会得到一模一样的报告，没有意义，所以 `dirty.size === 0` 时跳过）。

> **触发与"谁写的代码"无关。** 判定只有两条：① 主 agent 这一轮结束（根会话转 `idle`，即它准备把结果交回给你）；② 本轮有还没审过的改动。代码是主 agent 亲手写的、还是它派子 agent 写的，不改变触发。设置项 `triggerScope` 默认 `any` 就是这个语义；改成 `subagent` 才退回旧行为（只审子 agent 写的代码，主 agent 自己动手的轮次不开闸）。

此外的入口：设置页与会话头部浮层里的「立即审查」「重开闸门（清空历史问题）」「中止」。手动触发走 `POST /api/review-gate/run`，`force: true` 绕过 `enabled` 之外的判定。

## 5. 派遣细节（为什么它"独立"）

```js
const activation = await ctx.get('subagents').startActivation({
  provider: 'spawn',                    // dsh-subagent-spawn-in-process：inheritsParentContext = false
  label: `独立代码审查 · 第 ${round} 轮`,
  prompt: [{ type: 'text', text }],    // 模板渲染后的完整提示词
  parent: rootAgent,                   // 当前会话的主 agent
  cwd: gate.cwd,
  agentOptions: { provider, model, reasoningEffort },   // ← 设置里选定的模型
  signal,                              // 超时 20 分钟 / 手动中止
  delivery: 'parent',                  // 结果作为消息投递给主 agent
});
```

- **不复用主会话上下文**：`spawn` provider 的 `inheritsParentContext === false`，是全新会话；不是 `fork`。
- **独立模型**：`agentOptions` 直接指定供应商/模型/推理等级，与主 agent 自己的模型无关。
- **只读**：提示词明确「不要修改被审文件、不要 commit/push、不要删除文件」，产出只有判断与建议；因此不会覆盖主 agent 或其它审查子 agent 的结论。

## 6. 回传的消息格式

审查员的最终回复被原样投递（`delivery: 'parent'`）给主 agent，形如：

```
## 结论：fail · P0 1 / P1 2 / P2 3

### P0
- **P0-1** `user-store.js:27` 用 eval 解析外部输入
  现象：`USER_QUERY` 直接进 `eval`，任何能写环境变量的人即可执行任意代码。
  建议：改成 `URLSearchParams` 解析的键值对白名单，不要 eval。

### P1
- **P1-2** `user-store.js:41` `loadAll()` 漏了 await
  …

```json
{"reviewId":"rg-1-a3f9k","round":1,"verdict":"fail",
 "counts":{"P0":1,"P1":2,"P2":3},
 "findings":[{"id":"P0-1","severity":"P0","file":"user-store.js","line":27,
   "title":"用 eval 解析外部输入","detail":"…","suggestion":"…","status":"open"}]}
```
```

插件从这个末尾 ```json 块读三样东西：`verdict`、`counts`、`findings[]`（`severity` + `status`）。`counts` 由插件**重新计算**（`status !== 'fixed'` 的条目按严重度累加）而不是信任模型自报，避免自评漂移。

## 7. 复审闭环与「修改完成」判定

- 主 agent 改完 → 本轮结束（`agent/status: idle`）→ 闸门处于 `awaiting-fix` 且确有新写入 → 自动派下一轮，提示词里带上上一轮的 `findings`（`RECHECK_BLOCK`），要求逐条给 `status`：
  - `fixed`：已修且**验证过**（能指出改在哪、跑了什么）；
  - `open`：没修或修不完整；
  - `unverified`：无法从代码/运行结果确认。
- **判定**：`countOpen(findings)` 里，`blockOn`（默认 P0、P1）任意一级 > 0 → 不放行；全部为 0 → `passed`，并清空问题清单（这一批改动出闸）。
- `round >= maxRounds` 且仍有阻断问题 → `blocked`，停止自动复审，等人看。
- 审查失败（模型不可用、并发满、超时、中止）→ `failed` + `lastError`，不推进轮次；主 agent 下次空闲或手动点一次会重试。
- 审查期间新写的文件**不会**被这一轮"消费"掉：`reviewedDirty` 只清除本轮真正审过的路径，剩下的留到下一轮。

## 8. 与其它审查不冲突

| 风险 | 处理 |
| --- | --- |
| 抢占并发，卡住主 agent 派的活 | 派遣前 `subagents.capacityOf(agent)`，只在 `running < max(1, limit-1)` 时才派（**始终给主 agent 留一个空位**），不够就每 2.5s 退避、最多等 90s，超时就本轮跳过并记账 |
| 审查员被自己的事件再触发，形成回环 | `reviewerIds` 登记每个自己派出的 `childId`，`subagent/end`、`tools/post-execute`、`agent/status` 三个入口都先过滤 |
| 覆盖别人的结论 | 从不调用 `interrupt` / `selectModel` 操作别人的会话；只往自己的新会话里写；产物是建议文本，不是文件 |
| 审到半成品 | 只在根会话 `idle` 时派；子 agent 结束只做记账 |
| 与主 agent 自己的自审重复烧钱 | `enabled` / `autoRecheck` 两个开关；`awaiting-fix` 时若无新写入直接跳过复审 |

## 9. 进度可视化

- **会话头部入口**：`conversation.session.header.utilities`（order 45），就在「对话 / 轨迹 / 上下文」这一行右侧。胶囊显示阶段与阻断计数（`审查…` / `审查 3`），点击打开浮层：阶段、第几轮、P0/P1/P2、审查范围、逐条问题、历史轮次、事件日志，以及「立即审查 / 重开闸门 / 中止」。
- **设置页进度区**：同样的信息，按最近更新时间列出最多 20 个闸门。
- **数据源**：`GET /api/review-gate/state[?sessionId=…]`，客户端 1.5s（头部）/ 2s（设置页）轮询；`POST /api/review-gate/run`、`POST /api/review-gate/abort` 操作。
- **无鉴权排障**：Host 进程把关键节点写进 `review-gate.journal.jsonl`（`apply` / `log` / `idle`），浏览器拿不到 token 时也能确认"到底有没有触发"。

## 10. 验收对照

见 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md)：需求 1–6 每一条都对应到具体事件、函数与可操作的运行路径。

## 11. 已知边界

- `conversation.session.header.utilities` 的 props 在不同 Host 版本上形状不完全一致；取不到 `sessionId` 时，头部入口会退化成显示"全局最近更新的那个闸门"，功能不受影响。
- 审查员拿到的 `cwd` 取自闸门记录（主会话工作目录）；若宿主没有下发 `cwd`，提示词会要求审查员自己用 `git status` / 修改时间定位改动。
- 供应商目录为空（没配任何 key）时，派遣会失败并写明原因；设置页选完模型即可恢复。
- 沙箱环境里审查员跑 `node --test` 可能因 `spawn EPERM` 起不来子进程——这是环境限制，提示词要求它区分「代码缺陷」与「环境缺失」，不要让前者冒充后者。

## 12. 更新日志（Changelog）

### 0.1.3（当前交付版）

- **触发条件与"谁写的代码"解耦**：去掉「只有子 agent 写入才开闸」的隐含前提。现在判定只有两条——① 主 agent 这一轮结束（根会话转 `idle`）；② 本轮有未审改动。主 agent 亲手写的代码同样在交付前被审。新增设置项 `triggerScope`（`any` 默认 / `subagent` 旧行为），`fromSubagent` 降级为日志字段。
- 设置页新增「触发条件」卡片；`INSTALL.md`、`docs/ACCEPTANCE.md`、`README.md` 同步改写触发说明。
- 本机实测（主 agent 亲手写、未派任何子 agent）：`idle fromSubagent:false dirty:1` → 派遣第 1 轮 `P0=1 P1=2 P2=3`；修完 → 第 2 轮 `passed P0=0 P1=0 P2=4`。

### 0.1.2

- **自动选择改成跟随会话模型**：新增 `sessionRouteOf(agent)`（依次试 `agent.model.current()`、`agent.model`、`agent.options`），`resolveRoute()` 的三级优先级为「设置里显式指定 → 本会话当前模型 → 目录首项」。修复了此前自动模式拿到空目录时抛"没有可用的审查模型"的问题，并补了三档诊断日志（模型服务不可用 / 目录 N 个供应商 M 个模型 / 读不到会话模型退回首项）。
- **闸门不再把"没读到结论"当成"没问题"**：`extractJsonBlock()` 改成三级解析（```json 围栏 → 以 `"findings"`/`"verdict"`/`"reviewId"` 为锚点找裸 JSON → `sliceBalancedObject()` 括号配平切片）。解析不到结论时判定为 `unparsed`/`empty` 并置 `failed`，`lastError` 指路去查原文，**绝不放行**。
- **放行时保留非阻断问题**：`passed` 不再清空 `findings`，P2 之类的建议留在 UI 上；下一批改动开始时才清空。
- **进度入口挪到会话头部**：从 composer 右侧改为 `conversation.session.header.utilities`（页签行右侧），点开是 portal 浮层。

### 0.1.1

- 修正 `llm.listProviders()` 为同步方法导致的 `listProviders(...).catch is not a function`（新增 `settle()` 包装 + `{providers}` / `{models}` 形状归一）。
- 首次给出 `npm pack` 安装包与 zip 交付物；`INSTALL.md` 成型。

### 0.1.0

- 首个可用版本：`tools/post-execute` 记录写文件、`agent/status` 在主 agent 空闲时派遣、`subagents.startActivation({ provider:'spawn', delivery:'parent' })` 独立上下文审查、P0/P1/P2 分级、问题回传主 agent、修改后自动复审、`settings.section` 整页设置 + 会话头部进度入口、`/api/review-gate/state` 状态接口、`review-gate.journal.jsonl` 无鉴权排障流水账。

### 端到端实测（本机，2026-12-14）

1. 派子 agent 写 `_probe/gate-demo/parse-verify.js`（39 行，4 处植入缺陷）→ 本轮结束自动派遣（`ollama/glm-5.4 · high（自动：跟随本会话模型）`）。
2. 第 1 轮：`04:45:05 第 1 轮完成：awaiting-fix（P0=2 P1=2 P2=2）`；报告命中的正是植入的 SQL 拼接、`eval`、`attachDb` 未导出、密钥明文落盘、`loadJson` 任意路径、无测试。
3. 按清单修完（含新增 7 个 `node:test` 用例，7/7 通过）→ 本轮结束自动复审。
4. 第 2 轮：`04:53:05 第 2 轮完成：passed（P0=0 P1=0 P2=1）`，旧 6 条全部 `status:"fixed"` 并附核对依据，仅剩 1 条 P2（测试里 `try/finally` 的位置）。

第二轮回归（0.1.3，主 agent 自己写 `_probe/gate-demo/main-written.js`，未派子 agent）：`05:16:28 idle fromSubagent:false dirty:1` → `第 1 轮派遣` → `05:17:46 awaiting-fix（P0=1 P1=2 P2=3）` → 手工修完并补 7 个用例 → `05:19:54 主 agent 已修改，开始复审` → `05:22:08 passed（P0=0 P1=0 P2=4）`，5 条旧问题逐条给出 `fixed` 与核对依据。

流水账在 `review-gate.journal.jsonl`（安装后位于 profile 的 `node_modules/dsh-review-gate/` 下），同一批记录也能在 `GET /api/review-gate/state` 里看到。
