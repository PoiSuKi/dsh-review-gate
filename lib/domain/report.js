/**
 * 领域层 · 报告解析：从审查员的自由文本里取出结论 JSON，并对常见的畸形输出做有界修补。
 *
 * 纯函数，不读文件、不碰引擎状态；畸形输出的修补有上限，见 extractJsonBlock。
 */

/** 从 ContentBlock[] 里抽出纯文本。 */
export function textOf(blocks) {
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
 * 从 `start` 处的 `{` 开始截取一个括号配平的 JSON 对象。
 *
 * 跳过字符串内部的花括号（`{"detail":"用 {} 包起来"}` 这种），也跳过转义引号。
 * 截不出来（被 maxTokens 截断）返回 undefined —— 由调用方决定是否再往前找起点。
 */
export function sliceBalancedObject(text, start) {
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
export function looksLikeReport(parsed) {
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
	// findings 存在但不是数组：形态损坏的 pass 报告不能被当成「干净通过」（第 5 轮 P2-7）。
	if (parsed.findings !== undefined && !Array.isArray(parsed.findings)) return false;
	return parsed.findings !== undefined || parsed.verdict !== undefined;
}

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
export function repairBareValues(text, shared) {
	if (typeof text !== 'string') return text;
	// 一份文本共享一份预算：候选回溯在多个裸字段之间是笛卡尔积，没有预算时最坏是
	// 「每个字段的候选数 ^ 字段数」条路径，几百字符的完整报告就能同步卡住宿主主线程几十秒
	// （第 3 轮 P1-5）。步数与时间任一耗尽就收手，返回已经试出的最近候选结果。
	// `shared` 由 extractJsonBlock 传入：整篇报告（全部围栏 + 全部起点）共用同一份预算；
	// 以前每个围栏都新领一份 120ms，几十个代码围栏就能叠成几十秒（第 4 轮 P1-6）。
	const state = shared ?? newRepairState();
	return repairKeys(text, 0, '', state);
}

/** 裸值候选回溯的预算：步数（每次 tryEnd 记一步）与墙钟时间；每次 extractJsonBlock 一份。 */
const REPAIR_STEP_BUDGET = 4000;
const REPAIR_TIME_BUDGET_MS = 120;

/** 一次 extractJsonBlock 里最多允许几次「修补裸值」尝试（跨围栏、跨起点合计，第 4 轮 P1-6）。 */
const REPAIR_CALL_BUDGET = 40;

function newRepairState() {
	return { steps: 0, deadline: Date.now() + REPAIR_TIME_BUDGET_MS };
}

/**
 * 某个 `}` / `]` 之后若是 JSON 的结构分隔符（`,` / `}` / `]` / 结尾，或 `]` 之后又跟着
 * 结构收尾），它就有可能是裸值的结尾；只当候选，最终由 repairKeys 用 JSON.parse 验证。
 */
function closesStructure(text, at, ch) {
	const skip = (from) => {
		let look = from;
		while (look < text.length && /\s/u.test(text[look])) look += 1;
		return look;
	};
	const look = skip(at + 1);
	if (ch === '}') {
		if (look >= text.length || text[look] === ',' || text[look] === '}') return true;
		if (text[look] === ']') {
			const after = skip(look + 1);
			return after >= text.length || text[after] === '}' || text[after] === ']' || text[after] === ',';
		}
		return false;
	}
	return look >= text.length || text[look] === ',' || text[look] === '}' || text[look] === ']' || text[look] === '[';
}

/**
 * 裸值可能在哪里结束？返回候选位置（从近到远）。
 *
 * 裸值正文里既有成对括号（`用 {a} 包起来`、`遍历 [{id:1}] 未校验`），也可能有没闭合的左括号
 * （`代码 if (x) { return;`、`用 [{a] 包起来`）—— 左括号没闭合时，紧跟着的 `}` / `]` 既可能是
 * 正文，也可能是外层对象/数组的收尾。只看括号栈判不出来（第 6 轮 P1-1 的深度计数会吞掉外层
 * 收尾；单纯按类型配对的栈遇到没闭合的左括号同样会吞），所以这里把所有「后面跟着结构分隔符」
 * 的右括号都列为候选，交给 repairKeys 逐个用 JSON.parse 验证：最先能解析通过的那个就是正文
 * 真正的结尾（最近优先 = 尽量不把结构收尾吞进正文）。
 */
/**
 * 候选收尾之后必须像 JSON 的结构延续：`}` / `]` 收尾，或 `, "下一个键":`。
 *
 * 正文里的 `, "引文"` 后面通常没有冒号；`{a}, {b}` 这种成对括号正文后面跟的是 `{`；
 * 这些都不可能是字段的真正结尾。先做这层廉价预筛，把逗号+引号的错误候选挡在递归回溯之外
 * —— 以前每个这样的候选都会触发一次「修补后续全部字段」的递归，多个字段相乘就是指数爆炸
 * （第 3 轮 P1-5）。正文里真的写出 `, "key":` 形状的，仍会进入后面的 JSON.parse 验证。
 */
function plausibleEnd(text, end) {
	let index = end;
	const skip = () => {
		while (index < text.length && /\s/u.test(text[index])) index += 1;
	};
	skip();
	if (index >= text.length) return true;
	const ch = text[index];
	if (ch === '}' || ch === ']') return true;
	if (ch !== ',') return false;
	index += 1;
	skip();
	if (index >= text.length) return true;
	if (text[index] !== '"') return false;
	index += 1;
	while (index < text.length) {
		const c = text[index];
		if (c === '\\') {
			index += 2;
			continue;
		}
		if (c === '"') break;
		if (c === '\n' || c === '\r') return false;
		index += 1;
	}
	if (index >= text.length) return false;
	index += 1;
	skip();
	return text[index] === ':';
}

function bareEnds(text, from) {
	const ends = [];
	let end = from;
	while (end < text.length) {
		const ch = text[end];
		if (ch === ',') {
			let look = end + 1;
			while (look < text.length && (text[look] === ' ' || text[look] === '\t' || text[look] === '\n' || text[look] === '\r')) look += 1;
			// 逗号后面跟引号只说明「正文里出现了引文」或「真的到了下一个字段」，两种都可能：
			// 以前直接 return 会把后面真正的收尾候选全丢掉（第 2 轮 P1-3）。这里只收作候选，
			// 继续往后扫，由 JSON.parse 淘汰掉错误的那个。
			if (text[look] === '"') ends.push(end);
		} else if ((ch === '}' || ch === ']') && closesStructure(text, end, ch)) {
			ends.push(end);
		}
		end += 1;
	}
	if (ends.length === 0) return [text.length];
	// 先按「后面像 JSON 的结构延续」预筛，再限流：以前按原始候选数 slice(0, 240)，
	// 正文里有 240 个 `{a:i}` 之类的成对括号时，真正的收尾（最后一个）被截在表外，
	// 整轮退化成 unparsed（第 3 轮 P2-2）。预筛之后真实收尾（字段分隔逗号 / 外层 `}`）
	// 一定保留；即使通过预筛的候选仍超过 240 个，也总是保留最后一个。
	const plausible = ends.filter((end) => plausibleEnd(text, end));
	if (plausible.length === 0) return ends.slice(0, 240);
	if (plausible.length <= 240) return plausible;
	// 超过上限时要挑对候选：正文里的 `{a:0},{a:1},…` 每个 `}` 后面跟的都是 `, {`（弱候选），
	// 而真正的结构收尾后面是 `]` / `}` / 文末，或是 `, "下一个键":`。把强候选排在前面再截断，
	// 否则 241 个成对括号正文会把真正的收尾挤出前 240 个（第 3 轮 P2-2）。
	const strong = [];
	const weak = [];
	for (const end of plausible) {
		const ch = text[end];
		let rank = 2;
		if (ch === '}' || ch === ']') {
			let look = end + 1;
			while (look < text.length && /\s/u.test(text[look])) look += 1;
			if (look < text.length) {
				const next = text[look];
				if (next === '}' || next === ']') rank = 2;
				else if (next === ',') {
					look += 1;
					while (look < text.length && /\s/u.test(text[look])) look += 1;
					rank = text[look] === '"' ? 2 : 1;
				} else rank = 1;
			}
		}
		if (rank === 2) strong.push(end);
		else weak.push(end);
	}
	const ranked = strong.concat(weak);
	if (ranked.length <= 240) return ranked;
	// 只取前 240 个还不够：正文里写满 `, "key":` 形状的片段时它们全是强候选，真正的收尾
	// （最后一个字段前的逗号、外层 `}`）排在它们后面，会被整段截掉（第 4 轮 P2-2）。
	// 头部保留 200 个，尾部再保底：强候选最后 30 个、弱候选与原始候选各最后 4 个。
	const head = ranked.slice(0, 200);
	const taken = new Set(head);
	const tail = [];
	const keep = (list, count) => {
		for (const end of list.slice(-count)) {
			if (taken.has(end)) continue;
			taken.add(end);
			tail.push(end);
		}
	};
	keep(strong, 30);
	keep(weak, 4);
	keep(ends, 4);
	return head.concat(tail).slice(0, 240);
}

/**
 * 从 `at` 起完整扫一个 JSON 值（字符串 / 对象 / 数组 / 数字 / true / false / null），
 * 返回值的结束位置（不含）；扫不出完整值返回 -1。
 *
 * 只做词法级的配平，合法性最后仍由 JSON.parse 复核：`[0 未校验`、`{a: 1 未校验`
 * 这样缺右括号、或 `[0] 未校验` 这样合法前缀后接说明文字的裸值，都不能被当成合法 JSON 放行
 * （第 2 轮 P1-2）。
 */
function jsonValueEnd(text, at) {
	const first = text[at];
	if (first === '"') {
		let index = at + 1;
		while (index < text.length) {
			const ch = text[index];
			if (ch === '\\') {
				index += 2;
				continue;
			}
			if (ch === '"') return index + 1;
			if (ch === '\n' || ch === '\r') return -1;
			index += 1;
		}
		return -1;
	}
	if (first === '{' || first === '[') {
		let depth = 0;
		let quote = '';
		let escaped = false;
		for (let index = at; index < text.length; index += 1) {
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
			if (ch === '{' || ch === '[') depth += 1;
			else if (ch === '}' || ch === ']') {
				depth -= 1;
				if (depth === 0) return index + 1;
				if (depth < 0) return -1;
			}
		}
		return -1;
	}
	if (first === '-' || (first >= '0' && first <= '9')) {
		const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u.exec(text.slice(at));
		return number ? at + number[0].length : -1;
	}
	for (const word of ['true', 'false', 'null']) {
		if (text.startsWith(word, at)) return at + word.length;
	}
	return -1;
}

/**
 * 裸值正文 `from..to` 自身的括号是否完全配平（类型也要对上、不能有下溢）。
 *
 * `数组 [{a}]` 的正文在 `]` 处配平，而在内部 `}` 处没有；`代码 if (x) { return;`
 * 永远配不平。前者能据此找到保留全文的结尾，后者交给「最近可解析」兜底（第 2 轮 P1-4）。
 */
function balancedBody(text, from, to) {
	const pairs = { '{': '}', '[': ']' };
	const stack = [];
	for (let index = from; index < to; index += 1) {
		const ch = text[index];
		if (ch === '{' || ch === '[') {
			stack.push(ch);
		} else if (ch === '}' || ch === ']') {
			const top = stack[stack.length - 1];
			if (top === undefined || pairs[top] !== ch) return false;
			stack.pop();
		}
	}
	return stack.length === 0;
}

/** 修补后的文本里第一个完整对象能不能被 JSON.parse（允许后面还有说明文字）。 */
function looksLikeJson(text) {
	const at = text.indexOf('{');
	if (at < 0) return false;
	const object = sliceBalancedObject(text, at);
	if (!object) return false;
	try {
		JSON.parse(object);
		return true;
	} catch {
		return false;
	}
}

function repairKeys(text, cursor, out, state) {
	const keys = ['"detail":', '"suggestion":', '"title":'];
	let best;
	for (const key of keys) {
		const at = text.indexOf(key, cursor);
		if (at >= 0 && (best === undefined || at < best.at)) best = { key, at };
	}
	if (best === undefined) return out + text.slice(cursor);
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
	// 合法值要按「整个 token」判定，不能只看首字符（第 1 轮 P2-1）：
	// · `"detail":3 个调用点均未校验` 以前被当成数字放行，只输出首字符 `3`，余下中文仍是裸文本；
	// · `"detail":true 的问题` 以前被 startsWith('true') 放行，同样绕过了修补。
	const isDelimiterAt = (at) => {
		let look = at;
		while (look < text.length && /\s/u.test(text[look])) look += 1;
		return look >= text.length || text[look] === ',' || text[look] === '}' || text[look] === ']';
	};
	// 合法值必须按「整个 token」判定：从 valueFrom 起扫得出一个完整的 JSON 值，
	// 后面紧跟结构分隔符，而且这个切片真能被 JSON.parse —— 三者缺一不可。
	// `[` / `{` 开头但没闭合、或合法前缀后接中文说明的裸值，都要落到下面的修补路径；
	// 合法时整段原样跳过（包括字符串里的引号），不再逐字符重扫，免得值里的
	// `"title":` 之类字样被误当成字段（第 2 轮 P1-2）。
	let legalEnd = -1;
	const tokenEnd = jsonValueEnd(text, valueFrom);
	if (tokenEnd > valueFrom && isDelimiterAt(tokenEnd)) {
		try {
			JSON.parse(text.slice(valueFrom, tokenEnd));
			legalEnd = tokenEnd;
		} catch {
			legalEnd = -1;
		}
	}
	if (legalEnd > 0) return repairKeys(text, legalEnd, out + text.slice(valueFrom, legalEnd), state);
	// 裸值：JSON.stringify 统一处理反斜杠、引号、换行、制表符及其他控制字符（第 5 轮 P2-3）。
	// 结尾选择分两遍（第 2 轮 P1-4）：
	//   1. 正文自身括号完全配平的候选里，从近往远找，能通过 JSON.parse 的即用：
	//      `数组 [{a}]` 的内部 `}` 处括号没配平会被跳过，落到 `]` 处保留全文；
	//      而 `标题,"detail":…` 这种裸值后面的真字段分隔符（逗号，配平）会先被选中，
	//      不会反过来把后续字段吞进标题里。
	//   2. 正文有未闭合 / 失配括号（代码片段）时，退回到「最近可解析」——紧跟着的 `}` 更可能
	//      是外层对象的收尾，而正文里的括号本来就不配平。
	const exhausted = () => state.steps >= REPAIR_STEP_BUDGET || Date.now() > state.deadline;
	// 预算耗尽后不再枚举候选（bareEnds 要一路扫到文末），原样吐出剩余文本，交给调用方的
	// 严格 JSON.parse 判定：修补只负责救回报告，不能在没有预算时继续烧主线程时间（第 4 轮 P1-6）。
	if (exhausted()) return out + text.slice(valueFrom);
	const ends = bareEnds(text, valueFrom);
	let fallback;
	let outOfBudget = false;
	// 第一遍试过的候选记下来，第二遍只补试被 balancedBody 跳过的（第 6 轮 P2-2）：
	// 无过滤地重跑已失败的平衡候选只会重复消耗共享的步数 / 时间预算，把后面真正的收尾挤掉。
	const tried = new Set();
	const tryEnd = (end) => {
		state.steps += 1;
		return repairKeys(text, end, out + JSON.stringify(text.slice(valueFrom, end).trim()), state);
	};
	for (const end of ends) {
		if (!balancedBody(text, valueFrom, end)) continue;
		if (exhausted()) {
			outOfBudget = true;
			break;
		}
		tried.add(end);
		const next = tryEnd(end);
		if (fallback === undefined) fallback = next;
		if (looksLikeJson(next)) return next;
	}
	if (!outOfBudget) {
		for (const end of ends) {
			if (tried.has(end)) continue;
			if (exhausted()) break;
			const next = tryEnd(end);
			if (fallback === undefined) fallback = next;
			if (looksLikeJson(next)) return next;
		}
	}
	return fallback ?? (out + text.slice(valueFrom));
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
export function extractJsonBlock(text) {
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
	// 整篇报告共用一份修补预算 + 修补次数上限（第 4 轮 P1-6）：以前每个围栏都新开一份
	// 120ms / 4000 步，几十个代码围栏就能把 120ms 乘成几十秒，同步卡住宿主主线程。
	const budget = newRepairState();
	let repairCalls = 0;
	const canRepair = () => {
		if (repairCalls >= REPAIR_CALL_BUDGET) return false;
		if (budget.steps >= REPAIR_STEP_BUDGET) return false;
		return Date.now() <= budget.deadline;
	};
	// 围栏候选只有几十个，可以额外跑一次「修补裸值」再解析；暴力回溯那几千个起点不做，
	// 否则每轮都多出几千次全文扫描。
	const tryStartRepaired = (start) => {
		// 廉价预筛，必须在扣修补次数之前（第 7 轮 P1-1）：repairBareValues 只改 detail / suggestion / title
		// 三个字段的值，不会改切片开头。起点之后第一个非空白字符不是 `{` 时，这段切片永远是
		// 「js 代码围栏正文」或「闭合围栏之后的文字」，不可能变成报告对象。
		// 以前先 repairCalls += 1 再试，20 条 findings 各嵌一个 js 代码块（40+ 个围栏标记）
		// 就能把 40 次修补预算耗在内嵌代码块和闭合围栏上；真正的 json 结论块起点排在它们前面，
		// 轮到时 canRepair() 已为 false，整轮被误判成 unparsed。
		let head = start;
		while (head < text.length && /\s/u.test(text[head])) head += 1;
		if (text[head] !== '{') return undefined;
		if (!canRepair()) return undefined;
		repairCalls += 1;
		// 先修补再切片：裸值里可能有没闭合的左括号（`代码 if (x) { return;`），
		// sliceBalancedObject 只认字符串，会被这个 `{` 骗得永远配不平，连修补的机会都没有。
		// repairBareValues 先把裸值包成字符串，之后切片就能正常跳过它（第 7 轮 P1-2）。
		const candidate = sliceBalancedObject(repairBareValues(text.slice(start), budget), 0);
		if (!candidate || !candidate.includes('"findings"')) return undefined;
		try {
			const parsed = JSON.parse(candidate);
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
	for (const start of ordered) {
		if (!canRepair()) break;
		if (!keyNear(start)) continue;
		// 同样先修补再切片（见 tryStartRepaired 的注释）：裸值里的未闭合 `{` 不能让切片失败。
		// 与围栏路径共用同一份预算与次数上限（第 4 轮 P1-6），不再各领一份。
		repairCalls += 1;
		const candidate = sliceBalancedObject(repairBareValues(text.slice(start), budget), 0);
		if (!candidate || candidate.length < 40 || !candidate.includes('"findings"')) continue;
		try {
			const parsed = JSON.parse(candidate);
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
