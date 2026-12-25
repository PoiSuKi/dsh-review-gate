/**
 * 基础设施层 · 模型目录与路由：读宿主 llm 服务的供应商/模型列表（缓存 60 秒），
 * 以及决定这一轮用哪个 供应商/模型/推理等级（显式设置 → 跟随会话模型 → 目录首项）。
 *
 * 以工厂形式注入 `service / log / now`，不直接依赖引擎闭包；缓存是每个引擎实例独享的，保存设置时不清缓存。
 */

export function createModelRouter({ service, log, now }) {
// ------------------------------------------------------------------ 模型选择（目录缓存 + 路由解析）

let catalogCache;

/**
 * 宿主的 llm 面在不同版本里有的返回 Promise、有的直接返回数组/对象。
 * 统一按「可能同步也可能异步」调用，并且失败只记日志不抛。
 */
const settle = async (thunk, fallback, label) => {
	try {
		const value = await thunk();
		return value === undefined || value === null ? fallback : value;
	} catch (error) {
		log(`${label}失败：${error?.message ?? String(error)}`);
		return fallback;
	}
};

const loadCatalog = async () => {
	if (catalogCache && now() - catalogCache.at < 60_000) return catalogCache.value;
	const llm = service('llm');
	if (!llm) {
		log('模型服务不可用：宿主没有暴露 llm 服务，自动选择无法读取模型目录');
		return [];
	}
	const rawProviders = await settle(() => llm.listProviders(), [], '读取供应商列表');
	const providers = Array.isArray(rawProviders)
		? rawProviders
		: Array.isArray(rawProviders?.providers)
			? rawProviders.providers
			: [];
	// 并行拉，别串行 N+1：缓存 60 秒过期一次，设置页 GET /settings 与派遣前的
	// `resolveRoute` 都要走这里，串行时耗时随供应商数量线性叠加（第 21 轮 P2-4）。
	const modelLists = await Promise.all(
		providers.map((provider) => settle(() => llm.listModels(provider.id), [], `读取 ${provider.id} 的模型列表`)),
	);
	const rows = [];
	for (const [index, provider] of providers.entries()) {
		const rawModels = modelLists[index];
		const models = Array.isArray(rawModels) ? rawModels : Array.isArray(rawModels?.models) ? rawModels.models : [];
		rows.push({
			id: provider.id,
			name: provider.name ?? provider.id,
			models: (models ?? []).map((model) => ({ id: model.id ?? model.name, name: model.name ?? model.id })),
		});
	}
	catalogCache = { at: now(), value: rows };
	log(`模型目录：${rows.length} 个供应商、${rows.reduce((sum, row) => sum + row.models.length, 0)} 个模型`);
	return rows;
};

/**
 * 取当前会话正在用的模型路由。
 *
 * `agent.model.current()` 是宿主自己的真相来源（`@deepseek-ai/dsh-subagent` 的
 * `parentAgentOptionsForDelegation` 就是 `{ ...parent.options, ...parent.model.current() }`）；
 * 后两条是给形状差异留的兜底，取不到就返回 undefined 让调用方退回目录首项。
 */
const sessionRouteOf = (agent) => {
	if (!agent) return undefined;
	const readers = [
		() => agent.model?.current?.(),
		() => agent.model,
		() => agent.options,
		() => agent.agentOptions,
	];
	for (const read of readers) {
		let route;
		try {
			route = read();
		} catch {
			route = undefined;
		}
		if (!route || typeof route !== 'object') continue;
		const provider = typeof route.provider === 'string' ? route.provider.trim() : '';
		const model = typeof route.model === 'string' ? route.model.trim() : '';
		if (provider.length === 0 || model.length === 0) continue;
		return {
			provider,
			model,
			reasoningEffort: typeof route.reasoningEffort === 'string' ? route.reasoningEffort : undefined,
		};
	}
	return undefined;
};

const resolveRoute = async (prefs, agent) => {
	const llm = service('llm');
	if (!llm) return undefined;
	const sessionRoute = sessionRouteOf(agent);
	let provider = prefs.provider;
	let model = prefs.model;
	let auto = false;
	let source = '设置';
	// 自动选择：优先跟随当前会话正在用的模型，而不是目录里的第一个。
	if (!provider || !model) {
		auto = true;
		if (sessionRoute && (!provider || sessionRoute.provider === provider)) {
			provider = provider || sessionRoute.provider;
			model = model || sessionRoute.model;
			source = '跟随本会话模型';
		} else {
			const catalog = await loadCatalog();
			const hit = catalog.find((row) => row.id === provider) ?? catalog[0];
			provider = provider || hit?.id || '';
			model = model || hit?.models?.[0]?.id || '';
			source = sessionRoute ? `目录首项（会话模型 ${sessionRoute.provider}/${sessionRoute.model} 与所选供应商不同）` : '目录首项（读不到会话模型）';
			if (!sessionRoute) log('读不到本会话当前模型（agent.model.current() 不可用），本次退回模型目录首项');
		}
	}
	// 设置里只填模型名、没填供应商时，供应商是从本会话借来的。会话跑在另一家 provider 上
	// （比如会话用 ollama，设置的模型属于 openai）就会拼出一个不存在的路由：
	// resolveModelInfo 失败 → failStreak 累到 3 → 闸门 blocked，UI 上只说「请换模型」。
	// 这里按裸模型名在目录里反查真正的供应商，找不到就写清楚，别让用户猜。
	if (prefs.model && !prefs.provider && provider) {
		const catalog = await loadCatalog();
		const owner = catalog.find((row) => (row.models ?? []).some((item) => item.id === model));
		if (owner && owner.id !== provider) {
			log(`模型 ${model} 不在 ${provider} 上，按模型目录改用 ${owner.id}`);
			provider = owner.id;
		} else if (!owner) {
			log(`模型目录里没有 ${model}，沿用 ${provider}/${model}`);
		}
	}
	if (!provider || !model) return undefined;
	let efforts = [];
	try {
		const info = await llm.resolveModelInfo(provider, model);
		efforts = info?.reasoning?.efforts ?? [];
	} catch {
		efforts = [];
	}
	// 用户明确选了等级才覆盖；否则跟随会话模型自己的等级（同一路由时它就是父会话的等级）。
	const wanted = prefs.reasoningEffort || (auto ? sessionRoute?.reasoningEffort : undefined) || undefined;
	const effort = wanted && efforts.some((item) => item.id === wanted) ? wanted : undefined;
	return { provider, model, reasoningEffort: effort, auto, efforts, source };
};

	return { loadCatalog, resolveRoute, sessionRouteOf };
}
