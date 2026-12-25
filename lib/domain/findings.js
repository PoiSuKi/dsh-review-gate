/**
 * 领域层 · 问题清单：分级、计数、结论推导、跨轮次携带、提示词投影。
 *
 * 纯函数，不依赖宿主、文件系统与引擎状态；可以被单测直接 import（见 test/parse.test.mjs）。
 */

export const SEVERITIES = ['P0', 'P1', 'P2'];

/** 复审时「报告没点名」的补录前缀；判定补录条目是否阻断也要用它认人。 */
export const UNVERIFIED_PREFIX = '复审报告未提及该条，按未修处理。';

export const clampInt = (value, min, max, fallback) => {
	const n = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, Math.round(n)));
};

/** 一份新的空计数（固定三档 P0 / P1 / P2，不共享引用）。 */
export function emptyCounts() {
	return { P0: 0, P1: 0, P2: 0 };
}
/** 把 findings 归一化成 UI/闸门都能用的形状。 */
export function normalizeFindings(list) {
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
			// title 为空串或纯空白时回退到 detail（第 5 轮 P2-6）；先各取 trim 后的非空串，再截断。
			title: (String(item.title ?? '').trim() || String(item.detail ?? '').trim()).slice(0, 300),
			detail: String(item.detail ?? '').slice(0, 2000),
			suggestion: String(item.suggestion ?? '').slice(0, 2000),
			previous: item.previous === undefined ? undefined : String(item.previous),
		});
		if (out.length >= 120) break;
	}
	return out;
}

/** 统计 open/unverified 的严重度计数。 */
export function countOpen(findings) {
	const counts = { P0: 0, P1: 0, P2: 0 };
	for (const item of findings) {
		if (item.status === 'fixed') continue;
		counts[item.severity] = (counts[item.severity] ?? 0) + 1;
	}
	return counts;
}

/**
 * 团队审查的结果合并（第 1 轮 P1-1）：同一问题以「等级 + 归一化文件 + 行 + 标题」为键。
 *
 * 旧实现 `seen.has(key) → continue` 只保留先到的那条：审查员 A 把旧问题标成 `fixed`
 * 先进入结果，B/C 对同一键报 `open` / `unverified` 时被整条丢掉，复审核对只看到
 * `fixed` 认为已点名，一条没修的阻断问题就这样被放行。合并规则：
 * · 已有条目是 `fixed`、新条目不是 → 用新条目替换（保留新条目的 id / previous / detail，
 *   新条目没带时回退旧值）；反向（已有 open、新到 fixed）不降级；
 * · 两条都不是 `fixed`：保留先到的（id / previous 以先到的为准）。
 */
export function mergeTeamFindings(list, cwd) {
	const out = [];
	const byKey = new Map();
	for (const raw of Array.isArray(list) ? list : []) {
		if (!raw || typeof raw !== 'object') continue;
		const key = `${raw.severity}|${fileKey(raw.file, cwd)}|${raw.line}|${raw.title}`;
		const at = byKey.get(key);
		if (at === undefined) {
			byKey.set(key, out.length);
			out.push(raw);
			continue;
		}
		const prior = out[at];
		if (prior.status === 'fixed' && raw.status !== 'fixed') {
			out[at] = {
				...prior,
				...raw,
				id: raw.id || prior.id,
				previous: raw.previous ?? prior.previous,
				detail: raw.detail || prior.detail,
				suggestion: raw.suggestion || prior.suggestion,
			};
		}
	}
	return out;
}

/**
 * 重载接管时判断一条待审文件是否还值得保留。
 * cwd 未知时相对路径**无处可解析**（宿主 apply_patch 的参数就是相对 Session cwd 的路径），
 * 这不代表文件不存在：在这里剔除等于静默漏审。保留它们，等首轮 runReview 拿到 cwd 再核对。
 */
export function keepOnHydrate(row, file, absOf, isFile) {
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
export function mergeVerdict({ parsedOk, openCount, blockingCount, anyFail }) {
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
export function fileKey(file, cwd) {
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

/** 闸门视角下的归一化键：等于 fileKey(file, gate.cwd)；待审去重、复审核对共用同一套规则。 */
export const pathKey = (gate, file) => fileKey(file, gate?.cwd);

/**
 * 复审核对：上一轮哪些问题这一轮没被点名。
 * 「点名」不能只比对 id —— 审查员每轮从 P1-1 重新编号是常见行为，编号一旦被新问题
 * 复用，旧问题会被当成「已提到」静默丢弃。所以 id 必须与文件一起对上，且**同文件内
 * 复用编号**也要能分辨：审查范围常常只有一两个大文件，`P1-1` 在同一文件里反复被复用。
 * 行号会随编辑漂移，所以行号差 ≤ 3 或标题一致就认作同一条；都不同则视为未点名。
 */
export function carriedFindings(previous, findings, cwd) {
	const sameIssue = (item, old) => {
		const hasLines = Number(item.line) > 0 && Number(old.line) > 0;
		if (hasLines && Math.abs(Number(item.line) - Number(old.line)) <= 3) return true;
		// 两个空标题不能算「同一条问题」：否则旧问题会被同编号、同文件的新条目静默核销（第 5 轮 P2-6）。
		const left = String(item.title ?? '').trim();
		const right = String(old.title ?? '').trim();
		return left.length > 0 && left === right;
	};
	const mentioned = new Map();
	const push = (key, item) => {
		const rows = mentioned.get(key);
		if (rows) rows.push(item);
		else mentioned.set(key, [item]);
	};
	for (const item of findings) {
		// `previous` 是审查员对「这一条在上一轮叫什么」的声明，但它只对同一条问题成立：
		// 团队模式下两位审查员各自从 P1-1 编号，上一轮可以同时存在 a.js 的 P1-1 与
		// b.js 的 P1-1。以前只按 id 建全局 prev 键，a.js 那条标了 fixed 就把 b.js
		// 未核对的 P1-1 一起跳过，阻断项静默消失（第 4 轮 P1-7）。所以 previous 键也要
		// 带文件，并且要 sameIssue 成立才算点名。
		if (item.previous) push(`prev:${item.previous}|${fileKey(item.file, cwd)}`, item);
		if (!item.id) continue;
		push(`id:${item.id}|${fileKey(item.file, cwd)}`, item);
	}
	const carried = [];
	for (const old of previous ?? []) {
		if (old.status === 'fixed') continue;
		// 文件缺失时 fileKey 为空串：除非旧条目也没有文件，否则两边对不上，不会误跳过。
		const oldFile = fileKey(old.file, cwd);
		const declared = mentioned.get(`prev:${old.id}|${oldFile}`);
		if (declared?.some((item) => sameIssue(item, old))) continue;
		const sameId = mentioned.get(`id:${old.id}|${oldFile}`);
		if (sameId?.some((item) => sameIssue(item, old))) continue;
		// 每轮都没提到时不能反复前缀，否则设置页那条 detail 会越长越长。
		const detail = old.detail?.startsWith(UNVERIFIED_PREFIX) ? old.detail : `${UNVERIFIED_PREFIX}${old.detail ?? ''}`.trim();
		carried.push({ ...old, status: 'unverified', detail });
	}
	return carried;
}

/**
 * 这一轮失败时给用户看的那句话。
 *
 * 以前不管什么原因都写「没解析出结论 JSON」，于是「审查员被中止」「输出被截断」
 * 「审查员拒答」全被指向提示词，排障方向是错的。这里按 stopReason 分支，
 * 只有真的正常结束却没吐 JSON 时才提 {{reportContract}}。
 */
export function roundErrorText({ verdict, stopReason, reportChars, reportFile, held, sessionOff, reason }) {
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
	if (verdict === 'unparsed') {
		// 不是每种 unparsed 都是「没解析出 JSON」（第 7 轮 P2-6）：审查员给了合法 JSON，只是结论自相矛盾
		// （自述 fail 却一条未修问题都没有），或团队里其他人的报告不可解析 —— 让用户去改提示词是错误方向。
		if (reason === 'contradictory') return `审查报告已解析出结论 JSON，但审查员自述 fail 却没有任何未修问题，结论自相矛盾，本轮按不可解析处理（不放行）${saved}。请查看原文核对审查员给出的问题清单。`;
		if (reason === 'partial') return `团队里有审查员没有给出可解析的结论 JSON，本轮按不可解析处理（不放行）${saved}。请查看原文核对每名审查员的输出。`;
		if (reason === 'empty') return `审查员没有返回任何文本${saved}，本轮按不可解析处理（不放行）。`;
		return `审查报告已返回（${chars} 字符），但没解析出结论 JSON${saved}。请查看原文，并确认提示词包含 {{reportContract}}。`;
	}
	if (verdict === 'unknown') return `审查员没有返回任何内容（stopReason: ${stopReason}）${saved}。这批改动保留，下次空闲自动重试。`;
	return undefined;
}

/**
 * 复审提示词里的「上一轮问题清单」：只带核对必需的字段，长文本各截 300 字。
 * 条目多到整段超预算时退化成「只有 id / 等级 / 文件 / 行号 / 标题」，
 * 由审查员按上一轮报告自行翻查完整描述。
 */
export function recheckFindings(list) {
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

/**
 * 落盘只保留「重载后能接上」所需的最小集合。
 * 报告全文留在内存与 `reports/*.txt` 里，状态文件里没必要塞几十万字的
 * detail / suggestion —— `touch()` 一轮会被调用几十次，去抖后仍是主线程上
 * 的 JSON.stringify + writeFileSync，体积直接决定卡顿。
 */
export const slimFinding = (item) => ({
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
