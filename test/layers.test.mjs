/**
 * 分层守卫（node:test）：把「谁能依赖谁」写成断言，防止下次改动又把磁盘、宿主、
 * 引擎状态塞回纯函数，或者让配置层偷偷去碰 infra。
 *
 * 约定（箭头 = 允许依赖；另有一条断言：裸调用的 Node 内建必须在本文件显式导入）：
 *   index.js（组合根）→ lib/routes.js、lib/engine.js、lib/config.js、lib/infra/storage.js、lib/domain/tools.js
 *   lib/routes.js      → 无 import（只注册 engine 的 handler）
 *   lib/engine.js      → lib/domain/*、lib/config.js、lib/infra/*
 *   lib/config.js      → @deepseek-ai/schemastery、prompt-default.mjs、lib/domain/*
 *   lib/domain/*       → 只允许同目录 ./、prompt-default.mjs、node:path
 *   lib/infra/storage  → 只允许 node:fs / node:os / node:path
 *   lib/infra/host     → 无 import
 *   lib/infra/model-router → 无 import
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
/** 去掉整行注释与块注释后的代码（只用于「标识符出现在哪」的扫描，注释里提到名字不算）。 */
const codeOnly = (source) => source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '');

/** lib/ 下全部 .js，返回相对 ROOT、用 / 分隔的路径。 */
function libFiles() {
	const out = [];
	(function walk(rel) {
		for (const entry of readdirSync(join(ROOT, rel), { withFileTypes: true })) {
			const child = `${rel}/${entry.name}`;
			if (entry.isDirectory()) walk(child);
			else if (entry.name.endsWith('.js')) out.push(child);
		}
	})('lib');
	return out.sort();
}

/** 抽出源码里的 import / export … from 说明符（去重）。只认静态 ESM 语句。 */
function specifiers(source) {
	const found = new Set();
	for (const match of source.matchAll(/\b(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/gu)) {
		found.add(match[1]);
	}
	return [...found];
}

const FILES = libFiles();
assert.ok(FILES.length >= 12, `lib/ 下只找到 ${FILES.length} 个模块，目录结构可能变了：${FILES.join(', ')}`);

test('domain 层是纯的：只允许同目录相对导入、prompt-default.mjs 与 node:path', () => {
	const domain = FILES.filter((rel) => rel.startsWith('lib/domain/'));
	assert.ok(domain.length >= 6, `domain 模块只有 ${domain.length} 个`);
	for (const rel of domain) {
		const source = read(rel);
		for (const spec of specifiers(source)) {
			if (spec.startsWith('./')) {
				const target = posix.normalize(posix.join(posix.dirname(rel), spec));
				assert.ok(target.startsWith('lib/domain/'), `${rel} 只能导入同目录模块，实际 → ${spec}`);
				continue;
			}
			assert.ok(
				spec === '../../prompt-default.mjs' || spec === 'node:path',
				`${rel} 出现了不允许的依赖：${spec}`,
			);
		}
		for (const banned of ['node:fs', 'node:os', 'node:child_process', '@deepseek-ai/', 'process.env', 'createEngine', 'lib/infra', 'lib/engine']) {
			assert.ok(!source.includes(banned), `${rel}（domain 纯函数层）不应出现 ${banned}`);
		}
	}
});

test('domain 里只有 prompt-default.mjs 可以被导入：没有宿主、没有磁盘、没有引擎', () => {
	// 具体点名几个曾出过问题的边界：报告解析与工具观察不碰 fs；周期计算不认识引擎。
	for (const rel of ['lib/domain/report.js', 'lib/domain/tools.js', 'lib/domain/cycle.js', 'lib/domain/findings.js', 'lib/domain/settings.js']) {
		assert.ok(FILES.includes(rel), `缺少模块 ${rel}`);
		const specs = specifiers(read(rel));
		for (const spec of specs) {
			assert.ok(
				spec.startsWith('./') || spec === 'node:path' || spec === '../../prompt-default.mjs',
				`${rel} 导入了 ${spec}`,
			);
		}
	}
	assert.deepEqual(specifiers(read('lib/domain/cycle.js')), [], 'cycle.js 是零依赖的规则模块');
	assert.deepEqual(specifiers(read('lib/domain/settings.js')).sort(), ['./findings.js']);
});

test('config 层：只依赖 schema 库、默认提示词与 domain/*，不碰 infra / engine / fs', () => {
	const source = read('lib/config.js');
	const specs = specifiers(source);
	assert.ok(specs.includes('@deepseek-ai/schemastery'), 'config.js 应继续用宿主同一套 schema 库');
	assert.ok(specs.includes('../prompt-default.mjs'));
	for (const spec of specs) {
		assert.ok(
			spec === '@deepseek-ai/schemastery' || spec === '../prompt-default.mjs' || /^\.\/domain\/[\w-]+\.js$/u.test(spec),
			`config.js 出现了不允许的依赖：${spec}`,
		);
	}
	assert.doesNotMatch(source, /node:fs|createEngine|\bstatSync\b|\breadFileSync\b/u);
	assert.match(source, /export function readPrefs\(ctx\)/u);
});

test('infra 层：storage 是唯一碰文件系统的地方；host 与 model-router 无 import', () => {
	const storageSpecs = specifiers(read('lib/infra/storage.js'));
	for (const spec of storageSpecs) {
		assert.ok(['node:fs', 'node:os', 'node:path'].includes(spec), `storage.js 导入了 ${spec}`);
	}
	assert.ok(storageSpecs.includes('node:fs'));
	assert.deepEqual(specifiers(read('lib/infra/host.js')), [], 'host.js 应保持零依赖');
	assert.deepEqual(specifiers(read('lib/infra/model-router.js')), [], 'model-router.js 以工厂注入依赖，自身不 import');
});

test('engine 层：只依赖 domain / config / infra；不直接碰 fs / 宿主包 / 路由', () => {
	const specs = specifiers(read('lib/engine.js'));
	assert.ok(specs.length >= 8);
	for (const spec of specs) {
		assert.ok(
			/^\.\/domain\/[\w-]+\.js$/u.test(spec) || spec === './config.js' || /^\.\/infra\/[\w-]+\.js$/u.test(spec),
			`engine.js 出现了不允许的依赖：${spec}`,
		);
	}
	const source = read('lib/engine.js');
	for (const banned of ['node:fs', 'node:os', 'node:path', '@deepseek-ai/']) {
		assert.ok(!source.includes(banned), `engine.js 不应直接引用 ${banned}（交给 infra 层）`);
	}
});

test('组合根：index.js 只组装 + 注册，不再自己实现规则；routes.js 只注册', () => {
	const index = read('index.js');
	const specs = specifiers(index);
	for (const spec of specs) {
		assert.ok(/^\.\/lib\//u.test(spec) || spec === './prompt-default.mjs', `index.js 出现了不允许的依赖：${spec}`);
	}
	assert.ok(!index.includes('node:fs'), 'index.js 不应直接碰文件系统');
	assert.ok(!/\bfunction\s+planRound\b|\bfunction\s+extractJsonBlock\b|\bfunction\s+isWriteTool\b/u.test(index), 'index.js 不应再内联领域规则');
	assert.ok(index.split('\n').length <= 140, `index.js 应保持组合根体量，当前 ${index.split('\n').length} 行`);
	assert.deepEqual(specifiers(read('lib/routes.js')), [], 'routes.js 只注册路由，不 import 任何模块');
});

test('分层结果：fs 只出现在 storage；schemastery 只出现在 config；domain 不出现引擎标识符', () => {
	const withFs = FILES.filter((rel) => /\b(?:readFileSync|writeFileSync|statSync|mkdirSync|appendFileSync)\b/u.test(codeOnly(read(rel))));
	assert.deepEqual(withFs, ['lib/infra/storage.js']);
	const withSchema = FILES.filter((rel) => codeOnly(read(rel)).includes('@deepseek-ai/schemastery'));
	assert.deepEqual(withSchema, ['lib/config.js']);
	const withEngine = FILES.filter((rel) => rel.startsWith('lib/domain/') && codeOnly(read(rel)).includes('createEngine'));
	assert.deepEqual(withEngine, []);
});

/** Node 内建模块里「最容易被重构漏掉 import」的名字：调用时必须能在本文件的 node: 导入里找到。 */
const NODE_BUILTINS = ['isAbsolute', 'join', 'dirname', 'basename', 'homedir', 'tmpdir', 'randomUUID', 'statSync', 'readFileSync', 'writeFileSync', 'appendFileSync', 'mkdirSync', 'readdirSync', 'unlinkSync', 'lstatSync', 'renameSync', 'existsSync', 'fileURLToPath'];

test('裸调用的 Node 内建 API 必须在本文件显式导入（漏 import 会在 catch 里静默变成 false）', () => {
	for (const rel of [...FILES, 'index.js']) {
		const code = codeOnly(read(rel));
		const imports = [...code.matchAll(/\bimport\s+(?:\{[^}]*\}|[\w$]+)\s+from\s+['"](node:[^'"]+)['"]/gu)].map((m) => m[0]).join('\n');
		for (const name of NODE_BUILTINS) {
			const used = new RegExp(`(?<![.\\w$])${name}\\s*\\(`, 'u').test(code);
			if (!used) continue;
			assert.ok(new RegExp(`\\b${name}\\b`, 'u').test(imports), `${rel} 裸调用了 ${name} 却没有从 node: 模块导入它`);
		}
	}
});
