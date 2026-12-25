/**
 * 词典一致性回归（node:test）。
 *
 * 宿主的取词规则是「当前语言没有这个键，就去另一门语言里找」。所以 zh 少一个键，
 * 中文界面就会蹦出英文 —— 这正是 0.1.30 那次「设置页一半中文一半英文」的根因，
 * 当时是靠 `msg(tx, key, '中文兜底')` 的兜底字面量顶着，键一直没进词典。
 * 这个测试盯三件事：zh 与 en 的键集合必须完全相同；代码里被引用的键必须存在；同一门语言里不能有重复键。
 *
 *   npm test            → node --test
 *   node test/i18n.test.mjs
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE = readFileSync(join(HERE, '..', 'client.js'), 'utf8');

/** 从 `const <name> = {` 起截到配平的 `}`，跳过字符串里的花括号。 */
function objectLiteral(source, name) {
	const decl = source.search(new RegExp(`const ${name} = \\{`, 'u'));
	assert.ok(decl >= 0, `client.js 里找不到 const ${name} = {`);
	const open = source.indexOf('{', decl);
	let depth = 0;
	let quote = '';
	let escaped = false;
	for (let i = open; i < source.length; i += 1) {
		const ch = source[i];
		if (quote) {
			if (escaped) escaped = false;
			else if (ch === '\\') escaped = true;
			else if (ch === quote) quote = '';
			continue;
		}
		// 注释必须先跳掉：注释里出现一个撇号（比如 don't）会被当成字符串起点，
		// 后面的括号全被吞进「字符串」里，测试报的「没有闭合」与语义无关（第 27 轮 P2-5）。
		if (ch === '/' && source[i + 1] === '/') {
			const eol = source.indexOf('\n', i);
			i = eol < 0 ? source.length : eol;
			continue;
		}
		if (ch === '/' && source[i + 1] === '*') {
			const end = source.indexOf('*/', i + 2);
			i = end < 0 ? source.length : end + 1;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === '`') {
			quote = ch;
			continue;
		}
		if (ch === '{') depth += 1;
		else if (ch === '}') {
			depth -= 1;
			if (depth === 0) return source.slice(open, i + 1);
		}
	}
	throw new Error(`const ${name} = {` + ' 没有闭合');
}

const zh = new Function(`return ${objectLiteral(SOURCE, 'zh')};`)();
const en = new Function(`return ${objectLiteral(SOURCE, 'en')};`)();

test('zh / en 词典键集合完全一致', () => {
	const zhKeys = Object.keys(zh).sort();
	const enKeys = Object.keys(en).sort();
	const missingInZh = enKeys.filter((key) => !(key in zh));
	const missingInEn = zhKeys.filter((key) => !(key in en));
	assert.deepEqual(missingInZh, [], `zh 缺 ${missingInZh.length} 个键（中文界面会显示英文）：${missingInZh.join(', ')}`);
	assert.deepEqual(missingInEn, [], `en 缺 ${missingInEn.length} 个键：${missingInEn.join(', ')}`);
});

/** 值等于键时宿主取词包装会当成「缺词条」回退到另一门语言（第 23 轮 P1-1）。 */
const ALLOWED_PLACEHOLDER_KEYS = new Set(['promptPlaceholders', 'promptContractHint']);

test('zh / en 词条都不为空、值不等于键，中文里没有未替换的占位符', () => {
	for (const [key, value] of Object.entries(zh)) {
		assert.equal(typeof value, 'string', `zh.${key} 不是字符串`);
		assert.ok(value.trim().length > 0, `zh.${key} 是空串`);
		assert.notEqual(value, key, `zh.${key} 的值不能等于键（取词包装会当成缺词条）`);
		if (!ALLOWED_PLACEHOLDER_KEYS.has(key)) {
			assert.ok(!/\{\{[a-zA-Z]+\}\}/u.test(value), `zh.${key} 里有未替换的占位符：${value}`);
		}
	}
	for (const [key, value] of Object.entries(en)) {
		assert.equal(typeof value, 'string', `en.${key} 不是字符串`);
		assert.ok(value.trim().length > 0, `en.${key} 是空串`);
		// 英文词典里 `updated: 'updated'` / `chars: 'chars'` 曾经就是这样：值等于键，
		// 英文界面直接显示中文（第 23 轮 P1-1）。
		assert.notEqual(value, key, `en.${key} 的值不能等于键，否则会被当成缺词条回退成中文`);
	}
});

test('zh / en 都没有重复键', () => {
	// `new Function` 求值对象字面量时重复键会被静默合并，只能回源码文本里数。
	for (const name of ['zh', 'en']) {
		const text = objectLiteral(SOURCE, name);
		const counts = new Map();
		for (const match of text.matchAll(/^\s*'?([A-Za-z0-9_.-]+)'?\s*:/gmu)) {
			const key = match[1];
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
		const dup = [...counts].filter(([, count]) => count > 1).map(([key, count]) => `${key}×${count}`);
		assert.deepEqual(dup, [], `${name} 里有重复键（后者静默覆盖前者）：${dup.join(', ')}`);
	}
});

// 服务端枚举值住在 lib/ 下（分层之后 index.js 只剩组合根）：把 lib 的 .js 全拼起来再抽。
const LIB_DIR = join(HERE, '..', 'lib');
const libFiles = (function walk(dir) {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) return walk(full);
		return entry.name.endsWith('.js') ? [full] : [];
	});
})(LIB_DIR);
assert.ok(libFiles.length >= 8, `lib/ 下只找到 ${libFiles.length} 个模块，目录结构可能变了`);
const INDEX = libFiles.map((file) => readFileSync(file, 'utf8')).join('\n');
const KEY_CHARS = '[A-Za-z0-9_.-]+';

/** 服务端用 `verdict = 'pass'` / `stopReason: 'max-tokens'` 这类写法给枚举赋值。 */
function enumValues(pattern) {
	const out = new Set();
	for (const match of INDEX.matchAll(pattern)) out.add(match[1]);
	return out;
}

test('代码里引用的键都在词典里', () => {
	// 三种取词写法：`tx('key')` / `t('key')` / `msg(tx, 'key', '兜底')`。
	// 键名允许连字符：`phase.awaiting-fix`、`stop.max-tokens` 漏掉就永远校验不到（第 27 轮 P2-5）。
	const used = new Set();
	for (const match of SOURCE.matchAll(new RegExp(`\\b(?:tx|t)\\(\\s*'(${KEY_CHARS})'`, 'gu'))) used.add(match[1]);
	for (const match of SOURCE.matchAll(new RegExp(`msg\\(\\s*(?:tx|t)\\s*,\\s*'(${KEY_CHARS})'`, 'gu'))) used.add(match[1]);
	const unknown = [...used].filter((key) => !(key in zh)).sort();
	assert.deepEqual(unknown, [], `这些键没有进词典（界面会显示裸 key）：${unknown.join(', ')}`);
	assert.ok(used.size > 50, `只认到 ${used.size} 个键，正则可能失效了`);

	// 条件表达式取 key（`msg(tx, cond ? 'a' : 'b', …)`）：上面的正则连 key 都抓不到，
	// 拼错一个字母测试照样绿（第 27 轮 P2-5）。
	const conditional = new Set();
	for (const match of SOURCE.matchAll(/msg\(\s*(?:tx|t)\s*,\s*([^,]*\?[^,]*),/gu)) {
		for (const branch of match[1].matchAll(new RegExp(`[?:]\\s*'(${KEY_CHARS})'`, 'gu'))) conditional.add(branch[1]);
	}
	const conditionalMissing = [...conditional].filter((key) => !(key in zh)).sort();
	assert.deepEqual(conditionalMissing, [], `条件表达式里的键没有进词典：${conditionalMissing.join(', ')}`);
	assert.ok(conditional.size > 0, '没扫到条件表达式取词，正则可能失效了');
});

test('四族动态键与服务端枚举对齐', () => {
	// `phase.${x}` / `verdict.${x}` / `stop.${x}` 是运行时拼出来的，字面量扫描一个都覆盖不到。
	// 枚举值**从 index.js 反抽**，而不是在这里手写常量：服务端新增一个 stopReason，
	// 手写数组不会动，测试照样全绿（第 27 轮 P2-5）。
	const families = {
		phase: enumValues(/phase\s*[:=]\s*'([a-z-]+)'/gu),
		verdict: enumValues(/verdict\s*[:=]\s*'([a-z-]+)'/gu),
		stop: enumValues(/stopReason\s*[:=]\s*'([a-z-]+)'/gu),
	};
	for (const [family, values] of Object.entries(families)) {
		assert.ok(values.size > 2, `没能从 index.js 抽出 ${family} 的枚举（抽出 ${values.size} 个），正则可能失效了`);
	}
	const missing = [];
	for (const [family, values] of Object.entries(families)) {
		for (const value of values) {
			const key = `${family}.${value}`;
			if (!(key in zh)) missing.push(`zh 缺 ${key}`);
			if (!(key in en)) missing.push(`en 缺 ${key}`);
		}
	}
	// `unknown` 是客户端兜底分支（`phase.${phase ?? 'unknown'}`），服务端不会写这个字面量。
	for (const key of ['phase.unknown']) {
		if (!(key in zh)) missing.push(`zh 缺 ${key}`);
		if (!(key in en)) missing.push(`en 缺 ${key}`);
	}
	assert.deepEqual(missing, [], `枚举词条缺失：${missing.join(', ')}`);
});

/** 把 `msg(tx, 'key', …)` 的第三个参数整段切出来（配平右括号），返回该段源码。 */
function thirdArgumentAt(source, start) {
	let depth = 0;
	let quote = '';
	let escaped = false;
	const from = source.indexOf('(', start);
	const args = [];
	let argStart = from + 1;
	for (let i = from; i < source.length; i += 1) {
		const ch = source[i];
		if (quote) {
			if (escaped) escaped = false;
			else if (ch === '\\') escaped = true;
			else if (ch === quote) quote = '';
			continue;
		}
		if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
		if (ch === '(' || ch === '[' || ch === '{') depth += 1;
		else if (ch === ')' || ch === ']' || ch === '}') {
			depth -= 1;
			if (depth === 0) { args.push(source.slice(argStart, i)); break; }
		} else if (ch === ',' && depth === 1) { args.push(source.slice(argStart, i)); argStart = i + 1; }
	}
	return args.length >= 3 ? args.slice(2).join(',') : '';
}

test('msg() 的兜底文案与词典词条一致（防止只改一边）', () => {
	// `msg(tx, 'key', '兜底')` 的兜底是「词典缺键时的最后一道防线」，它和 zh[key]
	// 必须是同一句话。跨行 `'a' + 'b'` 拼接的兜底以前整条跳过，等于缺口常开
	// （`reviewScopeExplain` / `dispatchExplain`，第 27 轮 P2-5）。
	const drift = [];
	let compared = 0;
	const pattern = new RegExp(`msg\\(\\s*(?:tx|t)\\s*,\\s*'(${KEY_CHARS})'\\s*,`, 'gu');
	for (const match of SOURCE.matchAll(pattern)) {
		const key = match[1];
		if (!(key in zh)) continue;
		const raw = thirdArgumentAt(SOURCE, match.index).trim();
		if (!raw) continue;
		// 只接受「纯字符串字面量用 + 连接」的形态；其它（变量、三元）跳过并在计数里体现。
		const literals = [...raw.matchAll(/'((?:[^'\\]|\\.)*)'/gu)].map((item) => item[1]);
		const shape = raw.replace(/'((?:[^'\\]|\\.)*)'/gu, '').replace(/[+\s]/gu, '');
		if (shape !== '') continue;
		const fallback = literals.join('').replace(/\\(['\\])/gu, '$1');
		compared += 1;
		if (String(zh[key]) !== fallback) drift.push(`${key}: 词典=${JSON.stringify(zh[key])} 兜底=${JSON.stringify(fallback)}`);
	}
	assert.deepEqual(drift, [], `兜底文案与词典漂移：\n${drift.join('\n')}`);
	assert.ok(compared > 10, `只比对了 ${compared} 条兜底，切分逻辑可能失效了`);
});
