/**
 * 纯函数回归测试（node:test）。
 *
 * 这里**不 import** index.js：它是宿主插件模块，`import z from '@deepseek-ai/schemastery'`
 * 只在 profile 的解析链里成立，源码目录直接 import 会解析失败。所以按源码文本切出
 * 纯函数再求值——和插件在宿主里的运行路径无关，只测算法本身。
 *
 *   npm test          → node --test test/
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
		from = source.slice(decl).search(/[[({]/u) + decl;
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

const names = ['sliceBalancedObject', 'looksLikeReport', 'roundErrorText', 'extractJsonBlock', 'parseBlockOn', 'isCodeFile', 'extractPatchPaths'];
const prelude = ['SEVERITIES', 'CODE_EXTENSIONS', 'CODE_BARE_NAMES', 'PATCH_PATH_PATTERNS'].map((name) => `${slice(SOURCE, name)};`).join('\n');
const body = names.map((name) => slice(SOURCE, name)).join('\n');
// isCodeFile 用到 `basename`，切片求值时补一个等价实现（只做路径最后一段）。
const basename = (value) => String(value).replaceAll('\\', '/').split('/').filter(Boolean).pop() ?? '';
const scope = new Function('basename', `${prelude}\n${body}\nreturn { ${names.join(', ')} };`)(basename);
const {
	extractJsonBlock,
	parseBlockOn,
	isCodeFile,
	extractPatchPaths,
	roundErrorText,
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
	assert.equal(extractJsonBlock(`${FENCE}json\n[{"id":"P1-1"}]\n${FENCE}`), undefined);
	assert.equal(extractJsonBlock(`${FENCE}json\n{"verdict":"fail","findings":[{"id":}]}\n${FENCE}`), undefined);
	assert.equal(extractJsonBlock('看起来没问题。'), undefined);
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
});
