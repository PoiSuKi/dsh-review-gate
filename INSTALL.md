# 安装教程 · dsh-review-gate 0.1.46（在另一台 DSH 上部署）

本文只讲"怎么在另一台机器上装好并验证"。设计、消息格式、验收对照见 `README.md`、`docs/MESSAGE-FORMAT.md`、`docs/ACCEPTANCE.md`。

---

## 0. 前提检查

| 项 | 要求 | 怎么确认 |
| --- | --- | --- |
| DSH 版本 | `engines.dsh >= 0.1.0`（本机在 **0.3.0-rc.1** 上实测通过） | 设置 → 关于 / `dsh --version` |
| profile | 有一个可用 profile（插件装在 profile 里，不是装到系统） | 存在 `…/.dsh/profiles/<名字>/package.json` |
| 模型 | 至少一个能用的供应商 + 模型（审查要用它另派 agent） | 设置 → 模型 里能选到、能对话 |
| 子 agent provider | 需要 `spawn`（`@deepseek-ai/dsh-subagent-spawn-in-process`）在 profile 里 | 默认 profile 自带；`subagents`/`tool-subagent` 能用即可 |

profile 路径（下文用 `<PROFILE>` 代指）：

- Windows：`C:\Users\<你>\.dsh\profiles\desktop`
- macOS / Linux：`~/.dsh/profiles/desktop`

---

## 1. 拿到安装包

`dsh-review-gate-0.1.46.zip` 里有：

```
dsh-review-gate-0.1.46.tgz     ← 真正的安装包（npm pack 产物，含 lib/ 分层模块与 test/ 下的六个测试文件）
README.md                     ← 功能、设计、设置项、触发条件、更新日志、验收对照
INSTALL.md                    ← 本文
LICENSE                       ← MIT
market-index.json             ← DSH 插件市场来源清单
docs/ACCEPTANCE.md
docs/MESSAGE-FORMAT.md
```

把 zip 拷到目标机器上解压即可，路径里有空格也没问题（安装时把路径用引号包住）。

---

## 2. 方式 A（推荐）：用宿主内置插件管理器安装

DSH 自带 `plugin_manager`（GUI「插件」页用的是同一条通道），它会同时做三件事：解包到 `<PROFILE>\node_modules\`、写 `<PROFILE>\package.json` 的 `dependencies`、把包名追加进 `dsh.profile.bundles`。

**A-1 在 DSH 会话里让 agent 执行一条工具调用：**

```
plugin_manager install_bundle  target="D:\plugins\dsh-review-gate-0.1.46.tgz"
```

把 target 换成你解压后的实际路径（macOS/Linux 用 `/Users/you/plugins/...`）。

**A-2 期望返回：**

```json
{"stage":"enable","enabled":true,"changed":true,"application":"applied",
 "bundle":"dsh-review-gate","version":"0.1.46","warnings":[]}
```

`application: "applied"` 表示**不需要重启**，热生效。

> pnpm 日志里如果出现 `node_modules/cpu-features install: Error: Unable to detect compiler type`，那是别的插件的可选原生依赖在编译，与本次安装无关，可以直接忽略（安装结果里 `packageResult.exitCode` 仍是 0）。

**A-3 刷新浏览器页面**（F5），然后在设置侧栏找到「交付前审查」。

**A-4 如果你更想点界面：** GUI → 插件（Plugins）→ 安装/从文件安装 → 选 `dsh-review-gate-0.1.46.tgz`。不同版本这页的文案略有差别，效果与 A-1 等价。

---

## 3. 方式 B：手工部署（没有插件管理器 / 想完全离线）

1. 解压 `dsh-review-gate-0.1.46.tgz`（就是个 tar.gz），把里面的 `package/` 目录整份拷成：

   ```
   <PROFILE>\node_modules\dsh-review-gate\
   ├── package.json
   ├── cordis.patch.yml
   ├── index.js
   ├── client.js
   ├── prompt-default.mjs
   └── icon.svg
   ```

   Windows 上 `tar -xzf dsh-review-gate-0.1.46.tgz`（Win10+ 自带 tar），或 7-Zip 解两遍。

2. 编辑 `<PROFILE>\package.json`，加两处：

   ```jsonc
   {
     "dependencies": {
       "dsh-review-gate": "file:D:/plugins/dsh-review-gate-0.1.46.tgz"   // 或 "link:D:/.../dsh-review-gate"
     },
     "dsh": {
       "profile": {
         "bundles": [
           /* …原有条目… */
           "dsh-review-gate"        // ← 追加在最后
         ]
       }
     }
   }
   ```

3. **完全退出 DSH 再启动**（这步不能省：bundle 列表在启动时读取）。

4. 校验加载：

   - 日志 `…/.dsh/logs/desktop-next.log` 里出现 `Plugin enable dsh-review-gate: applied`，且随后的 `plugins.summary` 里 `"failed":0`；
   - 插件目录下出现 `review-gate.journal.jsonl`，第一行是
     `{"kind":"apply","ns":"dsh-review-gate","enabled":true, …}`
     —— 这一行是"Host 半边真的跑起来了"的硬证据。

---

## 4. 首次启用（约 1 分钟）

1. 设置 → 侧栏 **「交付前审查」**；
2. **审查模型**：选供应商 → 选模型 → 选推理等级（推理等级选项随模型变化，留空就是模型默认）。三个都可以留空，留空时插件自动取模型目录里第一个；
3. **智能体团队协作**（默认关）：打开后每轮并行派 3 名审查员（逻辑/功能/BUG、安全/性能、UI/可维护性），插件合并去重；
4. **提示词**：已经预填好了（7 个审查维度 + P0/P1/P2 分级标准 + 末尾 `json` 输出契约），不改就能用；要改就编辑后点「保存提示词」，改坏了点「恢复默认并保存」；
5. **闸门规则**：阻断等级默认 `P0,P1`；最多复审默认 3 轮；
6. 回到会话：`对话 / 轨迹 / 上下文` 这一行的右侧会出现 **「审查」胶囊**。

---

## 5. 冒烟验证（3 分钟，确认整条链路通）

1. 在会话里让主 agent 派一个子 agent 写文件，比如："派个子 agent 在 `./tmp/smoke.js` 里写一个故意有 bug 的函数（比如用 `eval` 解析外部输入）"；
2. 子 agent 写完 → 主 agent 这一轮结束 → 看会话头部：胶囊从「审查 待命」变成「**审查…**」；
3. 1–3 分钟后，审查员的报告会**作为消息回到当前会话**（结论 + P0/P1/P2 分节 + 末尾 `json` 块）；
4. 主 agent 按清单改完 → 这一轮结束 → 插件自动**复审**（胶囊再次变「审查…」，报告里能看到 `fixed / open / unverified` 的逐条核对）；
5. 设置页底部「审查进度」区随时能看到：阶段徽标、第几轮、P0/P1/P2 计数、审查范围、逐条问题与建议、历史轮次、插件事件日志。

如果第 2 步没反应，先看 `<插件目录>\review-gate.journal.jsonl`：应该有 `{"kind":"idle","fromSubagent":true,…}` 一行。

---

## 6. 触发规则（避免"以为坏了"）

- **触发看两条，不看谁写的**：① 主 agent 这一轮结束；② 本轮有还没审过的改动。主 agent 亲手写、派子 agent 写，都会在交付前被审。想退回旧行为（只审子 agent 写的），把设置项 `triggerScope` 改成 `subagent`。
- 派遣发生在**主 agent 这一轮结束时**（`agent/status: idle`），不会审到半成品。
- 复审只在「确实有新写入」且距上轮 >15 秒时发生；没改就重审会得到一模一样的报告，所以跳过。
- 手动入口：设置页 / 头部浮层的「立即审查」（不等一轮结束）、「重开闸门（清空历史问题）」、「中止」。

---

## 7. 卸载与回滚

```powershell
# 停用但保留安装
plugin_manager set_plugin target="dsh-review-gate" enabled=false
# 彻底移除（会同时清掉 profile 依赖与 bundles 条目）
plugin_manager remove_bundle target="dsh-review-gate"
```

手工装的：从 `<PROFILE>\package.json` 删掉 `dependencies` 里的 `dsh-review-gate` 和 `dsh.profile.bundles` 里的条目，删掉 `<PROFILE>\node_modules\dsh-review-gate`，重启。

---

## 8. 故障排查

| 现象 | 原因 / 处理 |
| --- | --- |
| 设置侧栏没有「交付前审查」，头部也没有胶囊 | client 半边没加载。刷新页面；确认日志里没有 `dsh-review-gate` 的报错；确认 `package.json` 里 `dsh.client.inject` 的两个包（`@deepseek-ai/dsh-client-ui-conversation`、`@deepseek-ai/dsh-client-locale`）在你这个版本里存在 |
| 设置页能开但保存失败，提示"请重启 Harness 后重试" | 报错原文是 `No configurable plugin entry`：插件行是刚加进程的，设置服务还没为它建可写配置 → 完全退出重启一次即可 |
| 保存失败提示"插件配置没有声明可写字段" | 装的是旧版/改坏的包（`Config` 字段必须带 `.volatile()`）→ 重装 0.1.23 |
| 一轮结束但没触发审查 | 看 `review-gate.journal.jsonl`：没有 `idle` 行 = 事件没进来；`enabled:false` = 总开关关了；`dirty:0` = 本轮没有写文件；`triggerScope:"subagent"` 且 `fromSubagent:false` = 这批改动是主 agent 自己写的，当前设置下不自动开闸（手动「立即审查」可强制） |
| 审查失败，浮层里 `lastError` 写着"没有可用的审查模型" | 设置 →「交付前审查」里没选模型，且模型目录为空 → 先配一个可用供应商 |
| `lastError` 写着"宿主并发已满（不抢占其他 agent 的资源）" | 插件始终给主 agent 留一个并发空位；等主 agent 空下来，或减少同时跑的 agent |
| 浏览器直接访问 `/api/review-gate/state` 得到 `unauthorized` | 正常：这些路由走会话令牌鉴权。排障看 journal 文件，不依赖浏览器 |
| 想确认插件有没有"抢"别的审查 | 插件从不 `interrupt`、不改别人的模型、不写别人的会话；派遣前用 `capacityOf` 留一个空位；自己的审查员 id 登记在 `reviewerIds` 里，三个事件入口都过滤，不会自激 |

---

## 9. 包内容与兼容性

- 安装包内容：`package.json`、`cordis.patch.yml`、`index.js`（组合根）、`lib/`（`config.js`、`engine.js`、`routes.js`、`domain/` 6 个纯函数模块、`infra/` 3 个适配模块）、`client.js`（Browser）、`prompt-default.mjs`（默认提示词）、`icon.svg`、`README.md`、`INSTALL.md`、`LICENSE`、`market-index.json`、`docs/ACCEPTANCE.md`、`docs/MESSAGE-FORMAT.md`、`test/`（6 个测试文件）。
- 外部依赖：仅 `@deepseek-ai/schemastery`（由宿主 profile 提供，不需要单独装）。
- 用到的宿主能力：`subagents.startActivation / capacityOf`、`llm.listProviders / listModels / resolveModelInfo`、`settings.update`、`connection.fetch.register`、事件 `tools/result`、`subagent/start`、`subagent/end`、`agent/status`；客户端 `slots.inject('settings.section')`、`slots.inject('conversation.session.header.utilities')`、`locale.register`。
- 与参考插件 `dsh-prompt-rewriter` 用的是同一套设置读写姿势（`Config` + `.volatile()` + `settings.update(短 ns, patch)`），不另造配置机制。
