/**
 * 领域层 · 提示词渲染：占位符替换、复审块注入（只含未关闭的旧问题）、团队维度侧重。
 */

import { RECHECK_BLOCK, REPORT_CONTRACT } from '../../prompt-default.mjs';
import { recheckFindings } from './findings.js';

/** 渲染提示词。 */
export function renderPrompt({ template, reviewId, round, previousFindings, cwd, files, focus }) {
	const fileList = files.length > 0 ? files.map((file) => `- ${file}`).join('\n') : '（插件未捕获到具体文件，见下方检索指引）';
	const scopeHint = files.length > 0
		? ''
		: '插件没有拿到文件清单，请自己定位本轮改动：先 `git status --porcelain` / `git diff --stat`，没有 git 就按最近修改时间（如 `ls -lt`）找，然后只审查你定位到的这些文件，并在报告里写出你实际审了哪些文件。';
	// 上一轮问题清单要截断：`detail` / `suggestion` 各可达 2000 字符、条数上限 120，
	// 原样渲染进提示词能有几十万字符，团队模式下还要乘 3 —— 超出上下文或撞 max-tokens
	// 后本轮直接按失败处理、dirty 不消费，连试 3 次就自动停（第 21 轮 P2-3）。
	// 落盘那边早就用 `slimFinding` 截到 300，这里对齐同一口径。
	const recheck = Array.isArray(previousFindings) && previousFindings.length > 0
		? RECHECK_BLOCK
			.replaceAll('{{prevRound}}', () => String(Math.max(1, round - 1)))
			.replaceAll('{{previousFindings}}', () => JSON.stringify(recheckFindings(previousFindings), null, 2))
		: '';
	const mode = recheck.length > 0 ? '复审' : '首轮全量审查';
	const modeLine = recheck.length > 0
		? '上一轮报告已经由主 agent 修改过，你要确认修复是否真的落地，并重新全量过一遍，别只看旧问题。'
		: '主 agent 刚派子 agent 写完代码，你要在交付前把问题挑出来。';
	// 替换值一律走函数形式：`replaceAll(占位符, 字符串)` 会把值里的 `$$` / `$&` / `` $` `` / `$'`
	// 当成替换模式，文件名或审查意见里出现这些序列时提示词会被静默改写（第 23 轮 P2-3）。
	//
	// 占位符一次性替换（下一轮 P2-3）：以前是十几次连续 `replaceAll`，先插入的 `recheckBlock`
	// 之后还要再经过 `reportContract` 那一轮 —— 上一轮问题正文里只要出现字面量 `{{reportContract}}`，
	// 就会被整段输出契约替换，复审清单 JSON 里的引号与换行全部裸露、无法解析，提示词也白白膨胀。
	// 现在只扫描**原始模板**一遍：正则匹配占位符名，回调从映射表取一次值，插入的内容不再参与替换。
	const contract = REPORT_CONTRACT
		.replaceAll('{{reviewId}}', () => reviewId)
		.replaceAll('{{round}}', () => String(round));
	const values = {
		reviewId,
		round: String(round),
		mode,
		modeLine,
		cwd: cwd ?? '(未知，按工作区根目录)',
		fileCount: String(files.length),
		files: fileList,
		scopeHint,
		dimensionFocus: focus ?? '',
		recheckBlock: recheck,
		reportContract: contract,
	};
	return template.replace(/\{\{([A-Za-z0-9_]+)\}\}/gu, (match, name) => (Object.prototype.hasOwnProperty.call(values, name) ? values[name] : match));
}

/** 团队协作时三名审查员的维度侧重。 */
export const TEAM_FOCUS = [
	'> 本次为**智能体团队协作**审查，你是其中一员，只负责这一组维度：**代码逻辑、功能实现完整性、BUG 与边界**。安全与 UI 由另外两名审查员负责，不要重复展开；但若你在自己的维度里同时发现明确的安全/UI 缺陷，照样报出来。',
	'> 本次为**智能体团队协作**审查，你是其中一员，只负责这一组维度：**安全（注入/鉴权/越权/密钥/依赖/文件与网络边界）、性能与资源**。逻辑与 UI 由另外两名审查员负责，不要重复展开；但若你在自己的维度里同时发现明确的逻辑/UI 缺陷，照样报出来。',
	'> 本次为**智能体团队协作**审查，你是其中一员，只负责这一组维度：**UI 与可用性（结构/状态流/样式布局/可访问性/空态错误态/i18n）、可维护性与测试缺口**。逻辑与安全由另外两名审查员负责，不要重复展开；但若你在自己的维度里同时发现明确的逻辑/安全缺陷，照样报出来。',
];
