/**
 * 领域层 · 审查周期：什么时候算「复审」、轮次何时归零、放行后进入哪个阶段。
 *
 * 规则：**只要闸门上还留着没关闭的问题（open / unverified），下一轮就是同一周期的复审**，
 * 不管闸门当前是否已经放行。旧判据是 `phase !== 'passed'`：放行时若只剩 P2 建议，
 * 主 agent 修完后插件把闸门当首轮重置——轮次从 1 重算、旧问题清单一条都不带给审查员，
 * 没修的 P2 从此从计数里消失，也无从确认修改是否真的落地。
 *
 * 只有「已放行，且上一轮的问题全部标成 fixed」时，下一批改动才开新周期。
 * 首轮、以及失败后只留下半份报告（partial）的轮次都不算复审；手动「重开闸门」立即开新周期。
 */

/** 是否还有没关闭的问题（open / unverified）。 */
export function hasOpenFindings(findings) {
	return (findings ?? []).some((item) => item && item.status !== 'fixed');
}

/** 这一轮能否按「复审」来审：闸门上有上一轮的完整清单，且仍有未关闭项（或尚未放行）。 */
export function isRecheckReview(gate) {
	if (!gate || !Array.isArray(gate.findings) || gate.findings.length === 0) return false;
	// 新周期已经开过一轮（哪怕那一轮失败了）：旧周期的 fixed 清单还留在闸门上只是为了
	// 「失败不覆盖上一轮」，不能据此把它当成旧周期的复审（第 5 轮 P1-1）。
	if (gate.cycleResetPending === true) return false;
	if (gate.partial === true) return false;
	if (gate.phase !== 'passed') return true;
	return hasOpenFindings(gate.findings);
}

/**
 * 下一轮的计划：是否复审、是否清空上一个周期的遗留、轮次号。
 * 放行但还有未关闭问题时**不清空、不归零**，轮次在原值上接着累加。
 */
export function planRound(gate) {
	const recheck = isRecheckReview(gate);
	// cycleResetPending：新周期已开始、但首轮还没成功收尾（失败 / 被中止）。重试仍按新周期首轮算。
	const reset = !recheck && (gate?.phase === 'passed' || gate?.cycleResetPending === true);
	const base = reset ? 0 : Number(gate?.round ?? 0) || 0;
	return { recheck, reset, round: Math.max(1, base + 1) };
}

/** 复审时交给审查员的旧问题清单：只带未关闭的（已 fixed 的不必再核对）。 */
export function previousFindingsFor(gate, recheck) {
	if (!recheck) return [];
	return (gate.findings ?? []).filter((item) => item && item.status !== 'fixed');
}

/** 阻断等级里还有多少条未关闭问题。 */
export function blockingOpenCount(counts, blockOn) {
	return (blockOn ?? []).reduce((sum, severity) => sum + Number(counts?.[severity] ?? 0), 0);
}

/** 一轮成功完成后闸门该进入的阶段：无阻断项 → passed；否则轮次用尽 → blocked，否则 awaiting-fix。 */
export function phaseAfterRound({ counts, blockOn, round, maxRounds }) {
	if (blockingOpenCount(counts, blockOn) === 0) return 'passed';
	return round >= maxRounds ? 'blocked' : 'awaiting-fix';
}

/**
 * 闸门数超过上限时的第二梯队淘汰（第 1 轮 P2-2）：挑一个「最久没动、没在跑、没被暂停、
 * 没有待审改动、不在等主 agent 修、且**任何等级**都没有未关闭问题」的闸门。
 *
 * 旧判据只排除「未关闭的阻断等级」问题：`passed` 但还留着 open P2 的闸门会被删掉，
 * 同一会话再次写入时 `gateOf()` 新建一个 round=0、findings=[] 的闸门，旧 P2 与轮次
 * 一起消失——刚修好的「放行后复审接着数」就此失效。
 * @param items 所有闸门
 * @param currentId 当前刚创建/访问的闸门（不淘汰它）
 * @param busy 判断某个会话是否有进行中的派遣（inflight 或 pending）
 */
export function pickStaleGate(items, currentId, busy) {
	return (items ?? [])
		.filter((item) => item.rootSessionId !== currentId
			&& !(typeof busy === 'function' && busy(item.rootSessionId))
			&& item.holdUntilManual !== true
			&& item.phase !== 'awaiting-fix'
			&& (item.dirty?.size ?? 0) === 0
			&& !hasOpenFindings(item.findings))
		.sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0))[0];
}
