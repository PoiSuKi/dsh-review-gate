/**
 * 引擎层回归（第 1 轮 P1-2 / P2-4 / P2-5）：用最小 ctx 桩驱动真实引擎，
 * 数据目录指到临时目录，不碰本机 profile 下的状态。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sandbox = mkdtempSync(join(tmpdir(), 'review-gate-engine-'));
process.env.DSH_PROFILE_DIR = sandbox;
const { DATA_DIR, JOURNAL_PATH } = await import('../lib/infra/storage.js');
const { createEngine } = await import('../lib/engine.js');
assert.equal(DATA_DIR, join(sandbox, '.dsh-review-gate'), '数据目录必须落在临时 profile 下，绝不能写本机真实状态');

const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
	let resolve;
	const promise = new Promise((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function sessionRequest(sessionId, enabled) {
	return new Request('http://127.0.0.1/api/review-gate/session', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ sessionId, enabled }),
	});
}

function makeHarness(sessionId, resolveModelInfo, { rejectFirstOnAbort = false, manual = false, capacityLimit = 5 } = {}) {
	const activated = [];
	const controls = [];
	const config = {
		enabled: true,
		provider: 'p',
		model: 'm',
		reasoningEffort: '',
		team: false,
		blockOn: 'P0,P1',
		maxRounds: 3,
		prompt: '',
		autoRecheck: true,
		triggerScope: 'any',
		reviewScope: 'code',
	};
	const agent = {
		id: sessionId,
		status: 'idle',
		session: { header: { cwd: join(sandbox, 'project') } },
		model: { current: () => ({ provider: 'p', model: 'm' }) },
	};
	const services = {
		llm: { resolveModelInfo },
		agents: { get: (id) => (id === sessionId ? agent : undefined) },
		settings: { update: async (_ns, patch) => { Object.assign(config, patch); } },
		subagents: {
			rootOf: (who) => ({ id: who.id }),
			capacityOf: () => ({ limit: capacityLimit, running: 0 }),
			startActivation: async (input) => {
				activated.push(input);
				const childId = `child-${sessionId}-${activated.length}`;
				if (manual) {
					// 由测试决定审查员什么时候、给出什么结论（模拟「审查进行中主 agent 又改了文件」）。
					const result = new Promise((resolve, reject) => {
						controls.push((payload) => resolve({ output: JSON.stringify(payload) }));
						// 和真实审查员一样：被 abort（关闭会话 / 卸载 / 中止）时 result 要 reject，
						// 否则引擎里的 20 分钟超时定时器永远等不到 finally，测试进程会被它吊住。
						const fail = () => reject(input.signal.reason ?? new Error('审查被中止'));
						if (input.signal?.aborted) fail();
						else input.signal?.addEventListener('abort', fail, { once: true });
					});
					return { childId, result };
				}
				if (rejectFirstOnAbort && activated.length === 1) {
					// 模拟真实审查员：被 abort 后要过一会儿才收尾（reject）。
					const result = new Promise((_, reject) => {
						const fail = () => setTimeout(() => reject(input.signal.reason ?? new Error('审查被中止')), 60);
						if (input.signal.aborted) fail();
						else input.signal.addEventListener('abort', fail, { once: true });
					});
					return { childId, result };
				}
				return {
					childId,
					result: Promise.resolve({ output: JSON.stringify({ reviewId: 'x', round: 1, verdict: 'pass', counts: { P0: 0, P1: 0, P2: 0 }, findings: [] }) }),
				};
			},
		},
	};
	const ctx = {
		fiber: {
			entry: {
				options: {
					id: 'dsh-review-gate',
					config,
				},
			},
		},
		get: (key) => services[key],
	};
	const engine = createEngine(ctx);
	engine.onToolExecuted({ agent: { id: sessionId }, tool: { name: 'write' }, input: { file_path: join(sandbox, 'project', 'a.js') } }, false);
	return { engine, activated, agent, config, resolveReview: (index, payload) => controls[index]?.(payload) };
}

test('dispose 落在预备期：不再派审查员，也不再写状态文件 / 流水账（第 1 轮 P1-2）', async () => {
	const sessionId = 'session-dispose';
	const gateRoute = deferred();
	const { engine, activated } = makeHarness(sessionId, () => gateRoute.promise);

	const res = await engine.handleSession(sessionRequest(sessionId, true));
	assert.equal(res.status, 200);
	await tick();
	const journalBefore = existsSync(JOURNAL_PATH) ? readFileSync(JOURNAL_PATH, 'utf8') : '';

	engine.dispose();
	gateRoute.resolve({ reasoning: { efforts: [] } });
	await tick(40);
	await tick(40);

	assert.equal(activated.length, 0, '卸载后旧引擎不能再派审查员');
	const journalAfter = readFileSync(JOURNAL_PATH, 'utf8');
	assert.equal(journalAfter, journalBefore, '卸载后旧引擎不能再往流水账里写东西');
	assert.doesNotMatch(journalAfter, /第 1 轮派遣/u, '预备期被卸载的轮次不能留下派遣记录');
	const state = JSON.parse(readFileSync(join(DATA_DIR, 'state.json'), 'utf8'));
	const gate = state.gates.find((row) => row.rootSessionId === sessionId);
	assert.ok(gate);
	assert.notEqual(gate.phase, 'reviewing', '卸载后闸门不能停在进行中');
});

test('预备期里关闭再立刻开启：旧轮次正常跑完，只派一名审查员，不会重复派（第 1 轮 P2-4 / P2-5）', async () => {
	const sessionId = 'session-toggle';
	const gateRoute = deferred();
	let calls = 0;
	const { engine, activated } = makeHarness(sessionId, () => {
		calls += 1;
		return calls === 1 ? gateRoute.promise : Promise.resolve({ reasoning: { efforts: [] } });
	});

	await engine.handleSession(sessionRequest(sessionId, true));
	await tick();
	await engine.handleSession(sessionRequest(sessionId, false));
	// 关闭后立刻重新开启：旧的 pendingAbort 标记必须被撤销，否则这一轮会被误杀且没人补发。
	await engine.handleSession(sessionRequest(sessionId, true));
	gateRoute.resolve({ reasoning: { efforts: [] } });
	await tick(40);
	await tick(40);
	await tick(40);

	assert.equal(activated.length, 1, '关闭后立刻重新开启应恰好派出一名审查员');
	// persist 是去抖的：卸载（dispose）会同步落最后一份状态，这里用 dispose 拿到确定快照。
	engine.dispose();
	const state = JSON.parse(readFileSync(join(DATA_DIR, 'state.json'), 'utf8'));
	const gate = state.gates.find((row) => row.rootSessionId === sessionId);
	assert.ok(gate);
	assert.equal(gate.phase, 'passed', '审查应正常结束并放行');
	assert.equal(gate.round, 1);
});
test('审查员已派出后关闭再立刻开启：旧轮以 aborted 收尾后仍会自动补发复审（第 2 轮 P2-6）', async () => {
	const sessionId = 'session-inflight-toggle';
	const { engine, activated } = makeHarness(sessionId, () => Promise.resolve({ reasoning: { efforts: [] } }), { rejectFirstOnAbort: true });

	await engine.handleSession(sessionRequest(sessionId, true));
	await tick(40);
	assert.equal(activated.length, 1, '第一次开启后应已派出一名审查员');
	assert.equal(activated[0].signal.aborted, false);

	await engine.handleSession(sessionRequest(sessionId, false));
	await engine.handleSession(sessionRequest(sessionId, true));
	assert.equal(activated[0].signal.aborted, true, '关闭会话审查应 abort 正在跑的审查员');

	// 等旧轮（60ms 后 reject）收尾、finally 补发、新一轮派完并正常结束。
	await tick(220);
	await tick(40);
	await tick(40);
	assert.equal(activated.length, 2, '旧轮以 aborted 收尾后应自动补发一轮，而不是停在失败等下一次 idle');
	engine.dispose();
	const state = JSON.parse(readFileSync(join(DATA_DIR, 'state.json'), 'utf8'));
	const gate = state.gates.find((row) => row.rootSessionId === sessionId);
	assert.ok(gate);
	assert.equal(gate.phase, 'passed', '补发的那一轮应正常收尾并放行');
});

test('审查期间对同一文件的再次改写不会被静默吞掉：保留 dirty 并自动派复审（第 3 轮 P1-1）', async () => {
	const sessionId = 'session-race';
	const { engine, activated, resolveReview } = makeHarness(sessionId, () => Promise.resolve({ reasoning: { efforts: [] } }), { manual: true });
	const target = join(sandbox, 'project', 'a.js');

	await engine.handleSession(sessionRequest(sessionId, true));
	await tick(40);
	assert.equal(activated.length, 1, '首轮应已派出');

	// 审查进行中，主 agent 又改了一次同一个文件（dirty 里已有它，旧实现直接忽略了这次写入）。
	engine.onToolExecuted({ agent: { id: sessionId }, tool: { name: 'write' }, input: { file_path: target } }, false);
	resolveReview(0, {
		reviewId: 'r1',
		round: 1,
		verdict: 'fail',
		counts: { P0: 0, P1: 0, P2: 1 },
		findings: [{ id: 'P2-1', severity: 'P2', status: 'open', file: 'a.js', line: 1, title: '建议项', detail: 'd', suggestion: 's' }],
	});
	await tick(80);

	let gate = engine.stateFor(sessionId).gates.find((row) => row.rootSessionId === sessionId);
	assert.ok(gate);
	assert.ok(gate.dirtyFiles.length > 0, '审查期间的再次写入必须保留为待审，不能被首轮收尾清掉');
	assert.equal(gate.phase, 'passed');

	// 主 agent 本轮结束：还有待审改动 → 自动派下一轮。
	engine.onAgentStatus({ agent: { id: sessionId }, status: 'idle' });
	await tick(80);
	assert.equal(activated.length, 2, '应自动派第二轮复审这次改写');
	// startActivation 的 prompt 是 [{ type: 'text', text }]，把文本拼回来再断言。
	const secondPrompt = (activated[1].prompt ?? []).map((part) => part?.text ?? '').join('\n');
	assert.match(secondPrompt, /P2-1/u, '复审提示词要带上上一轮未关闭的问题');

	resolveReview(1, { reviewId: 'r2', round: 2, verdict: 'pass', counts: { P0: 0, P1: 0, P2: 0 }, findings: [] });
	await tick(80);
	gate = engine.stateFor(sessionId).gates.find((row) => row.rootSessionId === sessionId);
	assert.equal(gate.phase, 'passed');
	assert.equal(gate.round, 2, '放行后仍有 open P2 的复审是延续同一周期（round 2），不是新的第 1 轮');
	assert.equal(gate.dirtyFiles.length, 0, '第二轮再审过、且期间没有再改，才清掉脏标记');
	engine.dispose();
});

test('冷却期内关掉自动复审：已登记的定时器被清掉，重新打开也不会补派旧定时器（第 3 轮 P2-1）', async () => {
	const sessionId = 'session-recheck-timer';
	const { engine, activated, resolveReview } = makeHarness(sessionId, () => Promise.resolve({ reasoning: { efforts: [] } }), { manual: true });
	const target = join(sandbox, 'project', 'a.js');
	const settingsUrl = 'http://127.0.0.1/api/review-gate/settings';
	const postSettings = (patch) => engine.handleSettings(new Request(settingsUrl, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(patch),
	}));

	await engine.handleSession(sessionRequest(sessionId, true));
	await tick(40);
	resolveReview(0, {
		reviewId: 'r1',
		round: 1,
		verdict: 'fail',
		counts: { P0: 0, P1: 1, P2: 0 },
		findings: [{ id: 'P1-1', severity: 'P1', status: 'open', file: 'a.js', line: 1, title: '阻断项', detail: 'd', suggestion: 's' }],
	});
	await tick(80);
	assert.equal(engine.stateFor(sessionId).gates.find((row) => row.rootSessionId === sessionId).phase, 'awaiting-fix');

	// 主 agent 改完文件后空闲：距上一轮不到 15 秒 → 登记冷却定时器。
	engine.onToolExecuted({ agent: { id: sessionId }, tool: { name: 'write' }, input: { file_path: target } }, false);
	engine.onAgentStatus({ agent: { id: sessionId }, status: 'idle' });
	await tick(20);
	assert.equal(activated.length, 1, '冷却期内不应立刻派发');

	// 冷却期内关掉自动复审，再立刻打开：关的那一刻旧定时器就该被清掉，重新打开不会复活它。
	const off = await postSettings({ autoRecheck: false });
	assert.equal(off.status, 200);
	assert.equal(engine.readPrefs().autoRecheck, false);
	const on = await postSettings({ autoRecheck: true });
	assert.equal(on.status, 200);

	// 等超过一整个冷却周期：如果旧定时器还活着，这里会多派出一轮。
	await tick(15600);
	assert.equal(activated.length, 1, '关闭时已登记的定时器必须失效，不能在冷却到点后偷跑一轮');
	engine.dispose();
});

test('设置接口：JSON null / 数组请求体返回 400，而不是抛 TypeError（第 3 轮 P2-2）', async () => {
	const { engine } = makeHarness('session-null-body', () => Promise.resolve({ reasoning: { efforts: [] } }));
	const send = (body) => engine.handleSettings(new Request('http://127.0.0.1/api/review-gate/settings', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body,
	}));
	for (const body of ['null', '[]', '[1,2]']) {
		const res = await send(body);
		assert.equal(res.status, 400, `请求体 ${body} 应返回 400`);
		const data = await res.json();
		assert.equal(data.ok, false);
		assert.equal(typeof data.error, 'string');
	}
	const badPatch = await send(JSON.stringify({ patch: 'oops' }));
	assert.equal(badPatch.status, 400, 'patch 不是对象时同样返回 400');
	engine.dispose();
});

test('状态投影：实时与历史清单都截到 60 条，总数仍按全量给出（第 3 轮 P2-3）', async () => {
	const sessionId = 'session-many-findings';
	const { engine, resolveReview } = makeHarness(sessionId, () => Promise.resolve({ reasoning: { efforts: [] } }), { manual: true });
	const many = Array.from({ length: 120 }, (_, index) => ({
		id: `P2-${index + 1}`,
		severity: 'P2',
		status: 'open',
		file: 'a.js',
		line: index + 1,
		title: `建议 ${index + 1}`,
		detail: 'x'.repeat(50),
		suggestion: 'y'.repeat(50),
	}));
	await engine.handleSession(sessionRequest(sessionId, true));
	await tick(40);
	resolveReview(0, { reviewId: 'r-many', round: 1, verdict: 'fail', counts: { P0: 0, P1: 0, P2: 120 }, findings: many });
	await tick(80);

	const gate = engine.stateFor(sessionId).gates.find((row) => row.rootSessionId === sessionId);
	assert.ok(gate);
	assert.equal(gate.findings.length, 60, '实时清单最多下发 60 条');
	assert.equal(gate.findingsTotal, 120, '折叠总数按全量给出');
	assert.equal(gate.counts.P2, 120, '计数保持全量');
	const record = gate.records[gate.records.length - 1];
	assert.equal(record.findings.length, 60, '历史轮次清单同样截到 60 条');
	assert.equal(record.findingsTotal, 120);
	engine.dispose();
	// 第 4 轮 P2-4：落盘再重载后，历史清单仍是 60 条，但折叠总数必须还是全量 120。
	const { engine: reloaded } = makeHarness(sessionId, () => Promise.resolve({ reasoning: { efforts: [] } }));
	const again = reloaded.stateFor(sessionId).gates.find((row) => row.rootSessionId === sessionId);
	assert.ok(again, '重载后闸门应还在');
	const persisted = again.records[again.records.length - 1];
	assert.equal(persisted.findings.length, 60, '重载后历史清单仍截到 60 条');
	assert.equal(persisted.findingsTotal, 120, '重载后折叠总数仍为全量 120');
	reloaded.dispose();
});

test('新周期首轮失败后的重试仍算首轮：轮次不跳号、不提前消耗 maxRounds（第 5 轮 P1-1）', async () => {
	const sessionId = 'session-cycle-reset';
	const { engine, activated, config, resolveReview } = makeHarness(sessionId, () => Promise.resolve({ reasoning: { efforts: [] } }), { manual: true });
	config.maxRounds = 2;
	const textOf = (index) => (activated[index].prompt ?? []).map((part) => part?.text ?? '').join('\n');
	const gateNow = () => engine.stateFor(sessionId).gates.find((row) => row.rootSessionId === sessionId);
	const runNow = () => engine.handleRun(new Request('http://127.0.0.1/api/review-gate/run', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ sessionId }),
	}));

	await engine.handleSession(sessionRequest(sessionId, true));
	await tick(40);
	assert.equal(activated.length, 1);
	// 旧周期第 1 轮：一个阻断 P1。
	resolveReview(0, {
		reviewId: 'c1',
		round: 1,
		verdict: 'fail',
		counts: { P0: 0, P1: 1, P2: 0 },
		findings: [{ id: 'P1-1', severity: 'P1', status: 'open', file: 'a.js', line: 1, title: '空指针未判空', detail: 'd', suggestion: 's' }],
	});
	await tick(80);
	assert.equal(gateNow().phase, 'awaiting-fix');

	// 主 agent 修好 → 手动立即审查（绕开 15 秒冷却）→ 旧周期第 2 轮，审查员标 fixed。
	engine.onToolExecuted({ agent: { id: sessionId }, tool: { name: 'write' }, input: { file_path: join(sandbox, 'project', 'a.js') } }, false);
	assert.equal((await runNow()).status, 200);
	await tick(80);
	assert.equal(activated.length, 2);
	resolveReview(1, {
		reviewId: 'c2',
		round: 2,
		verdict: 'pass',
		counts: { P0: 0, P1: 0, P2: 0 },
		findings: [{ id: 'P1-1', severity: 'P1', status: 'fixed', file: 'a.js', line: 1, title: '空指针未判空', detail: 'd', suggestion: 's' }],
	});
	await tick(80);
	let gate = gateNow();
	assert.equal(gate.phase, 'passed');
	assert.equal(gate.round, 2, '旧周期已经走到第 2 轮（maxRounds=2）');
	assert.equal(gate.dirtyFiles.length, 0);

	// 新写入：旧周期已放行且全部 fixed → 开新周期第 1 轮。
	engine.onToolExecuted({ agent: { id: sessionId }, tool: { name: 'write' }, input: { file_path: join(sandbox, 'project', 'a.js') } }, false);
	engine.onAgentStatus({ agent: { id: sessionId }, status: 'idle' });
	await tick(80);
	assert.equal(activated.length, 3, '新周期首轮应已派出');
	assert.match(textOf(2), /第 1 轮/u, '新周期从第 1 轮开始');
	assert.doesNotMatch(textOf(2), /空指针未判空/u, '上一周期已修完的清单不应再塞进新周期提示词');

	// 首轮失败（报告不可解析）：旧周期数据保留，但新周期已经开始。
	resolveReview(2, 'not a report at all');
	await tick(80);
	gate = gateNow();
	assert.equal(gate.phase, 'failed');
	assert.equal(gate.attemptedRound, 1, '失败轮记下的是新周期的第 1 轮');
	assert.equal(gate.round, 2, '失败不覆盖旧周期的 round（延迟清空）');
	assert.ok(gate.dirtyFiles.length > 0, '失败轮不消费 dirty');

	// 重试：仍应按新周期首轮算，而不是拿旧周期 round=2 当基数跳到第 2 轮。
	engine.onAgentStatus({ agent: { id: sessionId }, status: 'idle' });
	await tick(80);
	assert.equal(activated.length, 4, '失败后应自动重试');
	assert.match(textOf(3), /第 1 轮/u, '重试的提示词仍是第 1 轮');
	assert.doesNotMatch(textOf(3), /空指针未判空/u, '重试仍按首轮全量审查，不带旧周期的已修清单');
	assert.equal(gateNow().attemptedRound, 1);

	// 重试报出阻断问题：round 1 < maxRounds 2 → 还应有一轮，不能直接 blocked。
	resolveReview(3, {
		reviewId: 'c4',
		round: 1,
		verdict: 'fail',
		counts: { P0: 1, P1: 0, P2: 0 },
		findings: [{ id: 'P0-1', severity: 'P0', status: 'open', file: 'a.js', line: 1, title: '空指针未判空', detail: 'd', suggestion: 's' }],
	});
	await tick(80);
	gate = gateNow();
	assert.equal(gate.round, 1, '新周期收尾后 round 归到 1');
	assert.equal(gate.counts.P0, 1);
	assert.equal(gate.phase, 'awaiting-fix', '第 1 轮阻断、maxRounds=2 → 还应剩一轮，不能提前 blocked');
	engine.dispose();
});

test('待审文件超过 80 个：dirtyTotal 给出全量，dirtyFiles 只列前 80（第 5 轮 P2-6）', async () => {
	const sessionId = 'session-dirty-total';
	const { engine } = makeHarness(sessionId, () => Promise.resolve({ reasoning: { efforts: [] } }), { manual: true });
	for (let index = 0; index < 99; index += 1) {
		engine.onToolExecuted({ agent: { id: sessionId }, tool: { name: 'write' }, input: { file_path: join(sandbox, 'project', `bulk-${index}.js`) } }, false);
	}
	const gate = engine.stateFor(sessionId).gates.find((row) => row.rootSessionId === sessionId);
	assert.ok(gate);
	assert.equal(gate.dirtyTotal, 100, 'a.js + 99 个批量文件 = 100 个待审');
	assert.equal(gate.dirtyFiles.length, 80, '文件列表最多下发 80 条');
	engine.dispose();
});

test('团队模式因并发上限降级：派遣日志与历史记录都按实际派出的单审查员（第 2 轮 P2-1）', async () => {
	const sessionId = 'session-team-cap';
	const { engine, activated, config } = makeHarness(sessionId, () => Promise.resolve({ reasoning: { efforts: [] } }), { capacityLimit: 2 });
	config.team = true;
	await engine.handleSession(sessionRequest(sessionId, true));
	await tick(60);
	await tick(60);

	assert.equal(activated.length, 1, '并发上限 2 不足以一次派 3 名审查员，只能派 1 名');
	engine.dispose();
	const lines = readFileSync(JOURNAL_PATH, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
	const logs = lines.filter((row) => row.kind === 'log').map((row) => row.text);
	const dispatchLog = logs.find((text) => text.includes('轮派遣：'));
	assert.ok(dispatchLog, '应有派遣日志');
	assert.doesNotMatch(dispatchLog, /团队协作 ×3/u, '已经降级为单人，派遣日志不能再写 ×3');
	assert.doesNotMatch(dispatchLog, /团队协作/u);
	assert.ok(logs.some((text) => text.includes('并发上限 2 不足以一次派 3 名审查员')));
	const state = JSON.parse(readFileSync(join(DATA_DIR, 'state.json'), 'utf8'));
	const gate = state.gates.find((row) => row.rootSessionId === sessionId);
	assert.ok(gate);
	assert.equal(gate.records[0].team, false, '历史记录里的 team 必须是实际派遣结果（false），不能照抄设置');
});

test('设置接口：开关只接受布尔值，字符串 "false" 不能被当成 true 保存（第 5 轮 P2-5）', async () => {
	const { engine } = makeHarness('session-bool-patch', () => Promise.resolve({ reasoning: { efforts: [] } }));
	const send = (patch) => engine.handleSettings(new Request('http://127.0.0.1/api/review-gate/settings', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ patch }),
	}));
	for (const flag of ['enabled', 'team', 'autoRecheck']) {
		const bad = await send({ [flag]: 'false' });
		assert.equal(bad.status, 400, `${flag} 传字符串应当被拒绝`);
		const data = await bad.json();
		assert.equal(data.ok, false);
	}
	assert.equal(engine.readPrefs().enabled, true, '被拒绝的 enabled="false" 不能改动设置');
	assert.equal(engine.readPrefs().team, false, '被拒绝的 team="false" 不能把开关打开');
	const good = await send({ team: true });
	assert.equal(good.status, 200);
	assert.equal(engine.readPrefs().team, true);
	engine.dispose();
});

after(() => {
	try {
		rmSync(sandbox, { recursive: true, force: true });
	} catch {
		// ignore
	}
});

test('团队部分报告不可解析：整轮记为 unparsed，失败记录不带「按放行处理」标签（第 6 轮 P2-3）', async () => {
	const sessionId = 'session-team-partial';
	const { engine, activated, config, resolveReview } = makeHarness(sessionId, () => Promise.resolve({ reasoning: { efforts: [] } }), { manual: true });
	config.team = true;
	await engine.handleSession(sessionRequest(sessionId, true));
	await tick(60);
	assert.equal(activated.length, 3, '团队模式 + 并发足够（上限 5）应一次派 3 名审查员');

	// 审查员 A：可解析、自述 fail，但只有不阻断的 P2 → 合并阶段本会被折算成「pass 且按放行处理」。
	resolveReview(0, {
		reviewId: 'rg-team-partial',
		round: 1,
		verdict: 'fail',
		counts: { P0: 0, P1: 0, P2: 1 },
		findings: [{ id: 'P2-1', severity: 'P2', status: 'open', file: 'a.js', line: 1, title: '建议项', detail: 'd', suggestion: 's' }],
	});
	// 审查员 B、C：没给出可解析的结论 → 整轮按不可解析处理、不放行。
	resolveReview(1, 'not a report at all');
	resolveReview(2, 'not a report at all');
	await tick(120);

	let gate = engine.stateFor(sessionId).gates.find((row) => row.rootSessionId === sessionId);
	assert.ok(gate, '应能读到闸门状态');
	const record = gate.records[gate.records.length - 1];
	assert.ok(record, '应有一条失败记录');
	assert.equal(record.verdict, 'unparsed', '团队部分报告不可解析时整轮结论是 unparsed');
	assert.equal(record.nonBlockingOnly, false, '失败记录不能带「按放行处理」标签');
	assert.notEqual(gate.phase, 'passed', '部分报告不可解析不得放行');

	// 落盘后重载也一样：历史记录里的标签不能复活。
	engine.dispose();
	const state = JSON.parse(readFileSync(join(DATA_DIR, 'state.json'), 'utf8'));
	const saved = state.gates.find((row) => row.rootSessionId === sessionId);
	assert.ok(saved);
	const savedRecord = saved.records[saved.records.length - 1];
	assert.equal(savedRecord.verdict, 'unparsed');
	assert.equal(savedRecord.nonBlockingOnly, false);
});

test('单审查员自述 fail 却没有任何未修问题：记 unparsed，失败文案说明自相矛盾而不是没解析出 JSON（第 7 轮 P2-6）', async () => {
	const sessionId = 'session-contradictory';
	const { engine, activated, resolveReview } = makeHarness(sessionId, () => Promise.resolve({ reasoning: { efforts: [] } }), { manual: true });
	await engine.handleSession(sessionRequest(sessionId, true));
	await tick(60);
	assert.equal(activated.length, 1, '单审查员模式只派 1 名');
	// 合法 JSON、verdict=fail，但 findings 为空：parse 成功却自相矛盾 → mergeVerdict 判 unparsed。
	resolveReview(0, { reviewId: 'rg-contra', round: 1, verdict: 'fail', counts: { P0: 0, P1: 0, P2: 0 }, findings: [] });
	await tick(120);
	const gate = engine.stateFor(sessionId).gates.find((row) => row.rootSessionId === sessionId);
	assert.ok(gate, '应能读到闸门状态');
	const record = gate.records[gate.records.length - 1];
	assert.ok(record, '应有一条失败记录');
	assert.equal(record.verdict, 'unparsed', '自相矛盾的结论不能放行');
	assert.match(String(record.error), /自相矛盾/u);
	assert.doesNotMatch(String(record.error), /没解析出结论 JSON/u, 'JSON 已解析成功，不能把用户引去改提示词');
	assert.notEqual(gate.phase, 'passed', '自相矛盾的结论不得放行');
	engine.dispose();
});
