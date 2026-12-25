/**
 * 引擎层 · 编排：一轮审查从触发（tools/result / agent/status）到派遣、收尾、复审的全部流程，
 * 以及插件运行期的可变状态（gates、会话开关、inflight …）。
 *
 * 依赖方向：engine → config / infra / domain。domain 是纯函数，infra 是宿主与磁盘的唯一出入口；
 * 入口（index.js）只负责组合与注册，路由（lib/routes.js）只负责把 handler 挂到宿主 HTTP 通道上。
 *
 * 路径判定（absOf）只用字符串规则，不直接 import Node 内建模块 —— 引擎层的依赖边界由 test/layers.test.mjs 守住。
 */

import {
	UNVERIFIED_PREFIX,
	clampInt,
	normalizeFindings,
	countOpen,
	keepOnHydrate,
	mergeVerdict,
	fileKey,
	pathKey,
	carriedFindings,
	roundErrorText,
	slimFinding,
	emptyCounts,
	mergeTeamFindings,
} from './domain/findings.js';
import { textOf, extractJsonBlock } from './domain/report.js';
import { isWriteTool, classifyAbort, isCodeFile, PATCH_TEXT_KEYS, extractPaths, readToolExecution } from './domain/tools.js';
import { TEAM_FOCUS, renderPrompt } from './domain/prompt.js';
import { planRound, previousFindingsFor, phaseAfterRound, hasOpenFindings, pickStaleGate } from './domain/cycle.js';
import {
	DEFAULTS,
	parseBlockOn,
	readPrefs,
	parseTriggerScope,
	parseReviewScope,
	settingsNamespace,
	describeSettingsFailure,
} from './config.js';
import {
	DATA_DIR,
	STATE_FILE,
	saveReport,
	journal,
	statFile,
	readStateText,
	writeStateText,
	readReportFile,
} from './infra/storage.js';
import { resolveAgent } from './infra/host.js';
import { createModelRouter } from './infra/model-router.js';

/** 独立上下文审查 agent 的 provider id（宿主 `dsh-subagent-spawn-in-process`）。 */
const SPAWN_PROVIDER = 'spawn';

/** 每轮最多带进提示词的文件数，防止提示词爆炸。 */
const MAX_PROMPT_FILES = 40;

/** 单轮审查超时。 */
const REVIEW_TIMEOUT_MS = 20 * 60 * 1000;

/** 容量不足时的退避。 */
const CAPACITY_WAIT_MS = 2500;
const CAPACITY_MAX_WAIT_MS = 90 * 1000;

/** 两轮之间最小间隔：主 agent 改完后可能连续触发多次 idle。 */
const RECHECK_COOLDOWN_MS = 15 * 1000;

/** 一次工具调用之后多久内发生的 mtime 变化算作「这次调用改的」。 */
const LANDED_WINDOW_MS = 2 * 60 * 1000;

/** 目录/状态保留上限（内存）。 */
const MAX_GATES = 40;
const MAX_RECORDS_PER_GATE = 8;
const MAX_LOG = 60;

/** 状态里的时间戳字段统一毫秒。 */
const now = () => Date.now();

/**
 * 闸门引擎：所有可变状态都在这个闭包里，随插件卸载一起消失。
 */
export function createEngine(ctx) {
	const gates = new Map();
	const parents = new Map();
	const reviewerIds = new Set();
	// 收尾之后审查员仍可能再发一次 `agent/status: idle`（宿主的顺序不保证）。
	// `finally` 里立刻从 reviewerIds 删掉的话，这一次空闲走到 onAgentStatus 就会
	// `gateOf(id)` 新建一个空闸门并写进状态文件，攒到 40 个才被淘汰。
	// 所以收尾时只把 id 挪进这个有上限的 FIFO，真正删除放在 onSubagentEnd。
	const recentReviewerIds = [];
	const rememberReviewer = (childId) => {
		const id = String(childId);
		const at = recentReviewerIds.indexOf(id);
		if (at >= 0) recentReviewerIds.splice(at, 1);
		recentReviewerIds.push(id);
		while (recentReviewerIds.length > 64) recentReviewerIds.shift();
	};
	const inflight = new Map();
	/**
	 * 卸载保护（第 1 轮 P1-2）：`dispose()` 之后旧引擎不能再派审查员，
	 * 也不能再写状态文件 / 流水账（新引擎可能已经接管并写入了更新的快照）。
	 */
	let disposed = false;
	/** 预备期「关闭 → 立刻重新开启」时登记补发：旧 dispatch 收尾后按最新会话状态重试。 */
	const retryAfterPending = new Set();
	// 每个会话的「本会话开启审查」开关：只有 id 在表里才算开启（缺省 = 关闭）。
	// 单独放在闸门外：闸门会因 MAX_GATES 被淘汰，而用户对某个会话的开关意图不该跟着丢。
	const sessionReview = new Map();
	// 根会话当前是否在跑：用来避免「用户打开开关时恰好有一轮正在生成」时抢先派审查。
	const runningSessions = new Set();
	const log = [];
	/** 每个工具名只提示一次「写文件但抠不到路径」，避免刷屏。 */
	const warnedTools = new Set();

	const service = (key) => {
		try {
			return ctx.get(key);
		} catch {
			return undefined;
		}
	};

	const pushLog = (text) => {
		if (disposed) return;
		log.push({ at: now(), text });
		if (log.length > MAX_LOG) log.shift();
		journal('log', { text });
	};

	const rootOf = (sessionId) => {
		let cursor = sessionId;
		for (let i = 0; i < 32 && parents.has(cursor); i += 1) cursor = parents.get(cursor);
		return cursor;
	};

	/**
	 * 取根会话 id。`parents` 只在内存里，插件重载（装版本 / HMR / 宿主重启）后正在跑的子 agent
	 * 会失去父级 —— 它随后的写入会被记到以**子会话 id** 为键的闸门上，主会话空闲时看到
	 * `dirty.size === 0`，这批改动静默漏审。这里用宿主 `subagents.rootOf(agent)` 兜底并回填。
	 */
	const rootSessionOf = (sessionId) => {
		if (!sessionId) return sessionId;
		if (parents.has(sessionId)) return rootOf(sessionId);
		const subagents = service('subagents');
		if (subagents?.rootOf) {
			const agent = resolveAgent(service('agents'), sessionId);
			if (agent) {
				try {
					const rootId = String(subagents.rootOf(agent)?.id ?? '');
					// 根 agent 的 rootOf 是它自己：绝不能写 parents.set(id, id)，
					// 否则 onAgentStatus 的 `parents.has(id)` 会把主会话的空闲全部丢掉。
					if (rootId && rootId !== sessionId) parents.set(sessionId, rootId);
				} catch {
					// 宿主拒绝（会话已销毁）时保持原行为。
				}
			}
		}
		return rootOf(sessionId);
	};

	const gateOf = (rootSessionId) => {
		let gate = gates.get(rootSessionId);
		if (!gate) {
			gate = {
				rootSessionId,
				phase: 'idle',
				round: 0,
				cwd: undefined,
				dirty: new Set(),
				// 同一文件的绝对/相对/带盘符写法只算一条：键由 pathKey() 归一化后得到。
				dirtyIndex: new Map(),
				// 写入代次：每次写入都推进（即使文件已经在待审集合里），用于判断
				// 「审查员送审的是哪一版」，见 addDirty / finalizeRound。
				writeSeq: 0,
				dirtyGen: new Map(),
				dirtyAt: 0,
				fromSubagent: false,
				scope: [],
				// 上一轮送审文件的 mtime/size 快照：shell（sed -i / git apply / 代码生成器）
				// 改文件时工具参数里没有路径，只能靠磁盘状态发现「主 agent 确实改了」。
				scopeStat: new Map(),
				// 用户点了「中止」后不再自动重派，直到手动「立即审查」。
				holdUntilManual: false,
				blockedNotified: false,
				// 新周期已开始但首轮尚未成功收尾（第 5 轮 P1-1）。
				cycleResetPending: false,
				// 连续失败轮次：模型持续不吐 JSON / 持续超时时不能无限重烧，>=3 就停手等人工。
				failStreak: 0,
				findings: [],
				counts: emptyCounts(),
				blockOn: ['P0', 'P1'],
				model: undefined,
				records: [],
				lastReviewAt: 0,
				lastError: undefined,
				createdAt: now(),
				updatedAt: now(),
			};
			gates.set(rootSessionId, gate);
			if (gates.size > MAX_GATES) {
				// 只淘汰空闸门：待审改动、上一轮问题、正在跑的轮次、用户按下的「中止」
				// 都是不能丢的状态，宁可临时超过上限。
				// `pending`（预备期：解析模型 / 等并发位）也要算进来：那一刻 inflight 还没写入，
				// 淘汰掉闸门会让正在跑的这一轮把结果写进一个已经不在表里的对象，findings 全丢。
				const victim = [...gates.values()]
					.filter((item) => item.rootSessionId !== rootSessionId && item.dirty.size === 0 && item.findings.length === 0 && !inflight.has(item.rootSessionId) && !pending.has(item.rootSessionId) && !item.holdUntilManual)
					.sort((a, b) => a.updatedAt - b.updatedAt)[0];
				if (victim) gates.delete(victim.rootSessionId);
				else {
					// 一轮审查之后 findings 会永久保留（只有手动重开才会清），于是每个被审过
					// 的会话都占一个闸门、永远淘汰不掉，`MAX_GATES` 实际失效；`persistNow`
					// 每次全量序列化这些闸门，`state.json` 会涨到 MB 级（第 24 轮 P2-16）。
					// 第二梯队：腾掉「最久没动、没在跑、没有待审改动、且任何等级都没有 open 问题」的闸门。
					// 放行但仍有 open P2 的闸门不能删（同一周期复审的上下文会跟着丢，第 1 轮 P2-2），
					// 判据收在 lib/domain/cycle.js 的 pickStaleGate()，有单测覆盖。
					const stale = pickStaleGate([...gates.values()], rootSessionId, (id) => inflight.has(id) || pending.has(id));
					if (stale) gates.delete(stale.rootSessionId);
				}
			}
		}
		gate.updatedAt = now();
		return gate;
	};

	const touch = (gate) => {
		if (disposed) return;
		gate.updatedAt = now();
		persist();
	};

	// ------------------------------------------------------------------ 记录写入

	/**
	 * 文件的「比较键」：同一份文件可能以 `D:\a\b.js`、`a/b.js`、`./a/b.js`、
	 * `\\?\D:\a\b.js` 等多种写法出现（apply_patch 用相对路径，子 agent 常写绝对路径），
	 * 不去重就会在提示词里重复列出同一文件、占满 MAX_PROMPT_FILES 配额。
	 */
	// 归一化只有一份实现（lib/domain/findings.js 的 fileKey / pathKey），复审核对与待审去重共用，避免两处规则漂移。

	/** 把文件加进待审集合；返回是否是新增（用于计数）。 */
	const addDirty = (gate, file) => {
		const display = String(file ?? '').trim().replaceAll('\\', '/');
		if (display.length === 0) return false;
		const key = pathKey(gate, display);
		if (!gate.dirtyIndex) gate.dirtyIndex = new Map();
		if (!gate.dirtyGen) gate.dirtyGen = new Map();
		// 写入代次：每次写入都推进（即使文件已经在待审集合里）。审查期间对同一文件的
		// 再次改写不会新增 dirty 条目，只能靠代次区分「送审的是哪一版」——否则收尾时
		// 按文件名无条件 dropDirty，第二次改动会被静默吞掉（第 3 轮 P1-1）。
		gate.writeSeq = (gate.writeSeq ?? 0) + 1;
		gate.dirtyGen.set(key, gate.writeSeq);
		const known = gate.dirtyIndex.get(key);
		if (known !== undefined) {
			// 同一文件的另一种写法：保留先来的那条，避免计数与提示词重复。
			return false;
		}
		gate.dirtyIndex.set(key, display);
		gate.dirty.add(display);
		return true;
	};

	const dropDirty = (gate, file) => {
		gate.dirty.delete(file);
		if (gate.dirtyIndex) gate.dirtyIndex.delete(pathKey(gate, file));
		if (gate.dirtyGen) gate.dirtyGen.delete(pathKey(gate, file));
	};

	const absOf = (gate, file) => {
		const value = String(file ?? '').replaceAll('\\', '/');
		if (value.startsWith('/') || /^[A-Za-z]:\//u.test(value)) return value;
		const base = String(gate?.cwd ?? '').replaceAll('\\', '/').replace(/\/+$/u, '');
		return base ? `${base}/${value}` : value;
	};

	const statOf = (gate, file) => {
		try {
			const info = statFile(absOf(gate, file));
			if (!info) return undefined;
			return { at: info.mtimeMs, size: info.size };
		} catch {
			return undefined;
		}
	};

	const snapshotScope = (gate, files) => {
		const stat = new Map();
		for (const file of files ?? []) {
			const info = statOf(gate, file);
			if (info) stat.set(file, info);
		}
		gate.scopeStat = stat;
	};

	/**
	 * 找出「上一轮送审之后被写过」的文件。
	 * 主要覆盖 shell 类工具（`sed -i`、`git apply`、`prettier --write`、代码生成器）：
	 * 它们的参数里没有文件路径，工具事件看不见，只能靠 mtime/size 变化补上。
	 */
	const changedSinceScope = (gate) => {
		if (!gate.scopeStat || gate.scopeStat.size === 0) return [];
		const changed = [];
		for (const [file, before] of gate.scopeStat) {
			const after = statOf(gate, file);
			if (!after) continue;
			if (!before || after.at !== before.at || after.size !== before.size) changed.push(file);
		}
		return changed;
	};

	// ------------------------------------------------------------------ 状态落盘

	let persistTimer;
	/** 第一次被 touch 的时间点：去抖最长拖 5 秒，避免持续写入时永远不落盘。 */
	let persistDeadline;

	const serializeGate = (gate) => ({
		rootSessionId: gate.rootSessionId,
		phase: gate.phase,
		round: gate.round,
		// 尝试过的轮次（失败也算）：前端拿它显示「第 N 轮」，只看 round 的话
		// 一轮都没成时永远显示「第 0 轮」。
		attemptedRound: gate.attemptedRound ?? 0,
		cwd: gate.cwd,
		dirty: [...gate.dirty],
		dirtyAt: gate.dirtyAt,
		fromSubagent: gate.fromSubagent,
		scope: gate.scope,
		scopeStat: [...(gate.scopeStat ?? new Map())],
		failStreak: gate.failStreak ?? 0,
		findings: (gate.findings ?? []).map(slimFinding),
		counts: gate.counts,
		blockOn: gate.blockOn,
		maxRounds: gate.maxRounds,
		model: gate.model,
		lastReviewAt: gate.lastReviewAt,
		lastError: gate.lastError,
		blockedNotified: gate.blockedNotified,
		holdUntilManual: gate.holdUntilManual,
		// 半份报告留下的「这批 findings 主 agent 还没改」标记必须一起落盘：
		// 重载后丢了它，下一轮会重新判成复审，把还没修的问题当成改过的。
		partial: gate.partial === true,
		// 新周期首轮失败后重试仍算首轮：这个标记必须跨重载保留（第 5 轮 P1-1）。
		cycleResetPending: gate.cycleResetPending === true,
		createdAt: gate.createdAt,
		updatedAt: gate.updatedAt,
		// 只留最近几轮：报告全文（reports）不进状态文件，几万字一份，重载后靠 UI 按需取。
		records: (gate.records ?? []).slice(-MAX_RECORDS_PER_GATE).map((record) => ({
			id: record.id,
			round: record.round,
			at: record.at,
			verdict: record.verdict,
			counts: record.counts,
			stopReason: record.stopReason,
			error: record.error,
			nonBlockingOnly: record.nonBlockingOnly === true,
			carried: record.carried ?? 0,
			// 历史轮次的问题清单也要落盘：以前只留 counts，插件一重载，
			// 设置页里「历史轮次」就只剩一行计数，点开来没有任何条目，
			// 用户会以为审查没做事（第 22 轮 P2-7）。条数按 60 截断，
			// 每份报告最多 120 条，全量塞进状态文件会把 state.json 撑到几 MB。
			// 截断前先记下全量总数：重载后若还按截断后的数组算，界面会显示「共 120 条」却
			// 只有 60 行、也没有「还有 N 条」提示（第 4 轮 P2-4）。
			findingsTotal: typeof record.findingsTotal === 'number' ? record.findingsTotal : (record.findings ?? []).length,
			findings: (record.findings ?? []).slice(0, 60).map(slimFinding),
			team: record.team === true,
			// 报告全文不落盘：需要原文时按 reviewId 去 `reports/<id>.txt` 取。
			// 内存里没有原文（重载之后）时必须保留上次落盘的长度，否则这里会算出 []：
			// 之后任意一次 persist() 都会把 reportChars 覆盖成空，历史轮次的「查看原文」入口消失。
			reports: [],
			reportChars: Array.isArray(record.reports) && record.reports.length > 0
				? record.reports.map((text) => String(text ?? '').length)
				: (Array.isArray(record.reportChars) ? record.reportChars : []),
			durationMs: record.durationMs,
			files: Array.isArray(record.files) ? record.files : [],
		})),
	});

	const persistNow = () => {
		persistTimer = undefined;
		persistDeadline = undefined;
		try {
			const rows = [...gates.values()].map(serializeGate);
			writeStateText(JSON.stringify({ version: 1, at: now(), gates: rows, sessions: [...sessionReview.keys()] }));
		} catch {
			// 落盘失败不影响审查本身：最坏情况是重载后丢一次待审清单。
		}
	};

	/**
	 * 写盘去抖：`touch()` 在一轮里会被调用几十次，没必要每次都写。
	 * 必须是**尾随**去抖（每次 touch 重排计时），否则持续写入时退化成固定每 400ms
	 * 一次同步全量序列化；同时用 5 秒上限兜住「一直在写、永远不停顿」的情况。
	 */
	const persist = () => {
		if (disposed) return;
		if (persistDeadline === undefined) persistDeadline = now() + 5000;
		if (persistTimer !== undefined) clearTimeout(persistTimer);
		persistTimer = setTimeout(persistNow, Math.max(0, Math.min(400, persistDeadline - now())));
		persistTimer?.unref?.();
	};

	/** 重载后接管上一份状态。形状不认识就当作没有，绝不半信半疑地合并。 */
	const hydrate = () => {
		try {
			hydrateState();
		} catch (error) {
			// 状态文件坏了最多是回到「没有待审改动」，绝不能让插件加载失败。
			journal('hydrate-error', { message: error?.message ?? String(error) });
		}
	};

	const hydrateState = () => {
		const raw = readStateText();
		if (raw === undefined) return;
		let data;
		try {
			data = JSON.parse(raw);
		} catch {
			return;
		}
		if (!data || data.version !== 1 || !Array.isArray(data.gates)) return;
		for (const row of data.gates) {
			if (!row?.rootSessionId || gates.has(row.rootSessionId)) continue;
			// 另一台机器 / 改名 / 临时目录留下的条目在这里剔掉：文件都不在了还挂着待审，
			// 会让闸门每轮都派遣一次、审查员每次都报告「文件不存在」。
			// 状态里没记 cwd（首轮派遣前落盘的条目）时先用宿主里的 agent 回填：
			// 否则下面的相对路径连解析都没法解析，只能靠 keepOnHydrate 保守保留。
			if (!row.cwd) {
				const agent = resolveAgent(service('agents'), row.rootSessionId);
				const cwd = agent?.session?.header?.cwd ?? agent?.cwd ?? agent?.options?.cwd ?? agent?.session?.cwd;
				if (typeof cwd === 'string' && cwd.length > 0) row.cwd = cwd;
			}
			const listed = Array.isArray(row.dirty) ? row.dirty : [];
			// 路径来自工具参数，不受插件控制：ENOTDIR / EACCES / 含 NUL 的路径都会让 statSync 抛出。
			// hydrate 在 apply 里同步跑，抛在这里就是整个插件不加载（路由与 UI 一起消失）。
			// cwd 未知 + 相对路径：这条路径**根本没法解析**，不代表文件不存在。
			// apply_patch 的参数就是相对 Session cwd 的路径，而 gate.cwd 要到首轮派遣
			// 才赋值 —— 于是「子 agent 写完代码 → 插件重载 → 主会话 idle」这条最常见的
			// 路径上，整批改动会被当成「另一台机器留下的条目」静默剔掉，永远不审。
			const existsFile = (file) => keepOnHydrate(row, file, absOf, (target) => statFile(target)?.isFile() ?? false);
			const alive = listed.filter(existsFile);
			if (alive.length !== listed.length) {
				journal('hydrate-drop', { rootSessionId: row.rootSessionId, dropped: listed.filter((file) => !alive.includes(file)).slice(0, 10) });
			}
			const dirty = new Set(alive);
			const gate = {
				...row,
				dirty,
				dirtyIndex: new Map([...dirty].map((file) => [pathKey(row, file), file])),
				scopeStat: new Map(Array.isArray(row.scopeStat) ? row.scopeStat : []),
				findings: Array.isArray(row.findings) ? row.findings : [],
				counts: row.counts ?? emptyCounts(),
				blockOn: Array.isArray(row.blockOn) ? row.blockOn : ['P0', 'P1'],
				maxRounds: Number(row.maxRounds) > 0 ? Number(row.maxRounds) : DEFAULTS.maxRounds,
				records: Array.isArray(row.records) ? row.records : [],
				scope: Array.isArray(row.scope) ? row.scope : [],
				phase: row.phase === 'reviewing' ? 'failed' : (row.phase ?? 'idle'),
				// 重载时正在跑的那一轮已经不在了：别让 UI 永远转圈。
				lastError: row.phase === 'reviewing' ? '插件重载，上一轮审查被中断；该批改动保留，下次空闲自动重试' : row.lastError,
				recheckTimer: undefined,
			};
			if (alive.length !== listed.length) {
				gate.lastError = `重载时剔除了 ${listed.length - alive.length} 个已不存在的待审文件`;
			}
			gates.set(gate.rootSessionId, gate);
		}
		// 「本会话开启审查」的开关也要跨重载保留：旧状态文件没有 sessions 字段，
		// 读出来就是空表 = 全部默认关闭（与「新会话默认关闭」一致）。
		if (Array.isArray(data.sessions)) {
			for (const id of data.sessions) {
				if (typeof id === 'string' && id.length > 0) sessionReview.set(id, true);
			}
		}
		journal('hydrate', { gates: gates.size, dirty: [...gates.values()].reduce((sum, gate) => sum + gate.dirty.size, 0) });
	};

	hydrate();

	/**
	 * 把会话的工作目录记到闸门上。
	 * `apply_patch` 给的是相对路径（`dsh-review-gate/index.js`），没有 cwd 就只能按
	 * 宿主进程的目录去 stat，结果必然是 ENOENT —— 失败补丁的「已部分落地」检测因此
	 * 全部失明，还会白建一个 cwd 为空的闸门（第 20 轮 P2-2）。
	 */
	const ensureCwd = (gate, sessionId) => {
		if (!gate || gate.cwd) return gate?.cwd;
		const root = gate.rootSessionId ?? sessionId;
		const agents = service('agents');
		const agent = resolveAgent(agents, sessionId) ?? resolveAgent(agents, root);
		const cwd = agent?.session?.header?.cwd ?? agent?.cwd ?? agent?.options?.cwd ?? agent?.session?.cwd;
		if (typeof cwd === 'string' && cwd.length > 0) gate.cwd = cwd;
		return gate.cwd;
	};

	const noteWrite = (sessionId, files) => {
		if (!sessionId || files.length === 0) return;
		if (reviewerIds.has(sessionId)) return;
		// 审查范围：默认「只审代码」——写 README / Word / 设计稿这类文件不惊动审查员；
		// 想连文档一起审就把设置里的 reviewScope 改成 'all'。
		const scope = readPrefs(ctx).reviewScope;
		const kept = scope === 'all' ? files : files.filter((file) => isCodeFile(file));
		const skipped = files.length - kept.length;
		// 全是非代码文件时不建闸门：建了也只是一张 dirty 为 0 的待命卡片，还要占
		// MAX_GATES 名额（第 30 轮 P2-1）。先过滤再 gateOf。
		if (kept.length === 0) {
			if (skipped > 0) pushLog(`跳过 ${skipped} 个非代码文件（当前是「只审代码」，可在设置里改成「全部」）`);
			return;
		}
		const root = rootSessionOf(sessionId);
		const gate = gateOf(root);
		// 尽早把工作目录记下来：首轮派遣之前落盘的状态如果 cwd 为空，重载接管时
		// 相对路径的待审文件就没法核对（见 keepOnHydrate），只能先保留。
		ensureCwd(gate, sessionId);
		let added = 0;
		for (const file of kept) {
			if (addDirty(gate, file)) added += 1;
		}
		gate.dirtyAt = now();
		// 只有「主 agent 派出去的 agent」写入，才自动开闸；主 agent 自己边写边改不算交付，
		// 否则每轮对话都会被审一遍。手动「立即审查」不受这个限制。
		if (sessionId !== root) gate.fromSubagent = true;
		touch(gate);
		if (added > 0) pushLog(`${sessionId === root ? '主会话' : '子 agent'} 写入 ${added} 个文件`);
		else if (skipped > 0) pushLog(`跳过 ${skipped} 个非代码文件（当前是「只审代码」，可在设置里改成「全部」）`);
	};


	// ------------------------------------------------------------------ 模型选择
	// 目录缓存（60 秒）与路由解析（设置 → 跟随会话模型 → 目录首项）拆到 lib/infra/model-router.js。
	const { loadCatalog, resolveRoute } = createModelRouter({ service, log: pushLog, now });


	// ------------------------------------------------------------------ 派遣

	const waitForCapacity = async (agent, controller, need = 1, rootId, token) => {
		const subagents = service('subagents');
		if (!subagents?.capacityOf) return true;
		const deadline = now() + CAPACITY_MAX_WAIT_MS;
		while (now() < deadline) {
			// 中止与「等不到空位」是两件事：调用方要按不同原因收尾，
			// 否则用户点「中止」会被写成「宿主并发已满…下次空闲再试」，与闸门实际行为相反。
			// 预备期（`inflight` 已登记、还没派出审查员）点中止走的是 `pendingAbort`：
			// 那条路不会 abort controller，所以这里必须一起看，否则用户的中止要等到
			// 空位出现或 90 秒超时才生效 —— 按钮点了像没点。
			if (controller.signal.aborted) return 'aborted';
			// 只认「本轮派遣」的中止意愿（按 token 比对）：用户关闭后又立刻开启时，
			// 旧的取消标记已经被撤销，新一轮不能被它误伤（第 1 轮 P2-5）。
			if (rootId && (token === undefined ? pendingAbort.has(rootId) : pendingAbort.get(rootId) === token)) return 'aborted';
			let capacity;
			try {
				capacity = subagents.capacityOf(agent);
			} catch {
				return true;
			}
			const limit = Number(capacity?.limit ?? 0);
			const running = Number(capacity?.running ?? 0);
			// 留一个空位给主 agent 自己派活：不把并发吃满。
			if (!Number.isFinite(limit) || limit <= 0) return true;
			// 团队模式要一次占 3 个位：只保证 1 个空位就放行，第 2/3 名会被宿主按容量拒掉，
			// 然后被记成一次失败、累加 failStreak，最后提示「请换模型」——方向完全错了。
			// 余量按「上限能承受多少」算：`Math.max(1, limit - 1)` 在 limit=3、need=3 时
			// 右侧只有 2，恒不成立，只能空等到超时；need 已被调用方降到 ≤ limit。
			const reserve = Math.min(1, Math.max(0, limit - need));
			if (running + need <= limit - reserve) return true;
			await new Promise((resolve) => setTimeout(resolve, CAPACITY_WAIT_MS));
		}
		return false;
	};

	const finalizeRound = (gate, record) => {
		gate.records.push(record);
		if (gate.records.length > MAX_RECORDS_PER_GATE) gate.records.splice(0, gate.records.length - MAX_RECORDS_PER_GATE);
		gate.lastReviewAt = now();
		gate.lastError = record.error;
		gate.model = record.model;

		if (record.stopReason !== 'completed') {
			// 失败 / 超时 / 被截断 / 报告不可解析：结论不可信，于是
			// ① 不覆盖上一轮的 findings、counts、round（否则设置页的问题清单会消失，
			//    下一轮也拿不到复审上下文）；② 不消费 dirty（否则这批文件被当成「已审」，
			//    之后 idle 直接返回，永远不会自动重试）。
			// 「按放行处理」的标签只对已放行的成功轮有意义：失败记录带着它会自相矛盾
			// （历史上显示「失败」却同时写「按放行处理」，第 6 轮 P2-3）。
			record.nonBlockingOnly = false;
			gate.phase = 'failed';
			// 例外：团队模式下「半份报告」已经解析出的问题仍然有诊断价值，
			// 首轮时更不能整批丢掉——否则 UI 看不到任何 P0，下一轮还得从零发现。
			if (gate.findings.length === 0 && (record.findings?.length ?? 0) > 0) {
				gate.findings = record.findings;
				gate.counts = record.counts;
				// 只有「真的把半份清单留在闸门上」才需要这个标记：正常的第 2 轮复审若超时，
				// 上一轮的清单是**审过、改过**的，第 3 轮仍该按复审审（还要补录没点名的条目）。
				// 之前无条件置位，把这种情况也降级成了首轮。
				gate.partial = true;
			}
			// 连续失败计数：模型持续不吐 JSON / 持续超时时不能每轮空闲都重烧一次。
			// 但用户中止（stopReason:'aborted'）不是模型失败：算进去会让「我自己点了中止」
			// 在三次之后变成「请换模型」的建议。
			if (record.stopReason !== 'aborted') gate.failStreak = (gate.failStreak ?? 0) + 1;
			gate.attemptedRound = record.round;
			touch(gate);
			// 本会话审查被关掉时不能说「下次空闲自动重试」：那要等用户重新打开开关。
			pushLog(
				sessionReview.has(gate.rootSessionId)
					? `第 ${record.round} 轮失败：${record.error ?? record.stopReason}（该批改动保留，下次空闲自动重试；连续失败 ${gate.failStreak} 次）`
					: `第 ${record.round} 轮失败：${record.error ?? record.stopReason}（该批改动保留；本会话审查已关闭，重新开启后继续）`,
			);
			return;
		}

		gate.findings = record.findings;
		gate.counts = record.counts;
		gate.partial = false;
		gate.cycleResetPending = false;
		gate.scope = record.files;
		gate.round = record.round;
		gate.attemptedRound = record.round;
		// 快照取**派发时**的 mtime/size：审查期间文件又被改过时，它必须与当前磁盘不一致，
		// changedSinceScope 才能在下一轮把改动捡回来（第 3 轮 P1-1）。
		if (record.dispatchStat instanceof Map) gate.scopeStat = new Map(record.dispatchStat);
		else snapshotScope(gate, record.files);
		gate.blockedNotified = false;
		gate.failStreak = 0;
		gate.failStreakNotified = false;
		// 阶段只看「阻断等级里还有没有未关闭的问题」（lib/domain/cycle.js）。
		// 只剩 P2 建议时照样放行（passed），但清单与轮次都留着：主 agent 改完再派，
		// 是同一周期的复审，不是新的第 1 轮。
		gate.phase = phaseAfterRound({
			counts: record.counts,
			blockOn: gate.blockOn,
			round: record.round,
			maxRounds: gate.maxRounds,
		});
		// 只清掉「这一轮真正送进提示词、且送审之后没再被写过」的脏标记：审查期间主 agent
		// 新写的文件、以及对同一文件的再次改写，都要留到下一轮（第 3 轮 P1-1）。
		for (const file of record.reviewedDirty ?? []) {
			const key = pathKey(gate, file);
			const sentAt = record.reviewedVersions instanceof Map ? record.reviewedVersions.get(key) : undefined;
			const nowGen = gate.dirtyGen?.get(key) ?? 0;
			if (sentAt !== undefined && nowGen !== sentAt) {
				gate.dirtyAt = Math.max(gate.dirtyAt ?? 0, now());
				pushLog(`${file} 在审查期间又被改动，保留为待审，下一轮继续复审`);
				continue;
			}
			dropDirty(gate, file);
		}
		// 子 agent 写入标记跟着「这批改动被消费掉」一起清，而不是一派出就清：
		// 失败轮会保留 dirty，若此时标记已清，triggerScope='subagent' 的闸门在下次空闲
		// 会因为「没有子 agent 写入」直接 return —— 错误文案承诺的重试永远不会发生。
		// 另外「只送审前 40 个」时也有剩余文件，它们同样还没被审过，标记得留着。
		gate.fromSubagent = gate.dirty.size === 0 ? false : gate.fromSubagent;
		touch(gate);
		pushLog(
			`第 ${record.round} 轮完成：${gate.phase}（P0=${record.counts.P0} P1=${record.counts.P1} P2=${record.counts.P2}）`
				+ (record.nonBlockingOnly ? '；审查员判了 fail，但问题全在不阻断的等级里，按放行处理' : ''),
		);
	};

	/**
	 * 派一轮审查。`reason` 只用于日志与 UI；真正的判定在 finalizeRound。
	 */
	const runReview = async (gate, options = {}, run = {}) => {
		const token = run.token;
		if (disposed) return;
		if (inflight.has(gate.rootSessionId)) return;
		const prefs = readPrefs(ctx);
		if (!prefs.enabled && !options.force) return;

		// 新一轮还是复审：由「上一轮是否留下未关闭的问题」决定，而不是靠主 agent 声明，
		// 也不再看闸门是不是已经放行（规则在 lib/domain/cycle.js）。
		// · 放行时只剩 P2 建议、主 agent 改完再派 → 仍是复审：轮次接着数、旧清单带给审查员；
		// · 只有放行且上一轮问题全部 fixed，下一批改动才开新周期（清清单、轮次从 1 起）；
		// · 失败轮留下的半份清单（partial）不算复审。
		const plan = planRound(gate);
		const isRecheck = plan.recheck;
		// 新周期一旦开始就记下来：首轮若失败 / 被中止，重试仍按「首轮」算，轮次不跳号、
		// 不提前消耗 maxRounds（第 5 轮 P1-1）。旧周期的 findings/round 仍保留到成功收尾才被覆盖。
		if (plan.reset && gate.cycleResetPending !== true) {
			gate.cycleResetPending = true;
			touch(gate);
		}
		// 新周期的清空**不能在这里做**（第 1 轮 P2-3）：后面还有 resolveRoute / 等并发位等
		// 异步准备，任何一步失败都会走 dispatch 的失败分支，那时上一轮已修完的清单与轮次
		// 已经被清掉，违反「失败不覆盖上一轮 findings/counts/round」的承诺。
		// 这里只用 plan 计算 round 与提示词（previousFindingsFor 在 reset 时返回空数组）；
		// 真正的覆盖发生在 finalizeRound 的成功分支（gate.findings = record.findings 等）。
		const round = plan.round;
		const subagents = service('subagents');
		const agents = service('agents');
		if (!subagents?.startActivation) throw new Error('宿主没有提供 subagents 服务，无法派遣独立审查 agent。');

		const agent = resolveAgent(agents, gate.rootSessionId);
		if (!agent) throw new Error('找不到主会话的 Agent 对象，无法把它作为审查结果的父级。');
		// 提示词里的 `line` 契约是「相对 cwd」，所以 cwd 必须是真的主会话工作目录，
		// 而不是一直写着「未知」——否则审查员给出的行号没法核对。
		// 宿主把父会话工作目录放在 `agent.session.header.cwd`（子 agent 的 session meta 就是用这个），
		// 其它形状只是不同版本上的兜底。
		gate.cwd = agent?.session?.header?.cwd ?? agent?.cwd ?? agent?.options?.cwd ?? agent?.session?.cwd ?? gate.cwd;
		if (!gate.cwd) {
			try {
				gate.cwd = (await service('workingDirectory')?.ensure?.(agent)) ?? gate.cwd;
			} catch {
				// 拿不到就留空，提示词会写「未知」，不编造路径。
			}
		}
		// cwd 一变，`pathKey()` 的结果就变：首轮之前记的绝对路径键（`dsh work/a.js`）与
		// cwd 确定后的相对路径键（`a.js`）对不上，同一个文件会在 dirty 里出现两次、
		// 占掉提示词配额。这里按新 cwd 重建索引并合并重复项。
		if (gate.dirty.size > 0) {
			const merged = new Map();
			const mergedGen = new Map();
			const before = gate.dirtyIndex ?? new Map();
			for (const file of gate.dirty) {
				const key = pathKey(gate, file);
				if (!merged.has(key)) merged.set(key, file);
			}
			// 键随 cwd 变了，代次表也要按新键重建；重复项取较大的代次，避免把
			// 「刚写过」的那一版误判成旧版。
			for (const [oldKey, file] of before) {
				const key = pathKey(gate, file);
				if (!merged.has(key)) continue;
				const gen = gate.dirtyGen?.get(oldKey) ?? 0;
				mergedGen.set(key, Math.max(mergedGen.get(key) ?? 0, gen));
			}
			gate.dirty = new Set(merged.values());
			gate.dirtyIndex = merged;
			gate.dirtyGen = mergedGen;
		}

		const route = await resolveRoute(prefs, agent);
		if (disposed) throw new Error('插件已卸载');
		if (!route) {
			const catalog = await loadCatalog();
			const detail = catalog.length === 0
				? '读不到任何供应商/模型'
				: `目录里有 ${catalog.length} 个供应商，但没解析出可用模型`;
			throw new Error(`没有可用的审查模型（${detail}）。自动选择会跟随本会话模型；也可以在「设置 → 交付前审查」里手动选模型。`);
		}
		// 解析模型可能要几秒（拉目录 + 读会话模型），这期间用户可能已经点了「中止」。
		if (takePendingAbort(gate.rootSessionId, token)) throw new Error('审查在准备阶段被中止');

		// 复审要把上一轮审过的文件一起带上：主 agent 常常只改其中一个文件，
		// 另一个文件里没修的问题、以及改 A 时连带引入的问题，不重新读就会漏。
		const pool = new Map();
		for (const file of gate.dirty) pool.set(pathKey(gate, file), file);
		if (isRecheck) {
			for (const file of gate.scope ?? []) {
				const key = pathKey(gate, file);
				if (!pool.has(key)) pool.set(key, file);
			}
		}
		const selected = [...pool.values()].slice(0, MAX_PROMPT_FILES);
		const files = selected.map((file) => file.replaceAll('\\', '/'));
		const reviewId = `rg-${round}-${Math.random().toString(36).slice(2, 7)}`;
		// 只有真正进了提示词的文件才算「审过」，剩下的留在 dirty 里等下一轮，
		// 否则超过 MAX_PROMPT_FILES 的部分会被静默标成已审、永远没人看。
		const reviewedDirty = new Set(selected.filter((file) => gate.dirty.has(file)));
		// 派发瞬间的写入代次与文件快照：收尾时只有代次没变（且磁盘快照也取自此刻）
		// 的文件才算「这一版已审」；审查期间又被改写的文件必须留到下一轮（第 3 轮 P1-1）。
		const reviewedVersions = new Map();
		for (const file of reviewedDirty) {
			const key = pathKey(gate, file);
			reviewedVersions.set(key, gate.dirtyGen?.get(key) ?? 0);
		}
		const dispatchStat = new Map();
		for (const file of files) {
			const info = statOf(gate, file);
			if (info) dispatchStat.set(file, info);
		}
		// 复审时 pool 里可能混进 scope-only 的历史文件，用「dirty 减去已送审」算才准。
		const left = [...gate.dirty].filter((file) => !reviewedDirty.has(file)).length;
		if (left > 0) {
			pushLog(`本轮只送审 ${reviewedDirty.size} 个待审文件，还有 ${left} 个留到下一轮`);
		}
		const controller = new AbortController();
		inflight.set(gate.rootSessionId, { controller, reviewId });
		// 中止要能原样退回派遣前的状态：预备期被用户中止时既不是「失败」，
		// 也不该把闸门留在 `reviewing`。按 round / findings 反推容易出错（首轮、
		// 放行后复审、失败重试各不相同），直接记下来最稳。
		const phaseBefore = gate.phase;
		gate.phase = 'reviewing';
		gate.blockOn = prefs.blockOn;
		gate.maxRounds = prefs.maxRounds;
		gate.updatedAt = now();

		const startedAt = now();
		let teamCount = prefs.team ? 3 : 1;
		// 团队模式要一次占 3 个并发位。上限本身 < 3 时永远等不到空位，空等 90 秒后
		// 报「宿主并发已满（别的 agent 占着）」—— 把「上限不够用」说成「别人在占」，
		// 排障方向完全错。这里先降级成单审查员，并在日志里说明。
		if (teamCount > 1) {
			// 这段在 `try` 之前（inflight 与 phase 已经登记）：capacityOf 抛出来（agent 已销毁等）
			// 就跳过 finally 里的 inflight.delete，闸门永远停在「进行中」，只能靠重载恢复。
			let cap = 0;
			try {
				cap = Number(service('subagents')?.capacityOf?.(agent)?.limit ?? 0);
			} catch {
				cap = 0;
			}
			if (Number.isFinite(cap) && cap > 0 && teamCount > cap) {
				pushLog(`并发上限 ${cap} 不足以一次派 ${teamCount} 名审查员，本轮按单审查员审查`);
				teamCount = 1;
			}
		}
		// 派遣日志放在降级判断之后：之前先写「团队协作 ×3」、再写「降级为单审查员」，
		// 日志自相矛盾，也看不出这一轮实际派了几名（第 2 轮 P2-1）。
		pushLog(
			`第 ${round} 轮派遣：${route.provider}/${route.model}` +
			`${route.reasoningEffort ? ` · ${route.reasoningEffort}` : ''}` +
			`${route.auto ? `（自动：${route.source}）` : ''}` +
			`${teamCount > 1 ? `（团队协作 ×${teamCount}）` : ''}，${files.length} 个文件`,
		);
		const activations = [];

		try {
			const enough = await waitForCapacity(agent, controller, teamCount, gate.rootSessionId, token);
			if (disposed) throw new Error('插件已卸载');
			if (enough === 'aborted') throw controller.signal.reason ?? new Error('用户中止');
			if (takePendingAbort(gate.rootSessionId, token)) throw new Error('审查在准备阶段被中止');
			if (!enough) throw new Error('宿主并发已满（不抢占其他 agent 的资源），本轮跳过；主 agent 下次空闲时会再试。');

			for (let index = 0; index < teamCount; index += 1) {
				const text = renderPrompt({
					template: prefs.prompt,
					reviewId: teamCount > 1 ? `${reviewId}-${index + 1}` : reviewId,
					round,
					// 半份报告（partial）时不能把清单塞进提示词：renderPrompt 只看数组长度，
					// 会据此拼上「上一轮报告已经由主 agent 修改过」，而主 agent 一行都没改。
					previousFindings: previousFindingsFor(gate, isRecheck),
					cwd: gate.cwd,
					files,
					focus: teamCount > 1 ? TEAM_FOCUS[index] : '',
				});
				const activation = await subagents.startActivation({
					provider: SPAWN_PROVIDER,
					label: `独立代码审查 · 第 ${round} 轮`,
					prompt: [{ type: 'text', text }],
					parent: agent,
					...(gate.cwd ? { cwd: gate.cwd } : {}),
					agentOptions: {
						provider: route.provider,
						model: route.model,
						...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
					},
					signal: controller.signal,
					delivery: 'parent',
				});
				reviewerIds.add(String(activation.childId));
				activations.push(activation);
				// 插件卸载 / 重载恰好落在这里：不再派出下一名，已派出的由 dispose 的 abort 收掉。
				if (disposed) throw new Error('插件已卸载');
			}
			const timer = setTimeout(() => controller.abort(new Error('审查超时')), REVIEW_TIMEOUT_MS);
			let results;
			try {
				results = await Promise.all(activations.map((activation) => activation.result));
				// 超时 / 用户中止时 `result` 可能带着半截输出正常 resolve：直接抛真实原因，
				// 否则会被下面的解析逻辑改写成「没找到可解析的结论 JSON 块」，把人指向错误方向。
				if (controller.signal.aborted) throw controller.signal.reason ?? new Error('审查被中止');
				if (disposed) throw new Error('插件已卸载');
			} finally {
				clearTimeout(timer);
			}

			const reports = results.map((result) => textOf(result?.output));
			// 先兜一份原文的路径备用：解析成功也不会写文件，只有真的走投无路才落盘。
			let reportFile;
			// 先把各审查员的问题摊平，再统一按键合并（不能用「见过就跳过」：先到的 fixed
			// 会把后到的 open/unverified 丢掉，未修的阻断问题被误放行，第 1 轮 P1-1）。
			const collected = [];
			let verdict = 'unknown';
			let stopReason = 'completed';
			// unparsed 的具体原因（第 7 轮 P2-6）：no-json = 真没解析出结论对象；contradictory = JSON 合法
			// 但自述 fail 却没有任何未修问题；partial = 团队里有审查员没给出可解析结论；empty = 没有任何文本。
			// 失败文案按它区分，不再把所有 unparsed 都甩给「确认提示词包含 {{reportContract}}」。
			let unparsedReason = 'no-json';
			// 「审查员写了 fail，但阻断等级一条都没有」时，记录与闸门会一个说 fail、
			// 一个说已放行。统一成 pass，并在记录里留个标记让人知道这是仅建议项。
			let nonBlockingOnly = false;
			let parsedCount = 0;
			let anyFail = false;
			for (const [index, result] of results.entries()) {
				// 取第一个非 completed 的原因：团队模式下「一个被中止 + 一个正常」，
				// 不能因为循环顺序把真实原因冲掉。
				if (result?.stopReason && result.stopReason !== 'completed' && stopReason === 'completed') stopReason = result.stopReason;
				const parsed = extractJsonBlock(reports[index]);
				if (parsed) parsedCount += 1;
				const list = normalizeFindings(parsed?.findings);
				if (String(parsed?.verdict ?? '').toLowerCase() === 'fail') anyFail = true;
				collected.push(...list);
			}
			// 同键合并规则在 lib/domain/findings.js 的 mergeTeamFindings()（有单测）。
			const findings = mergeTeamFindings(collected, gate.cwd);
			// 复审要核对上一轮：报告里没提到的旧问题不能当成已修 —— 小模型漏条很常见，
			// 漏一条就等于悄悄放行一条没修的问题。
			let carriedList = [];
			if (isRecheck && gate.findings.length > 0) {
				carriedList = carriedFindings(gate.findings, findings, gate.cwd);
				findings.push(...carriedList);
			}
			const carried = carriedList.length;
			const counts = countOpen(findings);
			// 解析失败绝不放行：宁可把这一轮标成 unparsed 让人去看原文，也不能把一份
			// 满是 P0 的报告当成「通过」。
			const hasText = reports.some((report) => report.trim().length > 0);
			if (parsedCount === 0) {
				verdict = hasText ? 'unparsed' : stopReason === 'completed' ? 'empty' : 'unknown';
			} else {
				// 阻断等级是可配置的：只勾 P0 的人不该因为一条 P1 被拦下，也不该看到
				// 「审查员说 fail、闸门说已放行」这种自相矛盾的组合。
				// 「还有没有未修问题」按 status 数，不能按数组长度：复审轮报告把旧问题
				// 全标成 fixed 时 findings.length 仍然 > 0，那会把「已修完」标成
				// 「问题全在不阻断等级」。
				const openCount = findings.filter((item) => item.status !== 'fixed').length;
				const blockingCount = (gate.blockOn ?? ['P0', 'P1']).reduce((sum, severity) => sum + (counts[severity] ?? 0), 0);
				const merged = mergeVerdict({ parsedOk: true, openCount, blockingCount, anyFail });
				verdict = merged.verdict;
				nonBlockingOnly = merged.nonBlockingOnly;
				if (verdict === 'unparsed') unparsedReason = 'contradictory';
				// mergeVerdict 已把「自述 fail 却一条未修问题都没有」直接判成 unparsed，
				// 提示写在这里。（以前在后面另写一段 `verdict === 'fail' && findings.length === 0`，
				// 可那时 verdict 已被改写，那段永远不命中，属死代码，第 5 轮 P2-4。）
				if (verdict === 'unparsed' && openCount === 0 && anyFail) {
					pushLog('报告 verdict=fail 但没有任何未修问题，按不可解析处理（不放行）');
				}
			}
			// 团队模式下「一份说 pass、另一份没给结论」不等于通过：每一份报告都要能解析。
			if (parsedCount > 0 && parsedCount < results.length) {
				pushLog(`本轮 ${results.length} 名审查员里只有 ${parsedCount} 份给出可解析结论，按不可解析处理`);
				verdict = 'unparsed';
				// 合并阶段可能已按「只剩不阻断问题」标了 nonBlockingOnly；改判 unparsed 后它不再成立。
				nonBlockingOnly = false;
				unparsedReason = 'partial';
			}
			// 没有输出 ≠ 没有问题。
			if (verdict === 'empty') {
				pushLog('审查员没有返回任何文本，按不可解析处理（不放行）');
				verdict = 'unparsed';
				nonBlockingOnly = false;
				unparsedReason = 'empty';
			}
			// 补录的「未核对」条目会决定 awaiting-fix / blocked，可主 agent 收到的是审查员原文
			// （可能写着 verdict:pass 且不含这些条目）。两边不一致就会「报告说通过、闸门说没修完」，
			// 所以这里把结论改回 fail，并把补录条数记进记录供 UI 标注。
			// 但只有**阻断等级**的补录才该改结论：把一条 P2 补录成 fail，会让记录显示 fail、
			// 闸门显示已放行，日志还声称「已计入阻断判定」——实际一条都没计入。
			const carriedBlocking = findings.some((item) => item.status === 'unverified'
				&& String(item.detail ?? '').startsWith(UNVERIFIED_PREFIX)
				&& (gate.blockOn ?? ['P0', 'P1']).includes(item.severity));
			if (carried > 0 && verdict !== 'unparsed') {
				// 不用再补一句 `if (carriedBlocking && verdict === 'pass') verdict = 'fail'`：
				// 补录的 unverified 条目已经算进 counts，`mergeVerdict` 在有阻断条目时
				// 必然返回 fail。以前那行永远不会命中，读起来却像是另一条兜底路径。
				pushLog(
					`复审报告里有 ${carried} 条上一轮问题没被点名，按未修处理`
						+ (carriedBlocking ? '（已计入阻断判定）' : '（均属不阻断等级）'),
				);
			}
			// 每一轮都落盘原文（不止解析失败那一轮）：重载后 UI 的「查看原文」走 reports/<id>.txt 兜底，
			// 只给失败轮次落盘的话，成功轮次在重载后会变成一个必败的 404 入口。
			reportFile = saveReport(reviewId, reports);
			if (verdict === 'unparsed') {
				pushLog(`第 ${round} 轮报告无法解析成结论（原文 ${reports.map((report) => report.length).join('/')} 字符）${reportFile ? `，已存到 ${reportFile}` : ''}，已阻止放行`);
			}

			// 注意：这里**不能**清 failStreak。finalizeRound 的失败分支要拿它累加，
			// 之前在这里清零，导致「模型持续不吐 JSON」这条最常见的失败路径永远停在 1，
			// 连续失败暂停（>= 3）形同虚设。成功分支里会自己清零。
			run.finished = true;
			finalizeRound(gate, {
				id: reviewId,
				round,
				team: teamCount > 1,
				files,
				reviewedDirty: [...reviewedDirty],
				reviewedVersions,
				dispatchStat,
				model: { provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort, auto: route.auto, source: route.source },
				counts,
				verdict,
				nonBlockingOnly,
				findings,
				carried,
				// 保留真实原因（aborted / max-tokens / refusal …），否则记录里连线索都不剩。
				stopReason: verdict === 'unparsed' && stopReason === 'completed' ? 'error' : stopReason,
				error: roundErrorText({
					verdict,
					stopReason: verdict === 'unparsed' && stopReason === 'completed' ? 'error' : stopReason,
					reportChars: reports.map((report) => report.length),
					reportFile,
					held: gate.holdUntilManual === true,
					sessionOff: !sessionReview.has(gate.rootSessionId),
					reason: unparsedReason,
				}),
				durationMs: now() - startedAt,
				reports,
				at: startedAt,
			});
		} catch (error) {
			const message = error?.message ?? String(error);
			// 插件卸载 / 重载：本轮直接作废，不写状态、不记失败、不派下一名（第 1 轮 P1-2）。
			// 已派出的审查员由 dispose 的 abort 收掉，这里接住它们的 result 避免 unhandledRejection。
			if (disposed) {
				void Promise.allSettled(activations.map((activation) => Promise.resolve(activation.result)));
				return;
			}
			// 告诉外层「这次已经派出过审查员」。`finally` 里的 `inflight.delete` 一定先于
			// 异常冒到 `dispatch` 的 catch，所以外层拿 `inflight.has(id)` 问「派没派出去」
			// 永远得到 false —— 第 19、20、21 三轮审查都指着这条（第 22 轮 P2-1）。
			if (error && typeof error === 'object') error.reviewDispatched = activations.length > 0;
			// 先记下「抛错之前是不是已经中止」，再决定要不要 abort：下面要主动 abort 一次，
			// 之后再看 `signal.aborted` 就恒为真，`startActivation` 抛出的真实原因
			// （provider 不认这个模型 / 模型不可用）会被记成「用户中止」，排障方向全错。
			const abortedBefore = controller.signal.aborted;
			// 派遣中途抛错（并发被拒 / provider 起不来）时，已经派出去的审查员必须一起收掉，
			// 否则它们会跑到自然结束，还以 delivery:'parent' 把报告投给主 agent，
			// 而 inflight 已经清空，下一次空闲还能再派一批 —— 并发被白烧一倍。
			if (!abortedBefore) controller.abort(error);
			// 这条路径再也不会 await 它们的 result 了：接一手，避免中止让 result reject 时
			// 冒成进程级 unhandledRejection。
			void Promise.allSettled(activations.map((activation) => Promise.resolve(activation.result)));
			// 「宿主并发已满」是环境限制（别的 agent 正占着并发），不是模型不吐结论：
			// 计进 failStreak 会在连续 3 次后提示「请换模型」，把人带向完全错误的排障方向。
			// 这里只记录状态，等主 agent 下次空闲再试，计数留给真正的模型失败。
			if (/并发已满/u.test(message)) {
				gate.phase = 'failed';
				gate.lastError = message;
				touch(gate);
				pushLog(message);
				return;
			}
			// 用户在预备期（等并发空位 / 解析模型）点中止：这是用户动作，不是模型失败。
			// 以前它一路走到 `finalizeRound` 的失败分支 —— failStreak+1、phase='failed'、
			// lastError 写着「审查在准备阶段被中止」，连点三次还会提示「请换模型」；
			// 而 `maybeDispatch` 里那段专门为用户中止写的豁免分支永远走不到。
			// 只有「还没派出任何审查员」才算预备期中止。已经派出去之后再点中止，
			// 半截输出会以同一个 reason 冒到 catch —— 那次是一条真实的 aborted 记录，
			// 该走下面的 `finalizeRound`（phase=failed + 历史轮次），不能在这里被抹平。
			if (activations.length === 0 && /被中止|用户中止/u.test(message)) {
				gate.phase = phaseBefore;
				gate.lastError = undefined;
				touch(gate);
				pushLog(sessionReview.has(gate.rootSessionId)
					? '审查在准备阶段被用户中止，待审改动保留（需要时手动「立即审查」）'
					: '本会话审查已关闭，本轮在准备阶段取消，待审改动保留');
				return;
			}
			// 我们自己 abort（用户点中止 / 20 分钟超时）时，reason 里带着真实原因；
			// 旧代码一律记 stopReason:'error'，于是「用户中止」「审查超时」都被显示成
			// 「失败（error）」，roundErrorText 里那两段文案永远走不到。这里按 reason 还原。
			const reasonText = String(controller.signal.reason?.message ?? message);
			const failedReason = /超时/u.test(reasonText) ? 'timeout' : abortedBefore ? 'aborted' : 'error';
			run.finished = true;
			finalizeRound(gate, {
				id: reviewId,
				round,
				team: teamCount > 1,
				files,
				reviewedDirty: [],
				model: { provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort, auto: route.auto, source: route.source },
				counts: emptyCounts(),
				verdict: 'unknown',
				findings: [],
				stopReason: failedReason,
				error: failedReason === 'error'
					? message
					: roundErrorText({
						verdict: 'unknown',
						stopReason: failedReason,
						reportChars: [],
						held: gate.holdUntilManual === true,
						sessionOff: !sessionReview.has(gate.rootSessionId),
					}),
				durationMs: now() - startedAt,
				reports: [],
				at: startedAt,
			});
		} finally {
			for (const activation of activations) {
				try {
					await activation.dispose?.();
				} catch {
					// 已结束的激活对象可能不允许 dispose，忽略。
				}
				// 审查员 id 只用于「别把自己的结束当子 agent 写入」。这里不能直接删：
				// 收尾之后它还可能再发一次 idle（顺序不保证），删了就会新建空闸门。
				// 先挪进 FIFO，真正的删除交给 onSubagentEnd。
				rememberReviewer(activation.childId);
				reviewerIds.delete(String(activation.childId));
			}
			inflight.delete(gate.rootSessionId);
			touch(gate);
		}
	};

	/**
	 * 同一闸门同一时刻只允许一轮派遣。
	 * 检查与登记之间不能有 await —— 否则两次并发 idle / 两次「立即审查」都会通过检查，
	 * 派出两份同样的审查。`pending` 是同步集合，先把位置占住再去做异步的模型解析。
	 */
	const pending = new Set();
	/**
	 * 「预备期」里的中止请求：解析模型、等并发空位（最长 90 秒）时还没有 controller
	 * 可以 abort，`inflight` 里也没有条目。旧实现这期间点中止只会拿到 404，
	 * 界面上也没有「进行中」。这里登记意愿，runReview 过完每个 await 就自己退出。
	 */
	/** 每次派遣一个递增代号：`pendingAbort` 按代号记录，只有本轮的中止意愿才作数（第 1 轮 P2-5）。 */
	let dispatchSeq = 0;
	/** 会话 id → 当前 pending 那一轮的代号。 */
	const pendingToken = new Map();
	/** 会话 id → 被要求中止的那一轮的代号（Map，不再是 Set）。 */
	const pendingAbort = new Map();
	const takePendingAbort = (id, token) => {
		if (token === undefined ? !pendingAbort.has(id) : pendingAbort.get(id) !== token) return false;
		pendingAbort.delete(id);
		return true;
	};
	const dispatch = async (gate, options = {}) => {
		if (disposed) return;
		const id = gate.rootSessionId;
		if (pending.has(id)) {
			// 静默跳过会让人以为「点了没反应」，留一行日志说明是被上一轮挡住的。
			pushLog('上一轮派遣还在进行，本次触发跳过');
			return;
		}
		pending.add(id);
		const token = dispatchSeq += 1;
		pendingToken.set(id, token);
		// 新的一轮不继承上一轮残留的取消意愿。
		pendingAbort.delete(id);
		// `run.finished` 只在真正走到 finalizeRound 时置真：用来区分「旧轮次正常收尾」
		// 与「旧轮次在预备期被中止、什么都没写」——后者才需要在 finally 里补发（第 1 轮 P2-4）。
		const run = { token, finished: false };
		if (gate.recheckTimer !== undefined) {
			clearTimeout(gate.recheckTimer);
			gate.recheckTimer = undefined;
		}
		try {
			await runReview(gate, options, run);
		} catch (error) {
			// 已卸载：什么都不能写（touch / journal 也会被 disposed 拦下，这里直接收手）。
			if (disposed) return;
			// 中止的判定必须在这里做：`finally` 一执行 `pending` 就没了，
			// 外面的 catch 再去问「是不是还在预备期」永远得到 false（第 20 轮 P2-1）。
			// 判据用 `runReview` 抛错时挂上的 `reviewDispatched`（真实情况是「有没有派出
			// 审查员」），不能问 `inflight.has(id)` —— 它的 finally 先删，恒为 false。
			if (classifyAbort(error?.reviewDispatched === true, error?.message ?? String(error)) === 'preparing') {
				pushLog(sessionReview.has(id)
					? '审查在准备阶段被用户中止，待审改动保留（需要时手动「立即审查」）'
					: '本会话审查已关闭，本轮在准备阶段取消，待审改动保留');
				return;
			}
			throw error;
		} finally {
			if (pendingToken.get(id) === token) {
				pending.delete(id);
				pendingToken.delete(id);
				pendingAbort.delete(id);
			}
			// 「关闭 → 立刻重新开启」：旧轮次可能死在预备期（没走到 finalizeRound），也可能
			// 审查员已经派出、被关闭分支 abort 后稍晚才以 aborted 收尾（第 2 轮 P2-6：
			// 这时 run.finished 已经是 true，按它挡住补发会让界面停在失败且再没有 idle 来）。
			// retryAfterPending 只在用户重新开启时登记（手动中止不会写它），所以这里只按
			// 「最新会话状态是否还要审」判断：正常完成的轮次已经清掉 dirty，不会重复派发。
			const retry = retryAfterPending.delete(id);
			if (retry && !disposed && sessionReview.has(id)) {
				const current = gates.get(id);
				if (current && current.dirty.size > 0 && current.phase !== 'blocked' && !inflight.has(id) && !pending.has(id)) {
					maybeDispatch(current);
				}
			}
		}
	};

	const maybeDispatch = (gate, options = {}) => {
		if (disposed) return;
		if (inflight.has(gate.rootSessionId)) return;
		// 开关默认关闭：本会话没开启审查就不派（兜住 recheckTimer 之类的旁路调用）。
		if (!sessionReview.has(gate.rootSessionId)) return;
		const prefs = readPrefs(ctx);
		if (!prefs.enabled && !options.force) return;
		if (gate.dirty.size === 0 && gate.findings.length === 0 && !options.force) return;
		void dispatch(gate, options).catch((error) => {
			if (disposed) return;
			const message = error?.message ?? String(error);
			// 预备期（解析模型 / 等并发空位）里用户点中止，异常会冒到这里。那是用户动作，
			// 不是模型失败：算进 failStreak 会连点三次就冒「连续失败 3 次，请换模型」，
			// 把排障方向带偏。
			// 只认文案里的「被中止」：`holdUntilManual` 只是「用户手动重开前别自动派」的
			// 标记，它可能来自上一轮的中止；拿它当判据会把「没有可用的审查模型」这类
			// 真实错误也吞成「用户中止」，日志里连原因都不剩。
			const userAbort = /被中止|用户中止/u.test(message);
			// 准备阶段的中止已经在 `dispatch` 里处理掉并 return 了（见那里的注释）。
			if (userAbort && !inflight.has(gate.rootSessionId)) return;
			gate.phase = 'failed';
			gate.lastError = message;
			// 派遣前的失败（没有可用模型 / 找不到 agent / provider 起不来）走的是这条
			// 路径，以前只记状态、不计失败数：下一次空闲原样重试，日志随空闲次数线性增长，
			// 用户看到的是一遍遍同样的报错。这里接上已有的退避逻辑（并发限制除外）。
			if (!/并发已满/u.test(message)) {
				gate.failStreak = (gate.failStreak ?? 0) + 1;
			}
			touch(gate);
			pushLog(`派遣失败：${gate.lastError}${gate.failStreak >= 3 ? `（连续失败 ${gate.failStreak} 次，已暂停自动派遣，请检查设置或模型后手动「立即审查」）` : ''}`);
		});
	};

	// ------------------------------------------------------------------ 事件入口

	const onToolExecuted = (exec, failed = false) => {
		const info = readToolExecution(exec);
		if (!info) return;
		if (!isWriteTool(info.name)) return;
		// 宿主对抛错/被拒的工具同样会走这个监听器（"thrown tools still reach this
		// waterfall as errors"）。失败的 write / edit / apply_patch 一个字节都没落地：
		// 沙箱拒绝、补丁任一 hunk 不匹配整份被拒、edit 的 old_string 不存在。
		// 把它们记成「本轮改动」会凭空触发审查，awaiting-fix 阶段还会白烧一轮复审，
		// 连续几次就走到 blocked，而代码其实一行没动。
		if (failed) {
			// `apply_patch` 是「按顺序执行、遇到第一个失败即停、不回滚」：多文件补丁里
			// 第 2 个文件 hunk 不匹配时，第 1 个文件其实已经写进磁盘了。整体当成
			// 「没有文件被改动」会静默漏掉这批改动 —— 用 mtime 认一下谁刚落地。
			// 用根会话的闸门：拿子会话 id 新建的闸门既没有 cwd，又会留下一张空卡片。
			//
			// 只对补丁类工具做这个启发式：`edit` 的 old_string 不匹配、`write` 被沙箱拒绝
			// 都是一个字节没落地的原子失败，硬去 stat 只会把「刚才恰好改过同一文件」
			// 误记成本轮改动。判据是参数里出现了补丁文本键。
			// `extractPaths` 同时吃「对象里带补丁文本键」和「参数本身就是补丁字符串」两种形状；
			// 这里只认对象型，字符串型补丁的多文件部分落地就会被误判成原子失败（第 23 轮 P2-2）。
			// 字符串型的补丁参数只可能是补丁本身（`apply_patch` 直接吃整段文本）。这里必须
			// 认出补丁文本的形状再采信：`write` / `edit` 把内容放在字符串里时，它们的失败
			// 是原子失败，硬去 stat 只会把「刚才恰好改过同一文件」误记成本轮改动
			// （第 24 轮 P2-15）。
			const patchLike = typeof info.input === 'string'
				? /^\*\*\* Begin Patch/mu.test(info.input) || /^diff --git /mu.test(info.input)
				: PATCH_TEXT_KEYS.some((key) => typeof info.input?.[key] === 'string');
			const failedRoot = rootSessionOf(info.sessionId);
			const failedGate = patchLike ? gateOf(failedRoot) : undefined;
			if (failedGate) ensureCwd(failedGate, info.sessionId);
			const landed = failedGate
				? extractPaths(info.input).filter((file) => {
					const stat = statOf(failedGate, file);
					if (!stat) return false;
					return Math.abs(now() - Number(stat.at)) <= LANDED_WINDOW_MS;
				})
				: [];
			if (landed.length > 0) {
				noteWrite(info.sessionId, landed);
				pushLog(`工具 ${info.name} 报错退出，但补丁已部分落地：记录了 ${landed.length} 个文件`);
				return;
			}
			const key = `${info.name}!failed`;
			if (!warnedTools.has(key)) {
				warnedTools.add(key);
				pushLog(`工具 ${info.name} 调用失败（isError / error / ok:false），这次没有文件被改动，不计入审查`);
			}
			return;
		}
		const files = extractPaths(info.input);
		// 写得进去、却抠不出路径 = 闸门看不见这次改动。宁可吵一句，也不要静默漏审。
		if (files.length === 0) {
			const key = `${info.name}`;
			if (!warnedTools.has(key)) {
				warnedTools.add(key);
				pushLog(`工具 ${info.name} 是写文件的，但没解析出文件路径（本批次不计入审查）`);
			}
			return;
		}
		noteWrite(info.sessionId, files);
	};

	const onSubagentStart = (info) => {
		if (!info?.id || !info?.parentSessionId) return;
		parents.set(String(info.id), String(info.parentSessionId));
	};

	const onSubagentEnd = (info) => {
		if (!info?.id || !info?.parentSessionId) return;
		parents.set(String(info.id), String(info.parentSessionId));
		// 自己派的审查员结束：由 dispatch 里的 await 收尾，这里绝不能触发下一轮。
		// 条目必须在这里就删掉：审查员每轮都会新建会话，不删就是随轮次线性增长的泄漏，
		// 而 rootSessionOf 每次都要遍历 parents。
		if (reviewerIds.has(String(info.id))) {
			parents.delete(String(info.id));
			reviewerIds.delete(String(info.id));
			return;
		}
		// 重载期间失去父级的子会话会自建闸门：这里把它名下的改动搬回根闸门，别让它们留在
		// 一个再也不会有人 idle 的会话上。
		const childId = String(info.id);
		parents.delete(childId);
		const childGate = gates.get(childId);
		// 子会话名下根本没有闸门 → 这个子 agent 没写过（或被判为没写）文件：只读调研、
		// 别的插件派的 agent 都属于这一类。先 `gateOf(root)` 再判的话，每次都会给主会话
		// 建一张 dirty 为空、phase 停在 idle 的「待命」卡片，攒满 40 张挤掉真正在跑的闸门
		// （第 22 轮 P2-2）。
		const root = rootSessionOf(String(info.parentSessionId));
		if (!childGate || childId === root) return;
		const gate = gateOf(root);
		for (const file of childGate.dirty) addDirty(gate, file);
		if (childGate.fromSubagent) gate.fromSubagent = true;
		if (childGate.dirty.size > 0) gate.dirtyAt = Math.max(gate.dirtyAt, childGate.dirtyAt);
		gates.delete(childId);
		pushLog(`把 ${childGate.dirty.size} 个误记到子会话的改动搬回主会话闸门`);
		touch(gate);
		// 不在这里派发：等主 agent 这一轮结束（它可能还要接着改），避免审到半成品。
		if (gate.dirty.size > 0) pushLog('子 agent 完成写入，等主 agent 本轮结束后审查');
	};

	const onAgentStatus = (payload) => {
		const agent = payload?.agent;
		const status = payload?.status;
		const sessionId = agent?.id ?? agent?.sessionId ?? agent?.session?.id;
		if (!sessionId) return;
		const id = String(sessionId);
		if (parents.has(id)) return; // 子 agent 的空闲与本闸门无关。
		// 审查员自己也会 idle。它通常能在 parents 里查到（subagent/start 记的），
		// 但宿主对 maintenance 类激活不发 subagent/start：漏了这一行就会给审查员
		// 新建一个永远没人处理的空闸门，还顺手写进状态文件。
		if (reviewerIds.has(id)) return;
		// 收尾后（已在 finally 里摘掉）迟到的 idle 同样不能建闸门。
		if (recentReviewerIds.includes(id)) return;
		// 记录根会话是否正在跑：打开「本会话开启审查」时用它判断能不能立刻派审查
		// （正在生成中的回合不能抢跑，等 idle 再说）。只记根会话，审查员/子 agent 在上面已排除。
		if (status === 'running') {
			runningSessions.add(id);
			return;
		}
		if (status === 'idle') runningSessions.delete(id);
		if (status !== 'idle') return;
		// 没有闸门 = 这个会话本轮一个文件都没写、也没手动点过审查，没有任何状态可推进。
		// 旧实现无条件 `gateOf(id)`，每个空闲会话都会留下一个空闸门（上限 40 个），
		// 设置页把它们全渲染成「待命」卡片，`emptyGates` 空态几乎不出现（第 20 轮 P2-5）。
		if (!gates.has(id)) return;
		const gate = gateOf(id);
		if (inflight.has(id)) return;
		const prefs = readPrefs(ctx);
		if (!prefs.enabled) return;
		// 本会话没有打开「本会话开启审查」：不自动派任何审查（开关默认关闭）。
		if (!sessionReview.has(id)) return;
		// 空闲事件很频繁，而 journal 是同步磁盘写（还在宿主主线程上）。
		// 闸门没事可做时不留痕，免得每次轮询都付一次 mkdir + stat + append。
		if (gate.dirty.size > 0 || gate.findings.length > 0 || gate.phase === 'awaiting-fix') {
			journal('idle', { sessionId: id, phase: gate.phase, dirty: gate.dirty.size, fromSubagent: gate.fromSubagent });
		}

		if (gate.phase === 'awaiting-fix') {
			// 纵深防护：`awaiting-fix` 分支原本不看这个标记，于是「预备期中止」把 phase
			// 写成 awaiting-fix 后，下一次 idle 会绕开用户的中止直接重派。
			if (gate.holdUntilManual) return;
			if (!prefs.autoRecheck) return;
			if (gate.dirty.size === 0) {
				// 「没改就重审」会得到一模一样的报告。但 shell 类工具（sed -i / git apply /
				// 代码生成器）改文件时插件看不见路径，所以这里再问一次磁盘：
				// 上一轮送审的文件 mtime/size 变了，就说明主 agent 确实改过，继续复审。
				const touched = changedSinceScope(gate);
				const kept = prefs.reviewScope === 'all' ? touched : touched.filter((file) => isCodeFile(file));
				for (const file of kept) addDirty(gate, file);
				if (kept.length === 0) return;
				pushLog(`检测到 ${kept.length} 个文件在磁盘上被改动（shell / 外部工具），继续复审`);
			}
			const wait = RECHECK_COOLDOWN_MS - (now() - gate.lastReviewAt);
			if (wait > 0) {
				// 冷却期里的空闲不能直接丢掉：主 agent 可能刚改完就空闲，等下一次会话事件
				// 可能要很久，闸门会一直停在「待修改」。登记一次补发即可。
				clearTimeout(gate.recheckTimer);
				gate.recheckTimer = setTimeout(() => {
					gate.recheckTimer = undefined;
					if (disposed) return;
					// 冷却期里用户可能已经关掉自动复审 / 会话开关 / 全局开关：到点必须重新读一遍，
					// 不能凭登记时的旧状态派发（第 3 轮 P2-1）。
					const live = readPrefs(ctx);
					if (!live.enabled || !live.autoRecheck) return;
					if (!sessionReview.has(gate.rootSessionId)) return;
					if (gate.holdUntilManual || gate.phase !== 'awaiting-fix') return;
					maybeDispatch(gate);
				}, wait + 20);
				pushLog(`复审冷却中，${Math.ceil(wait / 1000)} 秒后自动复审`);
				return;
			}
			pushLog('主 agent 已修改，开始复审');
			maybeDispatch(gate);
			return;
		}
		// 轮次用尽的闸门只接受手动「立即审查」，不再自动派 —— 否则改一行就多审一轮，
		// 永远突破 maxRounds 也永远停不下来。
		if (gate.phase === 'blocked') {
			if (!gate.blockedNotified) {
				gate.blockedNotified = true;
				pushLog('轮次已用尽，不再自动派遣；需要时请手动「立即审查」');
			}
			return;
		}
		// 用户点过「中止」：不再自动重派（那等于把用户的中止意图撤销掉），
		// 只有手动「立即审查」才会清掉这个标记。
		if (gate.holdUntilManual) return;
		if (gate.phase === 'idle' || gate.phase === 'passed' || gate.phase === 'failed') {
			if (gate.dirty.size === 0) {
				// 工具事件只覆盖 write/edit/apply_patch 这类带路径的调用；主 agent 用
				// `win_bash` / `sed -i` / `git apply` / 代码生成器改文件时插件看不到路径。
				// 上一轮（passed / failed）留过 scope 快照，这里按 mtime+size 再问一次磁盘。
				if (gate.phase === 'idle' || gate.scopeStat.size === 0) {
					if (!gate.shellHintNotified) {
						gate.shellHintNotified = true;
						pushLog('没有记录到工具层面的写文件调用；shell / 外部工具的改写目前不在首轮检测范围，可在设置页手动「立即审查」');
					}
					return;
				}
				const touched = changedSinceScope(gate);
				const kept = prefs.reviewScope === 'all' ? touched : touched.filter((file) => isCodeFile(file));
				for (const file of kept) addDirty(gate, file);
				if (kept.length === 0) return;
				pushLog(`检测到 ${kept.length} 个文件在磁盘上被改动（shell / 外部工具），开始新一轮审查`);
			}
			// 模型持续不吐 JSON / 持续超时：不能每轮空闲都再烧一次（单轮最长 20 分钟，团队模式 ×3）。
			// 停手并让人看见原因，手动「立即审查」会重置计数。
			if ((gate.failStreak ?? 0) >= 3) {
				if (!gate.failStreakNotified) {
					gate.failStreakNotified = true;
					pushLog(`连续 ${gate.failStreak} 轮没有拿到可用结论，已暂停自动复审；最近一次原因：${gate.lastError ?? '未知'}。请换模型或在设置页手动「立即审查」`);
				}
				return;
			}
			// 触发只看两件事：① 主 agent 这一轮已经结束（上面 status === 'idle'）；
			// ② 本轮有还没审过的改动。代码是谁写的（主 agent 自己、还是它派的子 agent）
			// 默认不作为条件 —— 闸门守的是「交付前」，不是「谁动的笔」。
			// 只有在设置里把 triggerScope 改成 'subagent' 时，才额外要求改动来自子 agent。
			if (prefs.triggerScope === 'subagent' && !gate.fromSubagent) return;
			maybeDispatch(gate);
		}
	};

	// ------------------------------------------------------------------ 路由

	const stateFor = (sessionId) => {
		const rank = (gate) => (gate.dirty.size + gate.findings.length > 0 ? 1 : 0);
		// 每次空闲都会刷新 updatedAt，纯时间倒序会让「刚 idle 的空闸门」把有待审文件的闸门挤出前 20。
		const all = [...gates.values()].sort((a, b) => rank(b) - rank(a) || b.updatedAt - a.updatedAt);
		const scoped = sessionId ? all.filter((gate) => gate.rootSessionId === sessionId || gate.rootSessionId === rootSessionOf(sessionId)) : all;
		const rootId = sessionId ? (rootSessionOf(sessionId) ?? sessionId) : undefined;
		const prefs = readPrefs(ctx);
		return {
			ok: true,
			serverTime: now(),
			ns: settingsNamespace(ctx),
			// 当前会话的「本会话开启审查」开关（缺省 false）。没写过一个文件、还没有闸门的
			// 会话也有这一项：面板要能在第一轮之前就把开关打开。
			session: rootId ? { sessionId: String(sessionId), rootSessionId: rootId, enabled: sessionReview.has(rootId) } : undefined,
			prefs: {
				enabled: prefs.enabled,
				team: prefs.team,
				provider: prefs.provider,
				model: prefs.model,
				reasoningEffort: prefs.reasoningEffort,
				blockOn: prefs.blockOn,
				maxRounds: prefs.maxRounds,
				autoRecheck: prefs.autoRecheck,
				triggerScope: prefs.triggerScope,
				reviewScope: prefs.reviewScope,
				promptChars: prefs.prompt.length,
			},
			inflight: [...inflight.keys()],
			log: log.slice(-MAX_LOG),
			// 只投影前 20 个闸门（`MAX_GATES` 是 40），不告诉前端总数的话，
			// 被挤掉的会话在设置页里凭空消失，用户会以为插件没记录（第 21 轮 P2-4）。
			gateTotal: scoped.length,
			gates: scoped.slice(0, 20).map((gate) => ({
				rootSessionId: gate.rootSessionId,
				sessionEnabled: sessionReview.has(gate.rootSessionId),
				phase: gate.phase,
				round: gate.round,
				attemptedRound: gate.attemptedRound ?? 0,
				maxRounds: gate.maxRounds,
				blockOn: gate.blockOn,
				counts: gate.counts,
				dirtyTotal: gate.dirty.size,
				dirtyFiles: [...gate.dirty].slice(0, 80),
				scope: gate.scope,
				model: gate.model,
				lastError: gate.lastError,
				lastReviewAt: gate.lastReviewAt,
				updatedAt: gate.updatedAt,
				// 预备期（解析模型 / 等并发空位）也要算「进行中」：否则头部入口不显示进度，
				// 中止按钮也点不动，用户只能看着「上一轮状态」发呆。
				inflight: inflight.has(gate.rootSessionId) || pending.has(gate.rootSessionId),
				// UI 要能说明两件事：这个闸门是不是被「中止」暂停了，
				// 以及待审清单有没有被落盘（重载后还能不能接着审）。
				holdUntilManual: gate.holdUntilManual === true,
				stateFile: STATE_FILE,
				scopeStatSize: gate.scopeStat ? gate.scopeStat.size : 0,
				// 实时清单也要投影：`normalizeFindings` 允许 detail/suggestion 各 2000 字符、
				// 最多 120 条，头部入口 1.5 秒一次、设置页 2 秒一次的轮询都原样拿走它，
				// 一轮长报告就能把每次轮询抬到几百 KB，而且每次都在宿主主线程上同步
				// JSON.stringify（第 21 轮 P2-2）。`detail` 留 600 字够 UI 展示。
				// 与持久化、UI 的 60 条上限对齐：超过 60 条的条目只保留总数，
				// 不再把正文塞进每次轮询（第 3 轮 P2-3）。
				findingsTotal: gate.findings.length,
				findings: gate.findings.slice(0, 60).map((item) => ({
					id: item.id,
					severity: item.severity,
					status: item.status,
					file: item.file,
					line: item.line,
					title: item.title,
					detail: typeof item.detail === 'string' ? item.detail.slice(0, 600) : undefined,
					// 截断位必须由服务端给：客户端拿到的已经是切过的字符串，按长度反推永远只能靠猜
					// （历史轮次截 300、实时清单截 600、suggestion 两处都截 300，一个阈值不可能都对，第 27 轮 P1-1）。
					detailTruncated: typeof item.detail === 'string' && item.detail.length > 600,
					// 与 detail 同一份截断预算：UI 有「建议」一行，不投影就永远渲染不出来
					// （第 23 轮 P2-3，审查员 agent-38）。
					suggestion: typeof item.suggestion === 'string' ? item.suggestion.slice(0, 300) : undefined,
					suggestionTruncated: typeof item.suggestion === 'string' && item.suggestion.length > 300,
					previous: item.previous,
				})),
				records: gate.records.slice(-MAX_RECORDS_PER_GATE).map((record) => ({
					id: record.id,
					round: record.round,
					at: record.at,
					team: record.team,
					phase: record.error ? 'failed' : 'done',
					files: record.files,
					model: record.model,
					counts: record.counts,
					verdict: record.verdict,
					// 「判了 fail 但问题全在不阻断等级」与「复审补录了几条未核对」，前端要看得到：
					// 否则历史轮次显示 fail、徽章显示已放行，用户无从判断谁对。
					nonBlockingOnly: record.nonBlockingOnly === true,
					carried: record.carried ?? 0,
					stopReason: record.stopReason,
					error: record.error,
					durationMs: record.durationMs,
					// 历史轮次的 findings 只投影展示要用的字段：detail/suggestion 各可达 2000 字符，
					// 8 轮 × 120 条 × 两个字段会让 1.5 秒一次的轮询变成数 MB 的载荷。
					// 优先用落盘时记下的全量总数（重载后 record.findings 只剩前 60 条）。
					findingsTotal: typeof record.findingsTotal === 'number' ? record.findingsTotal : (record.findings ?? []).length,
					findings: (record.findings ?? []).slice(0, 60).map((item) => ({
						id: item.id,
						severity: item.severity,
						status: item.status,
						file: item.file,
						line: item.line,
						title: item.title,
						// detail 截断保留：用户要能看到「为什么错」，但整段 2000 字符会让轮询载荷失控。
						detail: typeof item.detail === 'string' ? item.detail.slice(0, 300) : undefined,
						detailTruncated: typeof item.detail === 'string' && item.detail.length > 300,
						suggestion: typeof item.suggestion === 'string' ? item.suggestion.slice(0, 300) : undefined,
						suggestionTruncated: typeof item.suggestion === 'string' && item.suggestion.length > 300,
					})),
					// 插件重载后 record.reports 会被清空（serializeGate 只留字符数），
					// 这时再输出内存里的长度会让 UI 显示「查看原文」却点不出内容；
					// 回退到落盘的 reportChars，配合 handleReport 读文件兜底（第 24 轮 P2-3）。
					reportChars: record.reports?.length
						? record.reports.map((text) => text.length)
						: Array.isArray(record.reportChars) ? record.reportChars : [],
				})),
			})),
		};
	};

	/**
	 * 读请求体，并挡掉跨站「简单请求」。
	 *
	 * 三个写路由（settings / run / abort）都能改设置、能烧配额派 agent，但 `request.json()`
	 * 不看 content-type：任何页面都能用 `mode:'no-cors'` 发一个 `text/plain` 的 POST
	 * （简单请求不触发预检，还能带 cookie），被这里当成正常 JSON 指令执行。
	 * 所以：类型必须是 application/json，且带了 Sec-Fetch-Site 时必须同源。
	 */
	const readJson = async (request) => {
		const site = request.headers.get('sec-fetch-site');
		if (site && site !== 'same-origin' && site !== 'none') throw new Error('跨站请求被拒绝。');
		const type = String(request.headers.get('content-type') ?? '').toLowerCase();
		if (!type.startsWith('application/json')) throw new Error('请求体必须是 application/json。');
		try {
			return await request.json();
		} catch {
			return {};
		}
	};

	/** 把 readJson 的拒绝变成可回给前端的 403，而不是一条 500。 */
	const readJsonSafe = async (request) => {
		try {
			return { body: await readJson(request) };
		} catch (error) {
			return { error: error?.message ?? '请求体不合法。' };
		}
	};

	const handleSettings = async (request) => {
		if (request.method === 'GET') {
			const prefs = readPrefs(ctx);
			return Response.json({
				ok: true,
				ns: settingsNamespace(ctx),
				values: {
					enabled: prefs.enabled,
					provider: prefs.provider,
					model: prefs.model,
					reasoningEffort: prefs.reasoningEffort,
					team: prefs.team,
					blockOn: prefs.blockOnText,
					maxRounds: prefs.maxRounds,
					prompt: prefs.prompt,
					autoRecheck: prefs.autoRecheck,
					triggerScope: prefs.triggerScope,
					reviewScope: prefs.reviewScope,
				},
				defaults: { ...DEFAULTS },
				catalog: await loadCatalog(),
			});
		}

		const parsed = await readJsonSafe(request);
		if (parsed.error) return Response.json({ ok: false, error: parsed.error }, { status: 403 });
		const body = parsed.body;
		if (body === null || typeof body !== 'object' || Array.isArray(body)) {
			return Response.json({ ok: false, error: '请求体必须是 JSON 对象。' }, { status: 400 });
		}
		if (body.patch !== undefined && body.patch !== null && (typeof body.patch !== 'object' || Array.isArray(body.patch))) {
			return Response.json({ ok: false, error: 'patch 必须是 JSON 对象。' }, { status: 400 });
		}
		const patch = body.patch && typeof body.patch === 'object' ? body.patch : body;
		const next = {};
		// 三个开关只接受真正的布尔值：以前用 Boolean(...) 强转，字符串 'false' 会被存成 true，
		// 与 readPrefs 的 boolOf（只认 true/false）口径不一致（第 5 轮 P2-5）。
		for (const flag of ['enabled', 'team', 'autoRecheck']) {
			if (patch[flag] === undefined) continue;
			if (typeof patch[flag] !== 'boolean') {
				return Response.json({ ok: false, error: `${flag} 必须是布尔值。` }, { status: 400 });
			}
			next[flag] = patch[flag];
		}
		if (patch.triggerScope !== undefined) next.triggerScope = parseTriggerScope(patch.triggerScope);
		if (patch.reviewScope !== undefined) next.reviewScope = parseReviewScope(patch.reviewScope);
		if (patch.provider !== undefined) next.provider = String(patch.provider ?? '').trim().slice(0, 120);
		if (patch.model !== undefined) next.model = String(patch.model ?? '').trim().slice(0, 160);
		if (patch.reasoningEffort !== undefined) next.reasoningEffort = String(patch.reasoningEffort ?? '').trim().slice(0, 60);
		if (patch.blockOn !== undefined) next.blockOn = parseBlockOn(patch.blockOn).join(',');
		if (patch.maxRounds !== undefined) next.maxRounds = clampInt(patch.maxRounds, 1, 6, DEFAULTS.maxRounds);
		if (patch.prompt !== undefined) {
			const prompt = String(patch.prompt ?? '');
			if (prompt.length > 24000) return Response.json({ ok: false, error: '提示词太长（上限 24000 字符）。' }, { status: 400 });
			next.prompt = prompt.trim().length > 0 ? prompt : DEFAULTS.prompt;
		}
		if (Object.keys(next).length === 0) return Response.json({ ok: false, error: '没有可保存的设置项。' }, { status: 400 });

		const settings = service('settings');
		const ns = settingsNamespace(ctx);
		if (!settings || !ns) return Response.json({ ok: false, error: '设置服务不可用。' }, { status: 500 });
		try {
			await settings.update(ns, next);
		} catch (error) {
			return Response.json({ ok: false, error: describeSettingsFailure(error, ns) }, { status: 500 });
		}
		// 目录只取决于宿主配置，与本插件保存的开关/轮次/提示词无关：前端每个复选框
		// onChange 都会 save，这里再清缓存就等于把 60 秒 TTL 作废，勾一下重拉一遍全部
		// 供应商的模型列表（第 24 轮 P2-2）。
		const prefs = readPrefs(ctx);
		if (!prefs.enabled || !prefs.autoRecheck) {
			// 自动复审被关掉 / 全局关闭后，冷却期内已登记的定时器不能再派发（第 3 轮 P2-1）。
			for (const item of gates.values()) {
				if (item.recheckTimer) {
					clearTimeout(item.recheckTimer);
					item.recheckTimer = undefined;
				}
			}
		}
		return Response.json({
			ok: true,
			ns,
			values: {
				enabled: prefs.enabled,
				provider: prefs.provider,
				model: prefs.model,
				reasoningEffort: prefs.reasoningEffort,
				team: prefs.team,
				blockOn: prefs.blockOnText,
				maxRounds: prefs.maxRounds,
				prompt: prefs.prompt,
				autoRecheck: prefs.autoRecheck,
				triggerScope: prefs.triggerScope,
				reviewScope: prefs.reviewScope,
			},
			// POST 也必须回 defaults：前端 setSettings(data) 会整份替换，
			// 少了这个字段「填入默认提示词」按钮拿到的就是空串，编辑框被清空。
			defaults: { ...DEFAULTS },
			catalog: await loadCatalog(),
		});
	};

	/**
	 * 切换某个会话的「本会话开启审查」开关（默认关闭）。
	 *
	 * - 打开：清掉「中止后暂停」与连续失败计数（重新打开就是用户明确要审）；
	 *   若主 agent 此刻空闲、全局开关打开且还有没审过的改动，立刻派一轮。
	 * - 关闭：后续不再自动审查，历史结果与待审清单保留；正在跑（或还在预备期）的
	 *   这一轮立即收掉，不能再把这一轮的报告投回来。
	 */
	const handleSession = async (request) => {
		const parsed = await readJsonSafe(request);
		if (parsed.error) return Response.json({ ok: false, error: parsed.error }, { status: 403 });
		const body = parsed.body;
		const sessionId = String(body?.sessionId ?? '');
		if (!sessionId) return Response.json({ ok: false, error: '缺少 sessionId。' }, { status: 400 });
		const enabled = body?.enabled === true;
		const rootSessionId = rootSessionOf(sessionId);
		const gate = gates.get(rootSessionId);
		if (enabled) {
			sessionReview.set(rootSessionId, true);
			if (gate) {
				gate.holdUntilManual = false;
				gate.failStreak = 0;
				gate.failStreakNotified = false;
				touch(gate);
			}
			// 撤销旧的取消意愿（第 1 轮 P2-5）：关闭后立刻重新开启时，最后一次用户意图是「开」。
			// 若旧轮次还在预备期：它要么继续跑完（本轮正常收尾），要么已经按中止退出、
			// 由 dispatch 的 finally 按 retryAfterPending 补发（第 1 轮 P2-4）。
			pendingAbort.delete(rootSessionId);
			if (pending.has(rootSessionId)) retryAfterPending.add(rootSessionId);
			persist();
			pushLog('已开启本会话审查：本会话交付前将自动审查');
			const prefs = readPrefs(ctx);
			// 开关关闭期间 onAgentStatus 直接 return，awaiting-fix 分支里的磁盘比对（shell / 外部工具
			// 改写）从未跑过；重新打开时 dirty 可能为空，这里补一次，否则这批改修改永远等不到复审。
			if (gate && gate.dirty.size === 0 && gate.scopeStat && gate.scopeStat.size > 0) {
				const touched = changedSinceScope(gate);
				const kept = prefs.reviewScope === 'all' ? touched : touched.filter((file) => isCodeFile(file));
				for (const file of kept) addDirty(gate, file);
				if (kept.length > 0) {
					touch(gate);
					pushLog(`检测到 ${kept.length} 个文件在磁盘上被改动（shell / 外部工具），继续复审`);
				}
			}
			// 会话是否正在生成：优先问宿主活着的 Agent（插件中途重载后 runningSessions 可能是空的），
			// 拿不到再退回事件维护的集合。正在生成就不抢跑，等这一轮结束的 idle 再派。
			const liveAgent = resolveAgent(service('agents'), rootSessionId);
			const busyNow = runningSessions.has(rootSessionId) || liveAgent?.status === 'running';
			if (
				gate
				&& gate.dirty.size > 0
				&& gate.phase !== 'blocked'
				&& !busyNow
				&& !inflight.has(rootSessionId)
				&& !pending.has(rootSessionId)
				&& prefs.enabled
				&& (prefs.triggerScope !== 'subagent' || gate.fromSubagent)
			) {
				maybeDispatch(gate);
			}
		} else {
			sessionReview.delete(rootSessionId);
			if (gate) {
				if (gate.recheckTimer !== undefined) {
					clearTimeout(gate.recheckTimer);
					gate.recheckTimer = undefined;
				}
				touch(gate);
			}
			if (pending.has(rootSessionId)) pendingAbort.set(rootSessionId, pendingToken.get(rootSessionId) ?? 0);
			const entry = inflight.get(rootSessionId);
			if (entry) {
				try {
					entry.controller.abort(new Error('用户关闭了本会话审查'));
				} catch {
					// ignore
				}
			}
			persist();
			pushLog('已关闭本会话审查：后续不再自动审查，历史结果与待审清单保留');
		}
		const current = gates.get(rootSessionId);
		return Response.json({
			ok: true,
			rootSessionId,
			sessionEnabled: enabled,
			gate: current ? { rootSessionId: current.rootSessionId, phase: current.phase, dirtyFiles: [...current.dirty].slice(0, 80) } : null,
		});
	};

	const handleRun = async (request) => {
		const parsed = await readJsonSafe(request);
		if (parsed.error) return Response.json({ ok: false, error: parsed.error }, { status: 403 });
		const body = parsed.body;
		const sessionId = String(body?.sessionId ?? '');
		if (!sessionId) return Response.json({ ok: false, error: '缺少 sessionId。' }, { status: 400 });
		const rootSessionId = rootSessionOf(sessionId);
		// 开关默认关闭：本会话没开启审查时，手动触发也不派（先打开开关再点）。
		if (!sessionReview.has(rootSessionId)) {
			return Response.json({ ok: false, error: '本会话尚未开启审查：请先在会话右上角的「交付前审查」面板里打开「本会话开启审查」。' }, { status: 409 });
		}
		const gate = gateOf(rootSessionId);
		if (inflight.has(gate.rootSessionId)) {
			return Response.json({ ok: false, error: '本轮审查还在进行，等它结束。' }, { status: 409 });
		}
		// 派遣的「预备期」（解析模型 / 等并发空位）里还没登记 inflight，
		// 这期间点「立即审查」以前会返回 ok 然后被 dispatch 静默跳过 —— 前端表现为点了没反应。
		if (pending.has(gate.rootSessionId)) {
			return Response.json({ ok: false, error: '正在准备本轮审查（解析模型 / 等并发空位），请稍候再点。' }, { status: 409 });
		}
		// 手动触发是用户明确的意图：清掉「中止后暂停」与连续失败计数。
		gate.holdUntilManual = false;
		gate.failStreak = 0;
		if (body?.reset === true) {
			gate.findings = [];
			gate.counts = emptyCounts();
			gate.round = 0;
			gate.attemptedRound = 0;
			gate.phase = 'idle';
			gate.lastError = undefined;
			gate.partial = false;
			gate.cycleResetPending = false;
			gate.blockedNotified = false;
			gate.failStreakNotified = false;
		}
		maybeDispatch(gate, { force: true });
		return Response.json({ ok: true, rootSessionId: gate.rootSessionId });
	};

	/**
	 * 按需取某一轮的报告原文。
	 * 报告全文不进 `state`：设置页 2 秒、头部 1.5 秒各轮询一次，把几十份两万字的报告
	 * 塞进每次响应会白烧带宽（最坏每次约 3MB），而 UI 平时并不读它。
	 */
	const handleReport = async (request) => {
		const url = new URL(request.url);
		const sessionId = String(url.searchParams.get('sessionId') ?? '');
		const reviewId = String(url.searchParams.get('id') ?? '');
		if (!reviewId) return Response.json({ ok: false, error: '缺少 id。' }, { status: 400 });
		const all = sessionId
			? [...gates.values()].filter((gate) => gate.rootSessionId === rootSessionOf(sessionId))
			: [...gates.values()];
		let found = null;
		for (const gate of all) {
			const record = gate.records.find((row) => row.id === reviewId);
			if (!record) continue;
			found = record;
			if (Array.isArray(record.reports) && record.reports.length > 0) {
				return Response.json({ ok: true, id: reviewId, round: record.round, reports: record.reports });
			}
		}
		// 插件重载后 `record.reports` 已被清空（状态文件只留字符数），但解析失败时
		// `saveReport()` 早把全文写到了 `reports/<id>.txt`。旧实现只查内存，于是
		// 界面上那个「查看原文」按钮在重载后既点不开也不报错 —— 用户失去唯一的排障入口
		// （第 24 轮 P2-3）。这里按同一个清洗规则拼出文件名，读不到才 404。
		// 文件兜底必须在上面那份闸门集合里找到对应记录：内存里 reports 被清空是重载后
		// 的正常形态（只剩 reportChars），记录本身仍在闸门里；找不到说明这个 id 不属于
		// 请求指定的会话，不能拿它去读别处的原文（第 30 轮 P2-3）。
		if (!found) return Response.json({ ok: false, error: '找不到这一轮报告。' }, { status: 404 });
		const text = readReportFile(reviewId);
		if (text === undefined) return Response.json({ ok: false, error: '找不到这一轮报告。' }, { status: 404 });
		return Response.json({ ok: true, id: reviewId, round: found?.round ?? null, reports: [text] });
	};

	const handleAbort = async (request) => {
		const parsed = await readJsonSafe(request);
		if (parsed.error) return Response.json({ ok: false, error: parsed.error }, { status: 403 });
		const body = parsed.body;
		const sessionId = String(body?.sessionId ?? '');
		const rootSessionId = rootSessionOf(sessionId);
		const entry = inflight.get(rootSessionId);
		if (!entry) {
			// 还在预备期（解析模型 / 等并发空位）：没有 controller 可 abort，
			// 登记意愿让 runReview 过完当前 await 就退出。旧实现这里直接 404，
			// 用户看到的是「点了没反应」，而预备期最长有 90 秒。
			if (pending.has(rootSessionId)) {
				pendingAbort.set(rootSessionId, pendingToken.get(rootSessionId) ?? 0);
				// 中止必须「停住」，不能只掐掉这一次：否则本轮以 failed 收尾、dirty 保留，
				// 下一次空闲会立刻重派，用户看到的是「失败」徽章和又一次派遣，
				// 得再点一次中止才真停下。与 inflight 分支保持一致。
				const preparing = gateOf(rootSessionId);
				preparing.holdUntilManual = true;
				touch(preparing);
				pushLog('已登记中止：本轮还在准备阶段，解析完模型就会退出');
				return Response.json({ ok: true, rootSessionId, stage: 'preparing', pending: true, holdUntilManual: true });
			}
			return Response.json({ ok: false, error: '这个会话没有进行中的审查。' }, { status: 404 });
		}
		// 中止 ≠ 失败重试：标记成「暂停到手动触发」，否则主 agent 下一次 idle
		// 就会把同一批文件再派一轮，用户的中止等于没点。
		const gate = gateOf(rootSessionId);
		gate.holdUntilManual = true;
		touch(gate);
		try {
			entry.controller.abort(new Error('用户中止'));
		} catch {
			// ignore
		}
		return Response.json({ ok: true, holdUntilManual: true });
	};

	const handleEfforts = async (request) => {
		const url = new URL(request.url);
		const provider = String(url.searchParams.get('provider') ?? '');
		const model = String(url.searchParams.get('model') ?? '');
		const llm = service('llm');
		if (!llm || !provider || !model) return Response.json({ ok: true, efforts: [], defaultEffort: undefined });
		try {
			const info = await llm.resolveModelInfo(provider, model);
			return Response.json({
				ok: true,
				efforts: info?.reasoning?.efforts ?? [],
				defaultEffort: info?.reasoning?.defaultEffort,
				contextWindow: info?.context?.contextWindow,
			});
		} catch (error) {
			return Response.json({ ok: false, error: error?.message ?? String(error), efforts: [] }, { status: 500 });
		}
	};

	return {
		readPrefs: () => readPrefs(ctx),
		stateFor,
		handleSettings,
		handleCatalog: async () => Response.json({ ok: true, catalog: await loadCatalog() }),
		handleState: (request) => {
			const url = new URL(request.url);
			const sessionId = url.searchParams.get('sessionId') ?? undefined;
			return Response.json(stateFor(sessionId ?? undefined));
		},
		handleRun,
		handleSession,
		handleAbort,
		handleReport,
		handleEfforts,
		onToolExecuted,
		onSubagentStart,
		onSubagentEnd,
		onAgentStatus,
		dispose: () => {
			// 卸载保护（第 1 轮 P1-2）：先置标志，再落最后一份状态。
			// `persistNow()` 本身不看 disposed（它就是卸载路径要写的那一次），
			// 而 touch / persist / pushLog / 各异步回调都会被这个标志拦住。
			disposed = true;
			if (persistTimer !== undefined) {
				clearTimeout(persistTimer);
				persistTimer = undefined;
			}
			// 卸载前把最新状态落盘：宿主的插件重载就是走这条路径，
			// 少了这一步，「装个新版本」就等于「把待审清单扔掉」。
			persistNow();
			for (const gate of gates.values()) {
				if (gate.recheckTimer !== undefined) {
					clearTimeout(gate.recheckTimer);
					gate.recheckTimer = undefined;
				}
			}
			// 预备期的轮次没有 controller 可 abort：登记中止意愿（按各自 token）。
			for (const id of pending) pendingAbort.set(id, pendingToken.get(id) ?? 0);
			for (const entry of inflight.values()) {
				try {
					entry.controller.abort(new Error('插件卸载'));
				} catch {
					// ignore
				}
			}
			inflight.clear();
		},
	};
}
