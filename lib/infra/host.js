/**
 * 基础设施层 · 宿主适配：从宿主对象的不同形状里取出 Agent 等引用，不持有插件状态、零 import。
 */

/** 用 root 会话 id 取 Agent 对象。 */
export function resolveAgent(agents, sessionId) {
	if (!agents || !sessionId) return undefined;
	try {
		const direct = agents.get?.(sessionId);
		if (direct) return direct;
	} catch {
		// fall through
	}
	try {
		for (const agent of agents.list?.() ?? []) {
			const id = agent?.id ?? agent?.sessionId ?? agent?.session?.id;
			if (String(id) === sessionId) return agent;
		}
	} catch {
		// fall through
	}
	return undefined;
}
