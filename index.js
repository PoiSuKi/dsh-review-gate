/**
 * dsh-review-gate · 交付前独立审查插件 —— 组合根。
 *
 * 只做三件事：组装引擎、注册路由、订阅宿主事件。具体规则都在 lib/ 下（分层约束见 test/layers.test.mjs）：
 *   lib/config.js            配置 schema / 默认值 / 活配置读取
 *   lib/domain/*.js          纯函数：问题分级与周期、报告解析、提示词、工具观察
 *   lib/infra/*.js           宿主与磁盘适配：storage（唯一碰 fs）、host、model-router
 *   lib/engine.js            审查编排与运行期状态
 *   lib/routes.js            HTTP 路由注册
 */

import { createEngine } from './lib/engine.js';
import { registerRoutes } from './lib/routes.js';
import { journal, JOURNAL_PATH } from './lib/infra/storage.js';
import { settingsNamespace } from './lib/config.js';
import { isFailedResult } from './lib/domain/tools.js';

export { Config, inject } from './lib/config.js';

/**
 * 插件入口。
 * @param ctx - 插件上下文。
 */
export function apply(ctx) {
	const engine = createEngine(ctx);
	const prefs = engine.readPrefs();
	journal('apply', { ns: settingsNamespace(ctx), enabled: prefs.enabled, provider: prefs.provider, model: prefs.model, journal: JOURNAL_PATH });

	ctx.effect(() => () => engine.dispose(), 'dsh-review-gate: abort in-flight reviews on unload');

	registerRoutes(ctx, engine);

	// 写文件的工具：只做记录，不参与任何结果改写。
	//
	// 观察点必须是 `tools/result`（宿主文档的定义是「Observe the frozen, lossless-JSON
	// final outcome」），而不是 `tools/post-execute` —— 后者是**结果改写**的瀑布流，
	// 那一刻拿到的 result 还是中间态，抛错工具是否以 `isError` 形态出现没有保证，
	// 失败写入会被误记成本轮改动，凭空多派一轮审查、再白烧一轮复审。
	ctx.effect(
		() =>
			ctx.on('tools/result', (exec, result) => {
				try {
					engine.onToolExecuted(exec, isFailedResult(result));
				} catch {
					// 记录失败不影响工具本身。
				}
			}),
		'dsh-review-gate: observe file writes',
	);

	ctx.effect(() => ctx.on('subagent/start', (info) => engine.onSubagentStart(info)), 'dsh-review-gate: track subagent parentage');
	// 这个监听器里要搬闸门、要动集合：一旦抛错冒进宿主事件总线，整批改动就悄悄留在
	// 一个再不会 idle 的子会话上。和 `tools/result` 一样兜住并记流水账（第 23 轮 P0-1）。
	ctx.effect(
		() => ctx.on('subagent/end', (info) => {
			try {
				engine.onSubagentEnd(info);
			} catch (error) {
				journal('subagent-end-error', { message: error?.message ?? String(error) });
			}
		}),
		'dsh-review-gate: review when a coding subagent ends',
	);
	ctx.effect(() => ctx.on('agent/status', (payload) => engine.onAgentStatus(payload)), 'dsh-review-gate: recheck when the main agent goes idle');
}
