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
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PROMPT, RECHECK_BLOCK, REPORT_CONTRACT } from './prompt-default.mjs';

/**
 * 数据目录：流水账与闸门状态都放这里。
 *
 * **不能放插件目录**。装新版本时 `plugin_manager` 会整份替换
 * `node_modules/dsh-review-gate`，写在里面的状态文件连同一轮待审清单一起消失——
 * 这本身也是「改完代码插件没反应」的一个来源。改为放在 profile 下的
 * `.dsh-review-gate/`（`DSH_PROFILE_DIR` 由宿主注入），读不到就退回
 * `DSH_HOME/review-gate`，再退回用户目录下的 `.dsh/review-gate`。
 * 三级都不落在插件目录里 —— 装在只读位置时插件本来也写不进去。
 */
const DATA_DIR = (() => {
	// 宿主进程里 `DSH_PROFILE_DIR` 不一定注入，`DSH_HOME` 更可靠（两者都指向 .dsh 树）。
	const profile = process.env.DSH_PROFILE_DIR;
	if (profile && profile.length > 0) return join(profile, '.dsh-review-gate');
	const home = process.env.DSH_HOME;
	if (home && home.length > 0) return join(home, 'review-gate');
	const fallback = process.env.USERPROFILE ?? process.env.HOME ?? homedir();
	return join(fallback, '.dsh', 'review-gate');
})();

/** 本地流水账：排障时（尤其「为什么没触发」）直接看这个文件最快。超过 512KB 整份重写。 */
const JOURNAL_PATH = join(DATA_DIR, 'journal.jsonl');

/**
 * 闸门状态落盘。
 *
 * 以前 `dirty` / `phase` / 轮次全在内存里，插件一重载（装新版本、宿主重启、HMR）
 * 就全部清零：刚写好的代码没人记得要审，正在复审的闸门回到 `idle`，
 * 界面上表现为「明明改过代码却什么都没发生」。落一份 JSON，重载后原样接管
 * （待审文件、轮次、上一轮清单都在），代价只有几百字节。
 */
const STATE_FILE = join(DATA_DIR, 'state.json');

/**
 * 报告解析失败时把原文落盘。
 *
 * 「没解析出结论」时最需要的就是原文：模型可能写了畸形 JSON、也可能被 maxTokens 截断。
 * 只留字符数毫无用处 —— 这次 0.1.11 在真机上翻车，就是因为日志里只有 `28684 字符`。
 */
function saveReport(reviewId, texts) {
	try {
		const dir = join(DATA_DIR, 'reports');
		mkdirSync(dir, { recursive: true });
		const file = join(dir, `${String(reviewId).replace(/[^\w.-]+/gu, '_')}.txt`);
		writeFileSync(file, texts.map((text, index) => `===== reviewer ${index + 1} =====\n${text}`).join('\n\n'), 'utf8');
		pruneReports(dir);
		return file;
	} catch {
		return undefined;
	}
}

/**
 * 报告原文目录的保留上限。
 * 每次「解析失败」都写一份全文、手动「立即审查」又会重置 failStreak，
 * 没有任何清理就会无限长；留最近的 30 份足够复盘。
 */
function pruneReports(dir) {
	try {
		const rows = [];
		for (const entry of readdirSync(dir)) {
			if (!entry.endsWith('.txt')) continue;
			const full = join(dir, entry);
			const at = statSync(full, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
			rows.push({ full, at });
		}
		if (rows.length <= REPORT_KEEP) return;
		rows.sort((left, right) => right.at - left.at);
		for (const row of rows.slice(REPORT_KEEP)) {
			try {
				unlinkSync(row.full);
			} catch {
				// 被占用就跳过，下次再清。
			}
		}
	} catch {
		// 清理不是关键路径。
	}
}

/** 数据目录只建一次：每次写流水账都 mkdirSync 是宿主主线程上的同步磁盘调用。 */
let dataDirReady = false;
function ensureDataDir() {
	if (dataDirReady) return true;
	try {
		mkdirSync(DATA_DIR, { recursive: true });
		dataDirReady = true;
		return true;
	} catch {
		return false;
	}
}

/** 流水账的字节数在内存里累计：每次写都 `statSync` 一次会随工具调用放大成同步 I/O。 */
let journalBytes = 0;

/** 写一行流水账；失败静默（不能让日志拖垮审查）。 */
function journal(kind, data) {
	try {
		if (!ensureDataDir()) return;
		const line = `${JSON.stringify({ at: new Date().toISOString(), kind, ...data })}\n`;
		if (journalBytes === 0) journalBytes = statSync(JOURNAL_PATH, { throwIfNoEntry: false })?.size ?? 0;
		if (journalBytes > 512 * 1024) {
			writeFileSync(JOURNAL_PATH, '');
			journalBytes = 0;
		}
		appendFileSync(JOURNAL_PATH, line, 'utf8');
		journalBytes += Buffer.byteLength(line, 'utf8');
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
const REPORT_PATH = '/api/review-gate/report';
const ABORT_PATH = '/api/review-gate/abort';
const SESSION_PATH = '/api/review-gate/session';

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

/**
 * 判定一次工具调用是不是「写文件」。
 * 宿主里同一个能力可能有多个别名（`apply_patch` / `dsh_apply_patch` / `patch`），
 * 所以除了精确匹配，还对补丁类工具做后缀匹配，避免换了前缀就漏记。
 */
/**
 * 名字像写文件、其实不碰文件的工具。
 * `todo_write` 命中下面 `_write$` 的后缀正则，参数里的 `target: 'memory'` 会被
 * 当成文件路径塞进待审清单（`reviewScope=all` 时最明显）；`schedule_edit` 同理。
 */
const NOT_FILE_TOOLS = new Set(['todo_write', 'todo_read', 'todo_list', 'schedule_edit', 'schedule_create', 'schedule_view', 'schedule_list', 'memory_write']);

function isWriteTool(name) {
	// 排除名单必须先剥掉前缀再比：宿主会给工具加前缀（`dsh_apply_patch`），只做精确匹配
	// 时 `dsh_todo_write` / `x_todo_write` 会落到下面的后缀正则，`target:'memory'`
	// 这种非文件参数就又被当成待审文件。
	// 一段不够：MCP 转出来的工具名是 `mcp__srv__todo_write`，只剥第一个下划线段
	// 会剩 `srv__todo_write`，仍然落到下面的 `_write$` 正则里。也不能一路剥到底再查：
	// `dsh_todo_write` 剥到 `write` 会掉进 WRITE_TOOLS。所以**每一级**都比一次排除名单。
	let bare = String(name ?? '');
	for (;;) {
		if (NOT_FILE_TOOLS.has(bare)) return false;
		// 白名单也要**逐级**比：`dsh_create_file` 剥一次是 `create_file`、再剥一次就成 `file`
		// 了 —— 只在剥完之后比一次，等于永远比的是最后一段。`create_file` / `createfile`
		// 又不满足下面的 `_write$` 后缀正则，于是纯新建文件的改动整轮都不进闸门。
		if (WRITE_TOOLS.has(bare)) return true;
		const next = bare.replace(/^[a-z0-9]+(?:__|_)/u, '');
		if (next === bare) break;
		bare = next;
	}
	return /(?:^|[_-])(?:write|edit|patch)(?:_file)?$/u.test(name);
}

/**
 * `tools/result` 给出的最终结果里，「这次调用失败」的几种形态都要认。
 * 规范形态是 `{ isError: true }`；工具直接抛错时可能给 Error 实例或 `{ error }`，
 * 只比 `isError` 会把这些当成成功，把压根没落地的写入记成本轮改动。
 */
function isFailedResult(result) {
	if (!result || typeof result !== 'object') return false;
	if (result instanceof Error) return true;
	if (result.isError === true) return true;
	if (result.error !== undefined && result.error !== null) return true;
	return result.ok === false;
}

/**
 * 一次失败到底是「用户中止」还是「真出错」。
 * `dispatched` 指这次派遣有没有把审查员真正派出去（`inflight` 里有没有条目）：
 * 派出去之前的抛出属于准备阶段（解析模型、等并发空位），用户点中止不该记成失败。
 * 抽成纯函数是因为它原来写成闭包里的 `isPreparing()`，而 `finally` 先清 `pending`
 * 再让异常冒到外层，那个判据永远为假 —— 第 19、20 两轮审查都指着这条。
 */
function classifyAbort(dispatched, message) {
	if (!/被中止|用户中止/u.test(String(message ?? ''))) return 'error';
	return dispatched ? 'aborted' : 'preparing';
}

/** 每轮最多带进提示词的文件数，防止提示词爆炸。 */
const MAX_PROMPT_FILES = 40;

/** 单轮审查超时。 */
const REVIEW_TIMEOUT_MS = 20 * 60 * 1000;

/** 复审时「报告没点名」的补录前缀；判定补录条目是否阻断也要用它认人。 */
const UNVERIFIED_PREFIX = '复审报告未提及该条，按未修处理。';

/** 容量不足时的退避。 */
const CAPACITY_WAIT_MS = 2500;
const CAPACITY_MAX_WAIT_MS = 90 * 1000;

/** 两轮之间最小间隔：主 agent 改完后可能连续触发多次 idle。 */
const RECHECK_COOLDOWN_MS = 15 * 1000;

/** 失败补丁里「刚落地」的判定窗口：apply_patch 报错时，前面的文件可能已经写入。 */
const LANDED_WINDOW_MS = 2 * 60 * 1000;

/** 目录/状态保留上限（内存）。 */
const MAX_GATES = 40;

/** 报告原文最多保留几份（超出按 mtime 删最旧的）。 */
const REPORT_KEEP = 30;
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
	/** 审查范围：'code' = 只审代码文件（默认）；'all' = 本轮写过的所有文件都审。 */
	reviewScope: z.string().volatile(),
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
	reviewScope: 'code',
});

/** 只有 connection 是硬依赖：路由挂在浏览器连接通道上。 */
export const inject = ['connection'];

const clampInt = (value, min, max, fallback) => {
	const n = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, Math.round(n)));
};

const boolOf = (value, fallback) => (typeof value === 'boolean' ? value : fallback);

/** 归一化阻断等级集合。 */
function parseBlockOn(text, fallback = ['P0', 'P1']) {
	// 「字段缺失」和「用户把三个等级全取消」是两件事，必须先分开：
	// 从没保存过设置的安装里，blockOn 是 undefined，此时必须用默认值 ——
	// 否则默认安装的 blockOn 会是空集合，P0 报告也会被判成 passed。
	if (text === undefined || text === null) return fallback;
	const parts = String(text)
		.split(/[,\s]+/u)
		.map((part) => part.trim().toUpperCase())
		.filter((part) => SEVERITIES.includes(part));
	if (parts.length > 0) return [...new Set(parts)];
	return String(text).trim().length === 0 ? [] : fallback;
}

/** 读活配置：`fiber.entry.options.config` 是当前行配置，而不是激活快照。 */
function readPrefs(ctx) {
	const live = ctx.fiber?.entry?.options?.config ?? {};
	const pick = (key) => (live?.[key] === undefined || live?.[key] === null ? DEFAULTS[key] : live[key]);
	const prompt = String(pick('prompt') ?? '').trim();
	const blockOn = parseBlockOn(live?.blockOn);
	return {
		enabled: boolOf(pick('enabled'), DEFAULTS.enabled),
		provider: String(pick('provider') ?? '').trim(),
		model: String(pick('model') ?? '').trim(),
		reasoningEffort: String(pick('reasoningEffort') ?? '').trim(),
		team: boolOf(pick('team'), DEFAULTS.team),
		blockOn,
		blockOnText: blockOn.join(','),
		maxRounds: clampInt(pick('maxRounds'), 1, 6, DEFAULTS.maxRounds),
		prompt: prompt.length > 0 ? prompt : DEFAULTS.prompt,
		autoRecheck: boolOf(pick('autoRecheck'), DEFAULTS.autoRecheck),
		triggerScope: parseTriggerScope(pick('triggerScope')),
		reviewScope: parseReviewScope(pick('reviewScope')),
	};
}

/** 'any'（默认）＝只看「本轮有无未审改动」；'subagent' ＝额外要求改动来自子 agent。 */
function parseTriggerScope(value) {
	const text = String(value ?? '').trim().toLowerCase();
	if (text === 'subagent' || text === 'agent' || text === 'child') return 'subagent';
	return 'any';
}

/** 'code'（默认）＝只审代码文件；'all' ＝本轮写过的所有文件都审。 */
function parseReviewScope(value) {
	const text = String(value ?? '').trim().toLowerCase();
	if (text === 'all' || text === 'any' || text === 'every') return 'all';
	return 'code';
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
	// 有些 provider 直接把 output 作为字符串返回（不是 ContentBlock[]），当成空会误判成「没有报告」。
	if (typeof blocks === 'string') return blocks.trim();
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
/**
 * 从 `start` 处的 `{` 开始截取一个括号配平的 JSON 对象。
 *
 * 跳过字符串内部的花括号（`{"detail":"用 {} 包起来"}` 这种），也跳过转义引号。
 * 截不出来（被 maxTokens 截断）返回 undefined —— 由调用方决定是否再往前找起点。
 */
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

/**
 * 一份 JSON 能不能当审查结论用。
 *
 * 只认对象（数组多半是复审提示里回显的旧问题清单），且必须带 `findings` / `verdict` 之一。
 */
function looksLikeReport(parsed) {
	return Boolean(
		parsed && typeof parsed === 'object' && !Array.isArray(parsed)
		&& (parsed.findings !== undefined || parsed.verdict !== undefined),
	);
}

/**
 * 这一轮失败时给用户看的那句话。
 *
 * 以前不管什么原因都写「没解析出结论 JSON」，于是「审查员被中止」「输出被截断」
 * 「审查员拒答」全被指向提示词，排障方向是错的。这里按 stopReason 分支，
 * 只有真的正常结束却没吐 JSON 时才提 {{reportContract}}。
 */
function roundErrorText({ verdict, stopReason, reportChars, reportFile, held, sessionOff }) {
	const chars = Array.isArray(reportChars) ? reportChars.join('/') : String(reportChars ?? 0);
	const saved = reportFile ? `；原文已存到 ${reportFile}` : '';
	// 中止有两种：用户点了「中止」（之后不再自动派），或超时。两者「接下来会怎样」不同，
	// 文案必须分开，否则界面说的和闸门做的相反。
	// 第三种：用户在面板里把「本会话开启审查」关掉了，正在跑的这一轮被收掉 ——
	// 这时说「点立即审查才会继续」是错的（手动触发会 409），要说重新开启开关才会继续。
	if (sessionOff && (stopReason === 'timeout' || stopReason === 'aborted')) {
		return `审查员在给出结论前被结束（${stopReason}），本轮报告不完整${saved}。本会话审查已关闭，这批改动保留；重新开启「本会话开启审查」后会继续。`;
	}
	if (stopReason === 'timeout') {
		return held
			? `本轮审查超时（timeout），报告不完整${saved}。这批改动保留，点「立即审查」才会继续。`
			: `本轮审查超时（timeout），报告不完整${saved}。这批改动保留，下次空闲自动重试。`;
	}
	if (stopReason === 'aborted') {
		return held
			? `审查员被用户中止（aborted），本轮报告不完整${saved}。这批改动保留，点「立即审查」才会继续。`
			: `审查员在给出结论前被结束（aborted），本轮报告不完整${saved}。这批改动保留，下次空闲自动重试。`;
	}
	if (stopReason === 'max-tokens') return `审查员输出被截断（max-tokens），没拿到完整结论${saved}。可以在设置里调大单轮输出上限，或换上下文更大的模型。`;
	if (stopReason === 'refusal') return `审查员拒绝了本次审查（refusal）${saved}。请检查提示词是否被模型判成了不当请求。`;
	if (verdict === 'unparsed') return `审查报告已返回（${chars} 字符），但没解析出结论 JSON${saved}。请查看原文，并确认提示词包含 {{reportContract}}。`;
	if (verdict === 'unknown') return `审查员没有返回任何内容（stopReason: ${stopReason}）${saved}。这批改动保留，下次空闲自动重试。`;
	return undefined;
}

/**
 * 从审查员输出里抠出结论 JSON。
 *
 * 报告正文（`detail` / `suggestion`）经常内嵌 ``` 代码片段，这些片段会把「最后一对围栏」
 * 切坏 —— 模型写 `\`\`\`js` 时那个围栏本身就成了「最后一个块的开始」，于是朴素做法
 * 拿到的是一段半截文本，整轮被误判成「报告无法解析」（0.1.11 在真机上就这么翻车过）。
 *
 * 现在的做法：把所有可能的起点（每个围栏的正文起点 + 每个 `{`）**从后往前**逐个试着
 * 配平解析，第一个通过 `looksLikeReport` 的对象就是结论。从后往前保证拿到的是本轮结论，
 * 而不是复审提示里回显的旧清单；配平解析能容忍字符串里的花括号与嵌套片段。
 */
/**
 * 修补「值没加引号」这类非法 JSON。
 *
 * 真机样本（`reports/rg-1-ghtje.txt`）里审查员写了
 * `"detail":for (const row of plugin.versions ?? []) …`，键后面直接跟裸文本，
 * 后面还夹着 `??`、`。` 和一整句中文。`JSON.parse` 必然失败，而报告本身是有结论的
 * —— 判成「无法解析」等于把一份可用的 P1/P2 清单丢进垃圾箱。
 *
 * 只修三类最常出问题的字段（`detail` / `suggestion` / `title`）：把「键后面不是合法
 * JSON 值起点」的那种值，一路吃到下一个 `,"` 或 `}` 之前，再补上引号。合法值原样跳过，
 * 所以对正常报告是无副作用的（只多一次字符串扫描）。
 */
function repairBareValues(text) {
	if (typeof text !== 'string') return text;
	const keys = ['"detail":', '"suggestion":', '"title":'];
	let out = '';
	let cursor = 0;
	for (;;) {
		let best;
		for (const key of keys) {
			const at = text.indexOf(key, cursor);
			if (at >= 0 && (best === undefined || at < best.at)) best = { key, at };
		}
		if (best === undefined) {
			out += text.slice(cursor);
			return out;
		}
		const valueAt = best.at + best.key.length;
		out += text.slice(cursor, valueAt);
		// 冒号后面常常有空格（`"title": "…"`）。不跳过空白就只看首字符的话，`"` 被当成
		// 「值以空白开头」，合法字符串被整段当成裸值重新加引号 —— 实测会把
		// `"title": "合法标题"` 修成 `"title":"\"合法标题\""`，而且 JSON.parse 仍然成功，
		// 错误值静默进报告，比报错更难发现。
		let valueFrom = valueAt;
		while (valueFrom < text.length && /\s/u.test(text[valueFrom])) valueFrom += 1;
		out += text.slice(valueAt, valueFrom);
		const head = text[valueFrom] ?? '';
		// `t` / `f` / `n` 必须整词比对：真机样本里裸值就是 `for (const row of …` 开头的，
		// 只比首字母会把它当成 `false` 放过去，修补等于没做。
		const literal = text.startsWith('true', valueFrom) || text.startsWith('false', valueFrom) || text.startsWith('null', valueFrom);
		const legal = head === '"' || head === '{' || head === '[' || head === '-' || (head >= '0' && head <= '9') || literal;
		if (legal) {
			out += head;
			cursor = valueFrom + 1;
			continue;
		}
		// 裸值里可能出现成对的花括号（`用 {a} 包起来`）。遇到 `}` 就收尾的话，会把值截成
		// `"用 {a"`，剩下的 `} 包起来` 留在对象里，整份 JSON 仍然解析失败。
		// 只有「`}` 后面紧跟 `,` / `}` / 结尾」才算值的结束。
		let end = valueFrom;
		while (end < text.length) {
			// 分隔既可能是 `,"next"`，也可能是 `, "next"` / `,\n\t"next"`：
			// 真实报告里审查员常在同一行写两个键，只认紧贴的 `,"` 会把后面的
			// `"suggestion": …` 一起吞进裸值，补完引号仍然解析失败（第 22 轮 P2-3）。
			if (text[end] === ',') {
				let look = end + 1;
				while (look < text.length && (text[look] === ' ' || text[look] === '\t' || text[look] === '\n' || text[look] === '\r')) look += 1;
				if (text[look] === '"') break;
			}
			if (text[end] === '}') {
				let look = end + 1;
				while (look < text.length && /\s/u.test(text[look])) look += 1;
				if (look >= text.length || text[look] === ',' || text[look] === '}') break;
			}
			end += 1;
		}
		const raw = text.slice(valueFrom, end).trim();
		out += `"${raw.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n').replaceAll('\r', '')}"`;
		cursor = end;
	}
}

function extractJsonBlock(text) {
	if (typeof text !== 'string') return undefined;
	const fences = [];
	// 用字符类写三个反引号：源码里不留裸反引号，切函数做单测时不会被误判成模板字符串。
	for (const match of text.matchAll(/[\u0060]{3}[ \t]*(?:json|JSON)?[ \t]*\r?\n?/gu)) fences.push(match.index + match[0].length);
	const tryStart = (start) => {
		const candidate = sliceBalancedObject(text, start);
		if (!candidate) return undefined;
		try {
			const parsed = JSON.parse(candidate);
			if (looksLikeReport(parsed)) return parsed;
		} catch {
			// 这一段不是合法 JSON（半截对象 / 代码片段里的花括号），继续往前找。
		}
		return undefined;
	};
	// 围栏候选只有几十个，可以额外跑一次「修补裸值」再解析；暴力回溯那几千个起点不做，
	// 否则每轮都多出几千次全文扫描。
	const tryStartRepaired = (start) => {
		const candidate = sliceBalancedObject(text, start);
		if (!candidate || !candidate.includes('"findings"')) return undefined;
		try {
			const parsed = JSON.parse(repairBareValues(candidate));
			if (looksLikeReport(parsed)) return parsed;
		} catch {
			// 修补后仍然不是合法 JSON：报告本身残缺，交给上层按「无法解析」处理。
		}
		return undefined;
	};
	// 先试围栏正文起点（从后往前）：结论块通常就贴在最后一个 json 围栏后面，
	// 这条路径与正文长度无关，不会因为报告里有几百个代码片段就先撞上数量上限。
	for (const start of [...fences].sort((a, b) => b - a)) {
		const parsed = tryStart(start) ?? tryStartRepaired(start);
		if (parsed) return parsed;
	}
	// 再退到「任意左花括号起点」暴力回溯。上限从 600 提到 5000：一份 120 条 findings 的报告
	// （每条 detail 带代码片段）轻易超过 600 个花括号，外层对象的起点会被挤出去，
	// 整轮被误判成「无法解析」——0.1.16 之前真机上出现过。
	const starts = new Set(fences);
	// 逐字符找花括号：不用正则，既省一次全文扫描，也免得正则里的 `{` 被误当成控制字符。
	// 同时记下**深度 0 的 `{`**：这些才是「顶层对象起点」，不受下面 nearKey 窗口限制，
	// 于是「裸 JSON 且第一个字段是 2500 字符的 summary」这种报告不会被窗口挡掉。
	const topLevel = [];
	let depth = 0;
	let quote = '';
	let escaped = false;
	for (let index = 0; index < text.length; index += 1) {
		const ch = text[index];
		if (quote) {
			if (escaped) escaped = false;
			else if (ch === '\\') escaped = true;
			else if (ch === quote) quote = '';
			continue;
		}
		if (ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === '{') {
			if (depth === 0) topLevel.push(index);
			depth += 1;
			starts.add(index);
		} else if (ch === '}') {
			if (depth > 0) depth -= 1;
		}
	}
	const ordered = [...starts].sort((a, b) => b - a);
	// 没有围栏的裸 JSON 报告走不到上面的围栏分支，值没加引号时同样要能救回来。
	// 这里补一轮有上限（40 个候选）的修补尝试：每个候选都要做一次全文切片 + 改写，
	// 不设上限就等于把刚压掉的 O(n²) 请回来。只有含 `"findings"` 的候选才值得试。
	// 廉价预筛（键名位置）必须在切片之前：`sliceBalancedObject` 从起点扫到配平为止，
	// 一份 47 万字符、带 1.8 万个左花括号的报告会因此被切成 1.8 万次、同步阻塞主线程
	// 287ms。先把候选起点按「身后 2000 字符内有没有结论键名」筛一遍，只有通过
	// 预筛的才真正切片，并把 40 次上限记在切片次数上（第 21 轮 P2-1）。
	const keyHits = [];
	for (const key of ['"findings"', '"verdict"']) {
		for (let at = text.indexOf(key); at >= 0; at = text.indexOf(key, at + 1)) keyHits.push([at, key.length]);
	}
	// 按下标排序后可以提前跳出：键名位置是有序数组，窗口一过就不用再看后面的。
	keyHits.sort((left, right) => left[0] - right[0]);
	const keyNear = (start) => {
		for (const [at] of keyHits) {
			if (at > start + 2000) return false;
			if (at >= start && at < start + 2000) return true;
		}
		return false;
	};
	let repairedTries = 0;
	for (const start of ordered) {
		if (repairedTries >= 40) break;
		if (!keyNear(start)) continue;
		const candidate = sliceBalancedObject(text, start);
		if (!candidate || candidate.length < 40 || !candidate.includes('"findings"')) continue;
		repairedTries += 1;
		try {
			const parsed = JSON.parse(repairBareValues(candidate));
			if (looksLikeReport(parsed)) return parsed;
		} catch {
			// 修补后仍非法：继续往前找。
		}
	}
	// 预筛：一份 28k 字符、满是代码片段却没给结论的报告有几千个左花括号，每个都从该点
	// 扫到文末是 O(n²)（≈1.4 亿次字符比较），而且同步跑在宿主主线程上 —— 那段时间
	// 所有工具调用和 UI 轮询都被卡住。结论对象的键一定出现在对象开头，扫不到的直接跳过。
	// 预筛的窗口不能只看固定 200 字符：审查员不按契约顺序写、把 `summary` 之类
	// 长字段放在最前面（且没用 json 围栏）时，键名会落在窗口之外，整轮被误判成
	// 「无法解析」，还把排障方向指向提示词。这里按「起点之后一段范围内有没有键名」判断。
	// 这里必须用 `keyHits`（一次性扫全篇得到的键名位置表），不能再用 `text.indexOf(key, start)`：
	// 报告根本没给结论 JSON 时（正是解析失败最常见的样本），每个起点都要从自己一直扫到文末，
	// 3000 个起点 × 2 个键 ≈ 1.7 亿次字符比较，和上一版被修掉的 O(n²) 同一量级（第 23 轮 P2-1）。
	// 一个结论键名都没出现时，后面的每次 `tryStart` 都一定失败：直接收工。
	// 旧实现把 `keyHits[keyHits.length - 1]` 当成下标（实际是 `[位置, 长度]` 数组），
	// `start <= lastHit` 恒为 false，预筛整段成了死代码（第 24 轮 P2-14）。
	if (keyHits.length === 0) return undefined;
	let tried = 0;
	// 顶层起点只豁免最近 24 个：报告里的代码片段在纯文本层面也是「深度 0 的花括号」，
	// 全部豁免等于把预筛作废（几千个起点又回到 O(n²)）。而真正的结论对象总在文末。
	const exempt = new Set(topLevel.slice(-24));
	for (const start of ordered) {
		if (tried >= 400) break;
		// 顶层起点必须试：它们只可能有三五个，窗口是给「几千个嵌套花括号」省时间用的。
		if (!exempt.has(start) && !keyNear(start)) continue;
		tried += 1;
		// 顶层起点（结论对象本身）还要走一次裸值修补：无围栏裸 JSON 里首键长到 2000 字符
		// 以外时 `keyNear` 预筛会跳过修补路径，只剩这里的严格解析；但报告里的 `detail`
		// 值没加引号时严格解析必然失败（第 30 轮 P2-2）。豁免起点最多 24 个，修补有界。
		const parsed = tryStart(start) ?? (exempt.has(start) ? tryStartRepaired(start) : undefined);
		if (parsed) return parsed;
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

/**
 * 重载接管时判断一条待审文件是否还值得保留。
 * cwd 未知时相对路径**无处可解析**（宿主 apply_patch 的参数就是相对 Session cwd 的路径），
 * 这不代表文件不存在：在这里剔除等于静默漏审。保留它们，等首轮 runReview 拿到 cwd 再核对。
 */
function keepOnHydrate(row, file, absOf, isFile) {
	const value = String(file ?? '').replaceAll('\\', '/').trim();
	const absolute = value.startsWith('/') || value.startsWith('//') || /^[A-Za-z]:\//u.test(value);
	if (!row?.cwd && !absolute) return true;
	try {
		return isFile(absOf(row, file));
	} catch {
		return false;
	}
}

/**
 * 由计数与审查员自述推导本轮结论。
 * 团队模式下「A 写 fail、B 写 pass」不能互相覆盖 —— 后写的那份会把前一份的 fail 抹掉，
 * 于是「fail + 只有 P2」被记成 pass 且丢掉 nonBlockingOnly 标记，
 * 「fail 却 0 条 findings」还会绕过不可解析检查直接放行。结论只由计数推导，
 * 自述的 fail 只用来打标与兜住「fail 却什么都没给」这种自相矛盾。
 */
function mergeVerdict({ parsedOk, openCount, blockingCount, anyFail }) {
	if (!parsedOk) return { verdict: 'unparsed', nonBlockingOnly: false };
	if (openCount > 0) {
		if (blockingCount > 0) return { verdict: 'fail', nonBlockingOnly: false };
		return { verdict: 'pass', nonBlockingOnly: anyFail };
	}
	// 判了 fail 却一条未修问题都没有：不能因为计数为 0 就放行。
	if (anyFail) return { verdict: 'unparsed', nonBlockingOnly: false };
	return { verdict: 'pass', nonBlockingOnly: false };
}

/**
 * 文件的「比较键」，模块级纯函数：`pathKey()` 与复审核对共用同一套归一化，
 * 否则同一份文件在两处会被判成两个键（`./a/b.js` / `D:\cwd\a\b.js` / `a\b.js`）。
 */
function fileKey(file, cwd) {
	let out = String(file ?? '').trim().replaceAll('\\', '/').replace(/^\.\//u, '');
	if (out.startsWith('//?/')) out = out.slice(4);
	const base = String(cwd ?? '').replaceAll('\\', '/').replace(/\/+$/u, '');
	if (base && out.toLowerCase().startsWith(`${base.toLowerCase()}/`)) out = out.slice(base.length + 1);
	// 盘符**一律保留**：位于 cwd 内的绝对路径上一行已经剥掉前缀（不会走到这里），
	// 相对路径本来就没有盘符。曾经在「盘符与 cwd 同盘」时剥掉盘符，于是
	// `D:/other/x.js`（cwd 之外的真实文件）与相对路径 `other/x.js`
	// （实为 `D:/DSH WORK/other/x.js`）归一成同一个键：后写入的那个被 addDirty
	// 当成重复项静默丢弃，永远不进提示词、也永远不会被审。
	//
	// 前导 `/` 也不能剥：POSIX 绝对路径 `/etc/x.js` 与相对路径 `etc/x.js`
	// （实为 `<cwd>/etc/x.js`）是两份文件，剥了就并键 —— 与上面盘符问题是同一类。
	// `//?/` 前缀已在上面单独处理，这里不需要再动斜杠。
	const hasDrive = /^[A-Za-z]:[/\\]/u.test(out);
	// 大小写只在 Windows 语义下折叠。Linux / macOS 上 `src/Utils.js` 与 `src/utils.js`
	// 是两个不同文件，一律小写会把后写入的那个当重复项丢掉。
	const foldCase = process.platform === 'win32' || hasDrive;
	return foldCase ? out.toLowerCase() : out;
}

/**
 * 复审核对：上一轮哪些问题这一轮没被点名。
 * 「点名」不能只比对 id —— 审查员每轮从 P1-1 重新编号是常见行为，编号一旦被新问题
 * 复用，旧问题会被当成「已提到」静默丢弃。所以 id 必须与文件一起对上，且**同文件内
 * 复用编号**也要能分辨：审查范围常常只有一两个大文件，`P1-1` 在同一文件里反复被复用。
 * 行号会随编辑漂移，所以行号差 ≤ 3 或标题一致就认作同一条；都不同则视为未点名。
 */
function carriedFindings(previous, findings, cwd) {
	const sameIssue = (item, old) => {
		const hasLines = Number(item.line) > 0 && Number(old.line) > 0;
		if (hasLines && Math.abs(Number(item.line) - Number(old.line)) <= 3) return true;
		return String(item.title ?? '') === String(old.title ?? '');
	};
	const mentioned = new Map();
	for (const item of findings) {
		if (item.previous) mentioned.set(`prev:${item.previous}`, []);
		if (!item.id) continue;
		const key = `id:${item.id}|${fileKey(item.file, cwd)}`;
		const rows = mentioned.get(key);
		if (rows) rows.push(item);
		else mentioned.set(key, [item]);
	}
	const carried = [];
	for (const old of previous ?? []) {
		if (old.status === 'fixed') continue;
		if (mentioned.has(`prev:${old.id}`)) continue;
		const rows = mentioned.get(`id:${old.id}|${fileKey(old.file, cwd)}`);
		if (rows?.some((item) => sameIssue(item, old))) continue;
		// 每轮都没提到时不能反复前缀，否则设置页那条 detail 会越长越长。
		const detail = old.detail?.startsWith(UNVERIFIED_PREFIX) ? old.detail : `${UNVERIFIED_PREFIX}${old.detail ?? ''}`.trim();
		carried.push({ ...old, status: 'unverified', detail });
	}
	return carried;
}

/**
 * 「只审代码」的扩展名白名单：前端 + 后端 + 系统/脚本/配置，覆盖近乎所有语言。
 * 文档（.md/.docx/.pdf/.pptx/.xlsx）、图片、音视频、压缩包、产物与锁文件都不在这里，
 * 因此 README / Word / 设计稿这类「无关紧要的写文件」不会触发审查。
 */
const CODE_EXTENSIONS = new Set([
	// 前端 / 模板 / 样式
	'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'vue', 'svelte', 'astro', 'html', 'htm', 'xhtml',
	'css', 'scss', 'sass', 'less', 'styl', 'stylus', 'pcss', 'wasm', 'wat', 'coffee', 'elm', 'pug', 'jade',
	'ejs', 'hbs', 'handlebars', 'njk', 'liquid', 'twig', 'erb', 'haml', 'slim',
	// 后端 / 系统 / 移动端
	'py', 'pyi', 'pyx', 'rb', 'rake', 'php', 'phtml', 'java', 'kt', 'kts', 'scala', 'sc', 'groovy', 'clj',
	'cljs', 'cljc', 'go', 'rs', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'hxx', 'cs', 'csx', 'fs', 'fsx',
	'vb', 'swift', 'm', 'mm', 'dart', 'lua', 'pl', 'pm', 't', 'r', 'jl', 'ex', 'exs', 'erl', 'hrl', 'hs',
	'lhs', 'sol', 'move', 'zig', 'nim', 'v', 'sv', 'svh', 'vhd', 'vhdl', 'asm', 's', 'f', 'f90', 'f95',
	'pas', 'd', 'cr', 'bal', 'graphql', 'gql', 'proto', 'thrift', 'capnp', 'avdl', 'sql', 'psql', 'plsql',
	// 脚本 / 配置 / 基础设施
	'sh', 'bash', 'zsh', 'fish', 'ksh', 'csh', 'ps1', 'psm1', 'psd1', 'bat', 'cmd', 'awk', 'tcl', 'vbs',
	'json', 'jsonc', 'json5', 'jsonl', 'ndjson', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'properties',
	'env', 'xml', 'xsd', 'xsl', 'xslt', 'plist', 'tf', 'tfvars', 'hcl', 'nix', 'gradle', 'cmake', 'mk',
	'mak', 'dockerfile', 'containerfile', 'service', 'rules', 'bzl', 'bazel', 'lock',
	// 其它语言 / JVM 字节码源
	'ada', 'adb', 'ads', 'cob', 'cbl', 'frm', 'bas', 'pro', 'sch', 'ino', 'pde', 'sml', 'ml', 'mli',
]);

/** 没有扩展名但明确是代码/构建脚本的文件名（小写比较）。 */
const CODE_BARE_NAMES = new Set([
	'dockerfile', 'containerfile', 'makefile', 'gnumakefile', 'cmakelists.txt', 'rakefile', 'gemfile',
	'podfile', 'brewfile', 'vagrantfile', 'jenkinsfile', 'procfile', 'justfile', 'taskfile', 'caddyfile',
	'build', 'build.bazel', 'workspace', 'workspace.bazel', 'go.mod', 'go.sum', 'cargo.toml', 'cargo.lock',
	'package.json', 'tsconfig.json', 'jsconfig.json', 'composer.json', 'requirements.txt', 'pyproject.toml',
	'pipfile', 'pipfile.lock', 'poetry.lock', 'yarn.lock', 'pnpm-lock.yaml', 'package-lock.json',
	'.gitignore', '.gitattributes', '.dockerignore', '.editorconfig', '.npmrc', '.yarnrc', '.nvmrc',
	'.babelrc', '.eslintrc', '.prettierrc', '.stylelintrc', '.env', '.env.local', '.env.example',
	'.env.development', '.env.production', '.env.test',
]);

/**
 * 判断一个写入路径是不是「代码」。只看文件名，不看目录 ——
 * 所以 `src/README.md` 照样不算代码，`docs/api.ts` 照样算。
 */
function isCodeFile(file) {
	const name = basename(String(file ?? '').replaceAll('\\', '/')).toLowerCase();
	if (name.length === 0) return false;
	if (CODE_BARE_NAMES.has(name)) return true;
	const dot = name.lastIndexOf('.');
	if (dot <= 0) return name.startsWith('.env');
	return CODE_EXTENSIONS.has(name.slice(dot + 1));
}

/**
 * 补丁类工具的路径来源：`apply_patch` 之类的参数是**整段补丁文本**（`{ input: '*** Begin Patch …' }`），
 * 既没有 `file_path` 字段，也不是 JSON —— 只看字段名会一个文件都抠不到，
 * 于是「用补丁改代码」的批次永远不会进闸门。这里按补丁自身的标记行解析。
 */
const PATCH_PATH_PATTERNS = [
	/^\*\*\* (?:Add|Update|Delete) File:[ \t]*(.+?)[ \t]*$/gmu,
	/^\*\*\* Move to:[ \t]*(.+?)[ \t]*$/gmu,
	/^diff --git a\/(.+?) b\//gmu,
	/^Index:[ \t]+(.+?)[ \t]*$/gmu,
];

/**
 * 从补丁文本里抽出被改写的文件路径；`/dev/null` 之类忽略。
 *
 * `+++` 行不能像别的标记那样直接正则扫：补丁里**新增的内容行**本来就以 `+` 开头，
 * 源码里一行 `++ counter` 在补丁里就是 `+++ counter`，会被当成一个叫 `counter`
 * 的文件。所以 `+++ b/…` 只有紧跟在 `--- a/…` 之后才采信。
 */
function extractPatchPaths(text) {
	const paths = new Set();
	const add = (value) => {
		const trimmed = String(value ?? '').trim();
		if (trimmed.length === 0 || trimmed.length > 400) return;
		if (trimmed === '/dev/null' || trimmed === 'dev/null') return;
		paths.add(trimmed);
	};
	for (const pattern of PATCH_PATH_PATTERNS) {
		pattern.lastIndex = 0;
		for (const match of String(text).matchAll(pattern)) {
			add(match[1]);
		}
	}
	let sawMinus = false;
	for (const line of String(text).split(/\r?\n/u)) {
		if (/^---[ \t]+\S/u.test(line)) {
			sawMinus = true;
			continue;
		}
		if (/^\+\+\+[ \t]+/u.test(line)) {
			if (sawMinus) add(line.replace(/^\+\+\+[ \t]+(?:b\/)?/u, ''));
			sawMinus = false;
			continue;
		}
		if (line.length > 0 && !line.startsWith(' ')) sawMinus = false;
	}
	return [...paths];
}

/** 把「工具调用参数」里可能的文件路径抠出来。 */
/** 工具参数里直接写着单个文件路径的键。 */
const PATH_KEYS = ['file_path', 'filePath', 'path', 'filename', 'file', 'target', 'targetPath'];

/** 工具参数里放着路径数组的键（元素可以是字符串，也可以是 `{ path }` / `{ file }`）。 */
const PATH_LIST_KEYS = ['files', 'paths', 'changes'];

/**
 * 工具参数里可能塞着整段补丁文本的键。
 * 只收 `input`/`patch`/`diff`：`write` 的 `content` 是**文件正文**，里面出现
 * `+++ b/x.ts`、`Index: a.py` 这种行时会被当成补丁标记，凭空多出几个不存在的文件。
 */
const PATCH_TEXT_KEYS = ['input', 'patch', 'diff'];

/** 字符串参数里内联 JSON 的兜底正则：`{"file_path":"a.js"}` 这种被序列化进字符串的情况。 */
const INLINE_PATH_PATTERN = /"(?:file_path|filePath|path|filename|file)"\s*:\s*"([^"]+)"/gu;

function extractPaths(input) {
	const paths = new Set();
	const consider = (value) => {
		if (typeof value !== 'string') return;
		const trimmed = value.trim();
		if (trimmed.length === 0 || trimmed.length > 400) return;
		paths.add(trimmed);
	};
	/** 整段补丁文本（apply_patch / unified diff）走这里。 */
	const considerPatch = (value) => {
		if (typeof value !== 'string' || value.length === 0) return;
		for (const file of extractPatchPaths(value)) paths.add(file);
	};
	let args = input;
	if (typeof args === 'string') {
		try {
			args = JSON.parse(args);
		} catch {
			considerPatch(String(input));
			for (const match of String(input).matchAll(INLINE_PATH_PATTERN)) {
				consider(match[1]);
			}
			return [...paths];
		}
	}
	if (args && typeof args === 'object') {
		for (const key of PATH_KEYS) {
			consider(args[key]);
		}
		for (const key of PATH_LIST_KEYS) {
			const value = args[key];
			if (Array.isArray(value)) {
				for (const item of value) consider(typeof item === 'string' ? item : item?.path ?? item?.file);
			}
		}
		for (const key of PATCH_TEXT_KEYS) {
			considerPatch(args[key]);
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

/**
 * 复审提示词里的「上一轮问题清单」：只带核对必需的字段，长文本各截 300 字。
 * 条目多到整段超预算时退化成「只有 id / 等级 / 文件 / 行号 / 标题」，
 * 由审查员按上一轮报告自行翻查完整描述。
 */
function recheckFindings(list) {
	const trimmed = list.slice(0, 120).map((item) => ({
		id: item.id,
		severity: item.severity,
		status: item.status,
		file: item.file,
		line: item.line,
		title: item.title,
		detail: String(item.detail ?? '').slice(0, 300),
		suggestion: String(item.suggestion ?? '').slice(0, 300),
	}));
	if (JSON.stringify(trimmed).length <= 60000) return trimmed;
	return list.slice(0, 120).map((item) => ({
		id: item.id,
		severity: item.severity,
		status: item.status,
		file: item.file,
		line: item.line,
		title: item.title,
	}));
}

/** 渲染提示词。 */
function renderPrompt({ template, reviewId, round, previousFindings, cwd, files, focus }) {
	const fileList = files.length > 0 ? files.map((file) => `- ${file}`).join('\n') : '（插件未捕获到具体文件，见下方检索指引）';
	const scopeHint = files.length > 0
		? ''
		: '插件没有拿到文件清单，请自己定位本轮改动：先 `git status --porcelain` / `git diff --stat`，没有 git 就按最近修改时间（如 `ls -lt`）找，然后只审查你定位到的这些文件，并在报告里写出你实际审了哪些文件。';
	// 上一轮问题清单要截断：`detail` / `suggestion` 各可达 2000 字符、条数上限 120，
	// 原样渲染进提示词能有几十万字符，团队模式下还要乘 3 —— 超出上下文或撞 max-tokens
	// 后本轮直接按失败处理、dirty 不消费，连试 3 次就自动停（第 21 轮 P2-3）。
	// 落盘那边早就用 `slimFinding` 截到 300，这里对齐同一口径。
	const recheck = Array.isArray(previousFindings) && previousFindings.length > 0
		? RECHECK_BLOCK
			.replaceAll('{{prevRound}}', () => String(Math.max(1, round - 1)))
			.replaceAll('{{previousFindings}}', () => JSON.stringify(recheckFindings(previousFindings), null, 2))
		: '';
	const mode = recheck.length > 0 ? '复审' : '首轮全量审查';
	const modeLine = recheck.length > 0
		? '上一轮报告已经由主 agent 修改过，你要确认修复是否真的落地，并重新全量过一遍，别只看旧问题。'
		: '主 agent 刚派子 agent 写完代码，你要在交付前把问题挑出来。';
	// 替换值一律走函数形式：`replaceAll(占位符, 字符串)` 会把值里的 `$$` / `$&` / `` $` `` / `$'`
	// 当成替换模式，文件名或审查意见里出现这些序列时提示词会被静默改写（第 23 轮 P2-3）。
	return template
		.replaceAll('{{reviewId}}', () => reviewId)
		.replaceAll('{{round}}', () => String(round))
		.replaceAll('{{mode}}', () => mode)
		.replaceAll('{{modeLine}}', () => modeLine)
		.replaceAll('{{cwd}}', () => cwd ?? '(未知，按工作区根目录)')
		.replaceAll('{{fileCount}}', () => String(files.length))
		.replaceAll('{{files}}', () => fileList)
		.replaceAll('{{scopeHint}}', () => scopeHint)
		.replaceAll('{{dimensionFocus}}', () => focus ?? '')
		.replaceAll('{{recheckBlock}}', () => recheck)
		.replaceAll('{{reportContract}}', () => REPORT_CONTRACT.replaceAll('{{reviewId}}', () => reviewId).replaceAll('{{round}}', () => String(round)));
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
				dirtyAt: 0,
				fromSubagent: false,
				scope: [],
				// 上一轮送审文件的 mtime/size 快照：shell（sed -i / git apply / 代码生成器）
				// 改文件时工具参数里没有路径，只能靠磁盘状态发现「主 agent 确实改了」。
				scopeStat: new Map(),
				// 用户点了「中止」后不再自动重派，直到手动「立即审查」。
				holdUntilManual: false,
				blockedNotified: false,
				// 连续失败轮次：模型持续不吐 JSON / 持续超时时不能无限重烧，>=3 就停手等人工。
				failStreak: 0,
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
					// 第二梯队：腾掉「最久没动、当前没在跑、且没有 open 的 P0/P1」的闸门。
					const stale = [...gates.values()]
						.filter((item) => item.rootSessionId !== rootSessionId
							&& !inflight.has(item.rootSessionId)
							&& !pending.has(item.rootSessionId)
							&& !item.holdUntilManual
							&& item.phase !== 'awaiting-fix'
							&& !item.findings.some((finding) => finding.status !== 'fixed' && (item.blockOn ?? ['P0', 'P1']).includes(finding.severity)))
						.sort((a, b) => a.updatedAt - b.updatedAt)[0];
					if (stale) gates.delete(stale.rootSessionId);
				}
			}
		}
		gate.updatedAt = now();
		return gate;
	};

	const touch = (gate) => {
		gate.updatedAt = now();
		persist();
	};

	// ------------------------------------------------------------------ 记录写入

	/**
	 * 文件的「比较键」：同一份文件可能以 `D:\a\b.js`、`a/b.js`、`./a/b.js`、
	 * `\\?\D:\a\b.js` 等多种写法出现（apply_patch 用相对路径，子 agent 常写绝对路径），
	 * 不去重就会在提示词里重复列出同一文件、占满 MAX_PROMPT_FILES 配额。
	 */
	// 归一化只有一份实现（模块级 `fileKey`），复审核对与待审去重共用，避免两处规则漂移。
	const pathKey = (gate, file) => fileKey(file, gate?.cwd);

	/** 把文件加进待审集合；返回是否是新增（用于计数）。 */
	const addDirty = (gate, file) => {
		const display = String(file ?? '').trim().replaceAll('\\', '/');
		if (display.length === 0) return false;
		const key = pathKey(gate, display);
		if (!gate.dirtyIndex) gate.dirtyIndex = new Map();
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
	};

	const absOf = (gate, file) => {
		const value = String(file ?? '').replaceAll('\\', '/');
		if (isAbsolute(value) || /^[A-Za-z]:\//u.test(value)) return value;
		const base = String(gate?.cwd ?? '').replaceAll('\\', '/').replace(/\/+$/u, '');
		return base ? `${base}/${value}` : value;
	};

	const statOf = (gate, file) => {
		try {
			const info = statSync(absOf(gate, file));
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

	/**
	 * 落盘只保留「重载后能接上」所需的最小集合。
	 * 报告全文留在内存与 `reports/*.txt` 里，状态文件里没必要塞几十万字的
	 * detail / suggestion —— `touch()` 一轮会被调用几十次，去抖后仍是主线程上
	 * 的 JSON.stringify + writeFileSync，体积直接决定卡顿。
	 */
	const slimFinding = (item) => ({
		id: item?.id,
		severity: item?.severity,
		status: item?.status,
		file: item?.file,
		line: item?.line,
		title: item?.title,
		detail:
			typeof item?.detail === 'string' && item.detail.length > 300 ? `${item.detail.slice(0, 300)}…` : item?.detail,
		// 修复建议是用户最想看的一行（第 23 轮 P2-3）：落盘时一并留下，预算与 detail 相同。
		suggestion:
			typeof item?.suggestion === 'string' && item.suggestion.length > 300 ? `${item.suggestion.slice(0, 300)}…` : item?.suggestion,
	});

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
			mkdirSync(DATA_DIR, { recursive: true });
			const rows = [...gates.values()].map(serializeGate);
			writeFileSync(STATE_FILE, JSON.stringify({ version: 1, at: now(), gates: rows, sessions: [...sessionReview.keys()] }), 'utf8');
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
		let data;
		try {
			data = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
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
			const existsFile = (file) => keepOnHydrate(row, file, absOf, (target) => statSync(target, { throwIfNoEntry: false })?.isFile() ?? false);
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
				counts: row.counts ?? { P0: 0, P1: 0, P2: 0 },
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
		// 并行拉，别串行 N+1：缓存 60 秒过期一次，设置页 GET /settings 与派遣前的
		// `resolveRoute` 都要走这里，串行时耗时随供应商数量线性叠加（第 21 轮 P2-4）。
		const modelLists = await Promise.all(
			providers.map((provider) => settle(() => llm.listModels(provider.id), [], `读取 ${provider.id} 的模型列表`)),
		);
		const rows = [];
		for (const [index, provider] of providers.entries()) {
			const rawModels = modelLists[index];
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
		// 设置里只填模型名、没填供应商时，供应商是从本会话借来的。会话跑在另一家 provider 上
		// （比如会话用 ollama，设置的模型属于 openai）就会拼出一个不存在的路由：
		// resolveModelInfo 失败 → failStreak 累到 3 → 闸门 blocked，UI 上只说「请换模型」。
		// 这里按裸模型名在目录里反查真正的供应商，找不到就写清楚，别让用户猜。
		if (prefs.model && !prefs.provider && provider) {
			const catalog = await loadCatalog();
			const owner = catalog.find((row) => (row.models ?? []).some((item) => item.id === model));
			if (owner && owner.id !== provider) {
				pushLog(`模型 ${model} 不在 ${provider} 上，按模型目录改用 ${owner.id}`);
				provider = owner.id;
			} else if (!owner) {
				pushLog(`模型目录里没有 ${model}，沿用 ${provider}/${model}`);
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

	const waitForCapacity = async (agent, controller, need = 1, rootId) => {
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
			if (rootId && pendingAbort.has(rootId)) return 'aborted';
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
		gate.scope = record.files;
		gate.round = record.round;
		gate.attemptedRound = record.round;
		snapshotScope(gate, record.files);
		gate.blockedNotified = false;
		const blocking = gate.blockOn.some((severity) => (record.counts[severity] ?? 0) > 0);
		gate.failStreak = 0;
		gate.failStreakNotified = false;
		if (!blocking) {
			gate.phase = 'passed';
		} else if (record.round >= gate.maxRounds) {
			gate.phase = 'blocked';
		} else {
			gate.phase = 'awaiting-fix';
		}
		// 只清掉「这一轮真正送进提示词」的脏标记：审查期间主 agent 新写的文件要留到下一轮。
		for (const file of record.reviewedDirty ?? []) dropDirty(gate, file);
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
	const runReview = async (gate, options = {}) => {
		if (inflight.has(gate.rootSessionId)) return;
		const prefs = readPrefs(ctx);
		if (!prefs.enabled && !options.force) return;

		// 新一轮还是复审：由「上一轮是否留下 open 问题」决定，而不是靠主 agent 声明。
		// 「上一轮真的完成过」才是复审：失败轮会把半份 findings 留在闸门上做展示，
		// 那批问题主 agent 还没改，按复审审会让审查员去核对根本不存在的修改。
		const isRecheck = gate.findings.length > 0 && gate.phase !== 'passed' && gate.partial !== true;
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
			for (const file of gate.dirty) {
				const key = pathKey(gate, file);
				if (!merged.has(key)) merged.set(key, file);
			}
			gate.dirty = new Set(merged.values());
			gate.dirtyIndex = merged;
		}

		const route = await resolveRoute(prefs, agent);
		if (!route) {
			const catalog = await loadCatalog();
			const detail = catalog.length === 0
				? '读不到任何供应商/模型'
				: `目录里有 ${catalog.length} 个供应商，但没解析出可用模型`;
			throw new Error(`没有可用的审查模型（${detail}）。自动选择会跟随本会话模型；也可以在「设置 → 交付前审查」里手动选模型。`);
		}
		// 解析模型可能要几秒（拉目录 + 读会话模型），这期间用户可能已经点了「中止」。
		if (takePendingAbort(gate.rootSessionId)) throw new Error('审查在准备阶段被中止');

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
		pushLog(
			`第 ${round} 轮派遣：${route.provider}/${route.model}` +
			`${route.reasoningEffort ? ` · ${route.reasoningEffort}` : ''}` +
			`${route.auto ? `（自动：${route.source}）` : ''}` +
			`${prefs.team ? '（团队协作 ×3）' : ''}，${files.length} 个文件`,
		);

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
		const activations = [];

		try {
			const enough = await waitForCapacity(agent, controller, teamCount, gate.rootSessionId);
			if (enough === 'aborted') throw controller.signal.reason ?? new Error('用户中止');
			if (takePendingAbort(gate.rootSessionId)) throw new Error('审查在准备阶段被中止');
			if (!enough) throw new Error('宿主并发已满（不抢占其他 agent 的资源），本轮跳过；主 agent 下次空闲时会再试。');

			for (let index = 0; index < teamCount; index += 1) {
				const text = renderPrompt({
					template: prefs.prompt,
					reviewId: teamCount > 1 ? `${reviewId}-${index + 1}` : reviewId,
					round,
					// 半份报告（partial）时不能把清单塞进提示词：renderPrompt 只看数组长度，
					// 会据此拼上「上一轮报告已经由主 agent 修改过」，而主 agent 一行都没改。
					previousFindings: isRecheck ? gate.findings : [],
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
			const timer = setTimeout(() => controller.abort(new Error('审查超时')), REVIEW_TIMEOUT_MS);
			let results;
			try {
				results = await Promise.all(activations.map((activation) => activation.result));
				// 超时 / 用户中止时 `result` 可能带着半截输出正常 resolve：直接抛真实原因，
				// 否则会被下面的解析逻辑改写成「没找到可解析的结论 JSON 块」，把人指向错误方向。
				if (controller.signal.aborted) throw controller.signal.reason ?? new Error('审查被中止');
			} finally {
				clearTimeout(timer);
			}

			const reports = results.map((result) => textOf(result?.output));
			// 先兜一份原文的路径备用：解析成功也不会写文件，只有真的走投无路才落盘。
			let reportFile;
			const findings = [];
			const seen = new Set();
			let verdict = 'unknown';
			let stopReason = 'completed';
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
				for (const item of list) {
					const key = `${item.severity}|${item.file}|${item.line}|${item.title}`;
					if (seen.has(key)) continue;
					seen.add(key);
					findings.push(item);
				}
			}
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
			}
			// 团队模式下「一份说 pass、另一份没给结论」不等于通过：每一份报告都要能解析。
			if (parsedCount > 0 && parsedCount < results.length) {
				pushLog(`本轮 ${results.length} 名审查员里只有 ${parsedCount} 份给出可解析结论，按不可解析处理`);
				verdict = 'unparsed';
			}
			// 没有输出 ≠ 没有问题。
			if (verdict === 'empty') {
				pushLog('审查员没有返回任何文本，按不可解析处理（不放行）');
				verdict = 'unparsed';
			}
			// 报告自己说 fail、却一条 findings 都没给：不能因为计数为 0 就放行。
			if (verdict === 'fail' && findings.length === 0) {
				pushLog('报告 verdict=fail 但 findings 为空，按不可解析处理（不放行）');
				verdict = 'unparsed';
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
			finalizeRound(gate, {
				id: reviewId,
				round,
				team: prefs.team,
				files,
				reviewedDirty: [...reviewedDirty],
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
				}),
				durationMs: now() - startedAt,
				reports,
				at: startedAt,
			});
		} catch (error) {
			const message = error?.message ?? String(error);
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
	const pendingAbort = new Set();
	const takePendingAbort = (id) => {
		if (!pendingAbort.has(id)) return false;
		pendingAbort.delete(id);
		return true;
	};
	const dispatch = async (gate, options = {}) => {
		const id = gate.rootSessionId;
		if (pending.has(id)) {
			// 静默跳过会让人以为「点了没反应」，留一行日志说明是被上一轮挡住的。
			pushLog('上一轮派遣还在进行，本次触发跳过');
			return;
		}
		pending.add(id);
		if (gate.recheckTimer !== undefined) {
			clearTimeout(gate.recheckTimer);
			gate.recheckTimer = undefined;
		}
		try {
			await runReview(gate, options);
		} catch (error) {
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
			pending.delete(id);
			pendingAbort.delete(id);
		}
	};

	const maybeDispatch = (gate, options = {}) => {
		if (inflight.has(gate.rootSessionId)) return;
		// 开关默认关闭：本会话没开启审查就不派（兜住 recheckTimer 之类的旁路调用）。
		if (!sessionReview.has(gate.rootSessionId)) return;
		const prefs = readPrefs(ctx);
		if (!prefs.enabled && !options.force) return;
		if (gate.dirty.size === 0 && gate.findings.length === 0 && !options.force) return;
		void dispatch(gate, options).catch((error) => {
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
				findings: gate.findings.map((item) => ({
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
					findings: (record.findings ?? []).map((item) => ({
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
		const patch = body?.patch && typeof body.patch === 'object' ? body.patch : body;
		const next = {};
		if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
		if (patch.team !== undefined) next.team = Boolean(patch.team);
		if (patch.autoRecheck !== undefined) next.autoRecheck = Boolean(patch.autoRecheck);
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
			if (pending.has(rootSessionId)) pendingAbort.add(rootSessionId);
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
			gate.counts = { P0: 0, P1: 0, P2: 0 };
			gate.round = 0;
			gate.attemptedRound = 0;
			gate.phase = 'idle';
			gate.lastError = undefined;
			gate.partial = false;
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
		try {
			const file = join(DATA_DIR, 'reports', `${String(reviewId).replace(/[^\w.-]+/gu, '_')}.txt`);
			const text = readFileSync(file, 'utf8');
			return Response.json({ ok: true, id: reviewId, round: found?.round ?? null, reports: [text] });
		} catch {
			return Response.json({ ok: false, error: '找不到这一轮报告。' }, { status: 404 });
		}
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
				pendingAbort.add(rootSessionId);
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
			if (persistTimer !== undefined) {
				clearTimeout(persistTimer);
				persistTimer = undefined;
			}
			// 卸载前把最新状态落盘：宿主的插件重载就是走这条路径，
			// 少了这一步，「装个新版本」就等于「把待审清单扔掉」。
			persistNow();
			for (const gate of gates.values()) {
				if (gate.recheckTimer !== undefined) clearTimeout(gate.recheckTimer);
			}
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
				path: SESSION_PATH,
				methods: ['POST'],
				requestBody: 'buffered',
				fetch: (request) => engine.handleSession(request),
			}),
		'dsh-review-gate: per-session switch route',
	);

	ctx.effect(
		() =>
			ctx.connection.fetch.register({
				path: REPORT_PATH,
				methods: ['GET'],
				requestBody: 'buffered',
				fetch: (request) => engine.handleReport(request),
			}),
		'dsh-review-gate: report route',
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

	// 写文件的工具：只做记录，不参与任何结果改写。
	//
	// 观察点必须是 `tools/result`（宿主文档的定义是「Observe the frozen, lossless-JSON
	// final outcome」），而不是 `tools/post-execute` —— 后者是**结果改写**的瀑布流，
	// 那一刻拿到的 result 还是中间态，抛错工具是否以 `isError` 形态出现没有保证，
	// 失败写入会被误记成本轮改动，凭空多派一轮审查、再白烧一轮复审。
	ctx.effect(
		() =>
			ctx.on('tools/result', (exec, result) => {
				try {
					engine.onToolExecuted(exec, isFailedResult(result));
				} catch {
					// 记录失败不影响工具本身。
				}
			}),
		'dsh-review-gate: observe file writes',
	);

	ctx.effect(() => ctx.on('subagent/start', (info) => engine.onSubagentStart(info)), 'dsh-review-gate: track subagent parentage');
	// 这个监听器里要搬闸门、要动集合：一旦抛错冒进宿主事件总线，整批改动就悄悄留在
	// 一个再不会 idle 的子会话上。和 `tools/result` 一样兜住并记流水账（第 23 轮 P0-1）。
	ctx.effect(
		() => ctx.on('subagent/end', (info) => {
			try {
				engine.onSubagentEnd(info);
			} catch (error) {
				journal('subagent-end-error', { message: error?.message ?? String(error) });
			}
		}),
		'dsh-review-gate: review when a coding subagent ends',
	);
	ctx.effect(() => ctx.on('agent/status', (payload) => engine.onAgentStatus(payload)), 'dsh-review-gate: recheck when the main agent goes idle');
}
