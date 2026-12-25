/**
 * 审查周期回归（node:test）：闸门放行后仍有未关闭的 P2 时，主 agent 改完再派
 * 必须还是「同一周期的复审」——轮次接着数、上一轮没关闭的问题随提示词交给审查员；全部 fixed 后才开新周期。
 *
 * 旧行为（0.1.45 及之前）：`isRecheck = gate.findings.length > 0 && gate.phase !== 'passed'`，
 * 放行那一刻 phase 已是 'passed'，下一轮被判成首轮：round 从 1 重算、counts 归零、
 * `previousFindings` 为空 —— 用户看到的就是「计数被重置、前几轮的问题没带给审查员」。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
	blockingOpenCount,
	hasOpenFindings,
	isRecheckReview,
	pickStaleGate,
	phaseAfterRound,
	planRound,
	previousFindingsFor,
} from '../lib/domain/cycle.js';
import { carriedFindings, countOpen, mergeTeamFindings, normalizeFindings } from '../lib/domain/findings.js';
import { recheckFindings } from '../lib/domain/findings.js';
import { renderPrompt } from '../lib/domain/prompt.js';
import { DEFAULT_PROMPT, RECHECK_BLOCK, REPORT_CONTRACT } from '../prompt-default.mjs';

const item = (over = {}) => ({
	id: 'P2-1',
	severity: 'P2',
	status: 'open',
	file: 'src/a.js',
	line: 10,
	title: '命名不一致',
	detail: '局部变量用了拼音',
	suggestion: '改成英文名',
	...over,
});

test('放行但仍有 open P2：下一轮是复审，轮次接着数，旧问题只带未关闭的', () => {
	const gate = {
		phase: 'passed',
		round: 2,
		partial: false,
		findings: [item(), item({ id: 'P1-1', severity: 'P1', status: 'fixed', title: '已修的空指针' })],
	};
	assert.equal(hasOpenFindings(gate.findings), true);
	assert.equal(isRecheckReview(gate), true);
	assert.deepEqual(planRound(gate), { recheck: true, reset: false, round: 3 });
	const previous = previousFindingsFor(gate, true);
	assert.equal(previous.length, 1);
	assert.equal(previous[0].id, 'P2-1');
	assert.equal(previous[0].status, 'open');
});

test('已放行且上一轮问题全部 fixed：下一批改动才开新周期（轮次从 1 起、不带旧清单）', () => {
	const gate = { phase: 'passed', round: 4, partial: false, findings: [item({ status: 'fixed' })] };
	assert.equal(hasOpenFindings(gate.findings), false);
	assert.equal(isRecheckReview(gate), false);
	assert.deepEqual(planRound(gate), { recheck: false, reset: true, round: 1 });
	assert.deepEqual(previousFindingsFor(gate, false), []);
});

test('尚未放行：无论问题是否全修完，都按复审累加轮次', () => {
	for (const phase of ['awaiting-fix', 'failed', 'idle']) {
		const gate = { phase, round: 3, partial: false, findings: [item({ status: 'fixed' })] };
		assert.equal(isRecheckReview(gate), true, phase);
		assert.deepEqual(planRound(gate), { recheck: true, reset: false, round: 4 }, phase);
	}
});

test('非复审：首轮、半份报告、空清单都不算复审', () => {
	assert.deepEqual(planRound({ phase: 'idle', round: 0, findings: [] }), { recheck: false, reset: false, round: 1 });
	const partial = { phase: 'awaiting-fix', round: 1, partial: true, findings: [item()] };
	assert.equal(isRecheckReview(partial), false);
	assert.deepEqual(planRound(partial), { recheck: false, reset: false, round: 2 });
	assert.deepEqual(previousFindingsFor(partial, false), []);
	// 放行、没有任何清单：新周期。
	assert.deepEqual(planRound({ phase: 'passed', round: 2, findings: [] }), { recheck: false, reset: true, round: 1 });
	// 形状不对的输入不能抛。
	assert.deepEqual(planRound(undefined), { recheck: false, reset: false, round: 1 });
});

test('phaseAfterRound：阻断等级里有未关闭问题才不放行', () => {
	assert.equal(blockingOpenCount({ P0: 0, P1: 0, P2: 3 }, ['P0', 'P1']), 0);
	assert.equal(phaseAfterRound({ counts: { P0: 0, P1: 0, P2: 3 }, blockOn: ['P0', 'P1'], round: 1, maxRounds: 3 }), 'passed');
	assert.equal(phaseAfterRound({ counts: { P0: 0, P1: 1, P2: 0 }, blockOn: ['P0', 'P1'], round: 1, maxRounds: 3 }), 'awaiting-fix');
	assert.equal(phaseAfterRound({ counts: { P0: 0, P1: 0, P2: 1 }, blockOn: ['P0', 'P1', 'P2'], round: 1, maxRounds: 3 }), 'awaiting-fix');
	assert.equal(phaseAfterRound({ counts: { P0: 1, P1: 0, P2: 0 }, blockOn: ['P0', 'P1'], round: 3, maxRounds: 3 }), 'blocked');
	// 用户把阻断等级全取消（blockOn 为空数组）：只记录、不放行阻断。
	assert.equal(phaseAfterRound({ counts: { P0: 2, P1: 2, P2: 2 }, blockOn: [], round: 1, maxRounds: 3 }), 'passed');
});

test('整条闭环：放行留 P2 → 改完重审不重置 → 复审员逐条确认 fixed 后才开新周期', () => {
	const blockOn = ['P0', 'P1'];
	const maxRounds = 6;

	// 第 1 轮：一条 P1 + 一条 P2。
	let gate = { phase: 'idle', round: 0, partial: false, findings: [] };
	let plan = planRound(gate);
	assert.deepEqual(plan, { recheck: false, reset: false, round: 1 });
	let findings = normalizeFindings([item({ id: 'P1-1', severity: 'P1', status: 'open', title: '已修的空指针' }), item({ id: 'P2-1', status: 'open' })]);
	let counts = countOpen(findings);
	gate = { ...gate, phase: phaseAfterRound({ counts, blockOn, round: plan.round, maxRounds }), round: plan.round, findings, counts };
	assert.equal(gate.phase, 'awaiting-fix');

	// 第 2 轮：P1 修好、P2 留着。放行，但 P2 还 open。
	plan = planRound(gate);
	assert.deepEqual(plan, { recheck: true, reset: false, round: 2 });
	const previous2 = previousFindingsFor(gate, plan.recheck);
	assert.deepEqual(previous2.map((x) => x.id), ['P1-1', 'P2-1']);
	findings = normalizeFindings([item({ id: 'P1-1', severity: 'P1', status: 'fixed', title: '已修的空指针' }), item({ id: 'P2-1', status: 'open' })]);
	counts = countOpen(findings);
	gate = { ...gate, phase: phaseAfterRound({ counts, blockOn, round: plan.round, maxRounds }), round: plan.round, findings, counts };
	assert.equal(gate.phase, 'passed');
	assert.equal(gate.round, 2);
	assert.deepEqual(gate.counts, { P0: 0, P1: 0, P2: 1 });

	// 第 3 轮：主 agent 按 P2 建议改完，插件再次自动派审查员 —— 这是本次修复的核心断言。
	plan = planRound(gate);
	assert.equal(plan.recheck, true, '放行后仍有 open P2，必须继续按复审派');
	assert.equal(plan.reset, false, '不能清空上一周期的清单');
	assert.equal(plan.round, 3, '轮次必须接着数（3），不能回到 1');
	const previous3 = previousFindingsFor(gate, plan.recheck);
	assert.deepEqual(previous3.map((x) => x.id), ['P2-1'], '已 fixed 的 P1-1 不再带，未关闭的 P2-1 必须带给审查员');

	// 提示词里确实带上了旧问题清单，而不是「上一轮是首轮」那种空块。
	const prompt = renderPrompt({
		template: `${REPORT_CONTRACT}\n{{round}}\n{{recheckBlock}}`,
		reviewId: 'rg-1',
		round: plan.round,
		previousFindings: previous3,
		cwd: 'D:/proj',
		files: ['src/a.js'],
		focus: '',
	});
	assert.ok(prompt.includes('P2-1'), '提示词里应出现上一轮的 P2-1');
	assert.ok(prompt.includes('命名不一致'));
	assert.ok(!prompt.includes('已修的空指针'), '已修复的 P1-1 不应再出现在复审清单里（输出契约里的示例编号不算）');
	assert.ok(prompt.includes(RECHECK_BLOCK.split('\n')[0].slice(0, 12)));

	// 审查员这轮只回了「P2-1 已修」，没漏新问题。
	const reported = normalizeFindings([item({ id: 'P2-1', status: 'fixed' })]);
	const carried = carriedFindings(gate.findings, reported, 'D:/proj');
	findings = [...reported, ...carried];
	counts = countOpen(findings);
	assert.equal(carried.length, 0);
	assert.deepEqual(counts, { P0: 0, P1: 0, P2: 0 });
	gate = { ...gate, phase: phaseAfterRound({ counts, blockOn, round: plan.round, maxRounds }), round: plan.round, findings, counts };
	assert.equal(gate.phase, 'passed');
	assert.equal(gate.round, 3);

	// 审查员如果漏报（没提 P2-1），它被补录为 unverified 并继续计数，不会被当成已修。
	const silent = carriedFindings(previous3, normalizeFindings([item({ id: 'P2-9', status: 'open', title: '新发现的小问题' })]), 'D:/proj');
	assert.equal(silent.length, 1);
	assert.equal(silent[0].id, 'P2-1');
	assert.equal(silent[0].status, 'unverified');
	assert.equal(countOpen(silent).P2, 1);

	// 第 4 轮：所有问题都 fixed 后再来新改动 → 才开新周期。
	const clean = [...normalizeFindings([item({ id: 'P2-1', status: 'fixed' })])];
	const cleanGate = { ...gate, findings: clean };
	assert.deepEqual(planRound(cleanGate), { recheck: false, reset: true, round: 1 });
});

test('提示词投影：旧问题 detail/suggestion 被截断，整段过大时退化', () => {
	const long = item({ detail: 'x'.repeat(2000), suggestion: 'y'.repeat(2000) });
	const trimmed = recheckFindings([long]);
	assert.equal(trimmed[0].detail.length, 300);
	assert.equal(trimmed[0].detail, 'x'.repeat(300));
	assert.equal(trimmed[0].suggestion.length, 300);
	const big = Array.from({ length: 120 }, (_, index) => item({ id: `P2-${index}`, detail: 'x'.repeat(2000), suggestion: 'y'.repeat(2000) }));
	const slim = recheckFindings(big);
	assert.equal(slim.length, 120);
	assert.equal(slim[0].detail, undefined, '超预算时退化成只有定位字段');
	assert.equal(slim[0].title, '命名不一致');
});

test('团队审查合并：先到 fixed、后到 open/unverified 不能把未修的阻断问题丢掉（第 1 轮 P1-1）', () => {
	const cwd = 'D:/proj';
	const fixedFirst = normalizeFindings([
		{ id: 'old-P1-1', severity: 'P1', file: 'src/a.js', line: 12, title: '未校验输入', detail: '旧描述', status: 'fixed' },
		{ id: 'P1-2', severity: 'P1', file: 'D:/proj/src/a.js', line: 12, title: '未校验输入', detail: '同一问题（另一写法）', status: 'open', previous: 'old-P1-1' },
	]);
	const merged = mergeTeamFindings(fixedFirst, cwd);
	assert.equal(merged.length, 1);
	assert.equal(merged[0].status, 'open');
	assert.equal(merged[0].detail, '同一问题（另一写法）');
	assert.equal(merged[0].previous, 'old-P1-1');
	assert.equal(countOpen(merged).P1, 1);

	// 反向顺序不降级：已有 open，后到的 fixed 不能把它抹成已修。
	const openFirst = normalizeFindings([
		{ id: 'P1-1', severity: 'P1', file: 'src/a.js', line: 12, title: '未校验输入', status: 'open' },
		{ id: 'P1-1b', severity: 'P1', file: 'src/a.js', line: 12, title: '未校验输入', status: 'fixed' },
	]);
	assert.equal(mergeTeamFindings(openFirst, cwd)[0].status, 'open');

	// unverified 同样算「非 fixed」，不能因为先到 fixed 就被丢弃。
	const unverifiedAfter = normalizeFindings([
		{ id: 'P1-1', severity: 'P1', file: 'src/a.js', line: 12, title: '未校验输入', status: 'fixed' },
		{ id: 'P1-1', severity: 'P1', file: 'src/a.js', line: 12, title: '未校验输入', status: 'unverified', previous: 'P1-1' },
	]);
	assert.equal(mergeTeamFindings(unverifiedAfter, cwd)[0].status, 'unverified');

	// 不同问题各自保留。
	const distinct = normalizeFindings([
		{ id: 'P1-1', severity: 'P1', file: 'src/a.js', line: 12, title: '未校验输入', status: 'fixed' },
		{ id: 'P2-1', severity: 'P2', file: 'src/a.js', line: 30, title: '命名不一致', status: 'open' },
	]);
	assert.equal(mergeTeamFindings(distinct, cwd).length, 2);
});

test('闸门淘汰第二梯队：放行但仍带 open P2 的闸门不能删（第 1 轮 P2-2）', () => {
	const gateRow = (id, over = {}) => ({
		rootSessionId: id,
		updatedAt: 1,
		phase: 'passed',
		findings: [],
		dirty: new Set(),
		holdUntilManual: false,
		...over,
	});
	const busyIds = new Set(['busy']);
	const busy = (id) => busyIds.has(id);
	const withOpenP2 = gateRow('open-p2', { updatedAt: 1, findings: [item({ status: 'open', severity: 'P2' })] });
	const awaiting = gateRow('awaiting', { updatedAt: 2, phase: 'awaiting-fix', findings: [item({ status: 'open', severity: 'P1' })] });
	const dirty = gateRow('dirty', { updatedAt: 3, dirty: new Set(['src/a.js']), findings: [item({ status: 'fixed' })] });
	const held = gateRow('held', { updatedAt: 4, holdUntilManual: true, findings: [item({ status: 'fixed' })] });
	const running = gateRow('busy', { updatedAt: 5, findings: [item({ status: 'fixed' })] });
	const cleanOld = gateRow('clean-old', { updatedAt: 6, findings: [item({ status: 'fixed' })] });
	const cleanNew = gateRow('clean-new', { updatedAt: 7, findings: [item({ status: 'fixed' })] });
	const all = [withOpenP2, awaiting, dirty, held, running, cleanOld, cleanNew, gateRow('current', { updatedAt: 0, findings: [item({ status: 'fixed' })] })];
	const victim = pickStaleGate(all, 'current', busy);
	assert.equal(victim?.rootSessionId, 'clean-old');
	// 只剩「不能删」的闸门时返回 undefined，而不是硬删一个带 open P2 的。
	assert.equal(pickStaleGate([withOpenP2, awaiting, dirty, held, running], 'current', busy), undefined);
});

test('renderPrompt：上一轮问题正文里的 {{reportContract}} / {{recheckBlock}} 字面量不会被二次展开（第 7 轮 P2-3）', () => {
	const previous = [item({
		id: 'P2-1',
		title: '提示词残留 {{reportContract}} 占位符',
		detail: '旧问题正文含 {{reportContract}} 与 {{recheckBlock}} 字面量，还有 {{round}}',
		suggestion: '把 {{reportContract}} 改成一次性替换',
		file: 'src/{{reportContract}}/a.js',
	})];
	const rendered = renderPrompt({
		template: '第 {{round}} 轮\n{{recheckBlock}}\n---\n{{reportContract}}',
		reviewId: 'rg-9',
		round: 2,
		previousFindings: previous,
		cwd: 'D:/proj',
		files: ['src/{{reportContract}}/a.js'],
		focus: '',
	});
	// 契约只嵌入一次：若旧问题正文里的字面量被二次展开，这里会出现多次。
	const contractHead = '## 输出格式（严格遵守；插件靠末尾的 json 块判定闸门是否放行）';
	assert.equal(rendered.split(contractHead).length - 1, 1, '输出契约只能出现一次');
	assert.ok(rendered.includes('提示词残留 {{reportContract}} 占位符'), '旧问题标题里的字面量必须原样保留');
	// 复审清单 JSON 必须仍然可解析，且字面量原样保留在各个字段里。
	const fenceAt = rendered.indexOf('【复审轮附加要求】');
	assert.ok(fenceAt >= 0, '应当包含复审块');
	const jsonStart = rendered.indexOf('```json\n', fenceAt);
	const jsonEnd = rendered.indexOf('\n```', jsonStart + 1);
	assert.ok(jsonStart >= 0 && jsonEnd > jsonStart, '复审块里应有完整的 json 围栏');
	const listed = JSON.parse(rendered.slice(jsonStart + '```json\n'.length, jsonEnd));
	assert.equal(listed.length, 1);
	assert.equal(listed[0].title, '提示词残留 {{reportContract}} 占位符');
	assert.ok(listed[0].detail.includes('{{reportContract}}') && listed[0].detail.includes('{{recheckBlock}}'));
	assert.equal(listed[0].suggestion, '把 {{reportContract}} 改成一次性替换');
	assert.ok(listed[0].file.includes('{{reportContract}}'));
	// 未在映射表里的占位符保持原样（{{round}} 在复审 JSON 里不会被替换）。
	assert.ok(listed[0].detail.includes('{{round}}'));
});

test('默认提示词：放行后剩余问题交主 agent 自判，未放行时强制修复要求不变', () => {
	const rendered = renderPrompt({
		template: DEFAULT_PROMPT,
		reviewId: 'rg-1-selfjudge',
		round: 1,
		previousFindings: [],
		cwd: '/tmp/project',
		files: ['src/a.js'],
		focus: '',
	});
	// 已放行但仍有 P2：清单保留 + 明确「由主 agent 判断」+ 两个分支的后续动作。
	assert.match(rendered, /给主 agent 的下一步/u);
	assert.match(rendered, /由主 agent 判断是否在本次处理/u);
	assert.match(rendered, /需要处理，本次修复，改完后插件会再次复审/u);
	assert.match(rendered, /无需修复，跳过处理，直接交付当前成果/u);
	assert.match(rendered, /不得写成「必须全部修复」或默认全部处理/u);
	// 未放行：原有「必须修复」不变，不能被上面的措辞削弱。
	assert.match(rendered, /闸门未放行：以下阻断问题必须修复；修完后回报，插件会再次复审/u);
	// 契约只展开一次（默认模板里只有一个 {{reportContract}}）。
	assert.equal(rendered.split('## 输出格式（严格遵守').length - 1, 1);
	assert.equal(rendered.includes('{{reportContract}}'), false);
});
