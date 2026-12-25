/**
 * 配置层：插件配置 schema（settings 页表单依据）、默认值、活配置读取与归一化。
 *
 * 只依赖宿主提供的 schema 库（@deepseek-ai/schemastery）与领域层的纯函数工具；
 * 纯归一化逻辑（parse* / boolOf）已挪到 lib/domain/settings.js，不依赖 schema 库。
 */

import z from '@deepseek-ai/schemastery';
import { DEFAULT_PROMPT } from '../prompt-default.mjs';
import { clampInt } from './domain/findings.js';
import { boolOf, parseBlockOn, parseTriggerScope, parseReviewScope } from './domain/settings.js';

export { boolOf, parseBlockOn, parseTriggerScope, parseReviewScope } from './domain/settings.js';

/** 设置命名空间：settings 服务按 loader row 的**短 id**查表。 */
const NS_FALLBACK = 'dsh-review-gate';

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
export const DEFAULTS = Object.freeze({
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

/** 读活配置：`fiber.entry.options.config` 是当前行配置，而不是激活快照。 */
export function readPrefs(ctx) {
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

/** 设置命名空间：短 id，否则 settings.update 会报 `No configurable plugin entry`。 */
export function settingsNamespace(ctx) {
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
export function describeSettingsFailure(error, ns) {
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
