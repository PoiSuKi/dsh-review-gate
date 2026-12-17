/**
 * 纯函数回归测试（node:test）。
 *
 * 这里**不 import** index.js：它是宿主插件模块，`import z from '@deepseek-ai/schemastery'`
 * 只在 profile 的解析链里成立，源码目录直接 import 会解析失败。所以按源码文本切出
 * 纯函数再求值——和插件在宿主里的运行路径无关，只测算法本身。
 *
 *   npm test          → node --test
 *   node test/parse.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE = readFileSync(join(HERE, '..', 'index.js'), 'utf8');

/** 从 index.js 里切一段表达式（`const NAME = ...;` 或 `function NAME(){}`）。 */
function slice(source, name) {
	const decl = source.search(new RegExp(`(?:function ${name}\\s*\\(|const ${name}\\s*=)`, 'u'));
	assert.ok(decl >= 0, `index.js 里找不到 ${name}`);
	let from;
	if (source.slice(decl).startsWith('function')) {
		// 参数表可能是解构（`function f({ a, b })`）：先把括号配平，别把参数的 `}` 当成函数结束。
		let depth = 0;
		let close = -1;
		for (let i = source.indexOf('(', decl); i < source.length; i += 1) {
			if (source[i] === '(') depth += 1;
			else if (source[i] === ')') {
				depth -= 1;
				if (depth === 0) {
					close = i;
					break;
				}
			}
		}
		assert.ok(close > 0, `${name} 的参数表没有闭合`);
		from = source.indexOf('{', close);
	} else {
		// 表达式体：`=` 之后跳过空白；以 `/` 开头就是正则字面量，不能按括号配平切。
		const eq = source.indexOf('=', decl);
		let cursor = eq + 1;
		while (cursor < source.length && /\s/u.test(source[cursor])) cursor += 1;
		from = source[cursor] === '/' ? cursor : source.slice(decl).search(/[[({]/u) + decl;
		// 箭头函数 `const f = (a, b) => { ... }`：参数表自己会先配平到 0，
		// 得跳过 `=>`，否则切出来只剩一行参数表。
		if (source[from] === '(') {
			let depth = 0;
			let close = -1;
			for (let i = from; i < source.length; i += 1) {
				if (source[i] === '(') depth += 1;
				else if (source[i] === ')') {
					depth -= 1;
					if (depth === 0) {
						close = i;
						break;
					}
				}
			}
			const arrow = close > 0 ? source.slice(close + 1).match(/^\s*=>\s*/u) : null;
			if (arrow) from = close + 1 + arrow[0].length;
		}
	}
	// 正则字面量（`const RE = /a(b)/gu;`）里的小括号、引号都不该参与括号配平。
	if (source[from] === '/') {
		let inClass = false;
		let escaped = false;
		for (let i = from + 1; i < source.length; i += 1) {
			const ch = source[i];
			if (escaped) {
				escaped = false;
				continue;
			}
			if (ch === '\\') {
				escaped = true;
				continue;
			}
			if (ch === '[') inClass = true;
			else if (ch === ']') inClass = false;
			else if (ch === '/' && !inClass) {
				const semi = source.indexOf(';', i);
				return source.slice(decl, semi + 1);
			}
		}
		throw new Error(`${name} 的正则字面量没有闭合`);
	}
	let depth = 0;
	let quote = '';
	let escaped = false;
	for (let i = from; i < source.length; i += 1) {
		const ch = source[i];
		if (quote) {
			if (escaped) escaped = false;
			else if (ch === '\\') escaped = true;
			else if (ch === quote) quote = '';
			continue;
		}
		if (ch === '"' || ch === "'" || ch === '`') {
			quote = ch;
			continue;
		}
		if (ch === '{' || ch === '[' || ch === '(') depth += 1;
		else if (ch === '}' || ch === ']' || ch === ')') {
			depth -= 1;
			if (depth === 0) return source.slice(decl, i + 1);
		}
	}
	throw new Error(`${name} 没有闭合`);
}

const names = [
	'sliceBalancedObject',
	'looksLikeReport',
	'repairBareValues',
	'roundErrorText',
	'extractJsonBlock',
	'parseBlockOn',
	'parseTriggerScope',
	'parseReviewScope',
	'isCodeFile',
	'extractPatchPaths',
	'extractPaths',
	'normalizeFindings',
	'countOpen',
	'pathKey',
	'keepOnHydrate',
	'mergeVerdict',
	'carriedFindings',
	'isWriteTool',
	'isFailedResult',
	'classifyAbort',
	'fileKey',
	'recheckFindings',
	'slimFinding',
];
const prelude = [
	'SEVERITIES',
	'CODE_EXTENSIONS',
	'CODE_BARE_NAMES',
	'PATCH_PATH_PATTERNS',
	'PATH_KEYS',
	'PATH_LIST_KEYS',
	'PATCH_TEXT_KEYS',
	'INLINE_PATH_PATTERN',
	'clampInt',
	'WRITE_TOOLS',
	'NOT_FILE_TOOLS',
]
	.map((name) => `${slice(SOURCE, name)};`)
	.join('\n');
// UNVERIFIED_PREFIX 是纯字面量：slice() 对「等号右边没有括号」的 const 会走表达式分支
// 取巧失败（search 返回 -1），把后面整段代码一起切进来，导致 SEVERITIES 重复声明。
// 但不能手抄副本 —— 文案改了测试照样绿，而 `carriedBlocking` 的判定跟着真实文案走。
// 用正则从源码直接取值，仍不依赖 slice()。
const UNVERIFIED_PREFIX = SOURCE.match(/const UNVERIFIED_PREFIX = '([^']+)';/u)?.[1];
assert.ok(UNVERIFIED_PREFIX, 'index.js 里找不到 UNVERIFIED_PREFIX 字面量');
const body = names.map((name) => slice(SOURCE, name)).join('\n');
const preludeText = `${prelude}\nconst UNVERIFIED_PREFIX = ${JSON.stringify(UNVERIFIED_PREFIX)};`;
// isCodeFile 用到 `basename`，切片求值时补一个等价实现（只做路径最后一段）。
const basename = (value) => String(value).replaceAll('\\', '/').split('/').filter(Boolean).pop() ?? '';
const scope = new Function('basename', `${preludeText}\n${body}\nreturn { ${names.join(', ')} };`)(basename);
const {
	extractJsonBlock,
	parseBlockOn,
	parseTriggerScope,
	parseReviewScope,
	isCodeFile,
	extractPatchPaths,
	roundErrorText,
	extractPaths,
	normalizeFindings,
	countOpen,
	pathKey,
	keepOnHydrate,
	mergeVerdict,
	carriedFindings,
	isWriteTool,
	isFailedResult,
	classifyAbort,
	fileKey,
	repairBareValues,
	recheckFindings,
	slimFinding,
} = scope;

const FENCE = String.fromCharCode(96, 96, 96);

test('extractJsonBlock 认得内嵌代码围栏的真实报告', () => {
	const report = {
		reviewId: 'rg-1',
		verdict: 'fail',
		counts: { P0: 0, P1: 1, P2: 0 },
		findings: [
			{
				id: 'P1-1',
				severity: 'P1',
				title: '下标偏移',
				detail: `pick(list, 0) 返回第二项：\n${FENCE}js\nreturn list[index + 1];\n${FENCE}`,
				suggestion: '改成 list[index]',
			},
		],
	};
	const text = ['## 结论', '', `${FENCE}json`, JSON.stringify(report, null, 2), FENCE, '', '以上。'].join('\n');
	const parsed = extractJsonBlock(text);
	assert.equal(parsed?.verdict, 'fail');
	assert.equal(parsed?.findings?.length, 1);
});

test('extractJsonBlock 认裸 JSON，拒数组与半截对象', () => {
	assert.equal(extractJsonBlock('审查完毕。\n{"verdict":"pass","findings":[]}')?.verdict, 'pass');
	// 首键前缀很长（审查员把 summary 写最前面）且没有围栏：预筛窗口必须覆盖到键名，
	// 否则整轮会被判成「无法解析」，排障方向还会被指到提示词上。
	const longPrefix = `{"summary":"${'x'.repeat(400)}","reviewId":"rg-1","verdict":"fail","counts":{"P0":0,"P1":1,"P2":0},"findings":[{"id":"P1-1","severity":"P1","title":"t"}]}`;
	assert.equal(extractJsonBlock(`报告：\n${longPrefix}`)?.verdict, 'fail');
	assert.equal(extractJsonBlock(`${FENCE}json\n[{"id":"P1-1"}]\n${FENCE}`), undefined);
	assert.equal(extractJsonBlock(`${FENCE}json\n{"verdict":"fail","findings":[{"id":}]}\n${FENCE}`), undefined);
	assert.equal(extractJsonBlock('看起来没问题。'), undefined);
});

test('extractJsonBlock：无围栏裸 JSON 长首键前缀 + 裸值也能解析', () => {
	// 首键 summary 超过 2000 字符，keyNear 预筛会跳过修补路径；但顶层起点本身被豁免，
	// 必须在那里也补一次修补尝试（第 30 轮 P2-2）。
	const bare = `{"summary":"${'x'.repeat(2500)}","verdict":"fail","findings":[{"id":"P1-1","severity":"P1","file":"a.js","line":1,"title":"t","detail":裸值内容,"status":"open"}]}`;
	const parsed = extractJsonBlock(`报告如下：\n${bare}`);
	assert.equal(parsed?.verdict, 'fail');
	assert.equal(parsed?.findings?.[0]?.detail, '裸值内容');
});

test('extractJsonBlock 能修好「值没加引号」的报告', () => {
	// 真机样本（0.1.26 那轮的 reports/rg-1-ghtje.txt）长这样：detail 的值没加引号，
	// 直接以 `for (const row of …` 开头，后面接一整句中文。JSON.parse 必然失败，
	// 但报告本身是有结论的 —— 判成「无法解析」等于把可用的清单丢进垃圾箱。
	const broken = [
		`${FENCE}json`,
		'{"reviewId":"rg-1","round":1,"verdict":"fail","counts":{"P0":0,"P1":1,"P2":1},"findings":[',
		'{"id":"P1-1","severity":"P1","file":"a.js","line":3,"title":"t1","detail":for (const row of rows) 都会覆盖；,"suggestion":"改循环","status":"open"},',
		'{"id":"P2-1","severity":"P2","file":"b.js","line":9,"title":"t2","detail":"正常字符串","suggestion":"无","status":"open"}]}',
		FENCE,
	].join('\n');
	const parsed = extractJsonBlock(broken);
	assert.equal(parsed?.verdict, 'fail');
	assert.equal(parsed?.findings.length, 2);
	assert.match(parsed.findings[0].detail, /for \(const row of rows\)/u);
	assert.equal(parsed.findings[1].detail, '正常字符串');
	// 合法 JSON 不能被修补逻辑改坏
	const clean = `${FENCE}json\n{"verdict":"pass","findings":[{"id":"P2-1","severity":"P2","title":"t","detail":"含 \\" 引号"}]}\n${FENCE}`;
	assert.equal(extractJsonBlock(clean)?.findings[0].detail, '含 " 引号');
});

test('repairBareValues：跳过空白判定，成对花括号不截断', () => {
	// 合法值冒号后带空格：不能被当成裸值重新加引号（会变成 "\"合法标题\""）
	const spaced = '{"verdict":"fail","findings":[{"id":"P1-1","title": "合法标题","detail":裸值含中文,"suggestion":"x","status":"open"}]}';
	const fixed = JSON.parse(repairBareValues(spaced));
	assert.equal(fixed.findings[0].title, '合法标题');
	assert.equal(fixed.findings[0].detail, '裸值含中文');
	// 裸值里出现成对花括号：遇到第一个 } 就收尾会把值截断，整份 JSON 仍非法
	const braced = '{"verdict":"fail","findings":[{"id":"P1-1","detail":用 {a} 包起来,"suggestion":"x","status":"open"}]}';
	const parsed = JSON.parse(repairBareValues(braced));
	assert.equal(parsed.findings[0].detail, '用 {a} 包起来');
	// 合法的 true / null 不能被当成裸值
	const literals = '{"verdict":"fail","findings":[{"id":"P1-1","a":true,"b":null,"c":-1,"d":0.5,"title":"t","status":"open"}]}';
	assert.deepEqual(JSON.parse(repairBareValues(literals)).findings[0].a, true);
	assert.equal(JSON.parse(repairBareValues(literals)).findings[0].b, null);
});

test('isWriteTool：带前缀的 create_file 也要认', () => {
	assert.equal(isWriteTool('dsh_create_file'), true);
	assert.equal(isWriteTool('mcp__fs__create_file'), true);
	assert.equal(isWriteTool('createfile'), true);
});

test('parseBlockOn：没设置过也要有默认阻断等级', () => {
	assert.deepEqual(parseBlockOn(undefined), ['P0', 'P1']);
	assert.deepEqual(parseBlockOn(null), ['P0', 'P1']);
	assert.deepEqual(parseBlockOn(''), []);
	assert.deepEqual(parseBlockOn('P0'), ['P0']);
	assert.deepEqual(parseBlockOn('P2,P0'), ['P2', 'P0']); // 保留用户输入顺序，UI 回显才一致
});

test('isCodeFile：代码算，文档不算', () => {
	for (const file of ['a/b.ts', 'main.go', 'Dockerfile', 'x/y.py', 'pkg/mod.rs', 'ui/App.vue', '.env.example']) {
		assert.equal(isCodeFile(file), true, file);
	}
	for (const file of ['README.md', 'docs/spec.MD', 'logo.png', 'report.docx', 'notes.txt', 'data.csv']) {
		assert.equal(isCodeFile(file), false, file);
	}
});

test('extractPatchPaths：补丁里的增删改与移动都要取到路径', () => {
	const patch = [
		'*** Begin Patch',
		'*** Update File: src/a.js',
		'@@',
		'-a',
		'+b',
		'*** Add File: src/b.js',
		'+x',
		'*** Delete File: src/c.js',
		'*** Move to: src/d.js',
		'*** End Patch',
	].join('\n');
	const paths = extractPatchPaths(patch);
	assert.deepEqual(paths, ['src/a.js', 'src/b.js', 'src/c.js', 'src/d.js']);
});

test('roundErrorText：中止 / 截断 / 拒答不再甩锅给提示词', () => {
	assert.match(roundErrorText({ verdict: 'unparsed', stopReason: 'aborted', reportChars: [120] }), /aborted/u);
	assert.match(roundErrorText({ verdict: 'unparsed', stopReason: 'max-tokens', reportChars: [120] }), /截断/u);
	assert.match(roundErrorText({ verdict: 'unparsed', stopReason: 'refusal', reportChars: [120] }), /拒绝/u);
	assert.match(roundErrorText({ verdict: 'unparsed', stopReason: 'error', reportChars: [120] }), /reportContract/u);
	assert.match(roundErrorText({ verdict: 'unknown', stopReason: 'error', reportChars: [] }), /没有返回任何内容/u);
	assert.equal(roundErrorText({ verdict: 'pass', stopReason: 'completed', reportChars: [10] }), undefined);
	// 关掉「本会话开启审查」后本轮被收掉：不能说「点立即审查才会继续」（手动触发会 409）。
	const off = roundErrorText({ verdict: 'unknown', stopReason: 'aborted', reportChars: [], sessionOff: true });
	assert.match(off, /本会话审查已关闭/u);
	assert.doesNotMatch(off, /立即审查/u);
});

test('extractPaths：JSON 字符串 / 数组 / 补丁文本都要取到', () => {
	assert.deepEqual(extractPaths('{"file_path":"a/b.ts"}'), ['a/b.ts']);
	assert.deepEqual(extractPaths({ files: ['x.py', { path: 'y.go' }] }), ['x.py', 'y.go']);
	assert.ok(extractPaths({ input: '*** Begin Patch\n*** Update File: p/q.js\n*** End Patch' }).includes('p/q.js'));
	// 字符串里的内联 JSON（工具参数被序列化过）走兜底正则。
	assert.deepEqual(extractPaths('调用 write_file：{"path":"src/z.ts"}'), ['src/z.ts']);
	// 非对象、空串不该造出路径。
	assert.deepEqual(extractPaths(undefined), []);
	assert.deepEqual(extractPaths({ path: '   ' }), []);
});

test('normalizeFindings / countOpen：严重度过滤、默认 open、fixed 不计', () => {
	const out = normalizeFindings([{ severity: 'p1', file: 'a.ts' }, { severity: 'P9' }, null, 'x']);
	assert.equal(out.length, 1);
	assert.equal(out[0].severity, 'P1');
	assert.equal(out[0].status, 'open');
	assert.deepEqual(countOpen(out), { P0: 0, P1: 1, P2: 0 });
	assert.deepEqual(countOpen([{ severity: 'P1', status: 'fixed' }, { severity: 'P0', status: 'unverified' }]), {
		P0: 1,
		P1: 0,
		P2: 0,
	});
	// line 钳制 + 上限 120 条。
	assert.equal(normalizeFindings([{ severity: 'P2', line: -5 }])[0].line, 0);
	assert.equal(normalizeFindings(Array.from({ length: 200 }, () => ({ severity: 'P2' }))).length, 120);
});

test('pathKey 把同一文件的三种写法归一到同一个键', () => {
	const gate = { cwd: 'D:\\DSH WORK' };
	const absolute = pathKey(gate, 'D:\\DSH WORK\\dsh-review-gate\\index.js');
	const slashed = pathKey(gate, 'D:/DSH WORK/dsh-review-gate/index.js');
	const relative = pathKey(gate, './dsh-review-gate/index.js');
	assert.equal(absolute, 'dsh-review-gate/index.js');
	assert.equal(slashed, absolute);
	assert.equal(relative, absolute);
	// 别的盘符下的同名相对路径不能被并进同一个键，否则两个文件会被当成一个送审。
	assert.notEqual(pathKey(gate, 'C:/other/x.js'), pathKey(gate, 'D:/DSH WORK/other/x.js'));
	// 同一个盘符、但在 cwd 之外的绝对路径，也不能和 cwd 内的同名相对路径并键：
	// 0.1.18 及之前盘符被剥掉，后写入的那个文件会被 addDirty 当成重复项静默丢弃。
	assert.notEqual(pathKey(gate, 'D:/other/x.js'), pathKey(gate, 'other/x.js'));
	assert.equal(pathKey(gate, 'D:/other/x.js'), 'd:/other/x.js');
	// cwd 为空（首轮还没拿到工作目录）时更要保守：绝对路径保留盘符，相对路径保持原样。
	assert.notEqual(pathKey({ cwd: '' }, 'D:/other/x.js'), pathKey({ cwd: '' }, 'other/x.js'));
});

test('keepOnHydrate：cwd 未知时相对路径保留，别把没解析过的当成不存在', () => {
	const abs = (row, file) => `${row.cwd}/${file}`;
	const missing = () => false;
	// 最要命的路径：子 agent 用 apply_patch（相对路径）写完 → 插件重载 → 主会话 idle。
	// 此时 gate.cwd 还没被赋值，相对路径无处可解析，剔除等于静默漏审。
	assert.equal(keepOnHydrate({}, 'dsh-review-gate/index.js', abs, missing), true);
	assert.equal(keepOnHydrate({ cwd: '' }, 'src/app.ts', abs, missing), true);
	// 绝对路径可以直接判存在性：cwd 未知也能解析。
	assert.equal(keepOnHydrate({}, 'D:/x/y.js', abs, missing), false);
	// cwd 已知时才是真的核对：文件没了就该剔掉（另一台机器留下的条目）。
	assert.equal(keepOnHydrate({ cwd: 'D:/w' }, 'src/app.ts', abs, missing), false);
	assert.equal(keepOnHydrate({ cwd: 'D:/w' }, 'src/app.ts', abs, () => true), true);
	// 解析本身抛错（含 NUL 的路径 / EACCES）不能把整个 apply 带崩。
	assert.equal(keepOnHydrate({ cwd: 'D:/w' }, 'src/app.ts', () => {
		throw new Error('EACCES');
	}, () => true), false);
});

test('mergeVerdict：结论只由计数推导，团队报告不互相覆盖', () => {
	// A 写 fail + 只有 P2，B 写 pass：不能因为 B 后到就把 A 的 fail 抹掉，
	// 也不能丢掉「审查员判了 fail、但问题全在不阻断等级」这个标注。
	assert.deepEqual(mergeVerdict({ parsedOk: true, openCount: 2, blockingCount: 0, anyFail: true }), { verdict: 'pass', nonBlockingOnly: true });
	// 有阻断等级就是 fail，与谁先谁后无关。
	assert.deepEqual(mergeVerdict({ parsedOk: true, openCount: 1, blockingCount: 1, anyFail: true }), { verdict: 'fail', nonBlockingOnly: false });
	// 判了 fail 却一条未修问题都没给：自相矛盾，不能放行。
	assert.deepEqual(mergeVerdict({ parsedOk: true, openCount: 0, blockingCount: 0, anyFail: true }), { verdict: 'unparsed', nonBlockingOnly: false });
	// 复审轮把旧问题全标成 fixed：openCount 为 0，不该打成 nonBlockingOnly（那是「等级低」，不是「已修」）。
	assert.deepEqual(mergeVerdict({ parsedOk: true, openCount: 0, blockingCount: 0, anyFail: false }), { verdict: 'pass', nonBlockingOnly: false });
	// 一份都解析不出来：宁可判不可解析，也不能放行。
	assert.deepEqual(mergeVerdict({ parsedOk: false, openCount: 0, blockingCount: 0, anyFail: false }), { verdict: 'unparsed', nonBlockingOnly: false });
});

test('carriedFindings：编号被复用时旧问题仍要补录', () => {
	const previous = [
		{ id: 'P1-2', severity: 'P1', file: 'b.ts', title: '旧问题', detail: 'd', status: 'open' },
		{ id: 'P2-1', severity: 'P2', file: 'z.ts', title: '已修', status: 'fixed' },
	];
	// 审查员漏了 b.ts 那条，却把一个新问题也编成 P1-2（c.ts）且不带 previous：
	// 只按 id 比对会认为「点到了」，旧问题被静默丢弃 —— 那是一条 P1。
	const reused = carriedFindings(previous, [{ id: 'P1-2', severity: 'P1', file: 'c.ts', title: '新问题' }]);
	assert.equal(reused.length, 1);
	assert.equal(reused[0].file, 'b.ts');
	assert.equal(reused[0].status, 'unverified');
	assert.ok(reused[0].detail.startsWith('复审报告未提及该条，按未修处理。'));
	// 同 id 同 file 才算点名；显式 previous 也算。
	assert.equal(carriedFindings(previous, [{ id: 'P1-2', severity: 'P1', file: 'b.ts', title: '旧问题' }]).length, 0);
	assert.equal(carriedFindings(previous, [{ id: 'P1-9', previous: 'P1-2', severity: 'P1', file: 'b.ts', title: '旧问题' }]).length, 0);
	// 已修的不再补录；重复补录不会叠加前缀。
	const once = carriedFindings(previous, []);
	assert.equal(once.length, 1);
	const twice = carriedFindings(once, []);
	assert.equal(twice[0].detail.match(/复审报告未提及该条/gu).length, 1);
});

test('isWriteTool：写文件判定认别名，不把 todo_write / 浏览器输入当写文件', () => {
	for (const name of ['apply_patch', 'dsh_apply_patch', 'patch', 'write', 'write_file', 'edit', 'edit_file', 'multi_edit', 'create_file']) {
		assert.equal(isWriteTool(name), true, name);
	}
	// 真实回归：todo_write 曾被 `_(?:write|edit|patch)$` 后缀匹配当成写文件，
	// `target:'memory'` 被塞进待审清单。排除名单是唯一防线，必须有测试守着。
	for (const name of ['todo_write', 'todo_read', 'schedule_edit', 'schedule_create', 'memory_write', 'read_file', 'browser_type', 'bash', 'read']) {
		assert.equal(isWriteTool(name), false, name);
	}
	// 宿主会给工具名加前缀（`dsh_apply_patch` 就存在），排除名单只精确匹配时
	// `dsh_todo_write` 会落到后缀正则，`target:'memory'` 又进待审清单。
	for (const name of ['dsh_todo_write', 'dsh_schedule_edit', 'x_memory_write']) {
		assert.equal(isWriteTool(name), false, name);
	}
	// MCP 出来的名字是多段前缀（`mcp__srv__todo_write`），只剥一段会剩
	// `srv__todo_write`，照样命中 `_write$`。
	assert.equal(isWriteTool('mcp__srv__todo_write'), false);
	assert.equal(isWriteTool('mcp__srv__memory_write'), false);
});

test('carriedFindings：同一文件里编号被复用，靠行号/标题区分', () => {
	// 审查范围常常只有一两个大文件（本项目就是 index.js 单个文件），审查员每轮都从
	// P1-1 重排。只比 id+file 会把「同一文件的新问题复用了 P1-1」当成旧问题已核对。
	const previous = [{ id: 'P1-1', severity: 'P1', file: 'index.js', line: 581, title: '旧问题A', status: 'open' }];
	const reused = carriedFindings(previous, [{ id: 'P1-1', severity: 'P1', file: 'index.js', line: 1600, title: '全新的问题' }]);
	assert.equal(reused.length, 1, '同一文件里换了行号和标题，旧问题必须补录');
	// 行号因编辑漂移 3 行以内仍算同一条；标题相同也算。
	assert.equal(carriedFindings(previous, [{ id: 'P1-1', severity: 'P1', file: 'index.js', line: 583, title: '别的标题' }]).length, 0);
	assert.equal(carriedFindings(previous, [{ id: 'P1-1', severity: 'P1', file: 'index.js', line: 900, title: '旧问题A' }]).length, 0);
});

test('fileKey：路径写法漂移不产生新键', () => {
	const cwd = 'D:/DSH WORK/dsh-review-gate';
	const want = fileKey('index.js', cwd);
	assert.equal(fileKey('./index.js', cwd), want);
	assert.equal(fileKey('index.js'.replaceAll('/', '\\'), cwd), want);
	assert.equal(fileKey('D:/DSH WORK/dsh-review-gate/index.js', cwd), want);
	assert.equal(fileKey('D:\\DSH WORK\\dsh-review-gate\\index.js', cwd), want);
	// cwd 之外的文件不能被折叠成同名相对路径。
	assert.notEqual(fileKey('D:/other/index.js', cwd), want);
	assert.notEqual(fileKey('/abs/index.js', ''), want);
	// POSIX 绝对路径与「同后缀的相对路径」是两份文件，前导 `/` 不能剥。
	assert.notEqual(fileKey('/etc/x.js', '/home/u/proj'), fileKey('etc/x.js', '/home/u/proj'));
});

test('isFailedResult：失败写入的几种形态都要认出来', () => {
	assert.equal(isFailedResult({ isError: true }), true);
	assert.equal(isFailedResult(new Error('hunk 不匹配')), true);
	assert.equal(isFailedResult({ error: 'EACCES' }), true);
	assert.equal(isFailedResult({ ok: false }), true);
	assert.equal(isFailedResult({ isError: false, content: [] }), false);
	assert.equal(isFailedResult(undefined), false);
	assert.equal(isFailedResult(null), false);
});

test('extractPatchPaths：+++ 内容行不会被当成文件路径', () => {
	const patch = [
		'*** Begin Patch',
		'*** Update File: src/app.js',
		'@@',
		'-const a = 1;',
		'++counter',
		'*** End Patch',
	].join('\n');
	assert.deepEqual(extractPatchPaths(patch), ['src/app.js']);

	// 正常 diff 头（--- a/ 紧跟 +++ b/）仍要认出来。
	const diff = ['--- a/src/app.js', '+++ b/src/app.js', '@@'].join('\n');
	assert.deepEqual(extractPatchPaths(diff), ['src/app.js']);
});

test('classifyAbort：预备期中止不能被记成派遣失败', () => {
	// 还没派出审查员（inflight 未登记）时用户点中止 —— 准备阶段。
	assert.equal(classifyAbort(false, '审查在准备阶段被中止'), 'preparing');
	// 已经派出去后再中止 —— 是一条真实的 aborted 记录。
	assert.equal(classifyAbort(true, '审查在准备阶段被中止'), 'aborted');
	// 与中止无关的错误永远走失败分支。
	assert.equal(classifyAbort(false, '没有可用的审查模型'), 'error');
	assert.equal(classifyAbort(true, '宿主并发已满'), 'error');
	assert.equal(classifyAbort(false, undefined), 'error');
});

test('repairBareValues：title / suggestion 的裸值同样要补引号', () => {
	// 真实事故（0.1.28）：审查员把 `detail` 的值写成裸字面量，整块 JSON 解析失败。
	// 那时只修了 detail；title / suggestion 走的是同一条路径，必须有回归
	// （第 22 轮 P2-3）。
	const raw = [
		'{',
		'\t"verdict": "fail",',
		'\t"findings": [',
		'\t\t{ "id": "P1-1", "title": 标题里有冒号: 也不能裸着, "suggestion": 改成 map, "severity": "P1" }',
		'\t]',
		'}',
	].join('\n');
	const fixed = JSON.parse(repairBareValues(raw));
	assert.equal(fixed.verdict, 'fail');
	assert.equal(fixed.findings[0].title, '标题里有冒号: 也不能裸着');
	assert.equal(fixed.findings[0].suggestion, '改成 map');
	assert.equal(fixed.findings[0].severity, 'P1');
});

test('extractJsonBlock：候选上限内仍能找到结论（45 个围栏 / 450 个花括号）', () => {
	const report = { verdict: 'fail', counts: { P0: 0, P1: 0, P2: 1 }, findings: [{ id: 'P2-1', severity: 'P2', title: 'x' }] };

	// a) 结论前塞 45 个带 "findings" 字样的围栏块：修补上限是 40，
	//    但围栏正文起点会先被预筛，结论块本身必须仍被解析出来。
	const fences = Array.from({ length: 45 }, (_, index) => `\`\`\`json\n{"note":"findings ${index}"}\n\`\`\``).join('\n');
	const withFences = `${fences}\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\``;
	assert.equal(extractJsonBlock(withFences)?.verdict, 'fail');

	// b) 结论是文末裸 JSON，前面 450 组嵌套花括号：非围栏起点上限 400，
	//    结论对象必须靠「顶层起点」豁免规则找回来。
	const noise = Array.from({ length: 450 }, (_, index) => `片段${index} {"verdict":"not-a-report"}`).join('\n');
	const tail = `\n${JSON.stringify(report)}`;
	assert.equal(extractJsonBlock(`${noise}${tail}`)?.findings?.length, 1);
});

test('recheckFindings：长文本截断与全量退化', () => {
	const long = { id: 'P1-1', severity: 'P1', status: 'open', file: 'a.js', line: 3, title: 't', detail: 'x'.repeat(2000), suggestion: 'y'.repeat(2000) };
	const trimmed = recheckFindings([long]);
	assert.equal(trimmed[0].detail.length, 300);
	assert.equal(trimmed[0].suggestion.length, 300);

	// 条数多到整段超预算时退化成只带定位字段，别再拼几十万字符进提示词。
	const many = Array.from({ length: 120 }, (_, index) => ({ ...long, id: `P2-${index}`, detail: 'x'.repeat(300), suggestion: 'y'.repeat(300), title: 'z'.repeat(200) }));
	const slim = recheckFindings(many);
	assert.equal(slim.length, 120);
	assert.equal('detail' in slim[0], false);
});

test('设置项解析：非法值回落到默认值，合法值原样返回', () => {
	// 这两个函数决定「用户在设置页填了怪值」时闸门按哪种语义跑：
	// 回落错了就是「只审子 agent」被当成「谁写的都审」，或者「只审代码」变成全审。
	assert.equal(parseTriggerScope('subagent'), 'subagent');
	assert.equal(parseTriggerScope('any'), 'any');
	for (const bogus of ['bogus', '', null, undefined, 42]) {
		assert.equal(parseTriggerScope(bogus), 'any', `parseTriggerScope(${JSON.stringify(bogus)}) 应该回落到 any`);
	}
	assert.equal(parseReviewScope('code'), 'code');
	assert.equal(parseReviewScope('all'), 'all');
	for (const bogus of ['bogus', '', null, undefined, 42]) {
		assert.equal(parseReviewScope(bogus), 'code', `parseReviewScope(${JSON.stringify(bogus)}) 应该回落到 code`);
	}
});

test('slimFinding：落盘只留 300 字并省略，previous 不落盘', () => {
	const long = 'x'.repeat(310);
	const out = slimFinding({ id: 'P1-1', severity: 'P1', detail: long, suggestion: long, previous: 'P0-9', extra: 1 });
	assert.equal(out.detail.length, 301);
	assert.ok(out.detail.endsWith('…'));
	assert.equal(out.suggestion.length, 301);
	assert.equal(out.previous, undefined);
	assert.equal(out.extra, undefined);
	const short = slimFinding({ id: 'P2-1', detail: '短', suggestion: '也不长' });
	assert.equal(short.detail, '短');
	assert.equal(short.suggestion, '也不长');
	assert.equal(slimFinding(undefined).detail, undefined);
});
