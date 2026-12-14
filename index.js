/**
 * dsh-review-gate — Host half.
 *
 * 一个「交付前独立代码审查闸门」：
 *
 * 1. 主会话派出子 agent 写代码（write / edit / apply_patch …）→ 插件记录「谁改了哪些文件」；
 * 2. 主会话这一轮跑完（Agent 转 idle）→ 插件用设置页里选定的模型，`provider: 'spawn'`
 *    另派一个**独立上下文**的审查 agent（不是 fork，不复用主会话对话），按 P0/P1/P2 出报告；
 * 3. 报告以 `delivery: 'parent'` 原生投递给主 agent，作为它修改的依据；
 * 4. 主 agent 改完后这一轮结束 → 插件自动复审（带上一轮问题清单 + fixed/open/unverified 状态），
 *    直到没有 open 的 P0/P1（放行）或达到 maxRounds（阻塞）；
 * 5. 全程状态放在内存里，通过 `/api/review-gate/*` 路由暴露给设置页与 composer 入口。
 *
 * 与其他审查不冲突的硬约定：不 interrupt、不 selectModel 别人、不写别人的会话；
 * 派遣前用 `subagents.capacityOf()` 看余量，不够就等（不抢占）；自己的审查子会话 id
 * 记在 reviewerIds 里，永远不会触发下一轮审查。
 *
 * @module dsh-review-gate
 */

import z from '@deepseek-ai/schemastery';
import { appendFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PROMPT, RECHECK_BLOCK, REPORT_CONTRACT } from './prompt-default.mjs';

/**
 * 本地流水账：插件在 Host 进程里跑，UI 的 `/api/review-gate/*` 需要浏览器鉴权，
 * 排障时（尤其是「为什么没触发」）直接看这个文件最快。超过 512KB 就整份重写。
 */
const JOURNAL_PATH = join(dirname(fileURLToPath(import.meta.url)), 'review-gate.journal.jsonl');

/** 写一行流水账；失败静默（不能让日志拖垮审查）。 */
function journal(kind, data) {
	try {
		if (statSync(JOURNAL_PATH, { throwIfNoEntry: false })?.size > 512 * 1024) writeFileSync(JOURNAL_PATH, '');
		appendFileSync(JOURNAL_PATH, `${JSON.stringify({ at: new Date().toISOString(), kind, ...data })}\n`, 'utf8');
	} catch {
		// 只读安装目录 / 磁盘满 都会走到这里，忽略。
	}
}

/** 设置命名空间：settings 服务按 loader row 的**短 id**查表。 */
const NS_FALLBACK = 'dsh-review-gate';

/** 浏览器半边使用的路由前缀。 */
const SETTINGS_PATH = '/api/review-gate/settings';
const MODELS_PATH = '/api/review-gate/catalog';
const EFFORTS_PATH = '/api/review-gate/efforts';
const STATE_PATH = '/api/review-gate/state';
const RUN_PATH = '/api/review-gate/run';
const ABORT_PATH = '/api/review-gate/abort';

/** 独立上下文 provider：`dsh-subagent-spawn-in-process` 的默认注册名。 */
const SPAWN_PROVIDER = 'spawn';

/** 写文件的工具名（小写归一化后比较）。 */
const WRITE_TOOLS = new Set([
	'write',
	'write_file',
	'create_file',
	'createfile',
	'edit',
	'edit_file',
	'multi_edit',
	'multiedit',
	'apply_patch',
	'applypatch',
	'patch',
	'notepad_write',
]);

/** 每轮最多带进提示词的文件数，防止提示词爆炸。 */
const MAX_PROMPT_FILES = 40;

/** 单轮审查超时。 */
const REVIEW_TIMEOUT_MS = 20 * 60 * 1000;

/** 容量不足时的退避。 */
const CAPACITY_WAIT_MS = 2500;
const CAPACITY_MAX_WAIT_MS = 90 * 1000;

/** 两轮之间最小间隔：主 agent 改完后可能连续触发多次 idle。 */
const RECHECK_COOLDOWN_MS = 15 * 1000;

/** 目录/状态保留上限（内存）。 */
const MAX_GATES = 40;
const MAX_RECORDS_PER_GATE = 8;
const MAX_LOG = 60;

const SEVERITIES = ['P0', 'P1', 'P2'];

/**
 * 设置页可写的字段。**每个字段都必须 `.volatile()`**：settings 服务只把 volatile
 * 字段投影成可写表单，非 volatile 的字段会被当成「部署配置」拒写。
 */
export const Config = z.object({
	/** 交付前审查总开关。 */
	enabled: z.boolean().volatile(),
	/** 审查模型供应商；空 = 自动取目录里第一个。 */
	provider: z.string().volatile(),
	/** 审查模型；空 = 自动取该供应商第一个。 */
	model: z.string().volatile(),
	/** 推理等级；空 = 模型默认。 */
	reasoningEffort: z.string().volatile(),
	/** 智能体团队协作：并行派 3 名审查员（逻辑/安全/UI）。 */
	team: z.boolean().volatile(),
	/** 阻断等级，逗号分隔，默认 P0,P1。 */
	blockOn: z.string().volatile(),
	/** 最多复审轮数。 */
	maxRounds: z.number().volatile(),
	/** 审查提示词模板。 */
	prompt: z.string().volatile(),
	/** 修改后自动复审。 */
	autoRecheck: z.boolean().volatile(),
	/** 触发范围：'any' = 只要本轮结束时有未审改动就审（谁写的都审，默认）；'subagent' = 只审子 agent 写的。 */
	triggerScope: z.string().volatile(),
});

/** 默认值：读不到活配置时用它，也是设置页「恢复默认」的目标。 */
const DEFAULTS = Object.freeze({
	enabled: true,
	provider: '',
	model: '',
	reasoningEffort: '',
	team: false,
	blockOn: 'P0,P1',
	maxRounds: 3,
	prompt: DEFAULT_PROMPT,
	autoRecheck: true,
	triggerScope: 'any',
});

/** 只有 connection 是硬依赖：路由挂在浏览器连接通道上。 */
export const inject = ['connection'];

const clampInt = (value, min, max, fallback) => {
	const n = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, Math.round(n)));
};

const boolOf = (value, fallback) => (typeof value === 'boolean' ? value : fallback);

const strOf = (value, fallback) => (typeof value === 'string' ? value : fallback);

/** 归一化阻断等级集合。 */
function parseBlockOn(text) {
	const parts = String(text ?? '')
		.split(/[,\s]+/u)
		.map((part) => part.trim().toUpperCase())
		.filter((part) => SEVERITIES.includes(part));
	return parts.length > 0 ? [...new Set(parts)] : ['P0', 'P1'];
}

/** 读活配置：`fiber.entry.options.config` 是当前行配置，而不是激活快照。 */
function readPrefs(ctx) {
	const live = ctx.fiber?.entry?.options?.config ?? {};
	const pick = (key) => (live?.[key] === undefined || live?.[key] === null ? DEFAULTS[key] : live[key]);
	const prompt = String(pick('prompt') ?? '').trim();
	return {
		enabled: boolOf(pick('enabled'), DEFAULTS.enabled),
		provider: String(pick('provider') ?? '').trim(),
		model: String(pick('model') ?? '').trim(),
		reasoningEffort: String(pick('reasoningEffort') ?? '').trim(),
		team: boolOf(pick('team'), DEFAULTS.team),
		blockOn: parseBlockOn(pick('blockOn')),
		blockOnText: parseBlockOn(pick('blockOn')).join(','),
		maxRounds: clampInt(pick('maxRounds'), 1, 6, DEFAULTS.maxRounds),
		prompt: prompt.length > 0 ? prompt : DEFAULTS.prompt,
		autoRecheck: boolOf(pick('autoRecheck'), DEFAULTS.autoRecheck),
		triggerScope: parseTriggerScope(pick('triggerScope')),
	};
}

/** 'any'（默认）＝只看「本轮有无未审改动」；'subagent' ＝额外要求改动来自子 agent。 */
function parseTriggerScope(value) {
	const text = String(value ?? '').trim().toLowerCase();
	if (text === 'subagent' || text === 'agent' || text === 'child') return 'subagent';
	return 'any';
}

/** 设置命名空间：短 id，否则 settings.update 会报 `No configurable plugin entry`。 */
function settingsNamespace(ctx) {
	const entry = ctx.fiber?.entry;
	const shortId = entry?.options?.id;
	if (typeof shortId === 'string' && shortId.length > 0) return shortId;
	const reported = ctx.get('profileContext')?.entryId;
	if (typeof reported === 'string' && reported.length > 0) {
		const parts = reported.split(':');
		return parts[parts.length - 1];
	}
	return NS_FALLBACK;
}

/** 把 settings 服务的内部拒绝翻译成设置页能显示的话。 */
function describeSettingsFailure(error, ns) {
	const detail = error?.message ?? '未知错误';
	if (detail.includes('No configurable plugin entry')) {
		return `保存失败：当前运行的插件还没有可写配置项，请重启 DeepSeek Harness 后重试。（${ns}）`;
	}
	if (detail.includes('has no volatile fields')) {
		return '保存失败：插件配置没有声明可写字段（插件缺陷）。';
	}
	if (error?.code === 'SETTINGS_CONFLICT' || detail.includes('revision')) {
		return '设置已在别处被修改，请关闭面板重开后再试。';
	}
	return `保存失败：${detail}`;
}

/** 从 ContentBlock[] 里抽出纯文本。 */
function textOf(blocks) {
	if (!Array.isArray(blocks)) return '';
	return blocks
		.map((block) => {
			if (typeof block === 'string') return block;
			if (block && typeof block.text === 'string') return block.text;
			if (block && block.type === 'text' && typeof block.content === 'string') return block.content;
			return '';
		})
		.join('\n')
		.trim();
}

/**
 * 从审查报告里取结构化结论。
 *
 * 第一优先是结尾的 ```json 块；但如果模型把 JSON 裸着写在正文里、或者用四个反引号
 * 包起来，围栏就匹配不到——这时退化成「从后往前找能配平的 JSON 对象」，否则闸门会把
 * 一份满是 P0 的报告误判成「通过」。
 */
function extractJsonBlock(text) {
	if (typeof text !== 'string') return undefined;
	const blocks = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gu)];
	for (let i = blocks.length - 1; i >= 0; i -= 1) {
		const raw = blocks[i][1].trim();
		try {
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === 'object') return parsed;
		} catch {
			// 不是合法 JSON：继续往前找。
		}
	}
	// 兜底：正文里裸露的对象（只认看起来像审查结论的那些）。
	const anchors = ['"findings"', '"verdict"', '"reviewId"'];
	let from = text.length;
	for (let attempt = 0; attempt < 24; attempt += 1) {
		let anchor = -1;
		for (const needle of anchors) anchor = Math.max(anchor, text.lastIndexOf(needle, from));
		if (anchor < 0) break;
		let start = text.lastIndexOf('{', anchor);
		while (start >= 0) {
			const candidate = sliceBalancedObject(text, start);
			if (candidate) {
				try {
					const parsed = JSON.parse(candidate);
					if (parsed && typeof parsed === 'object' && (parsed.findings !== undefined || parsed.verdict !== undefined)) return parsed;
				} catch {
					// 继续往前缩。
				}
			}
			start = text.lastIndexOf('{', start - 1);
		}
		from = anchor - 1;
		if (from <= 0) break;
	}
	return undefined;
}

/** 从 start 处的 `{` 起，按括号配平切出一个候选对象（跳过字符串内的括号）。 */
function sliceBalancedObject(text, start) {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i += 1) {
		const ch = text[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === '\\') escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			continue;
		}
		if (ch === '{') depth += 1;
		else if (ch === '}') {
			depth -= 1;
			if (depth === 0) return text.slice(start, i + 1);
		}
	}
	return undefined;
}

/** 把 findings 归一化成 UI/闸门都能用的形状。 */
function normalizeFindings(list) {
	if (!Array.isArray(list)) return [];
	const out = [];
	for (const item of list) {
		if (!item || typeof item !== 'object') continue;
		const severity = String(item.severity ?? '').toUpperCase();
		if (!SEVERITIES.includes(severity)) continue;
		const status = ['fixed', 'open', 'unverified'].includes(String(item.status ?? ''))
			? String(item.status)
			: 'open';
		out.push({
			id: String(item.id ?? `${severity}-${out.length + 1}`),
			severity,
			status,
			file: String(item.file ?? ''),
			line: clampInt(item.line, 0, 1_000_000, 0),
			title: String(item.title ?? item.detail ?? '').slice(0, 300),
			detail: String(item.detail ?? '').slice(0, 2000),
			suggestion: String(item.suggestion ?? '').slice(0, 2000),
			previous: item.previous === undefined ? undefined : String(item.previous),
		});
		if (out.length >= 120) break;
	}
	return out;
}

/** 统计 open/unverified 的严重度计数。 */
function countOpen(findings) {
	const counts = { P0: 0, P1: 0, P2: 0 };
	for (const item of findings) {
		if (item.status === 'fixed') continue;
		counts[item.severity] = (counts[item.severity] ?? 0) + 1;
	}
	return counts;
}

/** 把「工具调用参数」里可能的文件路径抠出来。 */
function extractPaths(input) {
	const paths = new Set();
	const consider = (value) => {
		if (typeof value !== 'string') return;
		const trimmed = value.trim();
		if (trimmed.length === 0 || trimmed.length > 400) return;
		paths.add(trimmed);
	};
	let args = input;
	if (typeof args === 'string') {
		try {
			args = JSON.parse(args);
		} catch {
			for (const match of String(input).matchAll(/"(?:file_path|filePath|path|filename|file)"\s*:\s*"([^"]+)"/gu)) {
				consider(match[1]);
			}
			return [...paths];
		}
	}
	if (args && typeof args === 'object') {
		for (const key of ['file_path', 'filePath', 'path', 'filename', 'file', 'target', 'targetPath']) {
			consider(args[key]);
		}
		for (const key of ['files', 'paths', 'changes']) {
			const value = args[key];
			if (Array.isArray(value)) {
				for (const item of value) consider(typeof item === 'string' ? item : item?.path ?? item?.file);
			}
		}
	}
	return [...paths];
}

/** 从工具执行对象里读工具名 / 会话 id / 参数（宿主内部形状有多个版本，逐个兜底）。 */
function readToolExecution(exec) {
	if (!exec || typeof exec !== 'object') return undefined;
	const sessionId = exec.agent?.id ?? exec.agent?.session?.id ?? exec.sessionId ?? exec.session?.id;
	const name = String(exec.tool?.name ?? exec.call?.name ?? exec.name ?? exec.toolName ?? '').toLowerCase();
	const input = exec.call?.arguments ?? exec.arguments ?? exec.input ?? exec.tool?.input ?? exec.tool?.arguments;
	if (!sessionId || name.length === 0) return undefined;
	return { sessionId: String(sessionId), name, input };
}

/** 用 root 会话 id 取 Agent 对象。 */
function resolveAgent(agents, sessionId) {
	if (!agents || !sessionId) return undefined;
	try {
		const direct = agents.get?.(sessionId);
		if (direct) return direct;
	} catch {
		// fall through
	}
	try {
		for (const agent of agents.list?.() ?? []) {
			const id = agent?.id ?? agent?.sessionId ?? agent?.session?.id;
			if (String(id) === sessionId) return agent;
		}
	} catch {
		// fall through
	}
	return undefined;
}

/** 渲染提示词。 */
function renderPrompt({ template, reviewId, round, previousFindings, cwd, files, focus }) {
	const fileList = files.length > 0 ? files.map((file) => `- ${file}`).join('\n') : '（插件未捕获到具体文件，见下方检索指引）';
	const scopeHint = files.length > 0
		? ''
		: '插件没有拿到文件清单，请自己定位本轮改动：先 `git status --porcelain` / `git diff --stat`，没有 git 就按最近修改时间（如 `ls -lt`）找，然后只审查你定位到的这些文件，并在报告里写出你实际审了哪些文件。';
	const recheck = Array.isArray(previousFindings) && previousFindings.length > 0
		? RECHECK_BLOCK
			.replaceAll('{{prevRound}}', String(Math.max(1, round - 1)))
			.replaceAll('{{previousFindings}}', JSON.stringify(previousFindings.map((item) => ({
				id: item.id,
				severity: item.severity,
				status: item.status,
				file: item.file,
				line: item.line,
				title: item.title,
				detail: item.detail,
				suggestion: item.suggestion,
			})), null, 2))
		: '';
	const mode = recheck.length > 0 ? '复审' : '首轮全量审查';
	const modeLine = recheck.length > 0
		? '上一轮报告已经由主 agent 修改过，你要确认修复是否真的落地，并重新全量过一遍，别只看旧问题。'
		: '主 agent 刚派子 agent 写完代码，你要在交付前把问题挑出来。';
	return template
		.replaceAll('{{reviewId}}', reviewId)
		.replaceAll('{{round}}', String(round))
		.replaceAll('{{mode}}', mode)
		.replaceAll('{{modeLine}}', modeLine)
		.replaceAll('{{cwd}}', cwd ?? '(未知，按工作区根目录)')
		.replaceAll('{{fileCount}}', String(files.length))
		.replaceAll('{{files}}', fileList)
		.replaceAll('{{scopeHint}}', scopeHint)
		.replaceAll('{{dimensionFocus}}', focus ?? '')
		.replaceAll('{{recheckBlock}}', recheck)
		.replaceAll('{{reportContract}}', REPORT_CONTRACT.replaceAll('{{reviewId}}', reviewId).replaceAll('{{round}}', String(round)));
}

/** 团队协作时三名审查员的维度侧重。 */
const TEAM_FOCUS = [
	'> 本次为**智能体团队协作**审查，你是其中一员，只负责这一组维度：**代码逻辑、功能实现完整性、BUG 与边界**。安全与 UI 由另外两名审查员负责，不要重复展开；但若你在自己的维度里同时发现明确的安全/UI 缺陷，照样报出来。',
	'> 本次为**智能体团队协作**审查，你是其中一员，只负责这一组维度：**安全（注入/鉴权/越权/密钥/依赖/文件与网络边界）、性能与资源**。逻辑与 UI 由另外两名审查员负责，不要重复展开；但若你在自己的维度里同时发现明确的逻辑/UI 缺陷，照样报出来。',
	'> 本次为**智能体团队协作**审查，你是其中一员，只负责这一组维度：**UI 与可用性（结构/状态流/样式布局/可访问性/空态错误态/i18n）、可维护性与测试缺口**。逻辑与安全由另外两名审查员负责，不要重复展开；但若你在自己的维度里同时发现明确的逻辑/安全缺陷，照样报出来。',
];

/** 状态里的时间戳字段统一毫秒。 */
const now = () => Date.now();

/**
 * 闸门引擎：所有可变状态都在这个闭包里，随插件卸载一起消失。
 */
function createEngine(ctx) {
	const gates = new Map();
	const parents = new Map();
	const reviewerIds = new Set();
	const inflight = new Map();
	const log = [];

	const service = (key) => {
		try {
			return ctx.get(key);
		} catch {
			return undefined;
		}
	};

	const pushLog = (text) => {
		log.push({ at: now(), text });
		if (log.length > MAX_LOG) log.shift();
		journal('log', { text });
	};

	const rootOf = (sessionId) => {
		let cursor = sessionId;
		for (let i = 0; i < 32 && parents.has(cursor); i += 1) cursor = parents.get(cursor);
		return cursor;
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
				dirtyAt: 0,
				fromSubagent: false,
				scope: [],
				findings: [],
				counts: { P0: 0, P1: 0, P2: 0 },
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
				const oldest = [...gates.values()].sort((a, b) => a.updatedAt - b.updatedAt)[0];
				if (oldest && oldest.rootSessionId !== rootSessionId) gates.delete(oldest.rootSessionId);
			}
		}
		gate.updatedAt = now();
		return gate;
	};

	const touch = (gate) => {
		gate.updatedAt = now();
	};

	// ------------------------------------------------------------------ 记录写入

	const noteWrite = (sessionId, files) => {
		if (!sessionId || files.length === 0) return;
		const root = rootOf(sessionId);
		const gate = gateOf(root);
		if (reviewerIds.has(sessionId)) return;
		let added = 0;
		for (const file of files) {
			if (!gate.dirty.has(file)) {
				gate.dirty.add(file);
				added += 1;
			}
		}
		gate.dirtyAt = now();
		// 只有「主 agent 派出去的 agent」写入，才自动开闸；主 agent 自己边写边改不算交付，
		// 否则每轮对话都会被审一遍。手动「立即审查」不受这个限制。
		if (sessionId !== root) gate.fromSubagent = true;
		touch(gate);
		if (added > 0) pushLog(`${sessionId === root ? '主会话' : '子 agent'} 写入 ${added} 个文件`);
	};

	// ------------------------------------------------------------------ 模型选择

	let catalogCache;

	/**
	 * 宿主的 llm 面在不同版本里有的返回 Promise、有的直接返回数组/对象。
	 * 统一按「可能同步也可能异步」调用，并且失败只记日志不抛。
	 */
	const settle = async (thunk, fallback, label) => {
		try {
			const value = await thunk();
			return value === undefined || value === null ? fallback : value;
		} catch (error) {
			pushLog(`${label}失败：${error?.message ?? String(error)}`);
			return fallback;
		}
	};

	const loadCatalog = async () => {
		if (catalogCache && now() - catalogCache.at < 60_000) return catalogCache.value;
		const llm = service('llm');
		if (!llm) {
			pushLog('模型服务不可用：宿主没有暴露 llm 服务，自动选择无法读取模型目录');
			return [];
		}
		const rawProviders = await settle(() => llm.listProviders(), [], '读取供应商列表');
		const providers = Array.isArray(rawProviders)
			? rawProviders
			: Array.isArray(rawProviders?.providers)
				? rawProviders.providers
				: [];
		const rows = [];
		for (const provider of providers) {
			const rawModels = await settle(() => llm.listModels(provider.id), [], `读取 ${provider.id} 的模型列表`);
			const models = Array.isArray(rawModels) ? rawModels : Array.isArray(rawModels?.models) ? rawModels.models : [];
			rows.push({
				id: provider.id,
				name: provider.name ?? provider.id,
				models: (models ?? []).map((model) => ({ id: model.id ?? model.name, name: model.name ?? model.id })),
			});
		}
		catalogCache = { at: now(), value: rows };
		pushLog(`模型目录：${rows.length} 个供应商、${rows.reduce((sum, row) => sum + row.models.length, 0)} 个模型`);
		return rows;
	};

	/**
	 * 取当前会话正在用的模型路由。
	 *
	 * `agent.model.current()` 是宿主自己的真相来源（`@deepseek-ai/dsh-subagent` 的
	 * `parentAgentOptionsForDelegation` 就是 `{ ...parent.options, ...parent.model.current() }`）；
	 * 后两条是给形状差异留的兜底，取不到就返回 undefined 让调用方退回目录首项。
	 */
	const sessionRouteOf = (agent) => {
		if (!agent) return undefined;
		const readers = [
			() => agent.model?.current?.(),
			() => agent.model,
			() => agent.options,
			() => agent.agentOptions,
		];
		for (const read of readers) {
			let route;
			try {
				route = read();
			} catch {
				route = undefined;
			}
			if (!route || typeof route !== 'object') continue;
			const provider = typeof route.provider === 'string' ? route.provider.trim() : '';
			const model = typeof route.model === 'string' ? route.model.trim() : '';
			if (provider.length === 0 || model.length === 0) continue;
			return {
				provider,
				model,
				reasoningEffort: typeof route.reasoningEffort === 'string' ? route.reasoningEffort : undefined,
			};
		}
		return undefined;
	};

	const resolveRoute = async (prefs, agent) => {
		const llm = service('llm');
		if (!llm) return undefined;
		const sessionRoute = sessionRouteOf(agent);
		let provider = prefs.provider;
		let model = prefs.model;
		let auto = false;
		let source = '设置';
		// 自动选择：优先跟随当前会话正在用的模型，而不是目录里的第一个。
		if (!provider || !model) {
			auto = true;
			if (sessionRoute && (!provider || sessionRoute.provider === provider)) {
				provider = provider || sessionRoute.provider;
				model = model || sessionRoute.model;
				source = '跟随本会话模型';
			} else {
				const catalog = await loadCatalog();
				const hit = catalog.find((row) => row.id === provider) ?? catalog[0];
				provider = provider || hit?.id || '';
				model = model || hit?.models?.[0]?.id || '';
				source = sessionRoute ? `目录首项（会话模型 ${sessionRoute.provider}/${sessionRoute.model} 与所选供应商不同）` : '目录首项（读不到会话模型）';
				if (!sessionRoute) pushLog('读不到本会话当前模型（agent.model.current() 不可用），本次退回模型目录首项');
			}
		}
		if (!provider || !model) return undefined;
		let efforts = [];
		try {
			const info = await llm.resolveModelInfo(provider, model);
			efforts = info?.reasoning?.efforts ?? [];
		} catch {
			efforts = [];
		}
		// 用户明确选了等级才覆盖；否则跟随会话模型自己的等级（同一路由时它就是父会话的等级）。
		const wanted = prefs.reasoningEffort || (auto ? sessionRoute?.reasoningEffort : undefined) || undefined;
		const effort = wanted && efforts.some((item) => item.id === wanted) ? wanted : undefined;
		return { provider, model, reasoningEffort: effort, auto, efforts, source };
	};

	// ------------------------------------------------------------------ 派遣

	const waitForCapacity = async (agent, controller) => {
		const subagents = service('subagents');
		if (!subagents?.capacityOf) return true;
		const deadline = now() + CAPACITY_MAX_WAIT_MS;
		while (now() < deadline) {
			if (controller.signal.aborted) return false;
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
			if (running < Math.max(1, limit - 1)) return true;
			await new Promise((resolve) => setTimeout(resolve, CAPACITY_WAIT_MS));
		}
		return false;
	};

	const finalizeRound = (gate, record) => {
		gate.records.push(record);
		if (gate.records.length > MAX_RECORDS_PER_GATE) gate.records.splice(0, gate.records.length - MAX_RECORDS_PER_GATE);
		gate.lastReviewAt = now();
		gate.lastError = record.error;

		const findings = record.findings;
		gate.findings = findings;
		gate.counts = record.counts;
		gate.scope = record.files;
		gate.model = record.model;
		gate.round = record.round;

		if (record.stopReason !== 'completed') {
			gate.phase = 'failed';
		} else {
			const blocking = gate.blockOn.some((severity) => (record.counts[severity] ?? 0) > 0);
			if (!blocking) {
				gate.phase = 'passed';
				// 放行但保留这一轮的非阻断问题（例如 P2），UI 上还能看到，方便顺手清掉；
				// 下一批改动开始时 dispatch 会把它清空，不会污染新闸门。
			} else if (record.round >= gate.maxRounds) {
				gate.phase = 'blocked';
			} else {
				gate.phase = 'awaiting-fix';
			}
		}
		// 只清掉「这一轮真正审过」的脏标记：审查期间主 agent 新写的文件要留到下一轮。
		for (const file of record.reviewedDirty ?? []) gate.dirty.delete(file);
		touch(gate);
		pushLog(`第 ${record.round} 轮完成：${gate.phase}（P0=${record.counts.P0} P1=${record.counts.P1} P2=${record.counts.P2}）`);
	};

	/**
	 * 派一轮审查。`reason` 只用于日志与 UI；真正的判定在 finalizeRound。
	 */
	const dispatch = async (gate, options = {}) => {
		if (inflight.has(gate.rootSessionId)) return;
		const prefs = readPrefs(ctx);
		if (!prefs.enabled && !options.force) return;

		// 新一轮还是复审：由「上一轮是否留下 open 问题」决定，而不是靠主 agent 声明。
		const isRecheck = gate.findings.length > 0 && gate.phase !== 'passed';
		if (!isRecheck && gate.phase === 'passed') {
			// 上一轮已放行，这一批是新的改动：开新闸门。
			gate.findings = [];
			gate.counts = { P0: 0, P1: 0, P2: 0 };
			gate.round = 0;
		}
		const round = Math.max(1, gate.round + 1);
		const subagents = service('subagents');
		const agents = service('agents');
		if (!subagents?.startActivation) throw new Error('宿主没有提供 subagents 服务，无法派遣独立审查 agent。');

		const agent = resolveAgent(agents, gate.rootSessionId);
		if (!agent) throw new Error('找不到主会话的 Agent 对象，无法把它作为审查结果的父级。');

		const route = await resolveRoute(prefs, agent);
		if (!route) {
			const catalog = await loadCatalog();
			const detail = catalog.length === 0
				? '读不到任何供应商/模型'
				: `目录里有 ${catalog.length} 个供应商，但没解析出可用模型`;
			throw new Error(`没有可用的审查模型（${detail}）。自动选择会跟随本会话模型；也可以在「设置 → 交付前审查」里手动选模型。`);
		}

		const files = [...gate.dirty].slice(0, MAX_PROMPT_FILES).map((file) => file.replaceAll('\\', '/'));
		const reviewId = `rg-${round}-${Math.random().toString(36).slice(2, 7)}`;
		const reviewedDirty = new Set(gate.dirty);
		const controller = new AbortController();
		inflight.set(gate.rootSessionId, { controller, reviewId });
		gate.phase = 'reviewing';
		gate.isRecheck = isRecheck;
		gate.blockOn = prefs.blockOn;
		gate.maxRounds = prefs.maxRounds;
		gate.updatedAt = now();
		pushLog(
			`第 ${round} 轮派遣：${route.provider}/${route.model}` +
			`${route.reasoningEffort ? ` · ${route.reasoningEffort}` : ''}` +
			`${route.auto ? `（自动：${route.source}）` : ''}` +
			`${prefs.team ? '（团队协作 ×3）' : ''}，${files.length} 个文件`,
		);

		const startedAt = now();
		const teamCount = prefs.team ? 3 : 1;
		const activations = [];

		try {
			const enough = await waitForCapacity(agent, controller);
			if (!enough) throw new Error('宿主并发已满（不抢占其他 agent 的资源），本轮跳过；主 agent 下次空闲时会再试。');

			for (let index = 0; index < teamCount; index += 1) {
				const text = renderPrompt({
					template: prefs.prompt,
					reviewId: teamCount > 1 ? `${reviewId}-${index + 1}` : reviewId,
					round,
					previousFindings: gate.findings,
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
			}
			// 已经派出去才算消化完这批改动；失败时会保留标记，下次 idle 还能重试。
			gate.fromSubagent = false;

			const timer = setTimeout(() => controller.abort(new Error('审查超时')), REVIEW_TIMEOUT_MS);
			let results;
			try {
				results = await Promise.all(activations.map((activation) => activation.result));
			} finally {
				clearTimeout(timer);
			}

			const reports = results.map((result) => textOf(result?.output));
			const findings = [];
			const seen = new Set();
			let verdict = 'unknown';
			let stopReason = 'completed';
			let parsedCount = 0;
			for (const [index, result] of results.entries()) {
				if (result?.stopReason && result.stopReason !== 'completed') stopReason = result.stopReason;
				const parsed = extractJsonBlock(reports[index]);
				if (parsed) parsedCount += 1;
				const list = normalizeFindings(parsed?.findings);
				if (String(parsed?.verdict ?? '').toLowerCase() === 'pass') verdict = 'pass';
				for (const item of list) {
					const key = `${item.severity}|${item.file}|${item.line}|${item.title}`;
					if (seen.has(key)) continue;
					seen.add(key);
					findings.push(item);
				}
			}
			const counts = countOpen(findings);
			// 解析失败绝不放行：宁可把这一轮标成 unparsed 让人去看原文，也不能把一份
			// 满是 P0 的报告当成「通过」。
			const hasText = reports.some((report) => report.trim().length > 0);
			if (parsedCount === 0) {
				verdict = hasText ? 'unparsed' : stopReason === 'completed' ? 'empty' : 'unknown';
			} else if (findings.length > 0) {
				verdict = counts.P0 + counts.P1 > 0 ? 'fail' : verdict === 'pass' ? 'pass' : 'fail';
			} else if (verdict === 'unknown') {
				verdict = 'pass';
			}
			if (verdict === 'unparsed') {
				pushLog(`第 ${round} 轮报告无法解析成结论（原文 ${reports.map((report) => report.length).join('/')} 字符），已阻止放行`);
			}

			finalizeRound(gate, {
				id: reviewId,
				round,
				team: prefs.team,
				files,
				reviewedDirty: [...reviewedDirty],
				model: { provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort, auto: route.auto, source: route.source },
				counts,
				verdict,
				findings,
				stopReason: verdict === 'unparsed' ? 'error' : stopReason,
				error: verdict === 'unparsed' ? '审查报告已返回，但没找到可解析的结论 JSON 块；请查看原文并在设置里确认提示词包含 {{reportContract}}。' : undefined,
				durationMs: now() - startedAt,
				reports,
				at: startedAt,
			});
		} catch (error) {
			const message = error?.message ?? String(error);
			finalizeRound(gate, {
				id: reviewId,
				round,
				team: prefs.team,
				files,
				reviewedDirty: [],
				model: { provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort, auto: route.auto, source: route.source },
				counts: { P0: 0, P1: 0, P2: 0 },
				verdict: 'unknown',
				findings: [],
				stopReason: 'error',
				error: message,
				durationMs: now() - startedAt,
				reports: [],
				at: startedAt,
			});
			gate.phase = 'failed';
			pushLog(`第 ${round} 轮失败：${message}`);
		} finally {
			for (const activation of activations) {
				try {
					await activation.dispose?.();
				} catch {
					// 已结束的激活对象可能不允许 dispose，忽略。
				}
			}
			inflight.delete(gate.rootSessionId);
			touch(gate);
		}
	};

	const maybeDispatch = (gate, options = {}) => {
		if (inflight.has(gate.rootSessionId)) return;
		const prefs = readPrefs(ctx);
		if (!prefs.enabled && !options.force) return;
		if (gate.dirty.size === 0 && gate.findings.length === 0 && !options.force) return;
		void dispatch(gate, options).catch((error) => {
			gate.phase = 'failed';
			gate.lastError = error?.message ?? String(error);
			touch(gate);
			pushLog(`派遣失败：${gate.lastError}`);
		});
	};

	// ------------------------------------------------------------------ 事件入口

	const onToolExecuted = (exec) => {
		const info = readToolExecution(exec);
		if (!info) return;
		if (!WRITE_TOOLS.has(info.name)) return;
		const files = extractPaths(info.input);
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
		if (reviewerIds.has(String(info.id))) return;
		const root = rootOf(String(info.parentSessionId));
		const gate = gateOf(root);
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
		if (status !== 'idle') return;
		const gate = gateOf(id);
		if (inflight.has(id)) return;
		const prefs = readPrefs(ctx);
		if (!prefs.enabled) return;
		journal('idle', { sessionId: id, phase: gate.phase, dirty: gate.dirty.size, fromSubagent: gate.fromSubagent });

		if (gate.phase === 'awaiting-fix') {
			if (!prefs.autoRecheck) return;
			if (now() - gate.lastReviewAt < RECHECK_COOLDOWN_MS) return;
			if (gate.dirty.size === 0) return; // 没改就重审会得到一模一样的报告，没有意义。
			pushLog('主 agent 已修改，开始复审');
			maybeDispatch(gate);
			return;
		}
		if (gate.phase === 'idle' || gate.phase === 'passed' || gate.phase === 'blocked' || gate.phase === 'failed') {
			if (gate.dirty.size === 0) return;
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
		const all = [...gates.values()].sort((a, b) => b.updatedAt - a.updatedAt);
		const scoped = sessionId ? all.filter((gate) => gate.rootSessionId === sessionId || gate.rootSessionId === rootOf(sessionId)) : all;
		const prefs = readPrefs(ctx);
		return {
			ok: true,
			serverTime: now(),
			ns: settingsNamespace(ctx),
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
				promptChars: prefs.prompt.length,
			},
			inflight: [...inflight.keys()],
			log: log.slice(-MAX_LOG),
			gates: scoped.slice(0, 20).map((gate) => ({
				rootSessionId: gate.rootSessionId,
				phase: gate.phase,
				round: gate.round,
				maxRounds: gate.maxRounds,
				blockOn: gate.blockOn,
				counts: gate.counts,
				dirtyFiles: [...gate.dirty].slice(0, 80),
				scope: gate.scope,
				model: gate.model,
				lastError: gate.lastError,
				lastReviewAt: gate.lastReviewAt,
				updatedAt: gate.updatedAt,
				inflight: inflight.has(gate.rootSessionId),
				findings: gate.findings,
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
					stopReason: record.stopReason,
					error: record.error,
					durationMs: record.durationMs,
					findings: record.findings,
					reports: record.reports?.map((text) => text.slice(0, 20000)),
				})),
			})),
		};
	};

	const readJson = async (request) => {
		try {
			return await request.json();
		} catch {
			return {};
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
				},
				defaults: { ...DEFAULTS },
				catalog: await loadCatalog(),
			});
		}

		const body = await readJson(request);
		const patch = body?.patch && typeof body.patch === 'object' ? body.patch : body;
		const next = {};
		if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
		if (patch.team !== undefined) next.team = Boolean(patch.team);
		if (patch.autoRecheck !== undefined) next.autoRecheck = Boolean(patch.autoRecheck);
		if (patch.triggerScope !== undefined) next.triggerScope = parseTriggerScope(patch.triggerScope);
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
		catalogCache = undefined;
		const prefs = readPrefs(ctx);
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
			},
			catalog: await loadCatalog(),
		});
	};

	const handleRun = async (request) => {
		const body = await readJson(request);
		const sessionId = String(body?.sessionId ?? '');
		if (!sessionId) return Response.json({ ok: false, error: '缺少 sessionId。' }, { status: 400 });
		const gate = gateOf(rootOf(sessionId));
		if (inflight.has(gate.rootSessionId)) {
			return Response.json({ ok: false, error: '本轮审查还在进行，等它结束。' }, { status: 409 });
		}
		if (body?.reset === true) {
			gate.findings = [];
			gate.counts = { P0: 0, P1: 0, P2: 0 };
			gate.round = 0;
			gate.phase = 'idle';
		}
		maybeDispatch(gate, { force: true });
		return Response.json({ ok: true, rootSessionId: gate.rootSessionId });
	};

	const handleAbort = async (request) => {
		const body = await readJson(request);
		const sessionId = String(body?.sessionId ?? '');
		const entry = inflight.get(rootOf(sessionId));
		if (!entry) return Response.json({ ok: false, error: '这个会话没有进行中的审查。' }, { status: 404 });
		try {
			entry.controller.abort(new Error('用户中止'));
		} catch {
			// ignore
		}
		return Response.json({ ok: true });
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
		handleAbort,
		handleEfforts,
		onToolExecuted,
		onSubagentStart,
		onSubagentEnd,
		onAgentStatus,
		dispose: () => {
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

/**
 * 插件入口。
 * @param ctx - 插件上下文。
 */
export function apply(ctx) {
	const engine = createEngine(ctx);
	const prefs = engine.readPrefs();
	journal('apply', { ns: settingsNamespace(ctx), enabled: prefs.enabled, provider: prefs.provider, model: prefs.model, journal: JOURNAL_PATH });

	ctx.effect(() => () => engine.dispose(), 'dsh-review-gate: abort in-flight reviews on unload');

	ctx.effect(
		() =>
			ctx.connection.fetch.register({
				path: SETTINGS_PATH,
				methods: ['GET', 'POST'],
				requestBody: 'buffered',
				fetch: (request) => engine.handleSettings(request),
			}),
		'dsh-review-gate: settings route',
	);

	ctx.effect(
		() =>
			ctx.connection.fetch.register({
				path: MODELS_PATH,
				methods: ['GET'],
				requestBody: 'buffered',
				fetch: () => engine.handleCatalog(),
			}),
		'dsh-review-gate: catalog route',
	);

	ctx.effect(
		() =>
			ctx.connection.fetch.register({
				path: STATE_PATH,
				methods: ['GET'],
				requestBody: 'buffered',
				fetch: (request) => engine.handleState(request),
			}),
		'dsh-review-gate: state route',
	);

	ctx.effect(
		() =>
			ctx.connection.fetch.register({
				path: RUN_PATH,
				methods: ['POST'],
				requestBody: 'buffered',
				fetch: (request) => engine.handleRun(request),
			}),
		'dsh-review-gate: run route',
	);

	ctx.effect(
		() =>
			ctx.connection.fetch.register({
				path: ABORT_PATH,
				methods: ['POST'],
				requestBody: 'buffered',
				fetch: (request) => engine.handleAbort(request),
			}),
		'dsh-review-gate: abort route',
	);

	ctx.effect(
		() =>
			ctx.connection.fetch.register({
				path: EFFORTS_PATH,
				methods: ['GET'],
				requestBody: 'buffered',
				fetch: (request) => engine.handleEfforts(request),
			}),
		'dsh-review-gate: efforts route',
	);

	// 写文件的工具：只做记录，结果/后续都原样放行。
	ctx.effect(
		() =>
			ctx.on('tools/post-execute', (exec, _result, next) => {
				try {
					engine.onToolExecuted(exec);
				} catch {
					// 记录失败不影响工具本身。
				}
				return typeof next === 'function' ? next() : undefined;
			}),
		'dsh-review-gate: observe file writes',
	);

	ctx.effect(() => ctx.on('subagent/start', (info) => engine.onSubagentStart(info)), 'dsh-review-gate: track subagent parentage');
	ctx.effect(() => ctx.on('subagent/end', (info) => engine.onSubagentEnd(info)), 'dsh-review-gate: review when a coding subagent ends');
	ctx.effect(() => ctx.on('agent/status', (payload) => engine.onAgentStatus(payload)), 'dsh-review-gate: recheck when the main agent goes idle');
}
