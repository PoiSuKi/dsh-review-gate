# 回传消息与 JSON 契约

## 1. 主 agent 收到的消息

审查员（`provider: 'spawn'` 的独立会话）的最终回复，经 `startActivation({ delivery: 'parent' })` 原样投递给发起会话的主 agent。它在主 agent 看来与"自己派的子 agent 交回结果"同一种消息，因此可以直接据此修改，不需要额外工具调用。

```
## 结论：fail · P0 1 / P1 2 / P2 3 （第 1 轮，模型 deepseek/deepseek-chat）
最该先修：P0-1 user-store.js:27 eval 解析外部输入

### P0
- **P0-1** `user-store.js:27` — 用 eval 解析外部输入
  现象：`buildFilter()` 把 `process.env.USER_QUERY` 拼进 `eval`，任何能设置环境变量的进程即可执行任意代码。
  建议：改成键值对白名单解析（`field=value`，字段名走 Map 校验），删除 eval。

### P1
- **P1-2** `user-store.js:41` — `loadAll()` 漏 await
  现象：`db.query()` 返回 Promise，`return rows` 直接把它交出去；`listNames()` 里 `x1.map` 抛 `TypeError`。
  建议：`const rows = await db.query(...)`；`getByName()` 同理。
- **P1-3** `user-store.js:58` — SQL 字符串拼接
  现象：`"… name = '" + name + "'"` 直接进 SQL。
  建议：改成参数化查询。

### P2
- **P2-4** `user-store.js:12` — 全局 Map 无上限
- **P2-5** `user-store.js:70` — `catch { return [] }` 吞异常，掩盖 P1-2
- **P2-6** `user-store.js:9` — 注释与实现不符（声称已 trim / 声称保证命中率）

```json
{"reviewId":"rg-1-a3f9k","round":1,"verdict":"fail",
 "counts":{"P0":1,"P1":2,"P2":3},
 "findings":[
  {"id":"P0-1","severity":"P0","file":"user-store.js","line":27,"title":"用 eval 解析外部输入","detail":"…","suggestion":"…","status":"open"},
  {"id":"P1-2","severity":"P1","file":"user-store.js","line":41,"title":"loadAll 漏 await","detail":"…","suggestion":"…","status":"open"}
 ]}
```
```

规则（写进 `REPORT_CONTRACT`，用户改提示词时要保留等价物）：

- `verdict` 只能是 `"pass"`（无 P0/P1）或 `"fail"`；
- `counts` 由插件按 `status` 重算，模型自报的数字只作为显示参考；
- `line` 是整数，定位不到写 `0`；`file` 相对 `cwd`；
- 复审轮每条带 `"previous": "<上一轮 id>"`；
- json 块必须是**最后一段**（插件从后往前找第一个能解析的块）。

## 2. 插件 → 审查员的派遣参数

```jsonc
{
  "provider": "spawn",                       // 独立上下文（inheritsParentContext=false）
  "label": "独立代码审查 · 第 1 轮",
  "prompt": [{ "type": "text", "text": "<模板渲染结果>" }],
  "parent": "<主会话 Agent>",
  "cwd": "<主会话工作目录>",
  "agentOptions": { "provider": "deepseek", "model": "deepseek-chat", "reasoningEffort": "high" },
  "signal": "<AbortSignal：20 分钟超时 / 手动中止>",
  "delivery": "parent"
}
```

## 3. 状态接口

`GET /api/review-gate/state?sessionId=<id>`

```jsonc
{
  "ok": true, "serverTime": 1765000000000, "ns": "dsh-review-gate",
  "prefs": { "enabled": true, "team": false, "provider": "", "model": "", "reasoningEffort": "",
             "blockOn": ["P0","P1"], "maxRounds": 3, "autoRecheck": true, "promptChars": 1604 },
  "inflight": [],
  "session": { "sessionId": "…", "rootSessionId": "…", "enabled": false },
  "log": [ { "at": 1765000000000, "text": "子 agent 写入 1 个文件" } ],
  "gates": [{
    "rootSessionId": "…", "phase": "awaiting-fix", "round": 1, "maxRounds": 3,
    "sessionEnabled": false,
    "blockOn": ["P0","P1"], "counts": { "P0": 1, "P1": 2, "P2": 3 },
    "dirtyFiles": ["_probe/review-smoke/user-store.js"],
    "scope": ["user-store.js", "README.txt"],
    "model": { "provider": "deepseek", "model": "deepseek-chat", "reasoningEffort": "high", "auto": true },
    "lastError": null, "lastReviewAt": 1765000000000, "updatedAt": 1765000000000,
    "inflight": false,
    "findings": [ { "id": "P0-1", "severity": "P0", "status": "open", "file": "user-store.js", "line": 27,
                    "title": "…", "detail": "…", "suggestion": "…" } ],
    "records": [ { "id": "rg-1-a3f9k", "round": 1, "at": 1765000000000, "team": false,
                   "phase": "done", "files": ["user-store.js"], "counts": {"P0":1,"P1":2,"P2":3},
                   "verdict": "fail", "stopReason": "completed", "durationMs": 41234,
                   "findings": [], "reportChars": [4123] } ]

> 报告全文不在 `state` 里，需要时用 `GET /api/review-gate/report?id=<reviewId>&sessionId=<id>` 单独取；设置页与头部浮层的「历史轮次」里每条带「查看原文」按钮，点开才请求。
  }]
}
```

阶段：`idle` → `reviewing` → `awaiting-fix` →（复审）→ `passed` / `blocked` / `failed`。

操作接口：

- `POST /api/review-gate/run` `{ sessionId, reset?: boolean }` → 立即派遣（`inflight` 时 409；该会话未开启「本会话开启审查」时也返回 409）
- `POST /api/review-gate/abort` `{ sessionId }` → 中止在跑的审查
- `POST /api/review-gate/session` `{ sessionId, enabled }` → 打开/关闭「本会话开启审查」（per-session，默认关闭，落盘到 `state.json` 的 `sessions` 数组）
- `GET /api/review-gate/settings` / `POST` `{ patch }` → 读写设置（与设置页同一份）
- `GET /api/review-gate/catalog` → `llm.listProviders` + `listModels` 的目录
- `GET /api/review-gate/efforts?provider=&model=` → 该模型的推理等级
- `GET /api/review-gate/report?id=<reviewId>&sessionId=<id>` → 该轮报告全文

> `state` 里每条 record 只带 `reportChars`（报告长度），不返回全文：设置页与头部入口合计每 1.5–2 秒轮询一次，把几十份两万字报告塞进每次响应会白烧带宽。要看原文用上面的 `report` 路由。

## 4. 结论解析与放行的硬规则

1. 只认报告**最后一个** ```` ```json ```` 块；它必须是对象、必须含 `findings` 或 `verdict`，数组不算结论。
2. 最后一个块解析失败 → 走正文兜底（括号配平找裸 JSON）；再失败即 `unparsed`，整轮记 `failed`，**绝不放行**。
3. 审查员没有任何文本 → `unparsed`（"没有输出"不是"没有问题"）。
4. 团队协作（×3）时要求**每一份**报告都可解析，只有部分成功即 `unparsed`。
5. 复审轮：上一轮 `status !== "fixed"` 且本轮报告未提及的条目，补记为 `status: "unverified"` 并计入阻断。
