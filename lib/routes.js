/**
 * 路由层：把引擎的 handler 挂到宿主的 HTTP fetch 通道（/api/review-gate/*）。
 * 只做注册，不含业务逻辑；请求体守卫、会话鉴权、入参校验与状态变更都在引擎里。
 */

/** 浏览器半边使用的路由前缀。 */
const SETTINGS_PATH = '/api/review-gate/settings';
const MODELS_PATH = '/api/review-gate/catalog';
const EFFORTS_PATH = '/api/review-gate/efforts';
const STATE_PATH = '/api/review-gate/state';
const RUN_PATH = '/api/review-gate/run';
const REPORT_PATH = '/api/review-gate/report';
const ABORT_PATH = '/api/review-gate/abort';
const SESSION_PATH = '/api/review-gate/session';

/** 注册 8 条路由（设置、目录、推理等级、状态、立即审查、中止、本会话开关、报告原文）。 */
export function registerRoutes(ctx, engine) {
	ctx.effect(
		() =>
			ctx.connection.fetch.register({
				path: SETTINGS_PATH,
				methods: ['GET', 'POST'],
				requestBody: 'buffered',
				fetch: (request) => engine.handleSettings(request),
			}),
		'dsh-review-gate: settings route',
	);

	ctx.effect(
		() =>
			ctx.connection.fetch.register({
				path: MODELS_PATH,
				methods: ['GET'],
				requestBody: 'buffered',
				fetch: () => engine.handleCatalog(),
			}),
		'dsh-review-gate: catalog route',
	);

	ctx.effect(
		() =>
			ctx.connection.fetch.register({
				path: STATE_PATH,
				methods: ['GET'],
				requestBody: 'buffered',
				fetch: (request) => engine.handleState(request),
			}),
		'dsh-review-gate: state route',
	);

	ctx.effect(
		() =>
			ctx.connection.fetch.register({
				path: RUN_PATH,
				methods: ['POST'],
				requestBody: 'buffered',
				fetch: (request) => engine.handleRun(request),
			}),
		'dsh-review-gate: run route',
	);

	ctx.effect(
		() =>
			ctx.connection.fetch.register({
				path: ABORT_PATH,
				methods: ['POST'],
				requestBody: 'buffered',
				fetch: (request) => engine.handleAbort(request),
			}),
		'dsh-review-gate: abort route',
	);

	ctx.effect(
		() =>
			ctx.connection.fetch.register({
				path: SESSION_PATH,
				methods: ['POST'],
				requestBody: 'buffered',
				fetch: (request) => engine.handleSession(request),
			}),
		'dsh-review-gate: per-session switch route',
	);

	ctx.effect(
		() =>
			ctx.connection.fetch.register({
				path: REPORT_PATH,
				methods: ['GET'],
				requestBody: 'buffered',
				fetch: (request) => engine.handleReport(request),
			}),
		'dsh-review-gate: report route',
	);

	ctx.effect(
		() =>
			ctx.connection.fetch.register({
				path: EFFORTS_PATH,
				methods: ['GET'],
				requestBody: 'buffered',
				fetch: (request) => engine.handleEfforts(request),
			}),
		'dsh-review-gate: efforts route',
	);
}
