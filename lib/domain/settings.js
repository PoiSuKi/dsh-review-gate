/**
 * 领域层 · 设置值归一化：把 settings 里的原始值解析成引擎可用的形态（纯函数，无宿主依赖）。
 * 非法值一律回落到安全默认（阻断 P0/P1、触发范围 any、审查范围 code）；空串 / null 也按默认处理。
 */

import { SEVERITIES } from './findings.js';

export const boolOf = (value, fallback) => (typeof value === 'boolean' ? value : fallback);

/** 归一化阻断等级集合。 */
export function parseBlockOn(text, fallback = ['P0', 'P1']) {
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

/** 'any'（默认）＝只看「本轮有无未审改动」；'subagent' ＝额外要求改动来自子 agent。 */
export function parseTriggerScope(value) {
	const text = String(value ?? '').trim().toLowerCase();
	if (text === 'subagent' || text === 'agent' || text === 'child') return 'subagent';
	return 'any';
}

/** 'code'（默认）＝只审代码文件；'all' ＝本轮写过的所有文件都审。 */
export function parseReviewScope(value) {
	const text = String(value ?? '').trim().toLowerCase();
	if (text === 'all' || text === 'any' || text === 'every') return 'all';
	return 'code';
}
