/**
 * 领域层 · 工具观察：工具名归一化、失败形态识别、代码文件判定、从工具参数/补丁文本里抽路径。
 *
 * 纯函数；只依赖 node:path 的 basename（domain 层允许的唯一 Node 依赖）。
 */

import { basename } from 'node:path';

/** 写文件的工具名（小写归一化后比较）。 */
export const WRITE_TOOLS = new Set([
	'write',
	'write_file',
	'create_file',
	'createfile',
	'edit',
	'edit_file',
	'multi_edit',
	'multiedit',
	'apply_patch',
	'applypatch',
	'patch',
	'notepad_write',
]);

/**
 * 名字像写文件、其实不碰文件的工具。
 * `todo_write` 命中下面 `_write$` 的后缀正则，参数里的 `target: 'memory'` 会被
 * 当成文件路径塞进待审清单（`reviewScope=all` 时最明显）；`schedule_edit` 同理。
 */
export const NOT_FILE_TOOLS = new Set(['todo_write', 'todo_read', 'todo_list', 'schedule_edit', 'schedule_create', 'schedule_view', 'schedule_list', 'memory_write']);

/**
 * 判定一次工具调用是不是「写文件」。
 * 宿主里同一个能力可能有多个别名（`apply_patch` / `dsh_apply_patch` / `patch`），
 * 所以除了精确匹配，还对补丁类工具做后缀匹配，避免换了前缀就漏记。
 */
export function isWriteTool(name) {
	// 排除名单必须先剥掉前缀再比：宿主会给工具加前缀（`dsh_apply_patch`），只做精确匹配
	// 时 `dsh_todo_write` / `x_todo_write` 会落到下面的后缀正则，`target:'memory'`
	// 这种非文件参数就又被当成待审文件。
	// 一段不够：MCP 转出来的工具名是 `mcp__srv__todo_write`，只剥第一个下划线段
	// 会剩 `srv__todo_write`，仍然落到下面的 `_write$` 正则里。也不能一路剥到底再查：
	// `dsh_todo_write` 剥到 `write` 会掉进 WRITE_TOOLS。所以**每一级**都比一次排除名单。
	let bare = String(name ?? '');
	for (;;) {
		if (NOT_FILE_TOOLS.has(bare)) return false;
		// 白名单也要**逐级**比：`dsh_create_file` 剥一次是 `create_file`、再剥一次就成 `file`
		// 了 —— 只在剥完之后比一次，等于永远比的是最后一段。`create_file` / `createfile`
		// 又不满足下面的 `_write$` 后缀正则，于是纯新建文件的改动整轮都不进闸门。
		if (WRITE_TOOLS.has(bare)) return true;
		const next = bare.replace(/^[a-z0-9]+(?:__|_)/u, '');
		if (next === bare) break;
		bare = next;
	}
	return /(?:^|[_-])(?:write|edit|patch)(?:_file)?$/u.test(name);
}

/**
 * `tools/result` 给出的最终结果里，「这次调用失败」的几种形态都要认。
 * 规范形态是 `{ isError: true }`；工具直接抛错时可能给 Error 实例或 `{ error }`，
 * 只比 `isError` 会把这些当成成功，把压根没落地的写入记成本轮改动。
 */
export function isFailedResult(result) {
	if (!result || typeof result !== 'object') return false;
	if (result instanceof Error) return true;
	if (result.isError === true) return true;
	if (result.error !== undefined && result.error !== null) return true;
	return result.ok === false;
}

/**
 * 一次失败到底是「用户中止」还是「真出错」。
 * `dispatched` 指这次派遣有没有把审查员真正派出去（`inflight` 里有没有条目）：
 * 派出去之前的抛出属于准备阶段（解析模型、等并发空位），用户点中止不该记成失败。
 * 抽成纯函数是因为它原来写成闭包里的 `isPreparing()`，而 `finally` 先清 `pending`
 * 再让异常冒到外层，那个判据永远为假 —— 第 19、20 两轮审查都指着这条。
 */
export function classifyAbort(dispatched, message) {
	if (!/被中止|用户中止/u.test(String(message ?? ''))) return 'error';
	return dispatched ? 'aborted' : 'preparing';
}

/**
 * 「只审代码」的扩展名白名单：前端 + 后端 + 系统/脚本/配置，覆盖近乎所有语言。
 * 文档（.md/.docx/.pdf/.pptx/.xlsx）、图片、音视频、压缩包、产物与锁文件都不在这里，
 * 因此 README / Word / 设计稿这类「无关紧要的写文件」不会触发审查。
 */
export const CODE_EXTENSIONS = new Set([
	// 前端 / 模板 / 样式
	'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'vue', 'svelte', 'astro', 'html', 'htm', 'xhtml',
	'css', 'scss', 'sass', 'less', 'styl', 'stylus', 'pcss', 'wasm', 'wat', 'coffee', 'elm', 'pug', 'jade',
	'ejs', 'hbs', 'handlebars', 'njk', 'liquid', 'twig', 'erb', 'haml', 'slim',
	// 后端 / 系统 / 移动端
	'py', 'pyi', 'pyx', 'rb', 'rake', 'php', 'phtml', 'java', 'kt', 'kts', 'scala', 'sc', 'groovy', 'clj',
	'cljs', 'cljc', 'go', 'rs', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'hxx', 'cs', 'csx', 'fs', 'fsx',
	'vb', 'swift', 'm', 'mm', 'dart', 'lua', 'pl', 'pm', 't', 'r', 'jl', 'ex', 'exs', 'erl', 'hrl', 'hs',
	'lhs', 'sol', 'move', 'zig', 'nim', 'v', 'sv', 'svh', 'vhd', 'vhdl', 'asm', 's', 'f', 'f90', 'f95',
	'pas', 'd', 'cr', 'bal', 'graphql', 'gql', 'proto', 'thrift', 'capnp', 'avdl', 'sql', 'psql', 'plsql',
	// 脚本 / 配置 / 基础设施
	'sh', 'bash', 'zsh', 'fish', 'ksh', 'csh', 'ps1', 'psm1', 'psd1', 'bat', 'cmd', 'awk', 'tcl', 'vbs',
	'json', 'jsonc', 'json5', 'jsonl', 'ndjson', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'properties',
	'env', 'xml', 'xsd', 'xsl', 'xslt', 'plist', 'tf', 'tfvars', 'hcl', 'nix', 'gradle', 'cmake', 'mk',
	'mak', 'dockerfile', 'containerfile', 'service', 'rules', 'bzl', 'bazel', 'lock',
	// 其它语言 / JVM 字节码源
	'ada', 'adb', 'ads', 'cob', 'cbl', 'frm', 'bas', 'pro', 'sch', 'ino', 'pde', 'sml', 'ml', 'mli',
]);

/** 没有扩展名但明确是代码/构建脚本的文件名（小写比较）。 */
const CODE_BARE_NAMES = new Set([
	'dockerfile', 'containerfile', 'makefile', 'gnumakefile', 'cmakelists.txt', 'rakefile', 'gemfile',
	'podfile', 'brewfile', 'vagrantfile', 'jenkinsfile', 'procfile', 'justfile', 'taskfile', 'caddyfile',
	'build', 'build.bazel', 'workspace', 'workspace.bazel', 'go.mod', 'go.sum', 'cargo.toml', 'cargo.lock',
	'package.json', 'tsconfig.json', 'jsconfig.json', 'composer.json', 'requirements.txt', 'pyproject.toml',
	'pipfile', 'pipfile.lock', 'poetry.lock', 'yarn.lock', 'pnpm-lock.yaml', 'package-lock.json',
	'.gitignore', '.gitattributes', '.dockerignore', '.editorconfig', '.npmrc', '.yarnrc', '.nvmrc',
	'.babelrc', '.eslintrc', '.prettierrc', '.stylelintrc', '.env', '.env.local', '.env.example',
	'.env.development', '.env.production', '.env.test',
]);

/**
 * 判断一个写入路径是不是「代码」。只看文件名，不看目录 ——
 * 所以 `src/README.md` 照样不算代码，`docs/api.ts` 照样算。
 */
export function isCodeFile(file) {
	const name = basename(String(file ?? '').replaceAll('\\', '/')).toLowerCase();
	if (name.length === 0) return false;
	if (CODE_BARE_NAMES.has(name)) return true;
	const dot = name.lastIndexOf('.');
	if (dot <= 0) return name.startsWith('.env');
	return CODE_EXTENSIONS.has(name.slice(dot + 1));
}

/**
 * 补丁类工具的路径来源：`apply_patch` 之类的参数是**整段补丁文本**（`{ input: '*** Begin Patch …' }`），
 * 既没有 `file_path` 字段，也不是 JSON —— 只看字段名会一个文件都抠不到，
 * 于是「用补丁改代码」的批次永远不会进闸门。这里按补丁自身的标记行解析。
 */
export const PATCH_PATH_PATTERNS = [
	/^\*\*\* (?:Add|Update|Delete) File:[ \t]*(.+?)[ \t]*$/gmu,
	/^\*\*\* Move to:[ \t]*(.+?)[ \t]*$/gmu,
	/^diff --git a\/(.+?) b\//gmu,
	/^Index:[ \t]+(.+?)[ \t]*$/gmu,
];

/**
 * 从补丁文本里抽出被改写的文件路径；`/dev/null` 之类忽略。
 *
 * `+++` 行不能像别的标记那样直接正则扫：补丁里**新增的内容行**本来就以 `+` 开头，
 * 源码里一行 `++ counter` 在补丁里就是 `+++ counter`，会被当成一个叫 `counter`
 * 的文件。所以 `+++ b/…` 只有紧跟在 `--- a/…` 之后才采信。
 */
export function extractPatchPaths(text) {
	const paths = new Set();
	const add = (value) => {
		const trimmed = String(value ?? '').trim();
		if (trimmed.length === 0 || trimmed.length > 400) return;
		if (trimmed === '/dev/null' || trimmed === 'dev/null') return;
		paths.add(trimmed);
	};
	for (const pattern of PATCH_PATH_PATTERNS) {
		pattern.lastIndex = 0;
		for (const match of String(text).matchAll(pattern)) {
			add(match[1]);
		}
	}
	let sawMinus = false;
	for (const line of String(text).split(/\r?\n/u)) {
		if (/^---[ \t]+\S/u.test(line)) {
			sawMinus = true;
			continue;
		}
		if (/^\+\+\+[ \t]+/u.test(line)) {
			if (sawMinus) add(line.replace(/^\+\+\+[ \t]+(?:b\/)?/u, ''));
			sawMinus = false;
			continue;
		}
		if (line.length > 0 && !line.startsWith(' ')) sawMinus = false;
	}
	return [...paths];
}

/** 工具参数里直接写着单个文件路径的键。 */
const PATH_KEYS = ['file_path', 'filePath', 'path', 'filename', 'file', 'target', 'targetPath'];

/** 工具参数里放着路径数组的键（元素可以是字符串，也可以是 `{ path }` / `{ file }`）。 */
const PATH_LIST_KEYS = ['files', 'paths', 'changes'];

/**
 * 工具参数里可能塞着整段补丁文本的键。
 * 只收 `input`/`patch`/`diff`：`write` 的 `content` 是**文件正文**，里面出现
 * `+++ b/x.ts`、`Index: a.py` 这种行时会被当成补丁标记，凭空多出几个不存在的文件。
 */
export const PATCH_TEXT_KEYS = ['input', 'patch', 'diff'];

/** 字符串参数里内联 JSON 的兜底正则：`{"file_path":"a.js"}` 这种被序列化进字符串的情况。 */
const INLINE_PATH_PATTERN = /"(?:file_path|filePath|path|filename|file)"\s*:\s*"([^"]+)"/gu;

export function extractPaths(input) {
	const paths = new Set();
	const consider = (value) => {
		if (typeof value !== 'string') return;
		const trimmed = value.trim();
		if (trimmed.length === 0 || trimmed.length > 400) return;
		paths.add(trimmed);
	};
	/** 整段补丁文本（apply_patch / unified diff）走这里。 */
	const considerPatch = (value) => {
		if (typeof value !== 'string' || value.length === 0) return;
		for (const file of extractPatchPaths(value)) paths.add(file);
	};
	let args = input;
	if (typeof args === 'string') {
		try {
			args = JSON.parse(args);
		} catch {
			considerPatch(String(input));
			for (const match of String(input).matchAll(INLINE_PATH_PATTERN)) {
				consider(match[1]);
			}
			return [...paths];
		}
	}
	if (args && typeof args === 'object') {
		for (const key of PATH_KEYS) {
			consider(args[key]);
		}
		for (const key of PATH_LIST_KEYS) {
			const value = args[key];
			if (Array.isArray(value)) {
				for (const item of value) consider(typeof item === 'string' ? item : item?.path ?? item?.file);
			}
		}
		for (const key of PATCH_TEXT_KEYS) {
			considerPatch(args[key]);
		}
	}
	return [...paths];
}

/** 从工具执行对象里读工具名 / 会话 id / 参数（宿主内部形状有多个版本，逐个兜底）。 */
export function readToolExecution(exec) {
	if (!exec || typeof exec !== 'object') return undefined;
	const sessionId = exec.agent?.id ?? exec.agent?.session?.id ?? exec.sessionId ?? exec.session?.id;
	const name = String(exec.tool?.name ?? exec.call?.name ?? exec.name ?? exec.toolName ?? '').toLowerCase();
	const input = exec.call?.arguments ?? exec.arguments ?? exec.input ?? exec.tool?.input ?? exec.tool?.arguments;
	if (!sessionId || name.length === 0) return undefined;
	return { sessionId: String(sessionId), name, input };
}
