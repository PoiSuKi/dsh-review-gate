// 第 6 轮 P2-2 回归：浮层焦点陷阱只应收集「真的渲染出来」的可聚焦元素。
// client.js 跑在宿主的 window.__ModuleLoader__ 工厂里，这里不加载整个前端，
// 而是像 parse.test.mjs 那样从源码里切出 FOCUSABLE 与 getFocusable 两个定义求值。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

function definitionOf(name) {
	const lines = source.split('\n');
	const line = lines.find((row) => row.trimStart().startsWith(`const ${name} = `) && row.trimEnd().endsWith(';'));
	assert.ok(line, `client.js 里必须能找到单行的 ${name} 定义`);
	return line.trim();
}

const FOCUSABLE = definitionOf('FOCUSABLE');
const getFocusable = new Function(`${FOCUSABLE}\n${definitionOf('getFocusable')}\nreturn getFocusable;`)();

function node({ disabled = false, tabIndex = 0, rects = [{}] } = {}) {
	return { disabled, tabIndex, getClientRects: () => rects };
}

test('getFocusable：折叠区里的重试按钮、禁用按钮、tabIndex=-1 的节点都不进列表（第 6 轮 P2-2）', () => {
	const visible = node();
	const collapsedRetry = node({ rects: [] });
	const disabled = node({ disabled: true });
	const untabbable = node({ tabIndex: -1 });
	const noRects = { disabled: false, tabIndex: 0 };
	const root = { querySelectorAll: (selector) => (selector === '' ? [] : [visible, collapsedRetry, disabled, untabbable, noRects]) };
	const items = getFocusable(root);
	assert.deepEqual(items, [visible], '只有真的渲染出来（getClientRects 非空）且可聚焦的节点才会被收录');
});

test('焦点陷阱的对话框内循环与外部回落共用 getFocusable，不再各自按 disabled/tabIndex 过滤', () => {
	const calls = source.match(/getFocusable\(root\)/gu) ?? [];
	assert.ok(calls.length >= 2, `期望两处都调用 getFocusable(root)，实际 ${calls.length} 处`);
	const outside = source.replace(FOCUSABLE, '').replace(definitionOf('getFocusable'), '');
	assert.equal(/querySelectorAll\(FOCUSABLE\)/u.test(outside), false, 'getFocusable 之外不应再残留裸的 querySelectorAll(FOCUSABLE) 过滤');
});

const clampRoundsDraft = new Function(`${definitionOf('clampRoundsDraft')}\nreturn clampRoundsDraft;`)();

test('clampRoundsDraft：输入 0 钳到 1，空串 / 非数字回落 3，与服务端 clampInt 一致（第 4 轮 P2-3）', () => {
	assert.equal(clampRoundsDraft('0'), 1);
	assert.equal(clampRoundsDraft(''), 3);
	assert.equal(clampRoundsDraft('abc'), 3);
	assert.equal(clampRoundsDraft('10'), 6);
	assert.equal(clampRoundsDraft('-3'), 1);
	assert.equal(clampRoundsDraft('2.6'), 2);
	assert.equal(clampRoundsDraft('4'), 4);
});
