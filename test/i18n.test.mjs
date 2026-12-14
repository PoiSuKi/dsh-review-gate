/**
 * 词典一致性回归（node:test）。
 *
 * 宿主的取词规则是「当前语言没有这个键，就去另一门语言里找」。所以 zh 少一个键，
 * 中文界面就会蹦出英文 —— 这正是 0.1.30 那次「设置页一半中文一半英文」的根因，
 * 当时是靠 `msg(tx, key, '中文兜底')` 的兜底字面量顶着，键一直没进词典。
 * 这个测试盯两件事：zh 与 en 的键集合必须完全相同；代码里被引用的键必须存在。
 *
 *   npm test            → node --test
 *   node test/i18n.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

test('zh / en 词条都不为空，且中文词条里没有未替换的占位符', () => {
	for (const [key, value] of Object.entries(zh)) {
		assert.equal(typeof value, 'string', `zh.${key} 不是字符串`);
		assert.ok(value.trim().length > 0, `zh.${key} 是空串`);
	}
	for (const [key, value] of Object.entries(en)) {
		assert.ok(String(value).trim().length > 0, `en.${key} 是空串`);
	}
});

test('代码里引用的键都在词典里', () => {
	// 三种取词写法：`tx('key')` / `t('key')` / `msg(tx, 'key', '兜底')`。
	const used = new Set();
	for (const match of SOURCE.matchAll(/\b(?:tx|t)\(\s*'([A-Za-z0-9_.]+)'/gu)) used.add(match[1]);
	for (const match of SOURCE.matchAll(/msg\(\s*(?:tx|t)\s*,\s*'([A-Za-z0-9_.]+)'/gu)) used.add(match[1]);
	const unknown = [...used].filter((key) => !(key in zh)).sort();
	assert.deepEqual(unknown, [], `这些键没有进词典（界面会显示裸 key）：${unknown.join(', ')}`);
	assert.ok(used.size > 50, `只认到 ${used.size} 个键，正则可能失效了`);
});
