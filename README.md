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

## 2. 安装

### 2.1 通过 DSH 插件市场来源安装（推荐）

仓库根目录的 `market-index.json` 是一份标准来源清单，登记了本插件的包名、版本、git 源与 commit。把它登记成市场来源，之后升级只要「刷新目录 → 更新」。

1. 打开 **设置 → 插件市场**，点 **「添加标准来源」**；
2. 在 **「来源清单 URL」** 里粘贴下面任意一条：

   ```
   https://raw.githubusercontent.com/PoiSuKi/dsh-review-gate/main/market-index.json
   ```

   访问 `raw.githubusercontent.com` 不通时用 jsDelivr 镜像：

   ```
   https://cdn.jsdelivr.net/gh/PoiSuKi/dsh-review-gate@main/market-index.json
   ```

3. 点 **「添加来源」**，在市场顶部的来源选择器里选中刚加的这条，再 **刷新目录**；
4. 目录里出现 **「dsh-review-gate · 交付前独立审查闸门的插件包」**，点安装；
5. 装完进 **设置 → 插件** 确认 `dsh-review-gate` 已启用，然后 **完全退出 DSH 再启动**（不是只关窗口）。

> 来源清单只描述「包名 + 版本 + git 源 + commit」，不含脚本、安装命令与鉴权材料，加来源本身不会安装任何东西；安装动作仍由宿主内置的 `plugin_manager` 执行，来源只提供目录。清单按 commit 取归档，因此这台机器需要能访问 `github.com`。
>
> 不想暴露外网也可以：把 `market-index.json` 里的 `source.url` 换成内网 git 镜像、`commit` 换成对应提交，再把这个 JSON 放到任意可访问的 HTTPS 地址即可。

刷新页面后应该看到：设置侧栏多出「交付前审查」一页；会话头部 `对话 / 轨迹 / 上下文` 标签行右侧多出「审查」胶囊。

### 2.2 用离线安装包（没有外网 / 不想加来源）

```powershell
# 宿主内置的插件管理器（GUI 里「插件」页同一个通道）
plugin_manager install_bundle  target="<解压目录>\dsh-review-gate-<版本>.tgz"
# → {stage:"enable", enabled:true, application:"applied", bundle:"dsh-review-gate", version:"<版本>"}
```

**装完先看一眼是不是 Junction**：`<profile>\node_modules\dsh-review-gate` 若 `LinkType=Junction`（指回你的解压目录），说明这是链接安装，删源码目录插件就没了。换成真副本：

```powershell
plugin_manager remove_bundle   target="dsh-review-gate"
plugin_manager install_bundle  target="<解压目录>\dsh-review-gate-<版本>.tgz"
# 复核：LinkType 应为空，index.js 与包内一致
```

### 2.3 手工安装（完全离线）

1. 把包解到 `<profile>\node_modules\dsh-review-gate`（`<profile>` 一般是 `%USERPROFILE%\.dsh\profiles\desktop`）；
2. 编辑 `<profile>\package.json`：`dependencies` 加 `"dsh-review-gate": "file:<tgz 绝对路径>"`，`dsh.profile.bundles` 数组末尾加 `"dsh-review-gate"`；
3. 完全退出 Harness 再启动。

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
| `reviewScope` | string | `"code"` | 审查范围。`code`＝只审代码文件（前端/后端/脚本/配置等近乎所有语言与扩展名，见下表）；`all`＝本轮写过的所有文件都审。**写 README、Word/PDF、表格、图片不触发审查。** |

「只审代码」只看**文件名**（`isCodeFile()`），不看目录 —— 所以 `src/README.md` 不算代码，`docs/api.ts` 算：

| 类别 | 覆盖的扩展名 / 文件名 |
| --- | --- |
| 前端 | `.js .mjs .cjs .jsx .ts .mts .cts .tsx .vue .svelte .astro .html .css .scss .sass .less .styl .pug .ejs .hbs .twig .erb` |
| 后端 / 系统 / 移动 | `.py .rb .php .java .kt .kts .scala .groovy .go .rs .c .h .cc .cpp .hpp .cs .fs .vb .swift .m .mm .dart .lua .pl .r .jl .ex .erl .hs .clj .sol .zig .nim .asm .s` |
| 脚本 | `.sh .bash .zsh .fish .ps1 .psm1 .bat .cmd .awk .tcl .vbs` |
| 配置 / 数据 / 基础设施 | `.json .yml .yaml .toml .ini .cfg .conf .properties .env .xml .plist .tf .tfvars .hcl .nix .gradle .cmake .sql .graphql .proto .thrift` |
| 无扩展名 | `Dockerfile Makefile CMakeLists.txt Gemfile Podfile Vagrantfile Jenkinsfile Procfile Justfile .gitignore .dockerignore .editorconfig .npmrc .env .env.* package.json tsconfig.json requirements.txt pyproject.toml go.mod Cargo.toml pnpm-lock.yaml` |

**不审**：`.md .txt .rst .docx .doc .pdf .pptx .xlsx .csv`、图片、音视频、压缩包、设计稿。一批写入里没有代码文件时整批跳过，日志会留一行 `跳过 N 个非代码文件（当前是「只审代码」…）`。

页面上还有「填入默认提示词 / 恢复默认并保存 / 保存提示词」三个按钮，以及一个**实时刷新的审查进度区**（每 2 秒）：每个闸门的阶段徽标、第几轮、P0/P1/P2 计数、审查范围、逐条问题与建议、历史轮次可展开、插件事件日志。

## 4. 触发条件

不是"调一次模型"，是三条宿主事件串起来的判定：

1. **记录写入**：`tools/post-execute` 观察 `write` / `edit` / `multi_edit` / `apply_patch` / `patch` 等写文件工具，从参数里抠 `file_path` / `path` / `files[]`，把文件记到该会话所属的闸门（`dirty` 集合）。**谁写的都记**——主 agent 自己写的、它派的子 agent 写的，一视同仁；`fromSubagent` 只作为日志字段，默认不参与判定。
   - 插件自己派的审查员（`reviewerIds` 里登记的会话）写入一律忽略，否则审查员的产物会再触发审查，形成回环。
2. **等主 agent 这一轮结束**：监听 `agent/status`，只在**根会话**转 `idle` 时决策。子 agent 的空闲事件被忽略（`parents.has(id)` 直接 return），所以不会审到半成品。
3. **按闸门阶段分派**：
   - `idle` / `passed` / `failed` + 有未审改动 → **首轮审查**（`blocked` 不在此列：轮次用尽后只有手动「立即审查」能再派）；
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

### 0.1.40（当前交付版）

第 27 轮第二批复审的 7 条 P2，全部修完（审查员判定 pass，无 P0/P1）。

**测试（P2-5，旧问题终于关掉）**

- `test/i18n.test.mjs` 的 `phase` / `verdict` / `stop` 三族枚举不再手写常量，改为从 `index.js` 用 `phase\s*[:=]\s*'…'`、`verdict\s*[:=]\s*'…'`、`stopReason\s*[:=]\s*'…'` 反向抽取；抽不到就 `assert` 失败，不再静默跳过。服务端新增一个 `stopReason`，测试立刻红。
- 四处键名字符类统一成 `[A-Za-z0-9_.-]+`，`phase.awaiting-fix`、`stop.max-tokens` 这类带连字符的键现在会被字面量扫描和条件表达式扫描校验。
- 补 `phase.unknown` 词条（`phaseLabel` 在 `phase` 为空时拼的就是这个键，原先两份词典都没有，徽章会渲染成空胶囊）。
- 兜底漂移测试改成先按配平右括号切出 `msg(tx, 'key', …)` 的第三个参数，再把 `'a' + 'b'` 拼成完整兜底比对，不再整条跳过。

**标点（P2-6）**

- 新增 `sepComma`（`、` / `, `）、`ellipsis`、`autoSuffix`、`scopeWithCount`、`historyWithCount`、`mtimeSuffix`、`failedWithStop` 七个模板词条；卡片里剩下的全角括号、顿号、写死的 `：` 全部改为取词典。
- 顺手删掉被模板键取代的 6 个死键（`autoPrefix`、`mtimeSnapshot`、`failedTag`、`history`、`scope`），zh / en 两侧同步删，键集合仍完全对称。

**死键与注释（P2-7 / P2-8）**

- 删 `reset`、`roundOf` 四条死词条，`client.js` 里唯一引用它们的注释改指 `roundOfTotal`。
- `usePoll` 的 JSDoc 改成「按调用方给的 `ms` 间隔轮询；组件卸载即停，页签隐藏时不额外排程」，并注明真实调用点：`GateEntry` 打开 1500、关闭 6000，设置页 2000。

**请求超时（P2-9）**

- `request()` 加 10 秒 `AbortController`：`fetch` 默认没有超时，一次被静默半关闭的连接会让 `usePoll` 的 `busy` 永远为 true —— 轮询链不再排程、`onVisible` 也因 `busy` 直接返回，面板停在旧数据上且不报错。现在超时会走 `catch` 写进 `state.error`，轮询链自然重排。

**假成功（P2-10）与提示定时器（P2-11）**

- 「立即审查」的成功提示从「已经派出审查」改成中性的「已请求派遣，结果见卡片状态」：`handleRun` 是 fire-and-forget，派遣失败由服务端异步写进 `gate.lastError`，原来的文案会和几秒后出现的红字互相矛盾。
- `save()` 设提示改走 `flashNotice()`，与「立即审查」共用同一条 8 秒定时器通道；先触发审查再切开关时，新的「已保存」不会再被旧定时器提前清掉。

校验：`node --check index.js` / `client.js` 通过；`node --test test/parse.test.mjs test/i18n.test.mjs` 32/32。

### 0.1.39

审查员复审 0.1.38 判 fail（1 条 P1 + 4 条 P2），逐条修完。

- **截断提示不再靠长度猜（P1）**：同一个 `Findings` 组件既渲染实时清单（服务端 detail 截 600、suggestion 截 300），也渲染历史轮次（都截 300），客户端却统一用 `detail.length >= 600` 判断 —— 历史轮次里恰好 300 字的 detail 永远不会出现「已截断」，而正好 300 字的 suggestion 又被误标成截断。现在服务端在两处投影里直接给 `detailTruncated` / `suggestionTruncated` 布尔位，客户端只读这两个字段。
- **删掉死代码 `sameGates`（P2）**：轮询比较换成 `fingerprint` + `state.serial` 之后旧函数没人调用，留着只会让人以为它还在生效。同时把「`setTimeout` 链、卸载即停、后台页签不轮询」这段 JSDoc 从 `fingerprint` 头顶移回 `usePoll`。
- **分隔符与整句进词典（P2）**：`${tx('model')}：` 这类拼接把全角冒号写死在代码里，英文界面会显示 `Review model：openai/gpt-5`。新增 `sepColon`（zh `：` / en `: `）、`resetWithClear`（整句）、`roundOfTotal`（`第 {n}/{m} 轮` / `round {n} of {m}`），三处共用字符串不再手拼标点。
- **临时失败不再挂成常驻红字（P2）**：点「立即审查」撞上 409（本轮还在进行）会把错误写进 `setError`，而那是「设置读取失败」的常驻位置 —— 这一轮结束、卡片变成「已放行」后红字还挂着。现在触发/中止的成败走 8 秒自动消失的 `notice`，常驻错误只留给设置读取；`runStarted` / `abortStarted` 两个新词条。
- **词典测试补三块（P2）**：`objectLiteral` 先跳 `//` 与 `/* */` 再判引号（一句带撇号的英文注释就能让它配平跑飞）；新增「条件表达式里的键」（`cond ? 'a' : 'b'` 两个分支都要在词典里，只取问号/冒号后的字面量）；新增「四族动态键与服务端枚举对齐」（`phase.*` / `verdict.*` / `stop.*` / `effort.*` 逐个断言存在）。

测试：`node --check index.js` / `client.js` 通过；`node --test test/*.test.mjs` → 32/32（比上一版多一条枚举对齐用例）。

未做：`msg(tx, 'key', 'a' + 'b')` 这种多行拼接兜底的逐字比对仍未覆盖 —— 切片拿不到完整表达式，强行比对只会变成误报，已在测试注释里写明。

### 0.1.38

两位审查员并行复审 0.1.37（一位看逻辑与交互一致性，一位看安全与性能资源），都判通过，合计 11 条 P2。按「并非所有 P2 都修」的授权，只动了会影响行为与可读性的 9 条。

- **事件日志与「刷新于」不再冻结（P2）**：`usePoll` 的内容指纹原本只算 `gates` 与 `prefs`，而服务端有好几条「只写日志、不动闸门」的路径（派遣跳过、复审冷却、没解析到写文件调用、已登记中止），设置页的插件事件日志会停在上一次状态变化时。现在指纹把 `log` 也算进去；内容确实不变时，每 15 秒推一次 `at` 时间戳，`每 2 秒刷新 · HH:MM:SS` 不再僵在第一次成功的时间上。
- **轮询只序列化一份（P2）**：以前每轮把上一份 `data` 与新到的一份各 `JSON.stringify` 一次；极限载荷（20 个闸门 × 120 条问题 + 8 轮历史）下每 2 秒白跑两遍。改为把上一次的指纹缓存在 state 里，只算新的一份。
- **提示词草稿不再被回声覆盖（P2）**：`save()` 回写 `setDraft(data.values.prompt)` 时，POST 往返期间用户继续敲的字会被服务端回声冲掉。改为只在草稿仍等于刚提交的文本时回写。
- **复审轮数没变就不写设置（P2）**：`onBlur` 无条件 `save({ maxRounds })`，点进再点出也会触发一次写设置、弹提示、闪一次 busy。现在先比较钳制后的值，相同就只把输入框归位。
- **浮层底部的「重开闸门」也要二次确认（P2）**：卡片上同名按钮在有待处理问题时会 `window.confirm`，浮层底部那个和「立即审查」并排，误点就清空当前问题清单并烧掉一轮。确认逻辑抽成 `confirmReset(tx, counts)`，两处共用。
- **历史轮次显示判定标签（P2）**：`nonBlockingOnly`（审查员判 fail 但问题全在不阻断等级、服务端按放行处理）与 `carried`（补录未核对）之前只写进状态对象。现在结论后面追加两个标签 —— 上一版加了词条却忘了渲染，这次补上。
- **历史行的 key 不再带下标（P2）**：`${record.id}-${index}` 会让每来一条新记录就把整列重挂载：展开的历史收起、已取到的原文丢失要重新请求。改用 `record.id`，下标只作兜底。
- **自动模式下等级文案（P2）**：默认「跟随本会话模型」时 `efforts` 是空数组，下拉禁用且写「该模型没有可调等级」—— 这是一句不实陈述（服务端会自动采用会话模型的默认等级）。新增词条 `effortFollowSession`，自动模式下显示「跟随本会话模型的默认等级」。

未做：`test/i18n.test.mjs` 仍只识别字面量键，`phase.${x}` 这类运行时拼接的键族与条件表达式键不在校验范围（已知边界，已记在测试文件注释里）。

测试：`node --check index.js` / `client.js` 通过；`node --test test/parse.test.mjs test/i18n.test.mjs` → 31/31。

### 0.1.37

两轮复审（`rg-1-eplpq-2` 通过 3 条 P2、`rg-1-eplpq-3` 判 fail：1 条 P1 + 9 条 P2）的修复，集中在进度入口的交互与文案一致性。

- **触发范围与说明文案对齐（P1）**：把「触发条件」选成「只审子 agent 写的代码」时，卡片底下仍写着「谁写的代码都算」，与 `triggerScope` 的实际过滤相反。现在说明段与提示段都按 `triggerScope` 选词条（新增 `toggleEnabledHintSubagent` / `triggerExplainSubagent`，中英各一份）。
- **浮层焦点陷阱补齐**：鼠标点过浮层里的纯文本后浏览器把焦点交还 `body`，Tab 会穿过遮罩跑到页面上。现在 `onKey` 先判断焦点是否仍在对话框内，不在就把它拉回首个（或 Shift+Tab 时末个）可聚焦元素。
- **设置页的闸门数量提示**：`/api/review-gate/state` 只投影最近 20 个闸门，设置页之前没有任何提示，被挤掉的会话看起来像「没被审过」。新增 `gateTotalSummary`（`共 {total} 个会话有审查记录，这里显示最近 {shown} 个`）。
- **历史轮次的判定标签**：`nonBlockingOnly`（审查员判 fail 但问题全在不阻断等级，按放行处理）与 `carried`（补录未核对）之前只写进状态对象、界面上从不出现，现在在历史行里以两个标签展示。
- **「清空」按钮改名**：`clearHistory` 实际只清当前问题清单，不碰历史轮次，文案改为「清空当前问题清单」/`clear current findings`。
- **推理等级只剩一条来源**：设置页原来自带 `isZh` + `EFFORT_ZH_TEXT` 查表，与浮层用的 `effort.*` 词条各走一套，英文界面下同一页出现 `High` 与 `high`。现在统一走 `effortLabel()`。
- **截断不再静默**：`detail`（≥600 字符）与 `suggestion`（≥300 字符）是服务端投影时的上限，超出时追加「…（已截断，完整内容见「查看原文」）」，避免把半句话当成完整结论。
- **对比度**：`#c76a00`/`#b9770e`/`#b7791f` 统一为 `#9a5b00`，多处 `opacity` 0.5–0.78 提到 0.85；仍未改用主题 token，深浅色主题切换下颜色不会跟着变（已知边界）。
- **轮询去重（P2）**：`usePoll` 的并发哨兵原本放在跨 effect 共享的 `useRef` 里，浮层开关导致 `ms` 变化时新旧两条轮询链会同时跑；改为 effect 内闭包变量，并在 `cleanup` 之外不再被重置。
- **设置页重渲染（P2）**：卡片每 2 秒重渲染整份历史，`details` 的展开状态被重建。现在历史轮次只在展开时渲染（`onToggle` 记录），轮询结果与上一份等价时直接复用对象，不触发重渲染。
- **文件头注释纠正**：入口槽位写成 `conversation.input.right`（0.1.2 时代的旧位置），实际注册在 `conversation.session.header.utilities`。

测试：`node --test test/parse.test.mjs test/i18n.test.mjs` → 31/31；`node --check index.js` / `client.js` 通过。

未做（已知边界）：`test/i18n.test.mjs` 的键引用扫描识别不了 `phase.${x}` 这类运行时拼接的键族，也识别不了注释里的示例；主题 token 化未做。

### 0.1.36

第 25 轮复审（`rg-2-jhja4-3`，pass，P0 0 / P1 0 / P2 11）后的取舍修复。按「并非所有 P2 都要修」的授权，只动了会真实影响行为、性能与可访问性的部分。

- **重载后仍能看报告原文**：`handleReport` 在内存里找不到报告时，按 `saveReport()` 同一套文件名规则读 `reports/<id>.txt`；`stateFor` 在内存 `reports` 为空时回退用落盘的 `reportChars`。以前插件一重载，「查看原文」就整块消失，用户只剩错误文案里的一行路径。
- **`ReportPeek` 失败可重试**：取原文失败后状态从 `done` 改成 `error`，再点开仍会请求，并多了一个「重试」按钮。宿主忙或路由瞬断一次就永久卡住的问题没了。
- **裸值修补不再被死预筛拖住**：`extractJsonBlock` 里 `keyHits[keyHits.length - 1]` 取到的是 `[位置, 长度]` 数组，`start <= lastHit` 恒为 false，主循环的预筛其实一直没生效；改为「一个结论键名都没有就直接返回」，并删掉 `lastHit`。47 万字符的病态报告从 143 ms 降到十毫秒级。
- **失败补丁的部分落地判定收窄**：字符串型参数必须真的像补丁（`*** Begin Patch` / `diff --git`）才走 mtime 启发式，避免 `write` / `edit` 的原子失败把「刚才恰好改过同一文件」记成本轮改动。
- **保存设置不再清空模型目录缓存**：勾一个复选框就重新枚举全部供应商的模型列表没有必要，60 秒 TTL 现在真的有效。
- **写盘改成真正的尾随去抖**：`persist()` 之前是 400 ms 节流（持续写入时每 400 ms 同步全量序列化一次），现在每次 `touch` 重排计时，并加 5 秒上限兜底。
- **流水账不再每次都 `statSync`**：字节数在内存里累计，超过 512 KB 才真正截断一次。
- **闸门多了第二梯队淘汰**：有审查记录的会话不再永久占位，`MAX_GATES` 重新生效，`state.json` 不会随使用时长无限增长。
- **可访问性**：设置页的保存失败 / 成功提示与进度读取失败提示补上 `role=alert` / `role=status`；`ReportPeek` 的失败态有可见的重试入口。
- **词典兜底与词条对齐**：新增用例把 `msg(tx, 'key', '兜底')` 的兜底字面量与 `zh[key]` 逐条比对，当场抓出 `readFailed` 的措辞漂移并修掉。
- **测试**：`slimFinding` 进回归（300 字截断、`previous` 不落盘、`undefined` 输入），`node --test test/parse.test.mjs test/i18n.test.mjs` 共 31 条全过。
- **刻意不修**：`index.js` 里几处 JSDoc 与被说明声明的相对位置（纯注释，零行为影响）；`client.js` 拼模板时用的全角标点（英文界面下显示成 `Reset gate（clear history）`，属文案润色）；宿主下发的 `lastError` / `record.error` / `model.source` 等中文文案在英文界面下的混排（需要宿主侧补机器可读 code，改动面跨协议）。

### 0.1.35

这一版按第 23 轮审查报告修了 1 条 P1 与 9 条 P2，其余 4 条按「不影响功能、只动注释与一次性脚本」的理由明确不修（见末节）。

- **P1-1** `en` 词典里 `updated` 与 `chars` 的值与键相同，宿主取词包装把「值 === 键」当成缺词条回退到中文，英文界面会显示「更新 12:00:01」「（1234 字符）」。改成 `updated at` / `characters`，并在 `test/i18n.test.mjs` 里对 zh、en 都断言「值不能等于键」。
- **P2-1** 浮层里的「立即审查 / 重开闸门」按钮在请求进行中不禁用，连点两次会撞上宿主 409，用户以为第一次点失败。`GateModal` 现在接收 `running` 并禁用底部按钮。
- **P2-2** 浮层与设置页的进度区改成三态：无数据且无错误显示「加载中…」，有错误无数据显示错误，有错误有旧数据复用「刷新失败，下面是上一次成功读取的结果」；只有拿到数据且为空才渲染空态。
- **P2-3** `/api/review-gate/state` 的 findings 投影补上 `suggestion`（截 300 字符），落盘用的 `slimFinding` 也保留同一字段 —— 否则界面上「建议：…」那一行永远渲染不出来。
- **P2-4** 删掉 `en` 里重复的 `savedReviewScope`；`test/i18n.test.mjs` 新增「无重复键」用例（回源码文本里数键名，`new Function` 求值会把重复键静默合并），并补上标题承诺的占位符检查与 `typeof === 'string'` 断言。
- **P2-6** 推理等级、`verdict`、`stopReason` 不再把英文枚举直接印到中文界面：新增 `effortLabel` / `verdictLabel` / `stopLabel` 与 `effort.*`、`verdict.*`、`stop.*` 两组词条，卡片模型行与历史轮次共用。
- **P2-7** 问题详情与建议加 `whiteSpace: pre-wrap`：审查员分段写的「现象与触发路径」以前被压成一整段。
- **P2-8** 浮层的 `notice` / 读取失败 / 过期数据提示，以及设置页的错误与提示，补 `role="alert"` / `role="status"` + `aria-live`。
- **P2-9** 卡片上的「重开闸门」补上「（清空历史问题）」与二次确认，与浮层底部文案一致。
- **P2-11** 删掉与 `keyNear` 功能重复的 `nearKey`；解析主循环只走基于 `keyHits` 的预筛。
- **P2-13** 测试补 `parseTriggerScope` / `parseReviewScope`（非法值回落、合法值原样返回）；`slimFinding` 在 `createEngine` 闭包里，文本切片取不到，记为已知缺口。

明确不修的四条（评估后认为收益低于维护成本）：

- **P2-5** `_probe/fix-i18n-zh.cjs` 是一次性改写脚本，不在插件包内（`package.json` 的 `files` 不含它），职责已由 `test/i18n.test.mjs` 的「引用的键都在词典里」接管。保留在仓库外的 `_probe/` 里便于复现历史操作。
- **P2-10** 注释位置与一个死分支：死分支（`isWriteTool` 里多余的 `WRITE_TOOLS.has(name)`）已删；剩下的 JSDoc 位置问题零行为影响，改动会稀释 diff 的可审查性。
- **P2-12** 两处缩进残留：`textarea` 的 `aria-label` 已对齐，`abortFromSettings` 那段整体缩进不影响语法与运行。
- **P2-5 相关**：`node --test test/` 在 Node 22+ 会把目录当模块入口报 `MODULE_NOT_FOUND`，`package.json` 的 `test` 脚本本来就写了两个文件名，未改。

验证：`node --check index.js`、`node --check client.js` 通过；`node --test test/parse.test.mjs test/i18n.test.mjs` **29/29**；`node ../_probe/fix-i18n-zh.cjs --dry-run` 输出 `to add: 0`。

### 0.1.34

第 22 轮复审（3 个独立审查员并行：逻辑 / 安全与性能 / UI 与可维护性）报出 18 条 P2，
全部修完。

**性能与稳定性**

- `extractJsonBlock()` 改成先建 `"findings"` / `"verdict"` 的命中索引再切候选：
  47 万字符、1.8 万个左花括号的报告不再逐个 `sliceBalancedObject`（原来一次 287ms
  同步阻塞宿主主线程），候选尝试上限改成按「切片次数」计数。
- `loadCatalog()` 用 `Promise.all` 并行拉各供应商的模型列表：设置页打开与派遣前的
  模型解析都走它，串行时耗时随供应商数量线性叠加。
- 复审提示词的「上一轮问题清单」改走 `recheckFindings()`：`detail` / `suggestion`
  各截 300 字，整段超 60000 字符时退化成只带 id / 等级 / 文件 / 行号 / 标题。
  以前原样渲染，120 条 × 各 2000 字可以撑到几十万字符，团队模式下还要乘 3——
  很容易撞 max-tokens，然后被当成「模型不吐结论」连试 3 次自动停。
- `repairBareValues()` 认出 `, "next"` 这种「逗号 + 空白 + 引号」的分隔：
  审查员把两个键写在同一行时，裸值不再把后面的 `"suggestion": …` 一起吞掉。

**状态与数据**

- `stateFor()` 给前端的问题清单加投影（`detail` 截 600 字、字段白名单）：
  原来直接把 `gate.findings` 序列化下发，单次 `/state` 可达上百 KB。
- 历史轮次落盘时带上精简后的 `findings` 与 `team` 标记：插件重载后
  「历史轮次」不再只剩一行计数、点开空白。
- 新增 `gateTotal`（闸门总数）：界面只投影最近 20 个闸门，超出时提示
  「还有 N/M 个会话未显示」。

**触发与派遣**

- `onSubagentEnd` 先看子会话名下有没有闸门，再去 `gateOf(root)`：
  只读调研子 agent、别的插件派的 agent 结束后不会再给主会话留下一张
  永远「待命」的空卡片（这些卡片会挤掉真正在跑的闸门）。
- `dispatch` 判「是不是预备期中止」改用 `runReview` 挂在错误上的
  `reviewDispatched` 标记。原来问 `inflight.has(id)`——它的 `finally` 先删，
  这个判据恒为 false，于是任何带「中止」字样的异常都会被当成「准备阶段被中止」
  静默 return，phase、lastError、日志一个都不写。

**设置页与可读性**

- 设置读取失败时不再渲染整张表单（空下拉框 + 可点的保存按钮会诱导用户用空值
  覆盖磁盘上的配置），改成错误态 + 「重试」。
- 问题清单超过 60 条时显示「还有 N 条未显示的条目」，不再静默截断。
- 轮询失败但有旧数据时提示「刷新失败，下面是上一次成功读取的结果」。
- 轮询改 `setTimeout` 链：页签在后台不轮询，切回前台立刻补一次。
- 头部入口按钮补 `aria-haspopup` / `aria-expanded` / `aria-label`，
  装饰圆点 `aria-hidden`，状态在文字里也写一遍（不再只靠颜色）。
- 设置页区块标题从 `div` 改成 `h2` / `h3`；`labelStyle` 与 `muted` 的
  opacity 从 0.72 / 0.68 提到 0.85（12px 文字在浅色主题下达到 4.5:1）。
- 服务端下发的英文（`lastError`、日志正文、供应商 / 模型 id）按要求保持原样。

**测试**

- 新增 `test/i18n.test.mjs`：zh / en 键集合必须完全一致、被引用的键必须存在、
  两种语言都不许有空词条。它上线第一次运行就抓出本次新增的 4 个漏登键。
- `test/parse.test.mjs` 增加 `title` / `suggestion` 裸值、45 个围栏候选、
  450 组花括号噪声、`recheckFindings()` 截断与退化等用例，合计 27 条。
- `_probe/fix-i18n-zh.cjs` 加 `--dry-run`、路径改成按脚本位置推、
  值用 JSON 字面量写、写临时文件后先 `node --check` 再覆盖 —— 之前只转义单引号，
  值里出现反斜杠或换行会写出一份语法错误的 `client.js` 且毫无提示。

### 0.1.33

第 20 轮复审（3 名审查员分别给出 `rg-2-3fcvv-1/2/3`）一致指出的 5 条 P2，全部修完：

- **预备期中止不再被记成「派遣失败」**：中止判定抽成纯函数 `classifyAbort(dispatched, message)`，挪进 `dispatch` 自己的 `catch`（此时 `pending` 还持有 id、`inflight` 里有没有条目就是「派没派出去」的准确答案）。旧实现写在外层 `maybeDispatch` 的 `.catch` 里，而 `finally` 先清 `pending`，那个判据永远为假，于是解析模型阶段点中止会得到 `phase=failed`、`lastError=审查在准备阶段被中止`、`failStreak + 1` 和一条「派遣失败」日志。
- **失败写入的「部分落地」检测改用根会话闸门**：`gateOf(info.sessionId)` → `rootSessionOf` + 新增 `ensureCwd(gate, sessionId)`。`apply_patch` 给的是相对路径，闸门没有 cwd 时 `statSync` 相对的是宿主进程目录，必然 ENOENT，多文件补丁里已经落地的第一个文件会静默漏审；同时不再为子会话新建空闸门。启发式也只对补丁类工具生效（参数里有 `input`/`patch`/`diff` 文本键），`edit` 那种原子失败不再去 stat。
- **没有写入的会话不再生成空闸门**：`onAgentStatus` 在 `gateOf(id)` 之前加 `if (!gates.has(id)) return;`。设置页不再被一串「待命」卡片占满，空态能正常出现，`/state` 轮询载荷也不再随会话数线性增长。
- **提示词卡片的占位符说明接入词典**：`promptPlaceholders` / `promptContractHint` / `promptChars` / `promptCharsUnit` / `idColon` 五个 key 补进 `zh` 与 `en`，英文界面下不再中英混排。
- **`fix-i18n-zh.cjs` 能读拼接的兜底文案**：第三个参数改为「整段字符串表达式 + `Function` 求值」，遇到变量或模板串会打印行号跳过，不会把半句写进词典。

同时补测试：`classifyAbort` 四种组合（预备期 / 已派出 / 无关错误 / 空消息），`node --test` **21/21** 通过；`npm run check` exit 0。

### 0.1.32

- **P1-1 观察点改成 `tools/result`**：宿主文档写明「最终结果看 `tools/result`，`tools/post-execute` 只用于改写结果」。原来挂在 post-execute 上读 `result.isError`，那一刻拿到的还是中间态，失败的 `edit` / `apply_patch` 会被记成本轮改动，凭空多派一轮审查再白烧一轮复审。新增 `isFailedResult(result)`，`{isError:true}`、`Error` 实例、`{error}`、`{ok:false}` 四种形态都算失败。
- **P1-2 头部入口补 `t` 兜底**：`conversation.session.header.utilities` 不保证注入 `t`，之前直接塞 `GateEntry`，`props?.t ?? (key) => key` 会让按钮和浮层显示 `entryIdle` / `roundOf` 这类裸 key。现在和设置页一致，注册前包一层 `Entry = (props) => h(GateEntry, { ...props, t })`。
- **P2-1 中止按阶段分开处理**：已派出审查员后再点中止，半截输出会以同一个 reason 冒进 catch；旧代码一律当「准备阶段中止」抹平，连历史轮次都不写。现在用「已登记但还没派出（`inflight` 尚未写入）」判定，只有真正在准备阶段才走豁免分支，其余交给 `finalizeRound` 记一条 `aborted`。
- **P2-2 失败补丁的部分落地**：`apply_patch` 是「遇错即停、不回滚」，多文件补丁第 2 个文件失败时第 1 个已经写入。失败分支现在仍解析补丁路径，用 mtime 认 2 分钟内落地的文件照常入闸，日志写「补丁已部分落地：记录了 N 个文件」。
- **P2-3 `+++` 内容行不再误判成路径**：补丁里新增行以 `+` 开头，源码 `++ counter` 变成 `+++ counter` 会被当成文件。改为只有紧跟在 `--- a/…` 之后的 `+++` 才采信，并补了单测。
- **P2-4 淘汰闸门时排除预备期**：`pending` 已登记但 `inflight` 还没写入的那一瞬间，闸门可能被挤掉，正在跑的一轮结果会写进一个已不在表里的对象。淘汰条件补 `!pending.has(...)`。
- **P2-5 不再为每个空闲会话建空闸门**：`onAgentStatus` 先判 `gates.has(id)`，没有就返回。没有写入就没有 dirty / scopeStat / findings，提前返回不会漏路径；设置页也不会被一堆「待命」卡片占满。
- **P2-6 状态落盘瘦身**：`serializeGate` 只保留恢复所需字段（findings 留 id/severity/status/file/line/title 与 300 字 detail，records 只留轮次与结论），不再把每轮报告全文序列化 —— `touch()` 一轮几十次，主线程上的 `JSON.stringify` 体积直接决定卡顿。
- **P2-7 设置页 4 段说明文字接入 i18n**：`reviewScopeExplain` / `triggerExplain` / `modelIdHint` / `dispatchExplain` 四个键进 zh 与 en 词典，英文界面不再中英混排。
- **P2-8 审查范围列表换行生效**：`gate.scope.join('\n')` 的容器补 `whiteSpace: 'pre-wrap'`，几十个文件不再挤成一行。
- **P2-9 `fix-i18n-zh.cjs` 认 `msg(t, …)`**：正则从 `msg(tx, …)` 放宽到 `(?:tx|t)`，`Findings` / `ReportPeek` 里的兜底文案以后也会被提升进 zh 词典。
- **P2-10 `bump.cjs` 先写完所有 tmp 再统一 rename**：原来四个文件逐个「写 tmp 立即 rename」，第 2 个失败就留下版本号不一致的半套文件。
- **P2-11 注释与实现对齐**：`DATA_DIR` 注释里「最后退回插件目录」那一级实际不存在，改成三级真实回退说明。
- 测试：`node --check` 双文件通过，`node --test` 20/20（新增 `isFailedResult` 与 `+++` 守卫两组用例）。

### 0.1.31

- **设置页英文回潮的真正原因**：宿主的取词是「当前语言缺这个键，就去另一门语言里找」。上一版补齐了 `zh-CN` / `en-US` 注册与裸 key 兜底，但 `zh` 词典里仍缺 29 个键（`toggleEnabled`、`toggleTeam`、`scopeAny`、`reviewCode`… 全是后来用 `msg(tx, key, '中文兜底')` 加的），这些键在 `zh` 里查不到就落到 `en`，于是同一页上「开关」「触发条件」是中文，复选框文字和下拉选项是英文。
- **修复**：把 `client.js` 里 35 处 `msg(tx, 'key', '中文兜底')` 的兜底文案提升为正式词条，`zh` 词典从 65 键补到 94 键，与 `en` 完全对称（脚本 `_probe/fix-i18n-zh.cjs`，幂等：已存在的键不重复插入，写入走 `.tmp` + rename）。
- 保留上一版的 `zh-CN` / `en-US` 注册与 `t()` 兜底：前者防语言 id 不匹配，后者防未来新增键漏翻时把 key 直接印到界面上。
- 服务端下发的运行数据（`lastError`、`log[].text`、`model.source`、供应商/模型 id）保持原样，不做客户端翻译 —— 它们是数据，不是界面文案。
- `node --check client.js` 通过，`node --test` 18/18。

### 0.1.30

- **设置页「一半中文一半英文」修复**（用户报告）：`ctx.locale.register` 只注册了 `zh` / `en`，宿主按 `zh-CN` / `en-US` 取词条时取不到，裸 `t('cardModel')` 这类没有中文兜底的调用就把 key 原样印到界面上，而 `msg()` 覆盖的那部分显示中文。现在 `zh-CN` / `en-US` 与 `zh` / `en` 一并注册，并在 `t` 外再包一层：取不到、取到空串或取到 key 本身时一律退回中文词条，任何 key 都不会再裸露。
- 推理等级下拉改用中文名（极低 / 低 / 中 / 高 / 极高 / 最高），「模型默认（…）」里的默认等级同样中文化，不再出现 `high` 与中文标签混排。
- `client.js` 的 `EFFORT_ZH_TEXT` 常量集中维护等级中文名；`effortText(item)` / `effortName(id)` 两个小工具负责渲染，英文界面仍显示宿主提供的原名。
- `node --check` 双文件通过，`node --test` 18/18。

### 0.1.29

新一轮复审（P0 0 / P1 0 / P2 8，通过）逐条修复。

- **P2-1 带前缀的写文件工具不再漏判**：`isWriteTool()` 只拿原始工具名比白名单，剥前缀后的 `bare` 只参与了排除名单。`create_file` / `createfile` 又不满足 `_write$` 后缀正则 —— 宿主把工具注册成 `dsh_create_file` 时，一次纯新建文件的改动既不进 `gate.dirty`、也不进提示词清单，自动审查根本不触发。现在 `WRITE_TOOLS.has(name) || WRITE_TOOLS.has(bare)`。
- **P2-2 修补裸值时不再改坏合法值**：合法性判定只看冒号后第一个字符，`"title": "合法标题"` 这种带空格的写法会被当成裸值，修成 `"title":"\"合法标题\""`，而且 `JSON.parse` 仍然成功 —— 错误值静默进报告，比直接报错更难发现。现在先跳过空白再判定。
- **P2-3 裸值里的成对花括号不再截断**：遇到第一个 `}` 就收尾的话，`"detail":用 {a} 包起来` 会被修成 `"用 {a"`，剩下的 `} 包起来` 留在对象里，整份 JSON 仍然解析失败。现在只有「`}` 后面紧跟 `,` / `}` / 结尾」才算值结束。另外**没有围栏的裸 JSON 报告**以前完全不走修补路径，现在补了一轮有上限（40 个候选、必须含 `"findings"`）的修补尝试，避免把刚压掉的 O(n²) 请回来。
- **P2-4 发布脚本不再把旧 commit 带进新版本行**：`_probe/bump.cjs` 就地改上一版那一行，`source.commit` 原样留着，按 commit 拉代码的用户会拿到上一版；循环还遍历 `index.plugins` 下所有插件，多插件时会一起被改成同一版本号。现在只处理 `dsh-review-gate`，并支持第三个参数 `commit`（不传就明确提示「推代码后记得回填」）。
- **P2-5 发布脚本先校验、再原子写**：删掉「降级之后又去匹配『当前交付版』」那段永不命中的死分支；新增 semver 逐段比较，传错版本号（或重复跑同一版）直接退出；三个文件都改成先写 `<path>.tmp` 再 `renameSync`，中途失败不会留下改了一半的发布状态。
- **P2-6 删掉一个永不为真的分支**：`carriedBlocking && verdict === 'pass'` —— 补录的 `unverified` 条目已经算进 `counts`，`mergeVerdict()` 在有阻断条目时必然返回 `fail`，这行永远命中不了，只会让人以为还有第二条兜底路径。
- **P2-7 只填模型名时按目录反查供应商**：供应商是从本会话借来的，会话跑在另一家 provider 上（会话用 ollama、设置的模型属于 openai）就会拼出不存在的路由，`resolveModelInfo` 失败 → `failStreak` 累到 3 → 闸门 `blocked`，而界面只说「请换模型」。现在按裸模型名在模型目录里反查真正的供应商并改写路由，查不到就写日志说明「沿用 X/Y」，不再让用户猜。
- **P2-8 测试补两组回归**：`isWriteTool('dsh_create_file')` / `mcp__fs__create_file` 必须为真（P2-1 的回归），以及 P2-2 / P2-3 的两个修补用例（带空格的合法值不被改坏、裸值里成对花括号不被截断）。`finalizeRound` / `hydrateState` 在 `createEngine` 闭包里，切片单测拿不到，这块仍缺覆盖 —— 记为已知缺口。

测试：`node --test` **18 项全过**；`node --check index.js` 通过；发布脚本对「降级到 0.1.27」实测拒绝退出。

### 0.1.28

修掉用户复现出来的「报告已返回，但没解析出结论 JSON」（原文 14038 字符，`reports/rg-1-ghtje.txt`）。

- **根因不是解析器漏找，而是报告本身是非法 JSON**：审查员在 `"detail":` 后面直接写了裸文本 —— `"detail":for (const row of plugin.versions ?? []) 对每一行都写 …` —— 值没有加引号。`JSON.parse` 必然失败，之前只能把原文落盘、判「无法解析」，一份 8 条（1×P1 + 6×P2）的有效清单就这么丢了。
- **新增 `repairBareValues()`**：只针对 `detail` / `suggestion` / `title` 三个最常出事的字段，把「键后面不是合法 JSON 值起点」的值一路吃到下一个 `,"` 或 `}` 之前，再补上引号（内部的 `"` 与换行按 JSON 规则转义）。合法值原样跳过，所以对正常报告零副作用。
- **`extractJsonBlock()` 的围栏路径多试一遍**：候选先原样 `JSON.parse`，失败再修补后解析一次。只对围栏候选（几十个）做，暴力回溯那几千个花括号起点不做，避免把 O(n²) 的预筛重新引回来。
- **实测**：拿用户报错的那份真机原文跑新解析器 → `verdict: "fail"`、7 条（`P1-1` + `P2-1` … `P2-6`），不再判「无法解析」。
- 回归测试：`test/parse.test.mjs` 新增「值没加引号」用例（裸值以 `for (const …` 开头、夹中文与全角标点），同时断言合法 JSON 里的转义引号不会被修补逻辑改坏；`node --test` **16 项全过**。
- 上一版（0.1.27）补的提示词规则仍然保留：默认提示词明确要求 `detail` / `suggestion` 只写纯文本、不贴多行代码、不出现未转义双引号。解析器兜底 + 契约约束，两道一起上。

### 0.1.27

第 18 轮修复（0.1.26）上线后真机复验的收尾改动。

- **默认提示词的输出契约补两条硬规则**：`detail` / `suggestion` 只写纯文本、不贴多行代码、不出现未转义双引号，字符串内的换行必须写成 `\n`；并明确「json 块必须整体是合法 JSON」。起因是一次真实运行：审查员（ollama / glm-5.4）给出的报告内容质量很高，但 `detail` 里直接贴了 `for (const …` 这样的代码片段，裸双引号把 JSON 提前收尾，14k 字符的报告无法 `JSON.parse`，闸门按设计拦下并落盘原文（`C:\Users\75333\.dsh\review-gate\reports\rg-1-ghtje.txt`），但那一轮没有结论可用。这类失败解析器救不了，只能在契约里堵。
  - 注意：只有在设置里用默认提示词时才会自动获得这条规则；自己改过提示词的，需要把 `{{reportContract}}` 保留（或自行补充等价规则）。
- **解析器侧保持原判**：`extractJsonBlock()` 对那份真机报告仍然返回 `undefined` —— 这是正确行为（原文确实是非法 JSON），不是回归；0.1.26 修的「长 `summary` 前缀导致顶层对象被预筛跳过」是另一类失败，已由单测覆盖。

测试：`node --test` **15 项全过**；`node --check prompt-default.mjs` 通过。

### 0.1.26

第 18 轮复审（P0 0 / P1 1 / P2 6）的修复。

- **P1-1 预备期中止不再被记成模型失败、也不用等满 90 秒**：`waitForCapacity()` 的等待循环新增「预备期中止」判据（`pendingAbort.has(rootId)`）—— 以前这条路径不会 abort controller，用户点中止要等并发空位出现或 90 秒超时才生效，然后一路走进 `finalizeRound` 的失败分支：`failStreak + 1`、`phase='failed'`、`lastError` 写着「审查在准备阶段被中止」，连点三次还会给出「请换模型」这种完全错误的建议，而 `maybeDispatch` 里专为用户中止写的豁免分支永远走不到。现在 catch 里先判「是不是用户中止」，是就恢复到派遣前记下的 `phaseBefore`（不再按 round / findings 反推），清掉 `lastError` 只记日志；另外 `finalizeRound` 的失败分支对 `stopReason === 'aborted'` 不再累加 `failStreak`。
- **P2-1 发布脚本先校验再落盘**：`bump.cjs` 以前是「改完 package.json / market-index.json / INSTALL.md 之后」才检查 README 是否已有同名段落，重跑同版本会先把 `publishTimestamp` 静默刷新掉再报错。现在所有判重与锚点查找都在第一次 `write()` 之前。
- **P2-2 发版说明不再被当成替换模式**：`readme.replace(anchor, \`${section}${anchor}\`)` 的第二参数是字符串，notes 里出现 `$&` / `$$` / `` $` `` 会被展开（`$&` 会插入整段锚点）。改成函数返回值。
- **P2-3 市场清单只改「上一版那一行」**：原循环会把 `versions` 里每一行的 `version` 与 `publishTimestamp` 都覆盖成当前版本，一旦保留历史版本行就会被抹平。现在只更新 `row.version === prev` 的那一行，找不到才新增。
- **P2-4 裸 JSON 的长前缀不再判成「无法解析」**：`extractJsonBlock()` 的预筛原本要求 `"findings"` / `"verdict"` 落在起点后 2000 字符内，审查员不用围栏且把 2500 字符的 `summary` 放最前面时，真正的结论对象会被整轮跳过（`unparsed` → 累加 `failStreak`）。现在线性扫描时顺带记下**深度 0 的 `{`**（真正的顶层对象起点），最近 24 个豁免预筛；嵌套起点照旧预筛，避免退化成 O(n²)。
- **P2-5 测试不再重复声明 `fileKey`**：它同时出现在切片 `prelude` 与 `names` 里，靠非严格模式容忍重复的函数声明才不报错 —— 谁在前面加一行 `'use strict'` 就会整体 SyntaxError。现在只保留 `names` 里的一份。
- **P2-6 迟到的审查员空闲不再新建空闸门**：收尾时立刻 `reviewerIds.delete` 的话，审查员随后再发一次 `agent/status: idle`（宿主不保证顺序）就会 `gateOf(id)` 建一个空闸门并写进状态文件，攒到 40 个才淘汰。现在收尾时把 id 挪进上限 64 的 `recentReviewerIds` FIFO，`onAgentStatus` 命中即返回，真正的删除放在 `onSubagentEnd`。

测试：`node --test` **15 项全过**。

### 0.1.25

第 17 轮复审（verdict pass，P0 0 / P1 0 / P2 5）的修复：5 条全部落在「上一轮修了但没修透」的地方。

- **P2-4 删掉不可重入的一次性发布脚本**：`_probe/bump-0.1.23.cjs`（以及同类 `bump-0.1.22.cjs`）仍在，重跑会把 `package.json` 写回旧版本、把 `INSTALL.md` 的历史说明一起改掉、并在 README 插第二个同名段落。它们已被带参数、带幂等守卫的 `_probe/bump.cjs` 取代，直接删除。
- **P2-5 发布日志不再自欺**：`bump.cjs` 以前在写完 `package.json` 之后才读旧版本号，输出恒为 `bumped 0.1.24 -> 0.1.24`。改为改写前取值。
- **P2-6 发版说明改成外部文件**：段落正文原本写死在脚本里，下一版会把上一版的说明原样挂到新版本标题下。现在必须传 `notes.md`（`node bump.cjs 0.1.25 notes-0.1.25.md`），缺参数直接报错。
- **P2-7 POSIX 绝对路径不再并键**：`fileKey()` 对无盘符路径执行 `out.replace(/^\/+/u, '')`，于是 `/etc/x.js` 与相对路径 `etc/x.js`（实为 `<cwd>/etc/x.js`）归一成同一键，后写入的那份被 `addDirty` 当重复项丢掉 —— 既不进提示词也不会被审。与早前修掉的「盘符同盘被剥」是同一类问题，只是触发平台换成 Linux / macOS。现在前导 `/` 一律保留（`//?/` 前缀照旧单独处理）。
- **P2-8 多段前缀的工具名也走排除名单**：`isWriteTool()` 只剥一段前缀，`mcp__srv__todo_write` 剥成 `srv__todo_write` 后照样命中 `_write# dsh-review-gate · 交付前独立审查闸门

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

## 2. 安装

### 2.1 通过 DSH 插件市场来源安装（推荐）

仓库根目录的 `market-index.json` 是一份标准来源清单，登记了本插件的包名、版本、git 源与 commit。把它登记成市场来源，之后升级只要「刷新目录 → 更新」。

1. 打开 **设置 → 插件市场**，点 **「添加标准来源」**；
2. 在 **「来源清单 URL」** 里粘贴下面任意一条：

   ```
   https://raw.githubusercontent.com/PoiSuKi/dsh-review-gate/main/market-index.json
   ```

   访问 `raw.githubusercontent.com` 不通时用 jsDelivr 镜像：

   ```
   https://cdn.jsdelivr.net/gh/PoiSuKi/dsh-review-gate@main/market-index.json
   ```

3. 点 **「添加来源」**，在市场顶部的来源选择器里选中刚加的这条，再 **刷新目录**；
4. 目录里出现 **「dsh-review-gate · 交付前独立审查闸门的插件包」**，点安装；
5. 装完进 **设置 → 插件** 确认 `dsh-review-gate` 已启用，然后 **完全退出 DSH 再启动**（不是只关窗口）。

> 来源清单只描述「包名 + 版本 + git 源 + commit」，不含脚本、安装命令与鉴权材料，加来源本身不会安装任何东西；安装动作仍由宿主内置的 `plugin_manager` 执行，来源只提供目录。清单按 commit 取归档，因此这台机器需要能访问 `github.com`。
>
> 不想暴露外网也可以：把 `market-index.json` 里的 `source.url` 换成内网 git 镜像、`commit` 换成对应提交，再把这个 JSON 放到任意可访问的 HTTPS 地址即可。

刷新页面后应该看到：设置侧栏多出「交付前审查」一页；会话头部 `对话 / 轨迹 / 上下文` 标签行右侧多出「审查」胶囊。

### 2.2 用离线安装包（没有外网 / 不想加来源）

```powershell
# 宿主内置的插件管理器（GUI 里「插件」页同一个通道）
plugin_manager install_bundle  target="<解压目录>\dsh-review-gate-<版本>.tgz"
# → {stage:"enable", enabled:true, application:"applied", bundle:"dsh-review-gate", version:"<版本>"}
```

**装完先看一眼是不是 Junction**：`<profile>\node_modules\dsh-review-gate` 若 `LinkType=Junction`（指回你的解压目录），说明这是链接安装，删源码目录插件就没了。换成真副本：

```powershell
plugin_manager remove_bundle   target="dsh-review-gate"
plugin_manager install_bundle  target="<解压目录>\dsh-review-gate-<版本>.tgz"
# 复核：LinkType 应为空，index.js 与包内一致
```

### 2.3 手工安装（完全离线）

1. 把包解到 `<profile>\node_modules\dsh-review-gate`（`<profile>` 一般是 `%USERPROFILE%\.dsh\profiles\desktop`）；
2. 编辑 `<profile>\package.json`：`dependencies` 加 `"dsh-review-gate": "file:<tgz 绝对路径>"`，`dsh.profile.bundles` 数组末尾加 `"dsh-review-gate"`；
3. 完全退出 Harness 再启动。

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
| `reviewScope` | string | `"code"` | 审查范围。`code`＝只审代码文件（前端/后端/脚本/配置等近乎所有语言与扩展名，见下表）；`all`＝本轮写过的所有文件都审。**写 README、Word/PDF、表格、图片不触发审查。** |

「只审代码」只看**文件名**（`isCodeFile()`），不看目录 —— 所以 `src/README.md` 不算代码，`docs/api.ts` 算：

| 类别 | 覆盖的扩展名 / 文件名 |
| --- | --- |
| 前端 | `.js .mjs .cjs .jsx .ts .mts .cts .tsx .vue .svelte .astro .html .css .scss .sass .less .styl .pug .ejs .hbs .twig .erb` |
| 后端 / 系统 / 移动 | `.py .rb .php .java .kt .kts .scala .groovy .go .rs .c .h .cc .cpp .hpp .cs .fs .vb .swift .m .mm .dart .lua .pl .r .jl .ex .erl .hs .clj .sol .zig .nim .asm .s` |
| 脚本 | `.sh .bash .zsh .fish .ps1 .psm1 .bat .cmd .awk .tcl .vbs` |
| 配置 / 数据 / 基础设施 | `.json .yml .yaml .toml .ini .cfg .conf .properties .env .xml .plist .tf .tfvars .hcl .nix .gradle .cmake .sql .graphql .proto .thrift` |
| 无扩展名 | `Dockerfile Makefile CMakeLists.txt Gemfile Podfile Vagrantfile Jenkinsfile Procfile Justfile .gitignore .dockerignore .editorconfig .npmrc .env .env.* package.json tsconfig.json requirements.txt pyproject.toml go.mod Cargo.toml pnpm-lock.yaml` |

**不审**：`.md .txt .rst .docx .doc .pdf .pptx .xlsx .csv`、图片、音视频、压缩包、设计稿。一批写入里没有代码文件时整批跳过，日志会留一行 `跳过 N 个非代码文件（当前是「只审代码」…）`。

页面上还有「填入默认提示词 / 恢复默认并保存 / 保存提示词」三个按钮，以及一个**实时刷新的审查进度区**（每 2 秒）：每个闸门的阶段徽标、第几轮、P0/P1/P2 计数、审查范围、逐条问题与建议、历史轮次可展开、插件事件日志。

## 4. 触发条件

不是"调一次模型"，是三条宿主事件串起来的判定：

1. **记录写入**：`tools/post-execute` 观察 `write` / `edit` / `multi_edit` / `apply_patch` / `patch` 等写文件工具，从参数里抠 `file_path` / `path` / `files[]`，把文件记到该会话所属的闸门（`dirty` 集合）。**谁写的都记**——主 agent 自己写的、它派的子 agent 写的，一视同仁；`fromSubagent` 只作为日志字段，默认不参与判定。
   - 插件自己派的审查员（`reviewerIds` 里登记的会话）写入一律忽略，否则审查员的产物会再触发审查，形成回环。
2. **等主 agent 这一轮结束**：监听 `agent/status`，只在**根会话**转 `idle` 时决策。子 agent 的空闲事件被忽略（`parents.has(id)` 直接 return），所以不会审到半成品。
3. **按闸门阶段分派**：
   - `idle` / `passed` / `failed` + 有未审改动 → **首轮审查**（`blocked` 不在此列：轮次用尽后只有手动「立即审查」能再派）；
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

，`target:'memory'` 又进待审清单。改成逐级剥、**每一级都比一次**排除名单 —— 若一路剥到底再查，`dsh_todo_write` 会剥成 `write` 反而掉进写文件白名单。

测试：`node --test` **15 项全过**（`isWriteTool` 用例补 `mcp__srv__todo_write` / `mcp__srv__memory_write`，`fileKey` 用例补 `/etc/x.js` 与 `etc/x.js` 不同键）。

### 0.1.24

第 16 轮复审（P0 0 / P1 3 / P2 4）的修复，全部落在插件自身的判定逻辑上：

- **P1-1 预备期中止不再被下一次空闲撤销**：catch 分支不再改 `phase`（预备期 `runReview` 还没写过 `reviewing`，原状态仍然有效），只记日志；`awaiting-fix` 分支首行补 `if (gate.holdUntilManual) return;` 做纵深防护。同时把「用户中止」的判据收窄到文案里的「被中止」——之前用 `holdUntilManual` 当判据，会把「没有可用的审查模型」这类真实错误也吞成「用户中止」，连原因都不进日志。
- **P1-2 同文件复用编号不再丢问题**：`carriedFindings()` 的点名判定从「id + 文件」升级为「id + 文件 + 身份」——同一文件里 `P1-1` 被新问题复用时，靠行号差 ≤ 3 或标题一致来认；审查范围常常只有一两个大文件，这是最常见的漏审路径。同时把 `prompt-default.mjs` 的 `"previous"` 从建议升级为硬要求，让审查员配合而不是靠插件猜。
- **P1-3 市场清单时间戳改成 Unix 秒**：`publishTimestamp` 之前写的是毫秒（`1.79e12`），DSH 校验器要求「整数 Unix 秒且 < 1e11」，按 README 添加来源会被整份拒绝。现在由 bump 脚本写 `Math.floor(Date.now() / 1000)`。
- **P2-1 路径写法漂移不再误判**：把归一化抽成模块级纯函数 `fileKey()`，`pathKey()` 与复审核对共用同一份实现（`./x.js` / `D:\\cwd\\x.js` / `x\\y.js` 同键，cwd 外的同名文件不同键），并补了断言。
- **P2-2 带前缀的工具名也走排除名单**：`isWriteTool()` 先剥前缀再比 `NOT_FILE_TOOLS`，`dsh_todo_write` / `x_memory_write` 不会再被后缀正则捞成「写文件」。
- **P2-3 测试不再手抄常量**：`UNVERIFIED_PREFIX` 用正则从 `index.js` 取值，文案改了两边一起变，测试不会假绿。
- **P2-4 发布脚本可重入**：`_probe/bump.cjs` 带版本参数，README 已有同名段落时报错退出；INSTALL 只改标题与示例文件名，不再全文替换版本号。

测试：`node --test` **15 项全过**（新增 `fileKey`、同文件编号复用、带前缀工具名三组用例）。

### 0.1.23

第 15 轮复审（verdict pass，P0 0 / P1 0 / P2 4）的修复：

- **复审点名改为「id + 文件」双键**：审查员每轮都从 `P1-1` 重新编号，只比 id 会把「新问题复用了旧编号」误判成「旧问题已被提及」——既不补录成未修，也不会出现在最终清单里，那条 P1 就此消失。现在 `carriedFindings()` 用 `prev:<id>` 与 `id:<id>|<file>` 两种键判定点名。
- **预备期中止不再计入失败**：解析模型 / 等并发空位的十几秒里点「中止」，异常冒到 `maybeDispatch` 的 catch 会被记成派遣失败并累加 `failStreak`，连点三次就提示「请换模型」。现在识别为用户动作，回到 `awaiting-fix` 并保留待审改动。
- **补 `isWriteTool` 回归测试**：`todo_write` 曾被后缀匹配误判成写文件，`target:'memory'` 被塞进待审清单；排除名单现在有测试守着（认 9 个写文件别名 / 拒 9 个非文件工具）。
- **发布顺序修正**：`npm pack` 改为在「推代码 → 回填清单 commit」之后执行，tgz 内的 `market-index.json` 不再指向上一版；README 里的安装示例改用 `<版本>` 占位符，不会再出现写着 0.1.7 的过期货。

### 0.1.22

第 14 轮复审（verdict **pass**，P0 0 / P1 0 / P2 2，上一轮 9 条全部 fixed）后的收尾：

- **P2：裸 JSON 报告首键前缀过长时被解析预筛跳过**（`extractJsonBlock`）。预筛原先要求左花括号之后 200 字符内出现 `"findings"` 或 `"verdict"`；审查员不按契约顺序写、把 400 字符的 `summary` 放在最前面且没加围栏时，围栏路径没有起点、花括号路径又被预筛跳过，整轮被判成「无法解析」，提示词还被指成嫌疑对象。现在改为「起点之后 2000 字符内用 `indexOf` 找到键名即可」，并加了一条回归断言。
- **P2：团队并发预检在 `try` 之外**，`capacityOf` 抛错会跳过 `finally` 里的 `inflight.delete`，闸门永远停在「进行中」，只能重载恢复。预检就地包了 try/catch。
- 测试：`node --test` 11/11。

### 0.1.21

第 13 轮复审（P0 0 / P1 1 / P2 9）后的修复：

- **P1：重载接管时把相对路径的待审文件当成「已不存在」剔掉**（`hydrateState`）。`gate.cwd` 要到首轮派遣才赋值，而 `apply_patch` 抠出来的就是相对 Session cwd 的路径；于是「子 agent 写完 → 插件重载 → 主会话空闲」这条最常见的路径上，整批改动被静默漏审，只留一条 shellHint。现在抽出纯函数 `keepOnHydrate(row, file, absOf, isFile)`：cwd 未知且路径是相对的就**保留**，判断推到拿到 cwd 之后；并在 `noteWrite` 与 `hydrateState` 两处从宿主 agent 尽早回填 `gate.cwd`。
- **P2：团队模式里后到的 `pass` 会覆盖别人的 `fail`**。新增纯函数 `mergeVerdict({ parsedOk, openCount, blockingCount, anyFail })`，结论只由计数推导，审查员自述的 fail 只用于打 `nonBlockingOnly` 标与兜住「判了 fail 却一条问题都没给」（判 `unparsed`，不放行）。
- **P2：复审轮把旧问题全标成 `fixed` 时也被打成 `nonBlockingOnly`**。按 `status !== "fixed"` 的条数判断，而不是按数组长度。
- **P2：`pathKey` 一律小写，大小写敏感文件系统上会把两个文件并成一个**。现在只在 Windows 语义（`process.platform === "win32"` 或带盘符）下折叠。
- **P2：团队模式在并发上限 ≤ 3 时永远等不到空位**，空等 90 秒后报「宿主并发已满」，把「上限不够用」说成「别人在占」。现在先看 `capacityOf(agent).limit`，不够就降级成单审查员并写清日志；`waitForCapacity` 的余量也改成按 `limit - need` 计算。
- **P2：解析失败时最坏 O(n²) 同步阻塞宿主主线程**。候选起点先用 `indexOf` 预筛（200 字符内必须出现 `"findings"` / `"verdict"`），尝试上限从 5000 降到 400。
- **P2：`onAgentStatus` 不认 `reviewerIds`**，宿主对 maintenance 类激活不发 `subagent/start` 时会给审查员新建一个空闸门。补一行 `if (reviewerIds.has(id)) return;`。
- **P2：派遣前失败（无可用模型 / 找不到 agent）不计入 `failStreak`**，每次空闲原样重试并重复报错。现在接上已有退避，连续 3 次后提示手动处理（并发限制除外）。
- **P2：状态机与接管路径没有测试**。`test/parse.test.mjs` 增加 `keepOnHydrate` 与 `mergeVerdict` 两组用例（11/11）。
- **P2：`attemptedRound` 只写不读**。现在随状态落盘，并在 `/api/review-gate/state` 的闸门投影里输出。

### 0.1.20

第 12 轮复审（只读，P0 0 / P1 0 / P2 4，全部为上一轮修复的残留）之后的收尾：

- **P2：`partial` 只加在了 `isRecheck` 上，提示词仍然把半份清单当复审上下文**：`renderPrompt` 只看 `previousFindings.length`，于是「上一轮报告已经由主 agent 修改过」照样拼进去。现在按 `isRecheck` 决定传不传，且 `gate.partial` 只在真的把半份 findings 留在闸门上时置位（正常复审轮超时不再被降级成首轮），`serializeGate` 一起落盘，重载后不再丢。
- **P2：预备期点「中止」只掐掉这一次**：`handleAbort` 的 `pending` 分支原先只登记 `pendingAbort`，本轮以 failed 收尾后下一次空闲立刻重派。现在同步置 `holdUntilManual` 并回传 `holdUntilManual: true`，与 `inflight` 分支行为一致。
- **P2：补录的非阻断旧问题把结论改回 fail**：只勾 P0/P1 时，一条未点名的 P2 会让记录显示 fail、徽章显示已放行，日志还写着「已计入阻断判定」。现在只在补录条目含阻断等级时改结论，日志按实际情况分两种写法；`stateFor` 的轮次投影补 `nonBlockingOnly` / `carried`。
- **P2：派遣抛错后一律被记成「用户中止」**：catch 里先 `controller.abort(error)` 再读 `signal.aborted`，恒为真，provider 拒绝模型这类真实原因被丢弃。改为先记 `abortedBefore` 再决定是否 abort，记录与文案回归真实原因。
- 测试：`node --test` 9/9；`node --check` 两个文件通过。

### 0.1.19

第 11 轮复审（P0 0 / P1 1 / P2 8）之后的修复：

- **P1：`pathKey` 把「同盘符、cwd 之外」的绝对路径并成 cwd 内的同名相对路径**：`D:/other/x.js` 剥掉盘符后得到 `other/x.js`，与相对路径 `other/x.js`（实为 `D:/DSH WORK/other/x.js`）同键；`addDirty` 查到键已存在就返回 false，第二个文件既不进待审清单也不进提示词，`changedSinceScope` 还会 stat 到错的文件。现在盘符一律保留（cwd 内的绝对路径在此前一步已剥掉前缀），并补「同盘 cwd 外绝对路径」与「cwd 为空」两条断言。
- **P2：预备期（解析模型 / 等并发空位，最长 90 秒）点「中止」返回 404**：这期间既不在 `inflight` 里，界面也不显示「进行中」。改为登记 `pendingAbort`，`runReview` 过完每个 await 就退出；`stateFor` 的 `inflight` 把 `pending` 也算进来，头部入口能显示进度和中止按钮。
- **P2：审查员判 fail、问题全在不阻断等级时，记录说 fail、闸门说已放行**：`blockingCount === 0` 且审查员给 fail 时统一记为 `pass`，并在记录上加 `nonBlockingOnly`，日志写明「问题全在不阻断的等级里，按放行处理」。
- **P2：团队模式首轮失败留下的半份 findings 让下一轮误判成复审**：主 agent 一行没改，提示词却声称「上一轮已修改」。失败分支置 `gate.partial`，`isRecheck` 要求 `!gate.partial`，成功轮清零。
- **P2：中文界面读屏读出 `provider`/`modelId`/`effort`/`promptCard`**：这 4 个 key 只用于 `aria-label`，`zh` 字典缺项时 `tx()` 直接返回 key。补齐字典项。
- **P2：`extractJsonBlock` 只试最后 600 个左花括号起点**：120 条 findings、每条 detail 带代码片段时轻易超过 600，外层对象的起点被挤出窗口，整轮误判「无法解析」。改成先按围栏正文起点从后往前走一遍（与正文长度无关），再暴力回溯并把上限提到 5000。
- **P2：三个写路由不校验来源**：`readJson` 现在要求 `content-type: application/json`，且 `Sec-Fetch-Site` 存在时必须是 `same-origin` / `none`，否则 403 —— 跨站 `text/plain` 简单请求不能再改写提示词或触发派遣。
- **P2：每次空闲都同步写流水账**：`journal('idle')` 只在「有待审改动 / 有未修问题 / 正待修改」时写，数据目录 `mkdirSync` 改为进程内只做一次。
- **P2：审查员会话的 `parents` 条目泄漏**：`onSubagentEnd` 的审查员分支先 `parents.delete` 再返回，长时间运行不再随轮次线性增长，也不会在结束事件晚到时多打一行「子 agent 完成写入」。

### 0.1.18

第 10 轮复审（P0 0 / P1 0 / P2 10）之后的修复：

- **P2：路由层用内存版 `rootOf`，与事件层不一致**：插件重载后 `parents` 清空，从头栏入口打开子 agent 会话会得到一个空闸门，点「立即审查」还会把子会话当父级再派一轮。`stateFor` / `handleRun` / `handleAbort` / `handleReport` 与 `onSubagentEnd` 统一改调 `rootSessionOf()`（带 `subagents.rootOf` 兜底并回填）。
- **P2：`verdict` 契约写死 P0/P1，与可配置的 `blockOn` 冲突**：只勾 P0 时，审查员给 `fail`、闸门却放行，两边说法相反。判定改为按 `gate.blockOn` 计阻断数。
- **P2：失败轮不推进轮次**：界面显示 `0/3`、历史区却出现多条第 1 轮。新增 `attemptedRound`，失败分支也写，界面改读该字段。
- **P2：`parents` / `reviewerIds` 只增不减**：子会话结束与 activation dispose 时分别清理，长期运行不再线性增长。
- **P2：空闸门挤占进度列表**：`stateFor` 排序改为「有待审文件或未修问题的闸门优先，再按更新时间」。
- **P2：`pathKey` 跨盘符撞键（新加的测试当场抓到）**：`C:/other/x.js` 与 `D:/cwd/other/x.js` 原本归一成同一个键，两个文件会被当成一份送审。现在只有与 `cwd` 同盘时才剥盘符。
- **P2：`ReportPeek` 吞掉真实错误**：404 时只读 `data.reports`，界面显示「（这一轮没有留下原文）」。补 `response.ok` / `data.ok` 校验并抛出服务端文案。
- **P2：表单控件没有可访问名**：五个下拉框、轮次输入与提示词文本框补 `aria-label`。
- **P2：剩余 3 处写死中文**（模型已保存 / 闸门规则已保存 / 复审轮数已保存）接入 `msg(tx, …)`，英文词典同步。
- **P2：无用导入**：删掉 `dirname`。重复的旧版 JSDoc 注释块仍未合并（纯注释，暂不动）。
- 测试：`pathKey` 加入切片名单并补跨盘符断言，`npm test` 9/9。

### 0.1.17

第 9 轮复审（只读审查，P0 0 / P1 0 / P2 12）之后的修复：

- **P2：并发等待期间的中止被误报成「宿主并发已满」**：`waitForCapacity` 在 `signal.aborted` 时返回 `false`，调用方不分原因一律抛「并发已满…下次空闲会再试」，而用户点「中止」已经把 `holdUntilManual` 置真——文案与行为相反。改为返回 `'aborted'`，调用方据此抛真实原因。
- **P2：我们自己发起的 abort/超时绕过中止文案**：用户中止或 20 分钟超时后直接 `throw signal.reason`，记录固定写成 `stopReason:'error'`，`roundErrorText` 里「用户中止 / 审查超时」两段永远走不到。现在按 `signal.reason` 还原 `aborted` / `timeout`，并补 `timeout` 文案。
- **P2：团队模式只预留 1 个并发位却要派 3 名**：第 2/3 名被宿主按容量拒掉 → 记成失败 → `failStreak` 累加 → 提示「请换模型」，方向全错。`waitForCapacity(agent, controller, need)` 现在按 `running + need <= limit - 1` 判断。
- **P2：`passed` / `failed` 阶段只用工具事件发现改动**：主 agent 用 `win_bash` / `sed -i` / 生成器改代码时插件看不到路径。这两个阶段在 `dirty` 为空时也会用 mtime+size 快照再问一次磁盘；`idle`（还没有快照）则在日志里说明「shell 改写不在首轮检测范围」。
- **P2：复审补录的「未核对」条目不回传、且与 verdict 不一致**：补录发生后把 `verdict` 重算为 `fail`、记录 `carried` 条数并写日志，避免「报告说 pass、闸门说没修完」。
- **P2：保存任意设置后「填入默认提示词」清空编辑框**：`POST /settings` 响应补 `defaults`，前端 `setSettings` 再兜一层合并。
- **P2：`dirtyIndex` 的键在 `gate.cwd` 确定前后不一致**：cwd 赋值后按新 cwd 重建索引并合并重复项，同一文件不再占两份提示词配额。
- **P2：报告原文目录无上限**：`reports/` 保留最近 30 份，超出按 mtime 删除。
- **P2：问题列表不展示「现象与触发路径」**：`Findings` 渲染 `detail`；历史轮次投影补 `detail`（截断 300 字符）。
- **P2：设置页剩余文案未走 i18n**：又接了 6 处（审查范围/推理等级保存提示、模型默认、阻断说明、轮数说明），英文词典同步。长段说明仍是中文（内容而非控件标签）。
- **P2：浮层缺焦点陷阱**：`Tab` 在浮层内首尾循环，关闭后焦点还给打开它的按钮，按钮补 `type:'button'`。
- **P2：推送脚本三处**：blob 按可执行位写 `100755`/`100644`；提交信息支持 `COMMIT_MSG`；更新分支前校验远端 head 未前进，不再强推。

### 0.1.16

- **P2：派遣中途失败时不再留悬空 Promise**：0.1.15 加的 `controller.abort(error)` 让「已派出但没走到 `Promise.all`」的 `activation.result` 变成无人接手——一旦它以中止错误 reject，就是进程级 `unhandledRejection`。补一行 `void Promise.allSettled(activations.map((a) => Promise.resolve(a.result)))` 接手。
- **P2：只送审前 40 个时不清 `fromSubagent`**：一次写了 45 个文件时本轮只送 40 个，剩下 10 个还挂在 `dirty` 里；旧代码无条件清标记，于是 `triggerScope=subagent` 下这 10 个要等下一次子 agent 写文件才会被审。改成 `gate.fromSubagent = gate.dirty.size === 0 ? false : gate.fromSubagent`——**标记只在待审清单真的清空时清**。
- **P2：用户点「中止」后文案不再骗人**：`roundErrorText()` 增加 `held` 入参，`aborted` 分两种说法——用户中止说「点「立即审查」才会继续」，超时说「下次空闲自动重试」，调用处传 `held: gate.holdUntilManual === true`。
- **P2：说明文字里的 Markdown 标记去掉**：`**另派一个独立会话**`、`` `provider: spawn` `` 这类字符串是直接当文本节点渲染的，页面上看到的是字面星号与反引号。改成纯文本。
- **P2：设置页的标签、选项、保存提示接入 i18n**：26 处（三个开关及说明、触发范围与审查范围的下拉选项、供应商/模型/推理等级/阻断等级四个字段名、自动与跟随会话的选项文案、提示词卡的四个按钮与三处保存提示）改成 `msg(tx, key, '中文兜底')`，英文词典补齐对应条目。**长段说明文字仍是中文**——那部分是内容，不是控件标签，见已知边界。

### 0.1.15

- **P1：`triggerScope=subagent` 下失败不再「假装会重试」**。`gate.fromSubagent = false` 原本写在「三个审查员都派出去之后」，于是失败轮（不可解析 / 超时）保留着 `dirty`，下次空闲却因为「没有子 agent 写入」被 `index.js` 的触发条件直接 `return` —— 错误文案承诺的「下次空闲自动重试」永远不会发生，`failStreak` 也停在 1，连「连续失败暂停」都触发不了。现在这行移到 `finalizeRound` 成功消费 `dirty` 之后：标记只在改动真被审过才清。
- **派遣中途抛错要收掉已派出的审查员**：团队模式下逐个 `startActivation`，第 2/3 个失败（并发被拒 / provider 起不来）时 `controller` 从没 `abort`，已启动的 1–2 名会跑到自然结束，还以 `delivery:'parent'` 把报告投给主 agent；此时 `inflight` 已清空，下一次空闲还能再派 3 名，并发被白烧一倍。现在 `catch` 开头统一 `controller.abort(error)`。
- **「还有 N 个留到下一轮」算准**：复审时 `pool` 混入了 `gate.scope` 的历史文件，旧算法 `dirty.size - selected.length` 会低估真正留在 `dirty` 里的数量（例：dirty 45、selected 40 里 8 个是 scope-only，实际留 13，日志写「还有 5 个」）。改成 `dirty` 减去 `reviewedDirty` 的集合差。
- **「宿主并发已满」不再算模型失败**：这类跳过原本也走 `finalizeRound` 的失败分支，连续 3 次后提示「请换模型」，而真实原因跟模型无关。现在只记 `phase/lastError` 并等下次空闲重试，`failStreak` 留给真正的模型失败；暂停文案也附上最近一次原因。
- **i18n 继续收口**：`Findings`（无标题 / 已修复 / 建议）、`ReportPeek`（查看原文 / 字符 / 加载中 / 取原文失败 / 空态）、历史轮次（第 N 轮 / 团队协作 / 失败）、`模型（自动：跟随本会话）`、`state` 与 mtime 快照、`会话 …`、`读取失败`、`触发失败` / `中止失败`、`已保存`、`正在读取审查设置…`、浮层的 `aria-label`、头部入口的 title（原来用模块常量 `PHASE` 的中文 `label`，英文界面会出现「Reviewing · 审查中」混排）都接上了 `tx()` / 新增的 `msg(t, key, fallback)`。设置页的长段说明与下拉选项仍是中文。

### 0.1.14

- **P0：`npm test` 自己就是坏的**。脚本写成 `node --test test/`，Node ≥ 22 把位置参数当「文件或通配符」而不是目录，`test/` 被当入口模块加载，直接 `Error: Cannot find module …\test`（exit 1）。任何照 README 跑 `npm test` 的人都会看到失败——包括审查闸门自己。改成 `node --test`（自动发现 `*.test.mjs`），实测 8/8 通过。
- **P1：设置页的进度卡片漏传 `t`**。`SettingsSection` 里 `h(GateCard, { … })` 没带 `t`，`GateCard` 的 `tx = t ?? ((key) => key)` 退化成恒等函数，于是设置页每张卡片显示成 `1/3 roundOf`、`updated 16:20`、按钮 `run` / `reset`、`model：notDispatched`。头部浮层传了 `t`，同一个组件一处正常一处坏。现在补上。
- **阶段徽章接 i18n**：`PHASE` 是模块常量、拿不到 `t`，新增 `phaseLabel(t, phase)` 按 `phase.*` 取值，字典缺失时退回内置中文；`PhaseBadge` 接收 `t`，徽章的 title、`inflightHint`、「已按中止暂停」、设置页进度区的四条文案（刷新节奏 / 读取失败 / 空态 / 事件日志）也一并走 `tx()`。
- **删掉死状态 `gate.isRecheck`**：只写不读，不在 `serializeGate`、不参与判定、重载后消失，留着只会让后来者以为它参与状态机（`runReview` 内用的是同名局部变量）。
- **测试补到 8 组**：新增 `extractPaths`（JSON 字符串 / `files` 数组 / 补丁文本 / 内联 JSON / 空值）与 `normalizeFindings` + `countOpen`（严重度过滤、`status` 默认 `open`、`line` 钳制、120 条上限、`fixed` 不计数）。切源码的辅助函数本身也修了两处：正则字面量要按 `/.../flags` 扫描（不能按括号配平，`(?:` 会把它当表达式开头截断），箭头函数的参数表配平后要跳过 `=>`。

### 0.1.13

- **P1：连续失败计数真的会累加了**。`dispatch()` 在调用 `finalizeRound` 之前先执行 `gate.failStreak = 0`，而失败分支里紧接着 `+1` —— 于是「模型持续不吐 JSON」这条最常见的失败路径永远停在 1，`failStreak >= 3` 的自动暂停从来没生效过，每轮空闲都会重烧一次（单轮最长 20 分钟，团队模式 ×3）。现在删掉这行，清零只发生在成功分支。
- **失败原因不再一律甩锅给提示词**：`roundErrorText()` 按 `stopReason` 分支 —— `aborted`「审查员在给出结论前被结束」、`max-tokens`「输出被截断，可调大上限或换更大上下文的模型」、`refusal`「审查员拒绝了本次审查」；只有正常结束却没吐 JSON 时才提示 `{{reportContract}}`。记录里的 `stopReason` 也保留真实值，不再被改写成 `'error'`。团队模式下取第一个非 `completed` 的原因，避免被后一个正常结束的审查员冲掉。
- **复审把上一轮审过的文件一起带上**：`gate.dirty` 只含本次新写的文件，主 agent 只改 A 时 B 会从 `{{files}}` 里消失，B 里的旧问题只能靠旧清单兜底。现在 `isRecheck` 时把 `gate.scope` 并入送审清单（按 `pathKey` 去重后再截断），`reviewedDirty` 仍只算真正脏的那些。
- **`save()` 有返回值了**：「最多复审」输入框的「服务端钳制后回写」之前是死代码（`saved` 永远 `undefined`），现在成功返回 `data`、失败返回 `null`，输入 10 会回显 6。
- **`/state` 载荷瘦身 + 折叠降频**：历史轮次的 `findings` 只投影 `id/severity/status/file/line/title`（`detail`/`suggestion` 各可达 2000 字符，8 轮 × 120 条会让 1.5 秒一次的轮询变成数 MB）；头部入口在浮层关闭时把间隔放宽到 6 秒，展开才 1.5 秒。
- **重载后不再显示点不开的「查看原文」**：`reportChars` 只在内存里真有报告时输出，否则为空数组，`ReportPeek` 自然隐藏。
- **纯函数有了回归测试**：`test/parse.test.mjs`（`node:test`）覆盖 `extractJsonBlock`（内嵌代码围栏 / 裸 JSON / 数组 / 半截对象）、`parseBlockOn`（未设置 / 空串 / 单等级 / 顺序）、`isCodeFile`（代码与文档各 6 例）、`extractPatchPaths`（增删改 + `*** Move to:`）、`roundErrorText`（aborted / max-tokens / refusal / unparsed / unknown）；`package.json` 增加 `check` 与 `test` 脚本。测试按源码文本切片求值，**不 import** `index.js`（它只能在 profile 的解析链里加载）。
- 说明：仓库根目录里那个 `review-gate.journal.jsonl` 是 0.1.10 之前写进插件目录的遗留文件；0.1.10 起流水账与状态统一落在 `%DSH_HOME%`/`%USERPROFILE%\.dsh\review-gate`，看「新版本是否生效」请看宿主日志里的 `Plugin enable … applied` 与那里新出现的 `apply` 行。
- 主要 UI 文案（卡片标题、按钮、浮层）已接 `ctx.locale`；设置页里的长段说明仍是中文。

### 0.1.12

- **修掉「报告明明是好的，却判成 unparsed」**：`extractJsonBlock()` 旧实现取「最后一对 ``` 之间的文本」，而审查报告的 `detail`/`suggestion` 里常内嵌 ```js 片段——那个围栏成了新的「最后一块」起点，切出来是半截 JSON，`JSON.parse` 必失败。现在收集所有候选起点（每个围栏正文起点 + 每个 `{`），**从后往前**逐个括号配平 + 解析 + 形状校验（对象、非数组、含 `findings`/`verdict`），最多试 600 个起点。
- **解析失败时原文落盘**：`<数据目录>/reports/<reviewId>.txt`（每位审查员一段），错误文案直接给出路径，不用再去翻会话日志。
- **超时/中止不再被伪装成「没找到 JSON」**：`results` 取回后先检查 `signal.aborted` 并抛出真实原因。
- **误记到子会话的改动搬回主会话闸门**：`rootSessionOf()` 用宿主的 `subagents.rootOf(agent)` 兜底并回填 `parents`；`onSubagentEnd` 会把错记在子会话上的 `dirty` 搬回根闸门。顺带修掉「主会话 idle 被丢弃」的隐患（只有 `rootId !== sessionId` 才回填）。
- **浮层焦点不再每 1.5 秒被抢回「关闭」**：`onClose` 走 `useRef` + effect 依赖 `[]`。
- 其它：失败连续 3 次后停止自动派遣并在流水账只记一次（`failStreak`）；`hydrate` 拆内外两层 try/catch，`statSync` 的 `ENOTDIR`/`EACCES` 不再让 `apply` 整个失败；闸门淘汰只挑空闸门；`GateCard`/`GateModal`/头部入口的主要文案走 `ctx.locale`（`zh`/`en`），「最多复审」改成受控输入并回显服务端钳制后的值；头部入口拿不到会话 id 时给出提示而不是点了没反应。

### 0.1.11

- **重载时剔除已经不存在的待审文件**：`hydrate()` 逐条 `statSync`，文件不在（换机器、改目录名、临时文件被清理）就不进 `dirty`，并在 `lastError` 与流水账里写明剔除了几个。以前这些幽灵条目会让闸门每轮都派遣一次，审查员每轮都只能报「文件不存在」。
- **数据目录优先用 `DSH_HOME`**：宿主进程里 `DSH_PROFILE_DIR` 不一定注入，改为 `DSH_PROFILE_DIR` → `DSH_HOME/review-gate` → `%USERPROFILE%\.dsh\review-gate` 三级回退，避免同一台机器上出现两份状态。
- 浮层「状态与流水账」里可以直接看到 `state` 文件位置与 mtime 快照数量，排障不用再翻插件目录。

### 0.1.10

- **状态与流水账搬出插件目录**：0.1.8 把 `review-gate.state.json` 写在包目录里，而 `plugin_manager` 装新版本时会**整份替换** `node_modules/dsh-review-gate`——状态文件连同一轮待审清单一起被删掉，等于重载又清零。现在统一放在 `<DSH_PROFILE_DIR>/.dsh-review-gate/`（`journal.jsonl` + `state.json`，`mkdirSync` 递归建目录），退回 `%USERPROFILE%\.dsh\review-gate`，最后才退回插件目录。升级、重启、重装都不再丢待审清单。

### 0.1.9

- **状态里带上「为什么没动」**：`/api/review-gate/state` 的每个闸门新增 `holdUntilManual`（是否被「中止」暂停）、`stateFile`（状态落盘位置）、`scopeStatSize`（有多少送审文件带 mtime 快照），浮层在暂停时显示「已按『中止』暂停：不会自动派遣，点『立即审查』继续」——排障时不用再猜。
- 0.1.8 的状态落盘在这一版继续沿用，重载后直接接管。

### 0.1.8

- **闸门状态落盘，重载不再清零**：`dirty` / `phase` / 轮次 / 上一轮清单以前只存在内存里，装新版本、宿主重启、插件重载之后全丢——表现为「刚改完代码，插件什么都没做」，或者复审中的闸门无提示回到 `idle`。现在状态写进插件目录旁的 `review-gate.state.json`（`writeFileSync` 去抖 400ms，卸载时同步落盘），启动时 `hydrate()` 原样接管；正在跑的那一轮在重载后标成 `failed` 并写 `lastError`「插件重载，上一轮审查被中断；该批改动保留，下次空闲自动重试」，不会让 UI 一直转圈。
- 状态文件只保留每轮摘要（`reports` 不落盘，`reportChars` 记长度），几百字节量级；解析失败或版本不认识就当作没有，不做半信半疑的合并。

### 0.1.7

- **失败的写文件调用不再算改动**：宿主对抛错/被拒的工具同样会走 `tools/post-execute`（"thrown tools still reach this waterfall as errors"）。沙箱拒绝、`apply_patch` 任一 hunk 不匹配整份被拒、`edit` 的 `old_string` 不存在——这三种情况一个字节都没落地，以前却会进 `dirty`，凭空触发审查，`awaiting-fix` 阶段还会连续白烧复审直到 `blocked`。现在监听器先看 `result.isError`，失败只记一行日志（每条工具一次）（P1-1，第 4 轮）。
- **shell 改文件也能进闸门**：`win_bash` / `bash` / `pwsh` 里跑 `sed -i`、`git apply`、`prettier --write`、代码生成器时，参数里没有文件路径，工具事件看不见。现在每轮成功审查后对送审文件做 `mtime`/`size` 快照，`awaiting-fix` 阶段发现「没记录到新写入但磁盘变了」就把这些文件放回待审并继续复审，闸门不会再永久卡在「待修改」（P1-2，第 4 轮）。
- **`todo_write` / `schedule_edit` 不再被当成写文件**：它们命中 `_write$` / `_edit$` 后缀正则，`target:'memory'` 会被当路径（`reviewScope=all` 时最明显）。新增 `NOT_FILE_TOOLS` 显式排除（P2-1）。
- **「立即审查」在派遣预备期不再静默失败**：`runReview` 解析模型 / 等并发空位期间还没登记 `inflight`，此时点击以前返回 `ok` 再被 `dispatch` 静默跳过。现在 `handleRun` 也检查 `pending` 并返回 409，头部浮层把错误显示在顶部（P2-2）。
- **团队模式半份报告不再丢掉已解析的 P0**：`stopReason !== 'completed'` 时若上一轮还没有问题清单，就把这一批已解析的 `findings`/`counts` 收下，UI 与下一轮复审都能看到（P2-3）。
- **「中止」之后不再自动重派**：`handleAbort` 置 `holdUntilManual`，`idle` 分支尊重该标记；只有手动「立即审查」清掉它（P2-4）。
- **`blocked` 与文档对齐**：README / ACCEPTANCE 的阶段集合改为 `{idle, passed, failed}`，`blocked` 分支补一行日志「轮次已用尽，不再自动派遣」（每个闸门只记一次）（P2-5）。
- **浮层可键盘关闭**：`GateModal` 补 `role="dialog"` / `aria-modal` / `aria-label`，打开时聚焦「关闭」按钮，Esc 关闭（P2-6，第 4 轮）。
- **轮询防重叠**：`usePoll` 用 `busy` ref 跳过「上一次还没返回」的 tick，宿主忙时不再堆请求（P2-7）。
- **同一文件的多写法去重**：`dirty` 入集合前统一归一化（`pathKey()`：反斜杠、盘符、`./`、`cwd` 前缀、大小写），绝对路径与相对路径指向同一文件只算一条，不再挤占 40 个文件的提示词配额（P2-8）。

### 0.1.6

- **结论解析不再"回退"**：只认最后一个 ```json 围栏块，且必须含 `findings` / `verdict`、不能是数组。此前最后一个块有尾逗号时，解析器会往前找到复审提示里回显的旧问题数组，把一份 `fail` 报告判成 `passed`（P1-4）。
- **空输出 / 半份报告一律不放行**：审查员没有任何文本、或团队模式里只有部分人给出可解析结论时，判定为 `unparsed`（P1-5）；`textOf()` 也接受字符串形态的 `output`。
- **失败不消耗改动、不推进轮次**：超时、中止、被截断、报告不可解析时，`dirty` 与上一轮 `findings` / `counts` / `round` 全部保留，主 agent 下次空闲自动重试（P1-6）。
- **复审要核对上一轮**：报告里没提到的旧问题不再当作已修，补一条 `status:"unverified"` 计入阻断（P2-11）。
- **派遣去重**：`pending` 同步占位，堵住「检查通过 → 解析模型期间又来一次 idle / 点击」导致的重复派遣（P2-3）。
- **`blocked` 停止自动复审**：轮次用尽后只有手动「立即审查」能再派，改一行就多审一轮的问题消失（P2-4）。
- **`cwd` 真正写入提示词**：从主会话 Agent 上取，行号契约「相对 cwd」才有意义（P2-8）。
- **`blockOn` 可清空**：三个等级全取消后保存为空集合，不再被悄悄改回 `P0,P1`（P2-9）。
- **复审冷却期补发**：冷却期内的 idle 登记一次性定时器补发，主 agent 刚改完就空闲也能立刻复审（P2-10）。
- **状态轮询瘦身**：`/api/review-gate/state` 不再携带报告全文（最坏每次约 3MB），改为 `reportChars`；需要原文时按需 `GET /api/review-gate/report?id=<reviewId>`（P2-12）。
- 超过 40 个文件时只把前 40 个标成已审，其余留到下一轮并记日志（P2-6）；`write` 的正文不再当补丁扫描，避免幽灵路径（P2-7）；派遣异常时不再清空上一轮问题清单（P2-5）。
- 探针补 8 条回归断言（`_probe/scope-check.test.js`），`stripBom` 的 UTF-16 分支改为按字节判断（P2-13 / P2-14）。

### 0.1.5

- **新增设置项 `reviewScope`（默认 `code`）**：只审代码时，写 README / Word / 表格 / 图片不再惊动审查员；代码白名单覆盖前端、后端、系统、脚本、配置等近乎所有语言与扩展名（`CODE_EXTENSIONS` / `CODE_BARE_NAMES` / `isCodeFile()`，判定只看文件名）。改成 `all` 就回到「本轮写过什么都审」。
- 设置页「触发条件」卡片增加 **审查范围** 下拉；跳过非代码文件时日志留痕，避免"为什么这次没审"的疑问。
- 修复 `apply_patch` 的写入不被识别：补丁参数是整段文本（`*** Update File: …`），没有 `file_path` 字段，此前这类改动完全进不了闸门。
- 仓库新增 `market-index.json`（DSH 插件市场标准来源清单），README 补「设置 → 插件市场 → 添加标准来源」的完整安装步骤；删除本机路径相关的安装说明。

### 0.1.4

- **触发条件与"谁写的代码"解耦**：去掉「只有子 agent 写入才开闸」的隐含前提。现在判定只有两条——① 主 agent 这一轮结束（根会话转 `idle`）；② 本轮有未审改动。主 agent 亲手写的代码同样在交付前被审。新增设置项 `triggerScope`（`any` 默认 / `subagent` 旧行为），`fromSubagent` 降级为日志字段。
- 设置页新增「触发条件」卡片；`INSTALL.md`、`docs/ACCEPTANCE.md`、`README.md` 同步改写触发说明。
- 实测（主 agent 亲手写、未派任何子 agent）：`idle fromSubagent:false dirty:1` → 派遣第 1 轮 `P0=1 P1=2 P2=3`；修完 → 第 2 轮 `passed P0=0 P1=0 P2=4`。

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

### 端到端实测（desktop profile，2026-12-14）

1. 派子 agent 写 `_probe/gate-demo/parse-verify.js`（39 行，4 处植入缺陷）→ 本轮结束自动派遣（`ollama/glm-5.4 · high（自动：跟随本会话模型）`）。
2. 第 1 轮：`04:45:05 第 1 轮完成：awaiting-fix（P0=2 P1=2 P2=2）`；报告命中的正是植入的 SQL 拼接、`eval`、`attachDb` 未导出、密钥明文落盘、`loadJson` 任意路径、无测试。
3. 按清单修完（含新增 7 个 `node:test` 用例，7/7 通过）→ 本轮结束自动复审。
4. 第 2 轮：`04:53:05 第 2 轮完成：passed（P0=0 P1=0 P2=1）`，旧 6 条全部 `status:"fixed"` 并附核对依据，仅剩 1 条 P2（测试里 `try/finally` 的位置）。

第二轮回归（0.1.4，主 agent 自己写 `_probe/gate-demo/main-written.js`，未派子 agent）：`05:16:28 idle fromSubagent:false dirty:1` → `第 1 轮派遣` → `05:17:46 awaiting-fix（P0=1 P1=2 P2=3）` → 手工修完并补 7 个用例 → `05:19:54 主 agent 已修改，开始复审` → `05:22:08 passed（P0=0 P1=0 P2=4）`，5 条旧问题逐条给出 `fixed` 与核对依据。

流水账在 `review-gate.journal.jsonl`（安装后位于 profile 的 `node_modules/dsh-review-gate/` 下），同一批记录也能在 `GET /api/review-gate/state` 里看到。
