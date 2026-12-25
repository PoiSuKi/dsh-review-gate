/**
 * dsh-review-gate — Browser half.
 *
 * 两处 UI：
 * 1. `settings.section`：交付前审查的全部设置（模型 / 推理等级 / 团队协作 / 提示词 / 闸门规则），
 *    外加一个实时刷新的审查进度区（所有会话的闸门状态、每轮计数与逐条问题）。
 * 2. `conversation.session.header.utilities`：会话头部页签行右侧的紧凑入口，显示当前会话的闸门状态，
 *    点开是浮层（portal 到 body），能在会话里直接看进度、手动触发一次审查或中止。
 *
 * 数据全部走 Host 半边的 `/api/review-gate/*` 路由（与设置页读写同一个命名空间），
 * 不复制一份客户端配置，避免两处状态打架。
 */

window.__ModuleLoader__.load({
	id: 'dsh-review-gate',
	factory(require) {
		const React = require('react');
		const h = React.createElement;
		// 浮层焦点陷阱的可聚焦元素（第 5 轮 P2-5：summary 是原生可聚焦的，漏掉它会让键盘用户
		// 在审查进行中无法展开历史轮次与「查看原文」）。过滤时再排除 disabled 与 tabIndex === -1。
		const FOCUSABLE = 'button, [href], input, select, textarea, summary, audio[controls], video[controls], [contenteditable="true"], [tabindex]:not([tabindex="-1"])';
		// 第 6 轮 P2-2：折叠起来的 details 里的按钮仍在 DOM 中，disabled 为 false、tabIndex 为 0，
		// 用户看不见也 Tab 不到。只按 disabled / tabIndex 过滤会让首尾索引失真（在关闭按钮上
		// Shift+Tab 落到隐藏的重试按钮上）。getClientRects().length > 0 才是「真的渲染出来了」。
		// 对话框内循环与外部回落共用这一个列表，避免两处过滤条件再次分叉。
		const getFocusable = (root) => [...root.querySelectorAll(FOCUSABLE)].filter((node) => !node.disabled && node.tabIndex !== -1 && typeof node.getClientRects === 'function' && node.getClientRects().length > 0);
		// 与服务端 clampInt(value, 1, 6, 3) 同一套规则：只有空串 / 非数字才回落 3，输入 0 钳到 1。
		// 以前写成 Number(roundsDraft) || 3，0 被当假值显示成 3，与提示的 1–6 区间不符（第 4 轮 P2-3）。
		const clampRoundsDraft = (value) => { const n = Number.parseInt(String(value ?? '').trim(), 10); return Math.min(6, Math.max(1, Number.isFinite(n) ? Math.round(n) : 3)); };

		// react-dom 只在需要 portal 时用；拿不到就退回原位渲染。
		const createPortal = (() => {
			try {
				const dom = require('react-dom');
				if (typeof dom?.createPortal === 'function') return dom.createPortal.bind(dom);
				if (typeof dom?.default?.createPortal === 'function') return dom.default.createPortal.bind(dom.default);
			} catch {
				// 忽略：没有 portal 也能用，只是浮层会被会话头部容器裁剪。
			}
			return null;
		})();

		const NS = 'review-gate';

		// DSH 的推理等级 id 是固定的英文标识，界面中文时换成中文名。
		const EFFORT_ZH_TEXT = {
			minimal: '极低',
			low: '低',
			medium: '中',
			high: '高',
			xhigh: '极高',
			max: '最高',
			none: '无',
		};

		/** 阶段文案与配色。 */
		const PHASE = {
			idle: { label: '待命', color: '#8a8f98' },
			reviewing: { label: '审查中', color: '#2f6feb' },
			'awaiting-fix': { label: '待修改', color: '#9a5b00' },
			passed: { label: '已放行', color: '#1f8b4c' },
			blocked: { label: '已阻塞', color: '#c0392b' },
			failed: { label: '失败', color: '#c0392b' },
		};

		const SEVERITY_COLOR = { P0: '#c0392b', P1: '#9a5b00', P2: '#5b6b7b' };

		/**
		 * 阶段文案走 i18n：字典里没有该 key 时退回内置中文标签。
		 * `t` 缺失（老版本槽位没传）时同样退回，绝不让界面显示 `phase.idle`。
		 */
		function phaseLabel(t, phase) {
			const key = `phase.${phase ?? 'unknown'}`;
			const text = t ? t(key) : key;
			if (typeof text === 'string' && text.length > 0 && text !== key) return text;
			return PHASE[phase]?.label ?? String(phase ?? '');
		}

		/** 取词条，缺字典就用内置中文兜底——绝不把 `someKey` 直接甩到界面上。 */
		function msg(t, key, fallback) {
			const text = t ? t(key) : key;
			if (typeof text === 'string' && text.length > 0 && text !== key) return text;
			return fallback;
		}

		/**
		 * 推理等级 / 结论 / 结束原因都是英文枚举值，中文界面得换成能读的字
		 * （第 23 轮 P2-6：卡片上显示 `· high`、历史轮次显示 `fail · 42s`）。
		 */
		function effortLabel(t, id) {
			const raw = String(id ?? '');
			if (raw === '') return '';
			return msg(t, `effort.${raw.toLowerCase()}`, EFFORT_ZH_TEXT[raw.toLowerCase()] ?? raw);
		}

		function verdictLabel(t, verdict) {
			const raw = String(verdict ?? '');
			if (raw === '') return '—';
			return msg(t, `verdict.${raw}`, raw);
		}

		function stopLabel(t, stopReason) {
			const raw = String(stopReason ?? 'error');
			return msg(t, `stop.${raw}`, raw);
		}

		const card = {
			border: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,.22))',
			borderRadius: 10,
			padding: '12px 14px',
			display: 'flex',
			flexDirection: 'column',
			gap: 10,
			marginBottom: 12,
		};

		const row = {
			display: 'flex',
			alignItems: 'center',
			gap: 10,
			flexWrap: 'wrap',
		};

		const labelStyle = {
			fontSize: 12,
			// 0.72 在浅色主题下对 12px 文字只有约 3.9:1，达不到 4.5:1（第 22 轮 P2-6）。
			opacity: 0.85,
			minWidth: 88,
		};

		const inputStyle = {
			font: 'inherit',
			fontSize: 13,
			padding: '5px 8px',
			borderRadius: 7,
			border: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,.3))',
			background: 'var(--dsw-alias-surface-raised, transparent)',
			color: 'inherit',
			minWidth: 150,
		};

		const buttonStyle = {
			font: 'inherit',
			fontSize: 12,
			padding: '5px 10px',
			borderRadius: 7,
			border: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,.3))',
			background: 'transparent',
			color: 'inherit',
			cursor: 'pointer',
		};

		const muted = { fontSize: 12, opacity: 0.85, lineHeight: 1.6 };

		/**
		 * 统一的 JSON 请求。带 10 秒超时：`fetch` 默认没有超时，一次被静默半关闭的连接会让
		 * `usePoll` 的 `busy` 永远为 true —— 轮询链不再排程、`onVisible` 也因 busy 直接返回，
		 * 面板停在旧数据上而且不报错（第 27 轮 P2-9）。
		 * 超时定时器必须覆盖到响应体读完（第 30 轮 P1-1）：只覆盖到拿到响应头时，
		 * 宿主返回头之后卡住不吐 body 会让 `response.json()` 永久挂起。
		 */
		async function request(path, init) {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), 10000);
			let response;
			let data = {};
			let badJson = false;
			try {
				response = await fetch(path, {
					credentials: 'same-origin',
					cache: 'no-store',
					signal: controller.signal,
					...init,
				});
				try {
					data = await response.json();
				} catch (parseError) {
					if (controller.signal.aborted) throw parseError;
					// 2xx 但响应体不是 JSON（宿主回退 HTML / 代理错误页 / 空体）不能当成功（第 7 轮 P2-5）：
					// 以前这里把 data 置成 {} 继续走，设置页会渲染出一张 values 全空的表单，
					// 用户点保存就把空串 prompt 提交上去、被服务端回退成默认提示词，覆盖原本的自定义提示词；
					// /state 收到 {} 则显示「还没有审查记录」，让人以为数据丢了。
					badJson = response.ok && response.status !== 204;
					data = {};
				}
			} finally {
				clearTimeout(timer);
			}
			if (badJson) {
				const error = new Error(`响应不是合法 JSON（HTTP ${response.status}）`);
				error.payload = data;
				throw error;
			}
			if (!response.ok || data?.ok === false) {
				const error = new Error(data?.error ?? `HTTP ${response.status}`);
				error.payload = data;
				throw error;
			}
			return data;
		}

		const postJson = (path, body) =>
			request(path, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body ?? {}),
			});

		/** 轮询内容的指纹：gates / prefs / log 三者都算，serverTime 不算。 */
		function fingerprint(data) {
			try {
				return JSON.stringify([data?.gates ?? null, data?.prefs ?? null, data?.log ?? null]);
			} catch {
				return `${Date.now()}-${Math.random()}`;
			}
		}

		/**
		 * 「重开闸门」= 清空当前问题清单（历史轮次保留）。卡片与浮层底部是两个按钮、同一个动作，
		 * 之前只有卡片带二次确认，浮层那个和「立即审查」并排，误点就把待修改清单清了（第 27 轮 P2-5）。
		 */
		function confirmReset(tx, counts) {
			const total = ['P0', 'P1', 'P2'].reduce((sum, key) => sum + Number(counts?.[key] ?? 0), 0);
			if (total === 0) return true;
			if (typeof window === 'undefined' || typeof window.confirm !== 'function') return true;
			return window.confirm(msg(tx, 'resetConfirm', '重开将清空当前问题清单，历史轮次保留。继续？'));
		}

		/**
		 * 按调用方给的 `ms` 间隔轮询；组件卸载即停，页签隐藏时不额外排程。
		 *
		 * `setTimeout` 链而不是 `setInterval`：页签在后台时浏览器本来就会把定时器压到
		 * 分钟级，但恢复可见的瞬间会把攒下的 tick 全放出来；用户切走去看别的窗口时
		 * 也没必要按固定间隔问宿主（第 22 轮 P2-4）。
		 *
		 * 实际间隔由调用点决定：`GateEntry` 打开时 1500、关闭时 6000，设置页 2000。
		 */
		function usePoll(load, ms, key) {
			// serial：上一次成功拉取内容的指纹（只算 gates/prefs/log，不含每次都变的 serverTime）；
			// at：指纹首次确认的时间，用来让「刷新于」在数据不变时也能每 15 秒前进一格（第 27 轮 P2-1/P2-2）。
			const [state, setState] = React.useState({ data: null, error: '', serial: '', at: 0 });
			const run = React.useRef(load);
			run.current = load;
			// 轮询对象变了（比如切了会话）就丢掉旧对象的结果，否则会拿上一个会话的闸门
			// 渲染成当前会话的（第 30 轮 P2-4）。
			const lastKey = React.useRef(key);
			// 手动补一次拉取（开关切换后立刻反映到界面，不用等下一个 1.5s）。
			const kickRef = React.useRef(null);
			React.useEffect(() => {
				if (lastKey.current !== key) {
					lastKey.current = key;
					setState({ data: null, error: '', serial: '', at: 0 });
				}
				let alive = true;
				let timer;
				// 宿主忙着跑模型时 /state 可能超过轮询间隔才返回；setInterval 会把未完成的
				// 请求越堆越多（头部 1.5s + 设置页 2s 同时轮询时尤其明显）。上一次没回来就跳过。
				// 在飞标志必须是**本 effect 实例的闭包变量**，不能是跨实例共享的 ref：
				// 浮层开关让 ms 变化时旧请求还在飞，cleanup 把共享 ref 清零后新实例的 tick
				// 会拿到脏状态，旧实例的 finally 又会清掉新实例的标志，切页签就能再起一条
				// 并行链（第 26 轮 P2-1）。
				let busy = false;
				const tick = async () => {
					if (busy) return;
					// 后台页签不轮询：看不见的进度条不该占宿主的请求与序列化预算。
					const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
					if (hidden) return;
					busy = true;
					try {
						const data = await run.current();
						// 数据没变就别 setState：服务端每次都会带新的 serverTime，直接 `{ data }`
						// 会让整棵树（含所有折叠的历史轮次）每 2 秒重协调一次，用户在提示词框里
						// 打字能感觉到周期性卡顿（第 26 轮 P2-2）。比字符串化的成本远低于协调。
						if (!alive) return;
						// 只序列化新到的一份：以前 prev 也要序列化一次，极限载荷（20 个闸门 × 120 条问题 + 8 轮历史）
						// 下每 2 秒在主线程上白跑两遍（第 27 轮 P2-2）。
						const serial = fingerprint(data);
						setState((prev) => {
							if (prev.error === '' && prev.serial === serial) {
								// 内容没变：仍然每 15 秒推进一次时间戳，否则「刷新于」会僵在第一次成功的时间，
								// 用户看不出轮询还活着（第 27 轮 P2-1）。
								if (Date.now() - prev.at < 15000) return prev;
								return { ...prev, at: Date.now() };
							}
							return { data, error: '', serial, at: Date.now() };
						});
					} catch (error) {
						if (alive) setState((prev) => ({ ...prev, error: error?.message ?? String(error) }));
					} finally {
						busy = false;
					}
				};
				const loop = () => {
					if (!alive) return;
					void tick().finally(() => {
						if (alive) timer = setTimeout(loop, ms);
					});
				};
				kickRef.current = () => {
					if (!alive || busy) return;
					clearTimeout(timer);
					loop();
				};
				loop();
				// 切回前台立刻补一次，不用等下一个间隔。
				const onVisible = () => {
					if (typeof document === 'undefined' || document.visibilityState !== 'visible') return;
					// 上一轮请求还没回来时不要另起一条链：那条链的 finally 本来就会重新排程，
					// 这里再调 loop() 会多出一条并行的轮询链，切几次页签频率就翻几倍（第 23 轮 P2-1）。
					if (busy) return;
					clearTimeout(timer);
					loop();
				};
				if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
				return () => {
					alive = false;
					kickRef.current = null;
					clearTimeout(timer);
					if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
				};
			}, [ms, key]);
			const refresh = React.useCallback(() => {
				kickRef.current?.();
			}, []);
			return { ...state, refresh };
		}

		const fmtTime = (ms) => {
			if (!ms) return '—';
			try {
				return new Date(ms).toLocaleTimeString();
			} catch {
				return '—';
			}
		};

		function Counts({ counts }) {
			return h(
				'span',
				{ style: { display: 'inline-flex', gap: 6, alignItems: 'center' } },
				['P0', 'P1', 'P2'].map((severity) =>
					h(
						'span',
						{
							key: severity,
							style: {
								fontSize: 11,
								fontWeight: 600,
								padding: '1px 6px',
								borderRadius: 999,
								color: (counts?.[severity] ?? 0) > 0 ? '#fff' : SEVERITY_COLOR[severity],
								background: (counts?.[severity] ?? 0) > 0 ? SEVERITY_COLOR[severity] : 'transparent',
								border: `1px solid ${SEVERITY_COLOR[severity]}`,
							},
						},
						`${severity} ${counts?.[severity] ?? 0}`,
					),
				),
			);
		}

		function PhaseBadge({ phase, t }) {
			const info = PHASE[phase] ?? { color: '#8a8f98' };
			return h(
				'span',
				{
					style: {
						fontSize: 11,
						fontWeight: 600,
						padding: '2px 8px',
						borderRadius: 999,
						color: info.color,
						border: `1px solid ${info.color}`,
					},
				},
				phaseLabel(t, phase),
			);
		}

		function Findings({ findings, total, t }) {
			if (!Array.isArray(findings) || findings.length === 0) return null;
			const LIMIT = 60;
			// 服务端已把实时/历史清单截到 60 条，折叠数只能看服务端给的 findingsTotal。
			const rest = Math.max(0, (typeof total === 'number' ? total : findings.length) - LIMIT);
			return h(
				'ul',
				{ style: { margin: '4px 0 0', paddingLeft: 16, fontSize: 12, lineHeight: 1.7 } },
				findings.slice(0, LIMIT).map((item, index) =>
					h(
						'li',
						{ key: `${item.id}-${index}` },
						h('span', { style: { color: SEVERITY_COLOR[item.severity], fontWeight: 600 } }, `${item.id ?? item.severity} `),
						h('span', {}, `${item.title || item.detail || msg(t, 'noTitle', '(无标题)')}`),
						item.file ? h('span', { style: { opacity: 0.85 } }, ` · ${item.file}${item.line ? `:${item.line}` : ''}`) : null,
						item.status === 'fixed' ? h('span', { style: { opacity: 0.85 } }, ` · ${msg(t, 'fixedMark', '已修复')}`) : null,
						// detail 是「为什么会错、什么输入下会错」，比 title 更有用；以前从来没渲染过。
						// 审查员按分段写「现象与触发路径」，不保留换行会被压成一整段（第 23 轮 P2-7）。
						item.detail && item.detail !== item.title
							? h('div', { style: { opacity: 0.85, marginTop: 1, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, `${item.detail}${item.detailTruncated ? ` ${msg(t, 'truncated', '…（已截断，完整内容见「查看原文」）')}` : ''}`)
							: null,
						item.suggestion
							? h('div', { style: { opacity: 0.85, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, `${msg(t, 'suggestion', '建议')}：${item.suggestion}${item.suggestionTruncated ? ` ${msg(t, 'truncated', '…（已截断，完整内容见「查看原文」）')}` : ''}`)
							: null,
					),
				),
				// 以前超过 60 条就直接截断，而上面的计数徽章仍是全量 —— 用户会以为
				// 报告丢了条目（第 22 轮 P2-2，审查员 agent-35）。
				rest > 0
					? h('li', { style: { opacity: 0.75, listStyle: 'none', marginLeft: -12 } }, `${msg(t, 'moreFindings', '还有未显示的条目（按等级汇总见上方计数）')} ${rest}`)
					: null,
			);
		}

		function ReportPeek({ record, rootSessionId, t }) {
			const [state, setState] = React.useState('idle');
			const [text, setText] = React.useState('');
			// 组件可能随折叠 / 重载卸载：卸载后请求才返回的话不能再 setState。
			const alive = React.useRef(true);
			React.useEffect(() => {
				alive.current = true;
				return () => { alive.current = false; };
			}, []);
			const chars = Array.isArray(record?.reportChars) ? record.reportChars : [];
			if (chars.length === 0) return null;
			const load = async () => {
				// 只有「还没取」和「上次失败」两种状态允许发请求；成功过就不再重复拉全文。
				// 旧实现失败后置成 'done'，本挂载周期内再也点不开（第 25 轮 P2-14）。
				if (state !== 'idle' && state !== 'error') return;
				setState('loading');
				try {
					const query = `id=${encodeURIComponent(record?.id ?? '')}&sessionId=${encodeURIComponent(rootSessionId ?? '')}`;
					// 走统一的 request()：带 10 秒超时，半开连接不会让 <pre> 永远停在「加载中…」。
					const data = await request(`/api/review-gate/report?${query}`);
					if (!alive.current) return;
					const joined = Array.isArray(data?.reports) ? data.reports.join('\n\n────────\n\n') : '';
					setText(joined || msg(t, 'reportEmpty', '（这一轮没有留下原文）'));
					setState('done');
				} catch (error) {
					if (!alive.current) return;
					setText(`${msg(t, 'reportFailed', '取原文失败')}：${error?.message ?? error}`);
					setState('error');
				}
			};
			return h(
				'details',
				{ onToggle: (event) => { if (event.currentTarget?.open) void load(); } },
				h('summary', { style: { fontSize: 12, opacity: 0.7, cursor: 'pointer' } }, `${msg(t, 'reportPeek', '查看原文')}（${chars.join(' / ')} ${msg(t, 'chars', '字符')}）`),
				h(
					'pre',
					{
						style: {
							margin: '6px 0 0',
							padding: 8,
							fontSize: 12,
							lineHeight: 1.55,
							whiteSpace: 'pre-wrap',
							wordBreak: 'break-word',
							maxHeight: 300,
							overflow: 'auto',
							background: 'rgba(127,127,127,.08)',
							borderRadius: 6,
						},
					},
					state === 'loading' ? msg(t, 'loading', '加载中…') : text,
				),
				state === 'error'
					? h(
						'button',
						{
							type: 'button',
							style: { marginTop: 6, fontSize: 12, padding: '2px 8px', cursor: 'pointer' },
							onClick: () => {
								setState('idle');
								void load();
							},
						},
						msg(t, 'retry', '重试'),
					)
					: null,
			);
		}

		function GateCard({ gate, onRun, onAbort, running, t }) {
			const tx = t ?? ((key) => key);
			const records = Array.isArray(gate?.records) ? gate.records : [];
			// 历史轮次默认不渲染：折叠区里的每一轮 findings 都会被构建成 React 元素，
			// 而设置页每 2 秒整树重渲染一次，展开着不管等于让用户白等（第 26 轮 P2-2）。
			const [historyOpen, setHistoryOpen] = React.useState(false);
			return h(
				'div',
				{ style: card },
				h(
					'div',
					{ style: row },
					h(PhaseBadge, { phase: gate?.phase, t: tx }),
					h('span', { style: { fontSize: 12, opacity: 0.7 } }, tx('roundOfTotal').replace('{n}', String(gate?.attemptedRound ?? gate?.round ?? 0)).replace('{m}', String(gate?.maxRounds ?? 3))),
					h(Counts, { counts: gate?.counts }),
					h('span', { style: { fontSize: 11, opacity: 0.85 } }, `${tx('updated')} ${fmtTime(gate?.updatedAt)}`),
					gate?.inflight ? h('span', { style: { fontSize: 11, color: '#2f6feb' } }, tx('running')) : null,
					h('span', { style: { flex: 1 } }),
					h(
						'button',
						{
							style: buttonStyle,
							onClick: () => onRun?.(gate?.rootSessionId, false),
							disabled: running || Boolean(gate?.inflight),
							title: gate?.inflight ? tx('inflightHint') : undefined,
						},
						tx('run'),
					),
					h(
						'button',
						{
							style: buttonStyle,
							onClick: () => {
								if (!confirmReset(tx, gate?.counts)) return;
								onRun?.(gate?.rootSessionId, true);
							},
							disabled: running || Boolean(gate?.inflight),
							title: gate?.inflight ? tx('inflightHint') : tx('clearHistory'),
						},
						tx('resetWithClear'),
					),
					gate?.inflight ? h('button', { style: buttonStyle, onClick: () => onAbort?.(gate?.rootSessionId) }, tx('abort')) : null,
				),
				h(
					'div',
					{ style: muted },
					`${tx('model')}${tx('sepColon')}${gate?.model ? `${gate.model.provider}/${gate.model.model}${gate.model.reasoningEffort ? ` · ${effortLabel(tx, gate.model.reasoningEffort)}` : ''}${gate.model.auto ? tx('autoSuffix').replace('{source}', gate.model.source ?? tx('followSession')) : ''}` : tx('notDispatched')}`,
				),
				gate?.lastError ? h('div', { style: { fontSize: 12, color: '#c0392b' } }, `${tx('lastError')}${tx('sepColon')}${gate.lastError}`) : null,
				gate?.holdUntilManual
					? h('div', { style: { fontSize: 12, color: '#9a5b00' } }, tx('held'))
					: null,
				gate?.sessionEnabled === false
					? h('div', { style: { fontSize: 12, color: '#9a5b00' } }, tx('sessionOffHint'))
					: null,
				Array.isArray(gate?.scope) && gate.scope.length > 0
					? h(
						'details',
						{},
						h('summary', { style: { ...muted, cursor: 'pointer' } }, tx('scopeWithCount').replace('{n}', String(gate.scope.length))),
						h(
							'div',
							{ style: { ...muted, fontFamily: 'ui-monospace, monospace', marginTop: 4, whiteSpace: 'pre-wrap' } },
							gate.scope.join('\n'),
						),
					)
					: null,
				Array.isArray(gate?.dirtyFiles) && gate.dirtyFiles.length > 0
					? h('div', { style: muted }, `${tx('dirty')}${tx('sepColon')}${typeof gate.dirtyTotal === 'number' ? gate.dirtyTotal : gate.dirtyFiles.length} · ${gate.dirtyFiles.slice(0, 4).join(tx('sepComma'))}${gate.dirtyFiles.length > 4 ? ` ${tx('ellipsis')}` : ''}${typeof gate.dirtyTotal === 'number' && gate.dirtyTotal > gate.dirtyFiles.length ? ` · ${tx('dirtyShown').replace('{n}', String(gate.dirtyFiles.length))}` : ''}`)
					: null,
				gate?.stateFile
					? h(
						'details',
						{},
						h('summary', { style: { ...muted, cursor: 'pointer' } }, tx('storage')),
						h(
							'div',
							{ style: { ...muted, fontFamily: 'ui-monospace, monospace', marginTop: 4, wordBreak: 'break-all' } },
							`${tx('stateLabel')}${tx('sepColon')}${gate.stateFile}${typeof gate.scopeStatSize === 'number' ? tx('mtimeSuffix').replace('{n}', String(gate.scopeStatSize)) : ''}`,
						),
					)
					: null,
				h(Findings, { findings: gate?.findings, total: gate?.findingsTotal, t: tx }),
				records.length > 0
					? h(
						'details',
						// 历史轮次默认折叠：里面的每一轮 findings（每轮最多 60 条）都会被构建成
						// React 元素，而设置页每 2 秒就整树重渲染一次，最坏情况一次要协调上万个
						// 节点，用户在提示词框里打字会明显卡顿（第 26 轮 P2-2）。展开才渲染。
						{ onToggle: (event) => setHistoryOpen(Boolean(event.currentTarget?.open)) },
						h('summary', { style: { ...muted, cursor: 'pointer' } }, tx('historyWithCount').replace('{n}', String(records.length))),
						historyOpen ? records
							.slice()
							.reverse()
							.map((record, index) =>
								h(
									'div',
									// key 里带 index 会让每来一条新记录就把整列重挂载：展开的历史收起、已取的原文丢失（第 27 轮 P2-7）。
									{ key: record.id ?? `${record.round}-${index}`, style: { marginTop: 8, borderTop: '1px dashed rgba(127,127,127,.25)', paddingTop: 8 } },
									h(
										'div',
										{ style: row },
										h('span', { style: { fontSize: 12, fontWeight: 600 } }, `${tx('roundLabel')} ${record.round}`),
										record.team ? h('span', { style: { fontSize: 11, opacity: 0.6 } }, tx('teamTag')) : null,
										h(Counts, { counts: record.counts }),
										h(
											'span',
											{ style: { fontSize: 11, opacity: 0.85 } },
											`${record.error ? tx('failedWithStop').replace('{stop}', stopLabel(tx, record.stopReason)) : verdictLabel(tx, record.verdict)}${record.nonBlockingOnly ? ` · ${tx('nonBlockingOnlyTag')}` : ''}${record.carried ? ` · ${tx('carriedTag')}` : ''} · ${Math.round((record.durationMs ?? 0) / 1000)}s`,
										),
									),
									record.error ? h('div', { style: { fontSize: 12, color: '#c0392b' } }, record.error) : null,
									h(Findings, { findings: record.findings, total: record.findingsTotal, t: tx }),
									h(ReportPeek, { record, rootSessionId: gate?.rootSessionId, t: tx }),
								),
							)
							: null,
					)
					: null,
			);
		}

		function GateModal({ sessionId, data, error, notice, running, sessionEnabled, sessionBusy, onToggleSession, onClose, onRun, onAbort, t }) {
			const tx = t ?? ((key) => key);
			const gates = Array.isArray(data?.gates) ? data.gates : [];
			// 浮层底部那个「重开闸门」也要二次确认，确认依据是本会话当前的问题计数。
			const currentCounts = (gates.find((item) => item.rootSessionId === sessionId) ?? gates[0])?.counts;
			// 「本会话开启审查」：默认关闭，只影响当前会话。开关状态以服务端返回为准，
			// 本地只做乐观占位由 `disabled` 挡住连点，不自行改写，避免和轮询互相打架。
			const sessionOn = sessionEnabled === true;
			const closeRef = React.useRef(null);
			const boxRef = React.useRef(null);
			// 关闭回调走 ref：`onClose` 每次渲染都是新闭包，写进依赖会让 effect 每轮重跑，
			// 而轮询 1.5 秒就重渲染一次 —— 焦点会被反复抢回「关闭」按钮，键盘用户没法操作。
			const onCloseRef = React.useRef(onClose);
			onCloseRef.current = onClose;
			// 键盘可关闭：浮层盖住整个视口后，只有 Esc / 关闭按钮两条出路，
			// 否则键盘用户会被困在里面（遮罩点击对键盘不可达）。
			React.useEffect(() => {
				// 记下打开前的焦点元素：关闭后要还回去，否则键盘用户回到页面最顶上。
				const opener = typeof document !== 'undefined' ? document.activeElement : null;
				const onKey = (event) => {
					if (event.key === 'Escape') {
						event.stopPropagation();
						onCloseRef.current?.();
						return;
					}
					// 焦点陷阱：Tab 只应在浮层内部循环，不能跑到被遮罩的页面上。
					if (event.key !== 'Tab') return;
					const root = boxRef.current;
					if (!root) return;
					// 焦点可能已经落到对话框外（鼠标点了对话框里的纯文本，浏览器会把焦点交还 body）：
					// 这时下面的 first/last 判断永远不成立，Tab 会一路跑到遮罩后面的页面上（第 26 轮 P2-1）。
					if (!root.contains(document.activeElement)) {
						event.preventDefault();
						const fallback = getFocusable(root);
						if (fallback.length > 0) (event.shiftKey ? fallback[fallback.length - 1] : fallback[0]).focus?.();
						return;
					}
					const items = getFocusable(root);
					if (items.length === 0) return;
					const first = items[0];
					const last = items[items.length - 1];
					if (event.shiftKey && document.activeElement === first) {
						event.preventDefault();
						last.focus?.();
					} else if (!event.shiftKey && document.activeElement === last) {
						event.preventDefault();
						first.focus?.();
					}
				};
				if (typeof window !== 'undefined') window.addEventListener('keydown', onKey, true);
				try {
					closeRef.current?.focus?.();
				} catch {
					// 焦点转移失败不影响使用。
				}
				return () => {
					if (typeof window !== 'undefined') window.removeEventListener('keydown', onKey, true);
					try {
						opener?.focus?.();
					} catch {
						// 原元素已被卸载就忽略。
					}
				};
			}, []);
			const node = h(
				'div',
				{
					style: {
						position: 'fixed',
						inset: 0,
						zIndex: 2147483000,
						display: 'flex',
						alignItems: 'flex-start',
						justifyContent: 'center',
						paddingTop: '8vh',
						background: 'rgba(0,0,0,.32)',
						fontSize: 13,
					},
					onMouseDown: (event) => {
						if (event.target === event.currentTarget) onClose?.();
					},
				},
				h(
					'div',
					{
						role: 'dialog',
						'aria-modal': 'true',
						'aria-label': tx('title'),
						ref: boxRef,
						style: {
							width: 'min(720px, 92vw)',
							maxHeight: '78vh',
							overflow: 'auto',
							borderRadius: 12,
							padding: 16,
							background: 'var(--dsw-alias-surface-base, Canvas)',
							color: 'CanvasText',
							boxShadow: '0 18px 60px rgba(0,0,0,.35)',
						},
					},
					h(
						'div',
						{ style: { ...row, marginBottom: 12 } },
						h('strong', { style: { fontSize: 14 } }, tx('title')),
						h('span', { style: { ...muted, flex: 1 } }, `${tx('sessionTag')} ${String(sessionId ?? '').slice(0, 12)}…`),
						h('button', { ref: closeRef, type: 'button', style: buttonStyle, onClick: onClose }, tx('close')),
					),
					h(
						'label',
						{ style: { ...row, alignItems: 'flex-start', gap: 8, marginBottom: 10, cursor: 'pointer' } },
						h('input', {
							type: 'checkbox',
							checked: sessionOn,
							// 正在审查时也允许关掉：关掉会立即收掉这一轮（handleSession 里 abort）。
							disabled: sessionBusy === true,
							'aria-label': tx('sessionReview'),
							onChange: (event) => onToggleSession?.(Boolean(event.target.checked)),
							style: { marginTop: 2 },
						}),
						h(
							'span',
							{ style: { display: 'flex', flexDirection: 'column', gap: 2 } },
							h('strong', { style: { fontSize: 13 } }, tx('sessionReview')),
							h('span', { style: muted }, tx('sessionReviewHint')),
						),
					),
					// 这些提示是异步插入的，读屏用户不会自己发现（第 23 轮 P2-8）。
					notice
						? h('div', { role: 'alert', 'aria-live': 'polite', style: { fontSize: 12, color: '#c0392b', marginBottom: 8 } }, notice)
						: null,
					error && !data ? h('div', { role: 'alert', style: { fontSize: 12, color: '#c0392b' } }, `${tx('readFailed')}${error}`) : null,
					// 轮询失败但有旧数据：以前继续当新数据渲染，用户看到的是几分钟前的「进行中」。
					error && data
						? h('div', { role: 'status', 'aria-live': 'polite', style: { fontSize: 12, color: '#9a5b00', marginBottom: 8 } }, `${msg(tx, 'staleData', '刷新失败，下面是上一次成功读取的结果')}：${error}`)
						: null,
					// stateFor 只投影最近 20 个闸门，超出的不会出现在这里 —— 不说的话
					// 用户会以为别的会话没被审（第 22 轮 P2-4）。
					Number(data?.gateTotal ?? 0) > gates.length
						? h('div', { style: { ...muted, marginBottom: 8 } }, msg(tx, 'gateTotalSummary', '共 {total} 个会话有审查记录，这里显示最近 {shown} 个').replace('{total}', String(data.gateTotal)).replace('{shown}', String(gates.length)))
						: null,
					// 三态分明：还没拿到数据时不要说「没有记录」，出错时也不该再叠一句空态
					// （第 23 轮 P2-2：错误提示和空态以前并排出现，互相打脸）。
					!data && !error ? h('div', { style: muted }, msg(tx, 'loading', '加载中…')) : null,
					data && gates.length === 0 ? h('div', { style: muted }, tx('empty')) : null,
					gates.map((gate) => h(GateCard, { key: gate.rootSessionId, gate, onRun, onAbort, running, t: tx })),
					h(
						'div',
						{ style: { ...row, marginTop: 8 } },
						h('button', { type: 'button', style: buttonStyle, disabled: running, onClick: () => onRun?.(sessionId, false) }, tx('run')),
						h('button', { type: 'button', style: buttonStyle, disabled: running, onClick: () => { if (confirmReset(tx, currentCounts)) onRun?.(sessionId, true); } }, tx('resetWithClear')),
					),
				),
			);
			return createPortal && typeof document !== 'undefined' ? createPortal(node, document.body) : node;
		}

		/**
		 * 会话头部工具栏（`conversation.session.header.utilities`）的入口。
		 *
		 * 就在「对话 / 轨迹 / 上下文」这条标签行的右侧：一眼看到本轮审查到哪一步，
		 * 点开是浮层 —— 逐条 P0/P1/P2、历史轮次、手动触发与中止都在里面。
		 */
		function GateEntry(props) {
			const tx = props?.t ?? ((key) => key);
			// 头部槽位的 props 形状在不同 Host 版本上不完全一致，逐个兜底；
			// 都取不到时留空，state 路由会退化成「全局最近一个闸门」，仍然可用。
			const sessionId = props?.sessionId ?? props?.session?.id ?? props?.activeSessionId ?? undefined;
			const [open, setOpen] = React.useState(false);
			const [busy, setBusy] = React.useState(false);
			const [sessionBusy, setSessionBusy] = React.useState(false);
			const [notice, setNotice] = React.useState('');
			// 折叠状态下 1.5 秒一次全量轮询太浪费（响应里有待审清单和历史轮次），
			// 展开时才是「实时刷新」的必要代价。
			const { data, error, refresh } = usePoll(
				() => request(`/api/review-gate/state${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`),
				open ? 1500 : 6000,
				sessionId ?? '',
			);
			const gate = Array.isArray(data?.gates) ? data.gates[0] : undefined;
			// 开关的目标会话：头部槽位给了 sessionId 就用它，否则退回闸门的根会话。
			const targetSession = sessionId ?? gate?.rootSessionId;
			// 本会话是否开启审查：优先用服务端专给当前会话的 `session`，其次看闸门上的标记。
			// 没拿到数据时按关闭显示（与「默认关闭」的语义一致）。
			const sessionEnabled = data?.session?.enabled === true || gate?.sessionEnabled === true;
			const phase = gate?.phase ?? 'idle';
			const info = PHASE[phase] ?? PHASE.idle;
			const counts = gate?.counts ?? { P0: 0, P1: 0, P2: 0 };
			const suffix = phase === 'reviewing'
				? '…'
				: (counts.P0 ?? 0) + (counts.P1 ?? 0) > 0
					? ` ${counts.P0 + counts.P1}`
					: '';

			const run = async (target, reset) => {
				if (!target) {
					// 头部槽位没给会话 id（不同 Host 版本差异）时，按钮点了要有反馈，
					// 否则就是又一次「点了没反应」。
					setNotice(tx('noSession'));
					return;
				}
				setBusy(true);
				setNotice('');
				try {
					await postJson('/api/review-gate/run', { sessionId: target, reset: reset === true });
				} catch (error2) {
					// 409（正在准备/正在进行）这类 HTTP 错误不会写进 gate.lastError，
					// 以前这里空 catch，用户看到的是「点了没反应」。
					setNotice(`${tx('runFailed')}${tx('sepColon')}${error2?.message ?? String(error2)}`);
				} finally {
					setBusy(false);
				}
			};
			const abort = async (target) => {
				setNotice('');
				try {
					await postJson('/api/review-gate/abort', { sessionId: target });
				} catch (error2) {
					setNotice(`${tx('abortFailed')}${tx('sepColon')}${error2?.message ?? String(error2)}`);
				}
			};
			const toggleSession = async (enabled) => {
				if (!targetSession) {
					setNotice(tx('noSession'));
					return;
				}
				setSessionBusy(true);
				setNotice('');
				try {
					await postJson('/api/review-gate/session', { sessionId: targetSession, enabled: enabled === true });
					refresh?.();
				} catch (error2) {
					setNotice(`${tx('sessionToggleFailed')}${tx('sepColon')}${error2?.message ?? String(error2)}`);
				} finally {
					setSessionBusy(false);
				}
			};

			return h(
				'div',
				{ style: { display: 'inline-flex', alignItems: 'center' } },
				h(
					'button',
					{
						type: 'button',
						title: `${tx('title')} · ${phaseLabel(tx, phase)}${gate?.model ? ` · ${gate.model.provider}/${gate.model.model}` : ''}`,
						// 弹出层是个覆盖全屏的对话框：状态与「能展开」都要能被读屏念出来，
						// 不能只靠那个装饰圆点的颜色（第 22 轮 P2-5）。
						'aria-haspopup': 'dialog',
						'aria-expanded': open ? 'true' : 'false',
						'aria-label': `${tx('title')} · ${phaseLabel(tx, phase)}`,
						onClick: () => setOpen((value) => !value),
						style: {
							font: 'inherit',
							fontSize: 11,
							lineHeight: 1,
							display: 'inline-flex',
							alignItems: 'center',
							gap: 5,
							height: 24,
							padding: '0 9px',
							borderRadius: 999,
							border: `1px solid ${info.color}`,
							color: info.color,
							background: 'transparent',
							cursor: 'pointer',
							whiteSpace: 'nowrap',
						},
					},
					h('span', { 'aria-hidden': 'true', style: { width: 7, height: 7, borderRadius: 999, background: info.color, opacity: phase === 'idle' ? 0.45 : 1 } }),
					(suffix === '' ? tx('entryIdle') : `${tx('entryIdle')} ${suffix}`),
					// 状态不再只靠颜色：文字里带上阶段名，色盲 / 读屏用户一样能判断。
					phase === 'idle' ? null : h('span', { style: { opacity: 0.8 } }, `· ${phaseLabel(tx, phase)}`),
				),
				open
					? h(GateModal, {
						sessionId: targetSession,
						data,
						error,
						notice,
						running: busy,
						sessionEnabled,
						sessionBusy,
						onToggleSession: (enabled) => {
							void toggleSession(enabled);
						},
						onClose: () => setOpen(false),
						onRun: (target, reset) => {
							void run(target, reset);
						},
						onAbort: (target) => {
							void abort(target);
						},
						t: tx,
					})
					: null,
			);
		}

		/** 设置页整页。 */
		function SettingsSection(props) {
			const t = props?.t ?? ((key) => key);
			const tx = t;
			const [settings, setSettings] = React.useState(null);
			const [error, setError] = React.useState('');
			const [loading, setLoading] = React.useState(true);
			const [notice, setNotice] = React.useState('');
			// 临时提示（触发成功 / 409 / 中止失败）要能自己消失，用一个跨渲染的计时器句柄。
			const noticeTimer = React.useRef(null);
			const [busy, setBusy] = React.useState(false);
			const [draft, setDraft] = React.useState(null);
			React.useEffect(() => () => { if (noticeTimer.current) clearTimeout(noticeTimer.current); }, []);
			// 「最多复审」是受控输入：服务端会钳到 1–6，草稿要能跟着回写。
			const [roundsDraft, setRoundsDraft] = React.useState('3');
			const [efforts, setEfforts] = React.useState([]);
			const [effortNote, setEffortNote] = React.useState('');

			const progress = usePoll(() => request('/api/review-gate/state'), 2000);

			// 抽成可重试的加载函数：读失败时以前只把错误塞进 `error`，表单照样渲染，
			// 下拉框全空、保存按钮还能点，用户完全不知道此刻编辑的是空值（第 22 轮 P2-1）。
			const loadSettings = React.useCallback(() => {
				setLoading(true);
				setError('');
				return request('/api/review-gate/settings')
					.then((data) => {
						setSettings(data);
						setDraft(data?.values?.prompt ?? '');
						setRoundsDraft(String(data?.values?.maxRounds ?? 3));
					})
					.catch((error2) => {
						setError(error2?.message ?? String(error2));
					})
					.finally(() => {
						setLoading(false);
					});
			}, []);

			React.useEffect(() => {
				void loadSettings();
			}, [loadSettings]);

			const values = settings?.values ?? {};
			// 服务端值变了（别处改设置 / 保存后被钳制）就同步草稿，避免输入框显示旧值。
			React.useEffect(() => {
				setRoundsDraft(String(values.maxRounds ?? 3));
			}, [values.maxRounds]);
			const catalog = Array.isArray(settings?.catalog) ? settings.catalog : [];
			const providerRow = catalog.find((rowItem) => rowItem.id === values.provider) ?? undefined;
			const modelRow = providerRow?.models?.find((item) => item.id === values.model);

			// 模型变了就重新取推理等级（每个模型支持的等级不一样）。
			React.useEffect(() => {
				let alive = true;
				if (!values.provider || !values.model) {
					setEfforts([]);
					return () => {
						alive = false;
					};
				}
				request(`/api/review-gate/efforts?provider=${encodeURIComponent(values.provider)}&model=${encodeURIComponent(values.model)}`)
					.then((data) => {
						if (!alive) return;
						setEfforts(Array.isArray(data?.efforts) ? data.efforts : []);
						setEffortNote(data?.defaultEffort ?? '');
					})
					.catch(() => {
						if (alive) setEfforts([]);
					});
				return () => {
					alive = false;
				};
			}, [values.provider, values.model]);

			const save = async (patch, note) => {
				setBusy(true);
				setError('');
				setNotice('');
				try {
					const data = await postJson('/api/review-gate/settings', { patch });
					// 服务端已回 defaults；这里再兜一层：任何版本少字段都不该把「填入默认提示词」变空。
					setSettings((prev) => ({ ...prev, ...data, defaults: data?.defaults ?? prev?.defaults }));
					// 只在草稿仍等于刚提交的文本时回写：POST 往返期间用户继续敲的字不能被服务端回声覆盖（第 27 轮 P2-3）。
					if (patch.prompt !== undefined) setDraft((cur) => (cur === patch.prompt ? (data?.values?.prompt ?? '') : cur));
					flashNotice(note ?? msg(tx, 'saved', '已保存'));
					// 返回给调用方：服务端会把 maxRounds 之类钳到合法区间，
					// 输入框要能用返回值回写，否则界面显示 10、实际生效 6。
					return data;
				} catch (error2) {
					setError(error2?.message ?? String(error2));
					return null;
				} finally {
					setBusy(false);
				}
			};

			const toggle = (key) => (event) => {
				void save({ [key]: event.target.checked }, msg(tx, 'saved', '已保存'));
			};

			// 这两处以前把失败写进 setError，而那是「设置读取失败」的常驻位置：
			// 一次 409（本轮审查还在进行）会一直挂在页面顶部，直到用户再保存一次设置（第 27 轮 P2-4）。
			// 现在临时失败走 notice，几秒后自己消失；常驻错误只留给设置读取。
			const flashNotice = (text) => {
				setNotice(text);
				if (noticeTimer.current) clearTimeout(noticeTimer.current);
				noticeTimer.current = setTimeout(() => setNotice(''), 8000);
			};
			const runFromSettings = async (sessionId, reset) => {
				if (!sessionId) return;
				setError('');
				setBusy(true);
				try {
					await postJson('/api/review-gate/run', { sessionId, reset: reset === true });
					flashNotice(msg(tx, 'runStarted', '已请求派遣，结果见卡片状态'));
				} catch (error2) {
					flashNotice(`${msg(tx, 'runFailed', '触发失败')}${tx('sepColon')}${error2?.message ?? String(error2)}`);
				} finally {
					setBusy(false);
				}
			};
			const abortFromSettings = async (sessionId) => {
				setError('');
				try {
					await postJson('/api/review-gate/abort', { sessionId });
					flashNotice(msg(tx, 'abortStarted', '已请求中止'));
				} catch (error2) {
					flashNotice(`${msg(tx, 'abortFailed', '中止失败')}${tx('sepColon')}${error2?.message ?? String(error2)}`);
				}
			};

			// 推理等级的 id 是英文（low / medium / high / xhigh …），宿主给的 name 往往也是英文。
			// 中文界面下补一份中文名，避免设置页里冒出 `high` 这种词和中文标签混排。
			// 推理等级的名字只留一条来源：effort.* 词条（缺失时 effortLabel 自己退回 EFFORT_ZH_TEXT 与原始 id）。
			// 设置页原先按 t('nav') === zh.nav 猜语言再查表，英文界面下同一页上卡片显示 High、下拉显示 high（第 26 轮 P2-6）。
			const effortText = (item) => effortLabel(tx, item?.id);
			const effortName = (id) => effortLabel(tx, id);

			if (!settings && !error && loading) {
				return h('div', { style: { ...card, fontSize: 13 } }, msg(tx, 'loadingSettings', '正在读取审查设置…'));
			}
			// 读不到设置就别渲染表单：空的下拉框 + 可点的保存按钮会诱导用户
			// 用空值覆盖掉磁盘上的真实配置（第 22 轮 P2-1）。
			if (!settings && error) {
				return h(
					'div',
					{ style: { ...card, fontSize: 13 } },
					h('div', { style: { fontWeight: 600, marginBottom: 6 } }, t('title')),
					h('div', { style: { fontSize: 12, color: '#c0392b', marginBottom: 10 } }, msg(tx, 'readFailed', '读取失败：') + error),
					h(
						'button',
						{ type: 'button', style: buttonStyle, onClick: () => void loadSettings() },
						msg(tx, 'retry', '重试'),
					),
				);
			}

			return h(
				'div',
				{ style: { display: 'flex', flexDirection: 'column', gap: 14, fontSize: 13 } },
				h(
					'div',
					{},
					h('h2', { style: { fontSize: 15, fontWeight: 600, margin: 0 } }, t('title')),
					h('div', { style: { ...muted, marginTop: 4 } }, t('intro')),
				),
				error ? h('div', { role: 'alert', style: { fontSize: 12, color: '#c0392b' } }, error) : null,
				notice ? h('div', { role: 'status', 'aria-live': 'polite', style: { fontSize: 12, color: '#1f8b4c' } }, notice) : null,

				h(
					'div',
					{ style: card },
					h('h3', { style: { fontWeight: 600, fontSize: 13, margin: 0 } }, tx('cardSwitch')),
					h(
						'label',
						{ style: { ...row, cursor: 'pointer' } },
						h('input', { type: 'checkbox', checked: values.enabled !== false, onChange: toggle('enabled'), disabled: busy }),
						h('span', {}, msg(tx, 'toggleEnabled', '启用交付前独立审查')),
						// 文案必须跟着「触发范围」变：选「只审子 agent」时服务端会按 fromSubagent 过滤，
						// 主 agent 自己写的改动不会自动触发，卡片下面再写「谁写的都算」就是反向承诺（第 26 轮 P1-1）。
						h('span', { style: muted }, msg(tx, values.triggerScope === 'subagent' ? 'toggleEnabledHintSubagent' : 'toggleEnabledHint', '（主 agent 这一轮结束、且本轮有未审改动时自动开始；谁写的代码都算）')),
					),
					h(
						'label',
						{ style: { ...row, cursor: 'pointer' } },
						h('input', { type: 'checkbox', checked: values.team === true, onChange: toggle('team'), disabled: busy }),
						h('span', {}, msg(tx, 'toggleTeam', '智能体团队协作')),
						h('span', { style: muted }, msg(tx, 'toggleTeamHint', '（并行派 3 名审查员：逻辑/功能/BUG、安全/性能、UI/可维护性，再由插件合并去重判定）')),
					),
					h(
						'label',
						{ style: { ...row, cursor: 'pointer' } },
						h('input', { type: 'checkbox', checked: values.autoRecheck !== false, onChange: toggle('autoRecheck'), disabled: busy }),
						h('span', {}, msg(tx, 'toggleRecheck', '修改后自动复审')),
						h('span', { style: muted }, msg(tx, 'toggleRecheckHint', '（主 agent 改完、本轮结束时自动带上一轮问题清单复审；关掉就只能手动点“立即审查”）')),
					),
				),

				h(
					'div',
					{ style: card },
					h('h3', { style: { fontWeight: 600, fontSize: 13, margin: 0 } }, tx('cardTrigger')),
					h(
						'div',
						{ style: row },
						h('span', { style: labelStyle }, tx('labelTriggerScope')),
						h(
							'select',
							{
								style: inputStyle,
								value: values.triggerScope ?? 'any',
								'aria-label': tx('labelTriggerScope'),
								disabled: busy,
								onChange: (event) => {
									void save({ triggerScope: event.target.value }, msg(tx, 'savedTrigger', '触发范围已保存'));
								},
							},
							h('option', { key: 'any', value: 'any' }, msg(tx, 'scopeAny', '本轮结束有未审改动就审（谁写的都审）')),
							h('option', { key: 'subagent', value: 'subagent' }, msg(tx, 'scopeSubagent', '只审子 agent 写的代码')),
						),
					),
					h(
						'div',
						{ style: row },
						h('span', { style: labelStyle }, tx('labelReviewScope')),
						h(
							'select',
							{
								style: inputStyle,
								value: values.reviewScope ?? 'code',
								'aria-label': tx('labelReviewScope'),
								disabled: busy,
								onChange: (event) => {
									void save({ reviewScope: event.target.value }, msg(tx, 'savedReviewScope', '审查范围已保存'));
								},
							},
							h('option', { key: 'code', value: 'code' }, msg(tx, 'reviewCode', '只审代码（推荐，默认）')),
							h('option', { key: 'all', value: 'all' }, msg(tx, 'reviewAll', '本轮所有写文件都审')),
						),
					),
					h(
						'div',
						{ style: muted },
						msg(
							tx,
							'reviewScopeExplain',
							'「只审代码」覆盖前端、后端、脚本与配置等近乎所有语言和扩展名（.ts/.py/.go/.java/.rs/.sql/Dockerfile…）；' +
								'README、Word/PDF、表格、图片、设计稿这类写文件不会触发审查。改成「全部」就按字面意思，本轮写过什么都审。',
						),
					),
					h(
						'div',
						{ style: muted },
						msg(
							tx,
							values.triggerScope === 'subagent' ? 'triggerExplainSubagent' : 'triggerExplain',
							'判定只看两条：① 主 agent 这一轮已经结束（会话转空闲）；② 本轮有还没审过的改动。与代码是主 agent 自己写的、还是它派出子 agent 写的无关；改完后的复审同样只看“有没有改动”。',
						),
					),
				),

				h(
					'div',
					{ style: card },
					h('h3', { style: { fontWeight: 600, fontSize: 13, margin: 0 } }, tx('cardModel')),
					h(
						'div',
						{ style: row },
						h('span', { style: labelStyle }, msg(tx, 'provider', '供应商')),
						h(
							'select',
							{
								style: inputStyle,
								value: values.provider ?? '',
								'aria-label': tx('provider'),
								disabled: busy,
								onChange: (event) => {
									const provider = event.target.value;
									const first = catalog.find((item) => item.id === provider)?.models?.[0]?.id ?? '';
									void save({ provider, model: first, reasoningEffort: '' }, msg(tx, 'savedModel', '模型已保存'));
								},
							},
							[h('option', { key: '', value: '' }, msg(tx, 'autoFollow', '（自动：跟随本会话模型）'))].concat(
								catalog.map((item) => h('option', { key: item.id, value: item.id }, item.name ?? item.id)),
							),
						),
						h('span', { style: labelStyle }, msg(tx, 'modelId', '模型')),
						h(
							'select',
							{
								style: inputStyle,
								value: values.model ?? '',
								'aria-label': tx('modelId'),
								disabled: busy || !providerRow,
								onChange: (event) => {
									void save({ provider: values.provider ?? '', model: event.target.value, reasoningEffort: '' }, msg(tx, 'savedModel', '模型已保存'));
								},
							},
							[h('option', { key: '', value: '' }, providerRow ? msg(tx, 'followSessionOpt', '（跟随本会话模型）') : msg(tx, 'pickProviderFirst', '（先选供应商）'))].concat(
								(providerRow?.models ?? []).map((item) => h('option', { key: item.id, value: item.id }, item.name ?? item.id)),
							),
						),
					),
					h(
						'div',
						{ style: row },
						h('span', { style: labelStyle }, msg(tx, 'effort', '推理等级')),
						h(
							'select',
							{
								style: inputStyle,
								value: values.reasoningEffort ?? '',
								'aria-label': tx('effort'),
								disabled: busy || efforts.length === 0,
								onChange: (event) => {
									void save({ reasoningEffort: event.target.value }, msg(tx, 'savedEffort', '推理等级已保存'));
								},
							},
							[h('option', { key: '', value: '' }, efforts.length > 0 ? `${msg(tx, 'modelDefault', '模型默认')}${effortNote ? `（${effortName(effortNote)}）` : ''}` : (!values.provider || !values.model ? msg(tx, 'effortFollowSession', '跟随本会话模型的默认等级') : msg(tx, 'noEffort', '该模型没有可调等级')))].concat(
								efforts.map((item) => h('option', { key: item.id, value: item.id }, effortText(item))),
							),
						),
						h(
							'span',
							{ style: muted },
							modelRow
								? `${msg(tx, 'modelId', '模型')} ${msg(tx, 'idColon', 'id：')}${modelRow.id}`
								: msg(tx, 'modelIdHint', '留空 = 跟随本会话正在用的模型；读不到会话模型时才退回目录首项'),
						),
					),
					h(
						'div',
						{ style: muted },
						msg(
							tx,
							'dispatchExplain',
							'审查由插件用这里选定的模型另派一个独立会话（provider: spawn，不复用主会话上下文，也不是 fork）。',
						),
					),
				),

				h(
					'div',
					{ style: card },
					h('h3', { style: { fontWeight: 600, fontSize: 13, margin: 0 } }, tx('cardRules')),
					h(
						'div',
						{ style: row },
						h('span', { style: labelStyle }, msg(tx, 'blockOn', '阻断等级')),
						...['P0', 'P1', 'P2'].map((severity) =>
							h(
								'label',
								{ key: severity, style: { ...row, gap: 6, cursor: 'pointer' } },
								h('input', {
									type: 'checkbox',
									checked: String(values.blockOn ?? 'P0,P1').split(',').includes(severity),
									disabled: busy,
									onChange: (event) => {
										const current = new Set(String(values.blockOn ?? 'P0,P1').split(',').filter(Boolean));
										if (event.target.checked) current.add(severity);
										else current.delete(severity);
										void save({ blockOn: [...current].join(',') }, msg(tx, 'savedRules', '闸门规则已保存'));
									},
								}),
								severity,
							),
						),
						h('span', { style: muted }, msg(tx, 'blockOnExplain', '选中的等级只要还有一条没修完，就不放行')),
					),
					h(
						'div',
						{ style: row },
						h('span', { style: labelStyle }, tx('labelMaxRounds')),
						h('input', {
							type: 'number',
							min: 1,
							max: 6,
							'aria-label': tx('labelMaxRounds'),
							style: { ...inputStyle, minWidth: 70 },
							// 受控：服务端会把 10 钳成 6、空值钳成 3，非受控输入框会一直显示用户敲的原值。
							value: String(roundsDraft),
							disabled: busy,
							onChange: (event) => setRoundsDraft(event.target.value),
							onBlur: async () => {
								// 点进点出也会触发 onBlur：值没变就不该写设置、弹提示、闪一次 busy（第 27 轮 P2-4）。
								const nextRounds = clampRoundsDraft(roundsDraft);
								if (nextRounds === Number(values.maxRounds ?? 3)) { setRoundsDraft(String(nextRounds)); return; }
								const saved = await save({ maxRounds: nextRounds }, msg(tx, 'savedRounds', '复审轮数已保存'));
								// 服务端钳制后的值回写输入框，避免「显示 10、实际 6」。
								if (saved && saved.values) setRoundsDraft(String(saved.values.maxRounds ?? 3));
							},
						}),
						h('span', { style: muted }, msg(tx, 'roundsExplain', '轮（1–6）。到上限仍有阻断问题就标记「已阻塞」并停止自动复审')),
					),
				),

				h(
					'div',
					{ style: card },
					h(
						'div',
						{ style: row },
						h('span', { style: { fontWeight: 600, flex: 1 } }, msg(tx, 'promptCard', '审查提示词')),
						h('button', { style: buttonStyle, disabled: busy, onClick: () => setDraft(settings?.defaults?.prompt ?? '') }, msg(tx, 'fillDefault', '填入默认提示词')),
						h('button', {
							style: buttonStyle,
							disabled: busy,
							onClick: () => {
								void save({ prompt: settings?.defaults?.prompt ?? '' }, msg(tx, 'restoredDefault', '已恢复默认提示词'));
							},
						}, msg(tx, 'restoreDefault', '恢复默认并保存')),
						h('button', {
							style: buttonStyle,
							disabled: busy,
							onClick: () => {
								void save({ prompt: draft ?? '' }, msg(tx, 'savedPrompt', '提示词已保存'));
							},
						}, msg(tx, 'savePrompt', '保存提示词')),
					),
					h('textarea', {
						value: draft ?? '',
						'aria-label': tx('promptCard'),
						spellCheck: false,
						onChange: (event) => setDraft(event.target.value),
						style: {
							...inputStyle,
							width: '100%',
							minHeight: 240,
							fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
							fontSize: 12,
							lineHeight: 1.55,
							resize: 'vertical',
						},
					}),
					h(
						'div',
						{ style: muted },
						`${msg(tx, 'promptPlaceholders', '占位符：{{reviewId}} {{round}} {{mode}} {{modeLine}} {{cwd}} {{fileCount}} {{files}} {{scopeHint}} {{dimensionFocus}} {{recheckBlock}} {{reportContract}}。')}` +
						`${msg(tx, 'promptContractHint', '必须保留 {{reportContract}}（或等价结尾 json 块），插件靠它读 verdict 与 P0/P1 计数判定闸门是否放行。')}` +
						`${msg(tx, 'promptChars', '当前')} ${String(draft ?? '').length} ${msg(tx, 'promptCharsUnit', '字符。')}`,
					),
				),

				h(
					'div',
					{ style: card },
					h(
						'div',
						{ style: row },
						h('span', { style: { fontWeight: 600, flex: 1 } }, tx('cardProgress')),
						h('span', { style: muted }, `${tx('refreshEvery')} · ${fmtTime(progress.at || progress.data?.serverTime)}`),
					),
					progress.error && !progress.data ? h('div', { role: 'alert', 'aria-live': 'polite', style: { fontSize: 12, color: '#c0392b' } }, `${tx('readFailed')}${progress.error}`) : null,
					// 与浮层同一套三态：没数据不说「没有记录」，有旧数据要说旧（第 23 轮 P2-2）。
					!progress.data && !progress.error ? h('div', { style: muted }, msg(tx, 'loading', '加载中…')) : null,
					progress.error && progress.data
						? h('div', { role: 'status', 'aria-live': 'polite', style: { fontSize: 12, color: '#9a5b00' } }, `${msg(tx, 'staleData', '刷新失败，下面是上一次成功读取的结果')}：${progress.error}`)
						: null,
					progress.data && (progress.data.gates ?? []).length === 0
						? h('div', { style: muted }, tx('emptyGates'))
						: [],
					// 设置页才是会超过 20 个闸门的地方（浮层按会话过滤几乎不会触发）：
					// 旧实现只在浮层提示，设置页里被挤出前 20 的会话直接消失，用户以为它没被审（第 26 轮 P2-2）。
					typeof progress.data?.gateTotal === 'number' && progress.data.gateTotal > (progress.data.gates ?? []).length
						? h('div', { style: muted }, msg(tx, 'gateTotalSummary', '共 {total} 个会话有审查记录，这里显示最近 {shown} 个').replace('{total}', String(progress.data.gateTotal)).replace('{shown}', String((progress.data.gates ?? []).length)))
						: null,
					(progress.data?.gates ?? []).map((gate) =>
						h(GateCard, {
							key: gate.rootSessionId,
							gate,
							running: busy,
							t: tx,
							onRun: (sessionId, reset) => {
								void runFromSettings(sessionId, reset);
							},
							onAbort: (sessionId) => {
								void abortFromSettings(sessionId);
							},
						}),
					),
					(progress.data?.log ?? []).length > 0
						? h(
							'details',
							{},
							h('summary', { style: { ...muted, cursor: 'pointer' } }, tx('pluginLog')),
							h(
								'div',
								{ style: { ...muted, fontFamily: 'ui-monospace, monospace', marginTop: 6 } },
								(progress.data?.log ?? []).slice().reverse().map((entry, index) => h('div', { key: `${index}-${entry.at}` }, `${fmtTime(entry.at)}  ${entry.text}`)),
							),
						)
						: null,
				),
			);
		}

		const zh = {
			nav: '交付前审查',
			title: '交付前独立审查',
			close: '关闭',
			run: '立即审查',
			clearHistory: '清空当前问题清单',
			resetConfirm: '重开将清空当前问题清单，历史轮次保留。继续？',
			cardSwitch: '开关',
			cardTrigger: '触发条件',
			cardModel: '审查模型',
			cardRules: '闸门规则',
			cardProgress: '审查进度',
			labelTriggerScope: '触发范围',
			labelReviewScope: '审查范围',
			labelMaxRounds: '最多复审',
			abort: '中止',
			running: '● 进行中',
			updated: '更新',
			model: '审查模型',
			notDispatched: '未派遣',
			lastError: '最近错误',
			dirty: '待审改动',
			dirtyShown: '仅列出前 {n} 个',
			storage: '状态与流水账',
			entryIdle: '审查',
			noSession: '这个入口没拿到会话 id，请到「设置 → 交付前审查」的审查进度区触发。',
			empty: '这个会话还没有审查记录。主 agent 写完代码、本轮结束后会自动开始第一轮审查；也可以点下面的按钮手动跑一轮。',
			inflightHint: '审查进行中，等这一轮结束',
			held: '已按「中止」暂停：不会自动派遣，点「立即审查」继续。',
			refreshEvery: '每 2 秒刷新',
			readFailed: '读取失败：',
			emptyGates: '还没有审查记录。主 agent 写完代码、本轮结束后这里会出现第一条。',
			pluginLog: '插件事件日志',
			noTitle: '(无标题)',
			fixedMark: '已修复',
			suggestion: '建议',
			reportEmpty: '（这一轮没有留下原文）',
			reportFailed: '取原文失败',
			reportPeek: '查看原文',
			chars: '字符',
			loading: '加载中…',
			loadingSettings: '正在读取审查设置…',
			saved: '已保存',
			followSession: '跟随本会话',
			stateLabel: 'state',
			roundLabel: '第',
			teamTag: '团队协作',
			sessionTag: '会话',
			runStarted: '已请求派遣，结果见卡片状态',
			abortStarted: '已请求中止',
			runFailed: '触发失败',
			abortFailed: '中止失败',
			// 这几个 key 只用于 aria-label：可见标签走 msg() 兜底，读屏软件走 tx()，
			// 字典缺 key 时读出来的是英文字段名本身。
			provider: '供应商',
			modelId: '模型',
			effort: '推理等级',
			promptCard: '审查提示词',
			'phase.idle': '待命',
			'phase.reviewing': '审查中',
			'phase.awaiting-fix': '待修改',
			'phase.passed': '已放行',
			'phase.blocked': '已阻塞',
			'phase.failed': '失败',
			// 推理等级 / 结论 / 结束原因都是英文枚举值，中文界面要能读（第 23 轮 P2-6）。
			'effort.minimal': '极低',
			'effort.low': '低',
			'effort.medium': '中',
			'effort.high': '高',
			'effort.xhigh': '极高',
			'effort.max': '最高',
			'effort.none': '无',
			'verdict.pass': '通过',
			'verdict.fail': '不通过',
			'verdict.unparsed': '报告无法解析',
			'verdict.unknown': '未知',
			'verdict.empty': '无结论',
			'stop.completed': '完成',
			'stop.aborted': '被中止',
			'stop.error': '出错',
			'stop.timeout': '超时',
			'stop.max-tokens': '输出被截断',
			'stop.refusal': '拒绝本次审查',
			intro:
				'派出子 agent 写完代码后，插件用下面选定的模型另派一个独立会话做代码审查（逻辑/功能/安全/BUG/UI 全量），' +
				'按 P0/P1/P2 分级回传给当前会话的 agent；主 agent 改完、本轮结束自动复审，直到没有阻断问题或到达轮数上限。' +
				'审查是只读的，不会与主 agent 自己的审查抢资源或覆盖结论。',
			'toggleEnabled': '启用交付前独立审查',
			'toggleEnabledHint': '（主 agent 这一轮结束、且本轮有未审改动时自动开始；谁写的代码都算）',
			toggleEnabledHintSubagent: '（本轮结束且有子 agent 写的未审改动时自动开始；主 agent 自己写的改动要点「立即审查」）',
			triggerExplainSubagent: '判定看两条：① 主 agent 这一轮已经结束（会话转空闲）；② 本轮有来自子 agent 的未审改动。主 agent 自己写的改动不会自动触发，需要手动点「立即审查」；改完后的复审同样只看有没有改动。',
			truncated: '…（已截断，完整内容见「查看原文」）',
			gateTotalSummary: '共 {total} 个会话有审查记录，这里显示最近 {shown} 个',
			nonBlockingOnlyTag: '审查员判 fail，但问题全在不阻断等级，按放行处理',
			carriedTag: '补录未核对',
			'toggleTeam': '智能体团队协作',
			'toggleTeamHint': '（并行派 3 名审查员：逻辑/功能/BUG、安全/性能、UI/可维护性，再由插件合并去重判定）',
			'toggleRecheck': '修改后自动复审',
			'toggleRecheckHint': '（主 agent 改完、本轮结束时自动带上一轮问题清单复审；关掉就只能手动点“立即审查”）',
			'savedTrigger': '触发范围已保存',
			'scopeAny': '本轮结束有未审改动就审（谁写的都审）',
			'scopeSubagent': '只审子 agent 写的代码',
			'savedReviewScope': '审查范围已保存',
			'reviewCode': '只审代码（推荐，默认）',
			'reviewAll': '本轮所有写文件都审',
			'savedModel': '模型已保存',
			'autoFollow': '（自动：跟随本会话模型）',
			'followSessionOpt': '（跟随本会话模型）',
			'pickProviderFirst': '（先选供应商）',
			'savedEffort': '推理等级已保存',
			'modelDefault': '模型默认',
			'noEffort': '该模型没有可调等级',
			sepColon: '：',
			sepComma: '、',
			ellipsis: '…',
			autoSuffix: '（自动：{source}）',
			scopeWithCount: '审查范围（{n} 个文件）',
			historyWithCount: '历史轮次（{n}）',
			mtimeSuffix: '（mtime 快照 {n} 条）',
			failedWithStop: '失败（{stop}）',
			'phase.unknown': '待命',
			roundOfTotal: '第 {n}/{m} 轮',
			resetWithClear: '重开闸门（清空当前问题清单）',
			effortFollowSession: '跟随本会话模型的默认等级',
			'blockOn': '阻断等级',
			'savedRules': '闸门规则已保存',
			'blockOnExplain': '选中的等级只要还有一条没修完，就不放行',
			'savedRounds': '复审轮数已保存',
			'roundsExplain': '轮（1–6）。到上限仍有阻断问题就标记「已阻塞」并停止自动复审',
			'fillDefault': '填入默认提示词',
			'restoredDefault': '已恢复默认提示词',
			'restoreDefault': '恢复默认并保存',
			'savedPrompt': '提示词已保存',
			'savePrompt': '保存提示词',
			reviewScopeExplain:
				'「只审代码」覆盖前端、后端、脚本与配置等近乎所有语言和扩展名（.ts/.py/.go/.java/.rs/.sql/Dockerfile…）；' +
				'README、Word/PDF、表格、图片、设计稿这类写文件不会触发审查。改成「全部」就按字面意思，本轮写过什么都审。',
			triggerExplain:
				'判定只看两条：① 主 agent 这一轮已经结束（会话转空闲）；② 本轮有还没审过的改动。与代码是主 agent 自己写的、还是它派出子 agent 写的无关；改完后的复审同样只看“有没有改动”。',
			modelIdHint: '留空 = 跟随本会话正在用的模型；读不到会话模型时才退回目录首项',
			dispatchExplain: '审查由插件用这里选定的模型另派一个独立会话（provider: spawn，不复用主会话上下文，也不是 fork）。',
			idColon: 'id：',
			promptPlaceholders:
				'占位符：{{reviewId}} {{round}} {{mode}} {{modeLine}} {{cwd}} {{fileCount}} {{files}} {{scopeHint}} {{dimensionFocus}} {{recheckBlock}} {{reportContract}}。',
			promptContractHint:
				'必须保留 {{reportContract}}（或等价结尾 json 块），插件靠它读 verdict 与 P0/P1 计数判定闸门是否放行。',
			promptChars: '当前',
			promptCharsUnit: '字符。',
			'moreFindings': "还有未显示的条目（按等级汇总见上方计数）",
			'staleData': "刷新失败，下面是上一次成功读取的结果",
			'retry': "重试",
			'sessionReview': '本会话开启审查',
			'sessionReviewHint': '默认关闭，新会话不会自动审查。开启后，本会话在交付前（回合结束且有未审改动）自动派独立审查员；关闭后不再自动审查，已审查的问题与历史记录保留。',
			'sessionToggleFailed': '切换“本会话开启审查”失败',
			'sessionOffHint': '本会话未开启审查：在会话右上角的「交付前审查」面板里勾选「本会话开启审查」后才会自动审查，手动「立即审查」也需要先开启。',
		};

		const en = {
			nav: 'Pre-delivery review',
			title: 'Pre-delivery review',
			close: 'Close',
			run: 'Review now',
			clearHistory: 'clear current findings',
			resetConfirm: 'Resetting clears the current findings; past rounds stay. Continue?',
			cardSwitch: 'Enable',
			cardTrigger: 'Trigger',
			cardModel: 'Review model',
			cardRules: 'Gate rules',
			cardProgress: 'Progress',
			labelTriggerScope: 'Trigger scope',
			labelReviewScope: 'Review scope',
			labelMaxRounds: 'Max rounds',
			abort: 'Abort',
			running: '● running',
			// 值不能等于键：取词包装把「值 === 键」当成缺词条回退到中文
			// （第 23 轮 P1-1，审查员 agent-38）。
			updated: 'updated at',
			model: 'Review model',
			notDispatched: 'not dispatched',
			lastError: 'Last error',
			dirty: 'Pending changes',
			dirtyShown: 'only the first {n} listed',
			storage: 'State & journal',
			entryIdle: 'Review',
			noSession: 'This entry did not receive a session id. Trigger it from Settings → Pre-delivery review.',
			empty: 'No review record in this session yet. The first round starts automatically when a turn ends after code was written; you can also start one manually below.',
			inflightHint: 'A review is running; wait for this round to finish',
			held: 'Paused by “Abort”: nothing is dispatched automatically. Use “Review now” to continue.',
			refreshEvery: 'refreshed every 2s',
			readFailed: 'Could not read: ',
			emptyGates: 'No review record yet. The first entry appears after the main agent finishes a turn that changed files.',
			pluginLog: 'Plugin event log',
			noTitle: '(untitled)',
			fixedMark: 'fixed',
			suggestion: 'Suggestion',
			reportEmpty: '(no raw report kept for this round)',
			reportFailed: 'Could not fetch the raw report',
			reportPeek: 'View raw report',
			chars: 'characters',
			loading: 'Loading…',
			loadingSettings: 'Reading review settings…',
			saved: 'Saved',
			followSession: 'follows this session',
			stateLabel: 'state',
			roundLabel: 'Round',
			teamTag: 'team',
			sessionTag: 'Session',
			runStarted: 'Dispatch requested — see the card for status',
			abortStarted: 'Abort requested',
			runFailed: 'Could not start the review',
			abortFailed: 'Could not abort',
			toggleEnabled: 'Enable pre-delivery review',
			toggleEnabledHint: '(starts when this turn ends with unreviewed changes — whoever wrote them)',
			toggleEnabledHintSubagent: '(starts when this turn ends with unreviewed changes from subagents; your own edits need “Review now”)',
			triggerExplainSubagent: 'Two conditions: ① the main agent has finished its turn (session idle); ② this turn has unreviewed changes written by subagents. Changes the main agent wrote itself do not trigger a review — press “Review now”. Re-reviews only look at whether anything changed.',
			truncated: '… (truncated — see “full report” below)',
			gateTotalSummary: '{total} sessions have review records; the latest {shown} are listed here',
			nonBlockingOnlyTag: 'reviewer said fail, but every issue is below the blocking level — released',
			carriedTag: 'carried over, unverified',
			toggleTeam: 'Agent team collaboration',
			toggleTeamHint: '(three reviewers in parallel: logic/features/bugs, security/performance, UI/maintainability; merged and de-duplicated)',
			toggleRecheck: 'Re-review after fixes',
			toggleRecheckHint: '(re-reviews with the previous findings once a fixing turn ends; off = manual only)',
			savedTrigger: 'Trigger scope saved',
			scopeAny: 'Any unreviewed change at turn end (whoever wrote it)',
			scopeSubagent: 'Only code written by subagents',
			reviewCode: 'Code only (recommended, default)',
			reviewAll: 'Every file written this turn',
			provider: 'Provider',
			modelId: 'Model',
			effort: 'Reasoning effort',
			blockOn: 'Blocking severities',
			autoFollow: '(auto: follow this session model)',
			followSessionOpt: '(follow this session model)',
			pickProviderFirst: '(pick a provider first)',
			effortFollowSession: 'follow this session model default level',
			noEffort: 'no adjustable effort for this model',
			sepColon: ': ',
			sepComma: ', ',
			ellipsis: '…',
			autoSuffix: ' (auto: {source})',
			scopeWithCount: 'review scope ({n} files)',
			historyWithCount: 'history ({n})',
			mtimeSuffix: ' (mtime snapshot of {n} files)',
			failedWithStop: 'failed ({stop})',
			'phase.unknown': 'Idle',
			roundOfTotal: 'round {n} of {m}',
			resetWithClear: 'reset gate (clear current findings)',
			savedModel: 'Model saved',
			promptCard: 'Review prompt',
			fillDefault: 'Fill in the default prompt',
			restoreDefault: 'Restore default and save',
			savePrompt: 'Save prompt',
			restoredDefault: 'Default prompt restored',
			savedPrompt: 'Prompt saved',
			savedReviewScope: 'Review scope saved',
			savedRules: 'Gate rules saved',
			savedRounds: 'Max rounds saved',
			savedEffort: 'Reasoning effort saved',
			modelDefault: 'Model default',
			blockOnExplain: 'Nothing is released while any selected severity still has an open finding',
			roundsExplain: 'rounds (1–6). At the limit with blocking findings left, the gate is marked blocked and stops auto re-review',
			'phase.idle': 'Idle',
			'phase.reviewing': 'Reviewing',
			'phase.awaiting-fix': 'Awaiting fixes',
			'phase.passed': 'Passed',
			'phase.blocked': 'Blocked',
			'phase.failed': 'Failed',
			'effort.minimal': 'Minimal',
			'effort.low': 'Low',
			'effort.medium': 'Medium',
			'effort.high': 'High',
			'effort.xhigh': 'Extra high',
			'effort.max': 'Max',
			'effort.none': 'None',
			'verdict.pass': 'Pass',
			'verdict.fail': 'Fail',
			'verdict.unparsed': 'Unparseable report',
			'verdict.unknown': 'Unknown',
			'verdict.empty': 'No conclusion',
			'stop.completed': 'completed',
			'stop.aborted': 'aborted',
			'stop.error': 'error',
			'stop.timeout': 'timeout',
			'stop.max-tokens': 'truncated',
			'stop.refusal': 'refused',
			intro:
				'After a subagent writes code, the plugin dispatches a separate review agent on the model selected below ' +
				'(independent context, not a fork). Findings are graded P0/P1/P2 and delivered back to the session agent, ' +
				'then re-reviewed automatically after the fixes.',
			reviewScopeExplain:
				'“Code only” covers front-end, back-end, script and config files in almost every language and extension (.ts/.py/.go/.java/.rs/.sql/Dockerfile…). ' +
				'README, Word/PDF, spreadsheets, images and design files do not trigger a review. “Everything” reviews whatever was written this turn.',
			triggerExplain:
				'A review starts when both hold: the main agent has finished its turn (the session goes idle), and this turn has unreviewed changes. ' +
				'It does not matter whether the main agent or a subagent wrote the code, and a re-review only looks at whether anything changed.',
			modelIdHint: 'Empty = follow the model this session is using; the catalog default is only used when the session model cannot be read.',
			dispatchExplain: 'The plugin dispatches a separate session on the model chosen here (provider: spawn, no shared context, not a fork).',
			idColon: 'id: ',
			promptPlaceholders:
				'Placeholders: {{reviewId}} {{round}} {{mode}} {{modeLine}} {{cwd}} {{fileCount}} {{files}} {{scopeHint}} {{dimensionFocus}} {{recheckBlock}} {{reportContract}}. ',
			promptContractHint:
				'Keep {{reportContract}} (or an equivalent trailing JSON block); the plugin reads verdict and the P0/P1 counts from it to decide whether to let the delivery through. ',
			promptChars: 'Currently',
			promptCharsUnit: 'characters.',
			'retry': 'Retry',
			staleData: 'Refresh failed — showing the last successful result',
			moreFindings: 'More findings not shown (counts above cover all)',
			sessionReview: 'Enable review for this session',
			sessionReviewHint: 'Off by default: new sessions are not reviewed automatically. When on, this session gets an independent review before delivery (turn ended with unreviewed changes). Turning it off stops automatic review; existing findings and history stay.',
			sessionToggleFailed: 'Failed to switch session review',
			sessionOffHint: 'Review is off for this session: tick "Enable review for this session" in the Pre-delivery review panel at the top right of the session. Automatic review and Review now both require it.',
		};

		return {
			name: 'dsh-review-gate',
			inject: ['slots', 'locale'],
			apply(ctx) {
				ctx.effect(
					() =>
						ctx.locale.register(NS, {
							zh,
							en,
							// 宿主的语言 id 可能是 `zh-CN` / `en-US`：只注册 `zh` / `en` 时，
							// 绑定取不到词条，裸 `t('cardModel')` 就会把 key 当文案显示出来 ——
							// 页面上一半中文（`msg()` 的中文兜底）一半英文（裸露的 key），
							// 正是用户看到的样子。两种写法都注册，别赌宿主用哪一种。
							'zh-CN': zh,
							'en-US': en,
						}),
					'dsh-review-gate: dictionaries',
				);
				const raw = ctx.locale.bind(NS);
				// 兜一层：任何取不到的 key 都退回中文词条，绝不让 `someKey` 直接露在界面上。
				const t = (key) => {
					const value = raw(key);
					return typeof value === 'string' && value.length > 0 && value !== key ? value : (zh[key] ?? key);
				};
				const Section = (props) => h(SettingsSection, { ...props, t });
				ctx.slots.inject('settings.section', () =>
					ctx.slots.register(
						{ name: 'settings.section', id: 'review-gate', order: 55, label: () => t('nav'), locale: NS },
						Section,
					),
				);
				// 会话头部工具栏：就在「对话 / 轨迹 / 上下文」这条标签行的右侧、对话的上方。
				// order 取 45，排在背景任务/子 agent 那组图标之前，位置稳定不跳。
				// 和 `Section` 一样包一层 `t`：头部槽位并不保证注入 `t`，直接塞裸组件时
				// `props?.t ?? ((key) => key)` 会把 `entryIdle` / `roundOfTotal` 这些 key 原样显示。
				const Entry = (props) => h(GateEntry, { ...props, t });
				ctx.slots.inject('conversation.session.header.utilities', () =>
					ctx.slots.register(
						{ name: 'conversation.session.header.utilities', id: 'review-gate-entry', order: 45, label: () => t('nav'), locale: NS },
						Entry,
					),
				);
			},
		};
	},
});
