/**
 * 基础设施层 · 持久化：数据目录解析、状态文件读写、流水账 journal、报告原文落盘与清理。
 *
 * 唯一直接碰文件系统的模块；上层只通过这里导出的函数读写磁盘（由 test/layers.test.mjs 断言）。
 */

import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * 数据目录：流水账与闸门状态都放这里。
 *
 * **不能放插件目录**。装新版本时 `plugin_manager` 会整份替换
 * `node_modules/dsh-review-gate`，写在里面的状态文件连同一轮待审清单一起消失——
 * 这本身也是「改完代码插件没反应」的一个来源。改为放在 profile 下的
 * `.dsh-review-gate/`（`DSH_PROFILE_DIR` 由宿主注入），读不到就退回
 * `DSH_HOME/review-gate`，再退回用户目录下的 `.dsh/review-gate`。
 * 三级都不落在插件目录里 —— 装在只读位置时插件本来也写不进去。
 */
export const DATA_DIR = (() => {
	// 宿主进程里 `DSH_PROFILE_DIR` 不一定注入，`DSH_HOME` 更可靠（两者都指向 .dsh 树）。
	const profile = process.env.DSH_PROFILE_DIR;
	if (profile && profile.length > 0) return join(profile, '.dsh-review-gate');
	const home = process.env.DSH_HOME;
	if (home && home.length > 0) return join(home, 'review-gate');
	const fallback = process.env.USERPROFILE ?? process.env.HOME ?? homedir();
	return join(fallback, '.dsh', 'review-gate');
})();

/** 本地流水账：排障时（尤其「为什么没触发」）直接看这个文件最快。超过 512KB 整份重写。 */
export const JOURNAL_PATH = join(DATA_DIR, 'journal.jsonl');

/**
 * 闸门状态落盘。
 *
 * 以前 `dirty` / `phase` / 轮次全在内存里，插件一重载（装新版本、宿主重启、HMR）
 * 就全部清零：刚写好的代码没人记得要审，正在复审的闸门回到 `idle`，
 * 界面上表现为「明明改过代码却什么都没发生」。落一份 JSON，重载后原样接管
 * （待审文件、轮次、上一轮清单都在），代价只有几百字节。
 */
export const STATE_FILE = join(DATA_DIR, 'state.json');

/** 报告原文最多保留几份（超出按 mtime 删最旧的）。 */
export const REPORT_KEEP = 30;

/**
 * 报告解析失败时把原文落盘。
 *
 * 「没解析出结论」时最需要的就是原文：模型可能写了畸形 JSON、也可能被 maxTokens 截断。
 * 只留字符数毫无用处 —— 这次 0.1.11 在真机上翻车，就是因为日志里只有 `28684 字符`。
 */
export function saveReport(reviewId, texts) {
	try {
		const dir = join(DATA_DIR, 'reports');
		mkdirSync(dir, { recursive: true });
		const file = join(dir, `${String(reviewId).replace(/[^\w.-]+/gu, '_')}.txt`);
		writeFileSync(file, texts.map((text, index) => `===== reviewer ${index + 1} =====\n${text}`).join('\n\n'), 'utf8');
		pruneReports(dir);
		return file;
	} catch {
		return undefined;
	}
}

/**
 * 报告原文目录的保留上限。
 * 每次「解析失败」都写一份全文、手动「立即审查」又会重置 failStreak，
 * 没有任何清理就会无限长；留最近的 30 份足够复盘。
 */
export function pruneReports(dir) {
	try {
		const rows = [];
		for (const entry of readdirSync(dir)) {
			if (!entry.endsWith('.txt')) continue;
			const full = join(dir, entry);
			const at = statSync(full, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
			rows.push({ full, at });
		}
		if (rows.length <= REPORT_KEEP) return;
		rows.sort((left, right) => right.at - left.at);
		for (const row of rows.slice(REPORT_KEEP)) {
			try {
				unlinkSync(row.full);
			} catch {
				// 被占用就跳过，下次再清。
			}
		}
	} catch {
		// 清理不是关键路径。
	}
}

/** 数据目录只建一次：每次写流水账都 mkdirSync 是宿主主线程上的同步磁盘调用。 */
let dataDirReady = false;
function ensureDataDir() {
	if (dataDirReady) return true;
	try {
		mkdirSync(DATA_DIR, { recursive: true });
		dataDirReady = true;
		return true;
	} catch {
		return false;
	}
}

/** 流水账的字节数在内存里累计：每次写都 `statSync` 一次会随工具调用放大成同步 I/O。 */
let journalBytes = 0;

/** 写一行流水账；失败静默（不能让日志拖垮审查）。 */
export function journal(kind, data) {
	try {
		if (!ensureDataDir()) return;
		const line = `${JSON.stringify({ at: new Date().toISOString(), kind, ...data })}\n`;
		if (journalBytes === 0) journalBytes = statSync(JOURNAL_PATH, { throwIfNoEntry: false })?.size ?? 0;
		if (journalBytes > 512 * 1024) {
			writeFileSync(JOURNAL_PATH, '');
			journalBytes = 0;
		}
		appendFileSync(JOURNAL_PATH, line, 'utf8');
		journalBytes += Buffer.byteLength(line, 'utf8');
	} catch {
		// 只读安装目录 / 磁盘满 都会走到这里，忽略。
	}
}

/** 读回状态文件原文；不存在或读不了返回 undefined（不抛）。 */
export function readStateText() {
	try {
		return readFileSync(STATE_FILE, 'utf8');
	} catch {
		return undefined;
	}
}

/** 整份写回状态文件（同步写）；失败返回 false，绝不抛到审查流程里。 */
export function writeStateText(text) {
	try {
		mkdirSync(DATA_DIR, { recursive: true });
		writeFileSync(STATE_FILE, text, 'utf8');
		return true;
	} catch {
		return false;
	}
}

/** stat 一个路径；不存在或出错返回 undefined（不抛）。 */
export function statFile(target) {
	try {
		return statSync(target, { throwIfNoEntry: false });
	} catch {
		return undefined;
	}
}

/** 读一个文本文件；不存在或读不了返回 undefined。 */
export function readTextFile(target) {
	try {
		return readFileSync(target, 'utf8');
	} catch {
		return undefined;
	}
}

/** 按 reviewId 读取落盘的报告原文（文件名清洗规则与 saveReport 一致）；读不到返回 undefined。 */
export function readReportFile(reviewId) {
	return readTextFile(join(DATA_DIR, 'reports', `${String(reviewId).replace(/[^\w.-]+/gu, '_')}.txt`));
}
