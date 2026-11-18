window.__ModuleLoader__.load({
  id: "dsh-marvis-connect",
  factory(require) {
    var module = { exports: {} };
    var exports = module.exports;
Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
let react = require("react");
let react_jsx_runtime = require("react/jsx-runtime");
// src/client/MarvisCard.tsx
const C = {
	bgLayer1: "var(--dsw-alias-bg-layer-1, #ffffff)",
	bgLayer2: "var(--dsw-alias-bg-layer-2, #f5f5f5)",
	borderL2: "var(--dsw-alias-border-l2, #e5e5e5)",
	labelPrimary: "var(--dsw-alias-label-primary, #171717)",
	labelSecondary: "var(--dsw-alias-label-secondary, #737373)",
	labelTertiary: "var(--dsw-alias-label-tertiary, #a3a3a3)",
	brand: "var(--dsw-alias-brand-primary, #2563eb)",
	error: "var(--dsw-alias-state-error-primary, #dc2626)",
	warn: "var(--dsw-alias-state-warn-primary, #d97706)",
	success: "var(--dsw-alias-state-business-primary, #15803d)",
	radiusSm: "var(--dsw-radius-sm, 4px)",
	radiusMd: "var(--dsw-radius-md, 8px)"
};
const MONO = { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" };
const CARD = {
	background: C.bgLayer1,
	border: `1px solid ${C.borderL2}`,
	borderRadius: C.radiusMd,
	padding: 16,
	display: "flex",
	flexDirection: "column",
	gap: 14
};
const LABEL = {
	fontSize: 12,
	color: C.labelSecondary,
	marginBottom: 4
};
const INPUT = {
	width: "100%",
	boxSizing: "border-box",
	padding: "7px 10px",
	fontSize: 13,
	border: `1px solid ${C.borderL2}`,
	borderRadius: C.radiusSm,
	background: C.bgLayer1,
	color: C.labelPrimary,
	...MONO
};
function buttonStyle(primary) {
	return {
		padding: "7px 14px",
		fontSize: 13,
		borderRadius: C.radiusSm,
		cursor: "pointer",
		border: `1px solid ${primary ? C.brand : C.borderL2}`,
		background: primary ? C.brand : C.bgLayer1,
		color: primary ? "#ffffff" : C.labelPrimary
	};
}
function humanLeft$1(ms) {
	if (ms <= 0) return "已过期";
	const hours = Math.floor(ms / 36e5);
	if (hours >= 24) return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
	const minutes = Math.floor(ms % 36e5 / 6e4);
	return hours > 0 ? `${hours} 小时 ${minutes} 分` : `${minutes} 分`;
}
/** 按中文习惯 4 位一组：`9,944,836` → `994,4836`（与输入框徽标一致）。 */
function fmt$1(n) {
	if (!Number.isFinite(n)) return "0";
	return `${n < 0 ? "-" : ""}${String(Math.trunc(Math.abs(n))).replace(/\B(?=(\d{4})+(?!\d))/g, ",")}`;
}
function MarvisCard() {
	const [status, setStatus] = (0, react.useState)(null);
	const [wallet, setWallet] = (0, react.useState)(null);
	const [walletError, setWalletError] = (0, react.useState)(null);
	const [now, setNow] = (0, react.useState)(() => Date.now());
	const [busy, setBusy] = (0, react.useState)(false);
	const [message, setMessage] = (0, react.useState)(null);
	const [loginType, setLoginType] = (0, react.useState)("QC");
	const [manualUrl, setManualUrl] = (0, react.useState)("");
	const [pasted, setPasted] = (0, react.useState)("");
	const [showManual, setShowManual] = (0, react.useState)(false);
	const refreshStatus = (0, react.useCallback)(async () => {
		try {
			const res = await fetch("/api/marvis/status");
			setStatus(await res.json());
		} catch (error) {
			setMessage({
				type: "err",
				text: error instanceof Error ? error.message : String(error)
			});
		}
	}, []);
	const refreshWallet = (0, react.useCallback)(async () => {
		try {
			const json = await (await fetch("/api/marvis/wallet")).json();
			if (json.ok === true && json.wallet !== void 0) {
				setWallet(json.wallet);
				setWalletError(null);
			} else setWalletError(json.error ?? "读取失败");
		} catch (error) {
			setWalletError(error instanceof Error ? error.message : String(error));
		}
	}, []);
	(0, react.useEffect)(() => {
		refreshStatus();
	}, [refreshStatus]);
	(0, react.useEffect)(() => {
		if (status?.signedIn === true) refreshWallet();
	}, [status?.signedIn, refreshWallet]);
	(0, react.useEffect)(() => {
		const timer = setInterval(() => setNow(Date.now()), 3e4);
		return () => clearInterval(timer);
	}, []);
	/** 自动登录：起隔离浏览器，轮询结果 */
	const startAutoLogin = (0, react.useCallback)(async () => {
		setBusy(true);
		setMessage(null);
		try {
			const json = await (await fetch("/api/marvis/login", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					mode: "auto",
					loginType
				})
			})).json();
			if (json.ok !== true || json.loginId === void 0) {
				setMessage({
					type: "err",
					text: json.error ?? "启动登录失败"
				});
				return;
			}
			setMessage({
				type: "ok",
				text: `已打开 ${json.browser ?? "浏览器"} 窗口，请在其中完成授权…`
			});
			const deadline = Date.now() + 36e4;
			while (Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 1500));
				const j2 = await (await fetch(`/api/marvis/login/result?id=${encodeURIComponent(json.loginId)}`)).json();
				if (j2.pending === true) continue;
				if (j2.ok === true) {
					setMessage({
						type: "ok",
						text: `登录成功：${j2.account ?? ""}`
					});
					await refreshStatus();
					return;
				}
				setMessage({
					type: "err",
					text: j2.error ?? "登录失败"
				});
				return;
			}
			setMessage({
				type: "err",
				text: "登录超时（6 分钟未完成授权）。"
			});
		} catch (error) {
			setMessage({
				type: "err",
				text: error instanceof Error ? error.message : String(error)
			});
		} finally {
			setBusy(false);
		}
	}, [loginType, refreshStatus]);
	/** 手动模式第一步：拿授权页地址 */
	const startManualLogin = (0, react.useCallback)(async () => {
		setBusy(true);
		setMessage(null);
		try {
			const json = await (await fetch("/api/marvis/login", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					mode: "manual",
					loginType
				})
			})).json();
			if (json.ok !== true || json.loginUrl === void 0) {
				setMessage({
					type: "err",
					text: json.error ?? "获取授权页失败"
				});
				return;
			}
			setManualUrl(json.loginUrl);
			setShowManual(true);
			window.open(json.loginUrl, "_blank", "noopener,noreferrer");
		} catch (error) {
			setMessage({
				type: "err",
				text: error instanceof Error ? error.message : String(error)
			});
		} finally {
			setBusy(false);
		}
	}, [loginType]);
	/** 手动模式第二步：粘贴回调地址 */
	const submitCallback = (0, react.useCallback)(async () => {
		if (pasted.trim() === "") {
			setMessage({
				type: "err",
				text: "请先粘贴回调地址。"
			});
			return;
		}
		setBusy(true);
		setMessage(null);
		try {
			const json = await (await fetch("/api/marvis/exchange", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					callbackUrl: pasted.trim(),
					loginType
				})
			})).json();
			if (json.ok === true) {
				setMessage({
					type: "ok",
					text: `登录成功：${json.account ?? ""}`
				});
				setPasted("");
				setShowManual(false);
				await refreshStatus();
			} else setMessage({
				type: "err",
				text: json.error ?? "换取登录态失败"
			});
		} catch (error) {
			setMessage({
				type: "err",
				text: error instanceof Error ? error.message : String(error)
			});
		} finally {
			setBusy(false);
		}
	}, [
		pasted,
		loginType,
		refreshStatus
	]);
	const logout = (0, react.useCallback)(async () => {
		setBusy(true);
		try {
			await fetch("/api/marvis/logout", { method: "POST" });
			setWallet(null);
			setMessage({
				type: "ok",
				text: "已退出登录。"
			});
			await refreshStatus();
		} finally {
			setBusy(false);
		}
	}, [refreshStatus]);
	const toggleModel = (0, react.useCallback)(async (id, disabled) => {
		setBusy(true);
		try {
			if (status === null) return;
			const next = status.models.map((m) => m.id === id ? disabled : m.disabled).reduce((acc, d, i) => {
				if (d) acc.push(status.models[i].id);
				return acc;
			}, []);
			await fetch("/api/marvis/status/options", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ disabledModels: next })
			});
			await refreshStatus();
		} finally {
			setBusy(false);
		}
	}, [status, refreshStatus]);
	const setFirstLineMode = (0, react.useCallback)(async (mode) => {
		setBusy(true);
		try {
			await fetch("/api/marvis/status/options", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ mode })
			});
			await refreshStatus();
		} finally {
			setBusy(false);
		}
	}, [refreshStatus]);
	const signedIn = status?.signedIn === true;
	const models = status?.models ?? [];
	const left = status?.expiresAt === void 0 ? 0 : status.expiresAt - now;
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		style: CARD,
		children: [
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: {
					display: "flex",
					alignItems: "baseline",
					gap: 10
				},
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: {
						fontSize: 15,
						fontWeight: 600,
						color: C.labelPrimary
					},
					children: "Marvis"
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: {
						fontSize: 12,
						color: C.labelTertiary
					},
					children: "腾讯 Marvis · QQ / 微信登录 · 无需安装客户端"
				})]
			}),
			message !== null && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				style: {
					fontSize: 12,
					padding: "8px 10px",
					borderRadius: C.radiusSm,
					background: C.bgLayer2,
					color: message.type === "ok" ? C.success : C.error,
					whiteSpace: "pre-wrap",
					wordBreak: "break-word"
				},
				children: message.text
			}),
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				style: LABEL,
				children: "登录状态"
			}), signedIn ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: {
					display: "flex",
					flexDirection: "column",
					gap: 6
				},
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: {
							fontSize: 13,
							color: C.labelPrimary
						},
						children: [status.account !== void 0 && status.account !== "" ? status.account : "已登录", /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							style: {
								color: left <= 0 ? C.error : left < 432e5 ? C.warn : C.success,
								marginLeft: 10,
								fontSize: 12
							},
							children: ["剩余 ", humanLeft$1(left)]
						})]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: {
							fontSize: 12,
							color: C.labelSecondary,
							...MONO
						},
						children: [
							"openid ",
							status.openid,
							" · token ",
							status.token,
							" · guid ",
							status.guid
						]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: {
							display: "flex",
							gap: 8,
							marginTop: 2
						},
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							style: buttonStyle(false),
							disabled: busy,
							onClick: () => void logout(),
							children: "退出登录"
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							style: buttonStyle(false),
							disabled: busy,
							onClick: () => void refreshStatus(),
							children: "刷新"
						})]
					})
				]
			}) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: {
					display: "flex",
					flexDirection: "column",
					gap: 8
				},
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: {
						display: "flex",
						gap: 8,
						alignItems: "center"
					},
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("select", {
							value: loginType,
							onChange: (e) => setLoginType(e.target.value === "WX" ? "WX" : "QC"),
							style: {
								...INPUT,
								width: 110
							},
							disabled: busy,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
								value: "QC",
								children: "QQ 登录"
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
								value: "WX",
								children: "微信登录"
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							style: buttonStyle(true),
							disabled: busy,
							onClick: () => void startAutoLogin(),
							children: "打开浏览器登录"
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							style: buttonStyle(false),
							disabled: busy,
							onClick: () => void startManualLogin(),
							children: "粘贴回调地址"
						})
					]
				}), showManual && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: {
						display: "flex",
						flexDirection: "column",
						gap: 6
					},
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							style: {
								fontSize: 12,
								color: C.labelSecondary
							},
							children: [
								"授权完成后，把浏览器地址栏里那条 ",
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: { ...MONO },
									children: "…marvis_oauth?login_type=…&code=…&state=…"
								}),
								" 整条粘贴到下面："
							]
						}),
						manualUrl !== "" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							style: {
								fontSize: 11,
								color: C.labelTertiary,
								...MONO,
								wordBreak: "break-all"
							},
							children: manualUrl
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("textarea", {
							value: pasted,
							onChange: (e) => setPasted(e.target.value),
							placeholder: "粘贴回调地址",
							rows: 2,
							style: {
								...INPUT,
								resize: "vertical"
							},
							disabled: busy
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							style: buttonStyle(true),
							disabled: busy,
							onClick: () => void submitCallback(),
							children: "提交"
						})
					]
				})]
			})] }),
			signedIn && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				style: LABEL,
				children: "令牌额度"
			}), walletError !== null ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				style: {
					fontSize: 12,
					color: C.error
				},
				children: walletError
			}) : wallet === null ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				style: {
					fontSize: 12,
					color: C.labelTertiary
				},
				children: "读取中…"
			}) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: {
					display: "flex",
					flexDirection: "column",
					gap: 4
				},
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: {
						fontSize: 13,
						color: C.labelPrimary
					},
					children: [
						fmt$1(wallet.availTokens),
						" 可用 / 共 ",
						fmt$1(wallet.totalTokens)
					]
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: {
						fontSize: 12,
						color: C.labelSecondary
					},
					children: [
						"已用 ",
						fmt$1(wallet.usedTokens),
						wallet.frozenTokens > 0 && ` · 冻结 ${fmt$1(wallet.frozenTokens)}`,
						" · 北京时间每天 0 点重置"
					]
				})]
			})] }),
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: LABEL,
					children: "上游内容过滤（首行身份句）"
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: {
						display: "flex",
						gap: 8,
						flexWrap: "wrap"
					},
					children: [
						["blocked", "被拒绝时加引导词重试（推荐）"],
						["always", "每个请求都换首行"],
						["off", "只走白名单"]
					].map(([mode, label]) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
						style: {
							display: "flex",
							alignItems: "center",
							gap: 6,
							fontSize: 12,
							color: C.labelSecondary,
							cursor: busy ? "default" : "pointer"
						},
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
							type: "radio",
							name: "marvis-first-line",
							checked: status?.firstLine.mode === mode,
							disabled: busy,
							onChange: () => void setFirstLineMode(mode)
						}), label]
					}, mode))
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: {
						fontSize: 11,
						color: C.labelTertiary,
						marginTop: 4
					},
					children: "白名单会把你没改过的默认首句换成等价句；被上游拦下后按所选档位再重试一次。"
				})
			] }),
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: LABEL,
					children: [
						"模型（可用 ",
						models.filter((m) => m.unavailable === void 0 && !m.disabled).length,
						" /",
						" ",
						models.length,
						"）"
					]
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: {
						display: "flex",
						flexDirection: "column",
						gap: 4
					},
					children: models.map((m) => {
						const dead = m.unavailable !== void 0;
						return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							title: dead ? `上游拒绝：${m.unavailable?.code} ${m.unavailable?.message ?? ""}` : m.name !== void 0 && m.name !== m.id ? `声明名 ${m.id} → 上游实测 ${m.name}` : void 0,
							style: {
								display: "flex",
								alignItems: "center",
								gap: 8,
								fontSize: 12,
								padding: "4px 0",
								color: dead ? C.labelTertiary : m.disabled ? C.labelTertiary : C.labelPrimary,
								cursor: busy ? "default" : "pointer"
							},
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
									type: "checkbox",
									checked: !m.disabled && !dead,
									disabled: busy || dead,
									onChange: (e) => void toggleModel(m.id, !e.target.checked)
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: {
										...MONO,
										flex: 1,
										textDecoration: m.disabled || dead ? "line-through" : "none"
									},
									children: m.id
								}),
								dead && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
									style: {
										color: C.error,
										fontSize: 11
									},
									children: ["不可用 ", m.unavailable?.code]
								}),
								!dead && m.observed === false && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: {
										color: C.labelTertiary,
										fontSize: 11
									},
									children: "未实测"
								}),
								!dead && m.name !== void 0 && m.name !== m.id && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
									style: {
										color: C.warn,
										fontSize: 11
									},
									children: ["实测 ", m.name]
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
									style: {
										color: C.labelTertiary,
										fontSize: 11
									},
									children: [m.supportsImages ? "图片 " : "", m.reasoningEfforts.length > 0 ? `推理 ${m.reasoningEfforts.join("/")}` : "无推理"]
								})
							]
						}, m.id);
					})
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: {
						fontSize: 11,
						color: C.labelTertiary,
						marginTop: 6
					},
					children: "模型名来自上游响应里的真实 model 字段；槽位只是服务端的路由槽。 标「不可用」的是上游明确拒绝过的（换账号可能不同）。"
				})
			] })
		]
	});
}
// src/client/badge-styles.ts
/**
* 输入框徽标的样式。
*
* 只服务 `MarvisComposerBadge`：卡片那边继续用内联样式，这里单独一份是因为
* 按钮需要 `:hover` / `:disabled`，内联样式表达不了。类名统一 `mvx-` 前缀，
* 颜色全部走 DSH 主题变量，每个都带兜底值。
*/
const STYLE_ID = "dsh-marvis-connect-badge-styles";
const CSS = {
	root: "mvx-badge-root",
	modelLabel: "mvx-model-label",
	icon: "mvx-icon",
	button: "mvx-badge-button",
	buttonOpen: "mvx-badge-button-open",
	panel: "mvx-panel",
	head: "mvx-panel-head",
	title: "mvx-panel-title",
	close: "mvx-close",
	row: "mvx-row",
	rowLabel: "mvx-row-label",
	rowValue: "mvx-row-value",
	modelBox: "mvx-model-box",
	modelName: "mvx-model-name",
	modelMeta: "mvx-model-meta",
	hint: "mvx-hint",
	error: "mvx-error",
	loading: "mvx-loading",
	foot: "mvx-panel-foot"
};
const RULES = `
.mvx-badge-root { position: relative; display: inline-flex; align-items: center; gap: 6px; }
.mvx-model-label {
  padding: 0;
  font-size: 11px; line-height: 1.4; white-space: nowrap;
  color: var(--dsw-alias-state-success-primary, #22c55e);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  max-width: 260px; overflow: hidden; text-overflow: ellipsis;
  opacity: .85;
}
.mvx-icon {
  width: 16px; height: 16px; display: block; flex: none; box-sizing: border-box;
  padding: 1px; border-radius: 50%;
  /* 官方图标是黑马，黑底上会消失，垫一个白圈 */
  background: #ffffff;
}
.mvx-badge-button {
  display: inline-flex; align-items: center; justify-content: center;
  height: 24px; width: 24px; padding: 0; border-radius: 5px; cursor: pointer;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #5c5c5c);
  font-size: 12px; font-weight: 500;
}
.mvx-badge-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.14)); }
.mvx-badge-button-open { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.14)); }
.mvx-badge-button:disabled { opacity: .5; cursor: default; }
.mvx-panel {
  position: absolute; bottom: calc(100% + 8px); right: 0; z-index: 40;
  width: 300px; padding: 12px; border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, #ffffff);
  border: 1px solid var(--dsw-alias-border-l2, #e5e5e5);
  box-shadow: 0 8px 24px rgba(0,0,0,.28);
  color: var(--dsw-alias-label-primary, #1f1f1f);
  font-size: 12px; line-height: 1.5;
}
.mvx-panel-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.mvx-panel-title { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary, #1f1f1f); }
.mvx-close {
  border: none; background: transparent; cursor: pointer; padding: 2px 4px; border-radius: 4px;
  color: var(--dsw-alias-label-tertiary, #8c8c8c); font-size: 14px; line-height: 1;
}
.mvx-close:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, #f5f5f5); }
.mvx-close:disabled { opacity: .5; cursor: default; }
.mvx-row { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; padding: 3px 0; }
.mvx-row-label { color: var(--dsw-alias-label-tertiary, #8c8c8c); }
.mvx-row-value { font-weight: 600; text-align: right; word-break: break-all; color: var(--dsw-alias-label-primary, #1f1f1f); }
.mvx-model-box {
  margin-top: 8px; padding: 8px 10px; border-radius: 8px;
  background: var(--dsw-alias-bg-layer-3, #f5f5f5);
}
.mvx-model-name { font-weight: 600; color: var(--dsw-alias-label-primary, #1f1f1f); word-break: break-all; }
.mvx-model-meta { font-size: 11px; color: var(--dsw-alias-label-tertiary, #8c8c8c); margin-top: 2px; }
.mvx-hint { font-size: 11px; color: var(--dsw-alias-label-tertiary, #8c8c8c); margin: 6px 0 0; }
.mvx-error { font-size: 12px; color: var(--dsw-alias-state-error-primary, #c4314b); margin: 0; }
.mvx-loading { font-size: 12px; color: var(--dsw-alias-label-tertiary, #8c8c8c); margin: 0; }
.mvx-panel-foot { margin-top: 8px; font-size: 11px; color: var(--dsw-alias-label-tertiary, #8c8c8c); }
`;
let injected = false;
/**
* 注入一次样式；重复调用无副作用。
*
* 已存在同名 `<style>` 时**重写内容**而不是直接返回：热重载后模块会重新求值，
* 但页面里的旧元素还在，直接返回就会让改过的 CSS 一直不生效（改了间距却看不到）。
*/
function ensureBadgeStyles() {
	if (injected) return;
	if (typeof document === "undefined") return;
	const existing = document.getElementById(STYLE_ID);
	if (existing !== null) {
		if (existing.textContent !== RULES) existing.textContent = RULES;
		injected = true;
		return;
	}
	const element = document.createElement("style");
	element.id = STYLE_ID;
	element.textContent = RULES;
	document.head.appendChild(element);
	injected = true;
}
// src/client/marvis-icon.ts
/**
* Marvis 官方应用图标（32×32 PNG，data URI）。
*
* 直接内联而不是引用远端地址：DSH 前端由本地 webServer 提供，跨域拉
* `static.marvis.qq.com` 会被浏览器拦；内联也没有额外的网络往返。
*
* 图是官方那匹戴红围巾的黑马。源图是白底位图，这里已经把白底反算成
* 透明通道，所以能贴在任意底色上。
*
* @module dsh-marvis-connect/client/marvis-icon
*/
const MARVIS_ICON_DATA_URI = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAADg0lEQVR42u2WXWhbZRjHf2mzkTU7533fqBOhyPBqTp0iKjrYlbiBIt75deHFbvyGwap3TrwZyJww8YMhguiFE0QUBSu72PBCpu3WJmlrk7RpsyXN2nRd29QmOWnOMce9Qgz5Oq3tlQ/84eQ97/v8/895n4/A/7ZxCwBPAm8Cr201+WNAFnCAReCBrSS/HyhochevbwVpEHgGeLiK/hpyF3s3m/wVIKfJbKBSJ+DBzUyyb+rIGuHEZgnohNyFBRxq4uMY0LNeAXMdCnBRBt4H7tRndwOn9DvTK/ETwEw16f7wIKAZwl7Jb602lfk2kR4HngYiHXyVg14FfN7G6RFgj07Qh+reLdX9HtF7O7a7GpRYLdwv86je87ZOLnc9rzujay81SNCTgOhEwGdtov8F6NPPr1ar5G793KfF36z9LDY4m+3kOvJtBMQ1yWG9/2O97kb/QnUe/KhnwrUm57OtyN27OtNBVr8B9Fav4S3dFR1dcv/Y/hZnc60EnN9AqR3XPm5rUxnvthKwusF6n2rjwy3J25uR7/sPGk47fN0q+ue3QMAjDZkdDLOfwAeH6E4FbtTsZpBfaBq6Q/BgEeP8EsZQDmPgWwLhI2yb2E9XVuHzmhenq2X6IRCrWXOb1uNNBdgE+1YxBmYxJ6cRmSTiahKRzWCm0hjxMYLRLwnEjrF98ln8qQN0Xb0D34LEt+qHtVoBt+A7UOPaLc3ngPtadp4KO99bxBhOI66kMDNTiLkkYjaBvB5HLIwi8jFkPoJYTiAX3bVpzJnLiHQWcyKFkYhjJNKYo3nMcxWC3mb/OwQ+HUFcmULlEoj5CcT8OHIphrgWReSjiJUwohBBloaR1gCyPIwsXkCWB1Brl1BWGGVFUaUMN+UqiN1e+N3BYneBcw/+ymmE1Y9c+xVZ+u1vQlW4iLJ+R1qDyJKLCLJwEWlFUNYQ0goji1FkcZxQYYbQnI25y4uAydo7PEEw9zOi/Ak9zkl2OF+w0/kIo3yUHvsURuUMYu0swo28fOkGSq6AUZQVJ7Q6Syjqdfb/K4u/oieRRF0fQllnEfYPmM7L7CjU7+sGR+Bzeum29+C372WbvQ+/3UvXdxsScI6e4Qxydhy1EkGVBglVDhPIe/xfuGvdAsYJDqYRMwnU8hiyMIIqPsX2ZY+94MV1C/gJY3oUsRBDrYyhSklCK3vp/tOjgO87Jf8LTpFe0uGrLDMAAAAASUVORK5CYII=";
// src/client/MarvisComposerBadge.tsx
/** 本插件注册的 provider 路由。 */
const PROVIDER_ROUTE = "marvis";
function humanLeft(ms) {
	if (ms <= 0) return "已过期";
	const hours = Math.floor(ms / 36e5);
	if (hours >= 24) return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
	const minutes = Math.floor(ms % 36e5 / 6e4);
	return hours > 0 ? `${hours} 小时 ${minutes} 分` : `${minutes} 分`;
}
/**
* 按中文习惯 4 位一组的千分位：`9,944,836` → `994,4836`。
*
* 上游的令牌额度是六到八位数，3 位分组在中文语境里要心算才读得出万/亿。
*/
function fmt(n) {
	if (!Number.isFinite(n)) return "-";
	return `${n < 0 ? "-" : ""}${String(Math.trunc(Math.abs(n))).replace(/\B(?=(\d{4})+(?!\d))/g, ",")}`;
}
function formatWindow(tokens) {
	if (!Number.isFinite(tokens) || tokens <= 0) return "-";
	if (tokens >= 1e6) {
		const millions = tokens / 1e6;
		return `${millions >= 10 ? Math.round(millions) : Number(millions.toFixed(1))}M`;
	}
	if (tokens >= 1e3) return `${Math.round(tokens / 1e3)}K`;
	return String(tokens);
}
async function getJson(path, signal) {
	const response = await fetch(path, {
		headers: { accept: "application/json" },
		credentials: "same-origin",
		cache: "no-store",
		...signal === void 0 ? {} : { signal }
	});
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return await response.json();
}
/**
* 请求是否已被取消。
*
* 写成函数而不是内联 `signal?.aborted === true`：内联写法会让 tsc 把
* `aborted` 收窄成 `false`，第二次检查就直接报「两个类型没有重叠」。
*/
function abortedOf(signal) {
	return signal?.aborted === true;
}
function MarvisComposerBadge({ locked, directoryFor, sessionId }) {
	const [open, setOpen] = (0, react.useState)(false);
	const [status, setStatus] = (0, react.useState)(void 0);
	const [wallet, setWallet] = (0, react.useState)(void 0);
	const [busy, setBusy] = (0, react.useState)(false);
	const [error, setError] = (0, react.useState)(void 0);
	const [now, setNow] = (0, react.useState)(() => Date.now());
	const root = (0, react.useRef)(null);
	const panelId = (0, react.useId)();
	(0, react.useEffect)(() => {
		ensureBadgeStyles();
	}, []);
	const directory = sessionId === void 0 ? void 0 : directoryFor?.(sessionId);
	const current = (0, react.useSyncExternalStore)((0, react.useCallback)((listener) => directory?.subscribe(listener) ?? (() => void 0), [directory]), (0, react.useCallback)(() => directory?.getSnapshot()?.current ?? null, [directory]));
	const mine = current?.provider === PROVIDER_ROUTE;
	(0, react.useEffect)(() => {
		if (!mine) setOpen(false);
	}, [mine]);
	/**
	* 拉一次账号/模型状态。
	*
	* @param signal 取消信号
	* @param silent 静默模式：后台轮询用，不显示 busy、不覆盖已有错误
	* @param skipWallet 不拉余额。后台轮询用 —— 徽标左侧只需要模型名，
	*                   余额走的是另一条会真打上游的接口，没必要 30 秒一次
	*/
	const load = (0, react.useCallback)(async (signal, silent = false, skipWallet = false) => {
		if (!silent) {
			setBusy(true);
			setError(void 0);
		}
		try {
			const value = await getJson("/api/marvis/status", signal);
			if (abortedOf(signal)) return;
			setStatus(value);
			setNow(Date.now());
			if (skipWallet) return;
			if (value.signedIn) {
				const walletJson = await getJson("/api/marvis/wallet", signal).catch(() => void 0);
				if (abortedOf(signal)) return;
				setWallet(walletJson?.ok === true ? walletJson.wallet : void 0);
			} else setWallet(void 0);
		} catch (failure) {
			if (abortedOf(signal)) return;
			if (!silent) setError(failure instanceof Error ? failure.message : String(failure));
		} finally {
			if (!abortedOf(signal) && !silent) setBusy(false);
		}
	}, []);
	(0, react.useEffect)(() => {
		if (!open) return;
		const controller = new AbortController();
		load(controller.signal);
		return () => {
			controller.abort();
		};
	}, [open, load]);
	/**
	* 后台轮询状态。
	*
	* 徽标左侧那行字要显示「上游实际返回的模型名」，它来自 `/api/marvis/status`
	* 里的 `models[].name`。之前只在弹窗打开时拉，所以关着弹窗时那行字一直
	* 停在 model id 上，要么点一下弹窗、要么切一次模型才会变。
	*
	* 这里改成常驻轮询：只在 marvis 是当前 provider 时跑，30 秒一次，
	* 切走就停。
	*/
	(0, react.useEffect)(() => {
		if (!mine) return;
		const controller = new AbortController();
		load(controller.signal, true, true);
		const timer = setInterval(() => {
			load(void 0, true, true);
		}, 3e4);
		return () => {
			clearInterval(timer);
			controller.abort();
		};
	}, [mine, load]);
	(0, react.useEffect)(() => {
		if (!open) return;
		const onPointerDown = (event) => {
			if (root.current !== null && !root.current.contains(event.target)) setOpen(false);
		};
		const onKeyDown = (event) => {
			if (event.key === "Escape") setOpen(false);
		};
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [open]);
	if (!mine) return null;
	const modelId = current?.model;
	const model = status?.models.find((item) => item.id === modelId);
	const signedIn = status?.signedIn === true;
	const left = status?.expiresAt === void 0 ? 0 : status.expiresAt - now;
	/**
	* 徽标左侧那行字：**上游实测的真实模型名**。
	*
	* `modelId` 是选择器里选的（静态声明名，永不漂移），`model.name` 是上游这次
	* 实际返回的 —— 两者不同说明服务端改了路由，只显示实测名会让用户以为选错了模型。
	*/
	const served = model?.name ?? modelId ?? "";
	const label = served === "" ? "Marvis" : served;
	const labelTitle = served === "" || model === void 0 ? "Marvis · 上游实际返回的模型" : `上游槽位 ${model.slot} · 实际返回 ${served}`;
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		className: CSS.root,
		ref: root,
		children: [
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
				className: CSS.modelLabel,
				title: labelTitle,
				children: label
			}),
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				className: open ? `${CSS.button} ${CSS.buttonOpen}` : CSS.button,
				"aria-label": "Marvis 状态",
				"aria-expanded": open,
				"aria-controls": open ? panelId : void 0,
				title: "Marvis · 账号与令牌额度",
				disabled: locked === true,
				onClick: () => setOpen((value) => !value),
				children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("img", {
					className: CSS.icon,
					src: MARVIS_ICON_DATA_URI,
					alt: "",
					"aria-hidden": "true"
				})
			}),
			open ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: CSS.panel,
				id: panelId,
				role: "dialog",
				"aria-label": "Marvis 状态",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: CSS.head,
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							className: CSS.title,
							children: "腾讯 Marvis"
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							className: CSS.close,
							"aria-label": "刷新",
							title: "刷新",
							disabled: busy,
							onClick: () => void load(),
							children: busy ? "…" : "↻"
						})]
					}),
					error !== void 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: CSS.error,
						children: error
					}) : null,
					status === void 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: CSS.loading,
						children: "读取中…"
					}) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: CSS.row,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: CSS.rowLabel,
								children: "账号"
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: CSS.rowValue,
								children: signedIn ? status.account !== void 0 && status.account !== "" ? status.account : "已登录" : "未登录"
							})]
						}),
						signedIn ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: CSS.row,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: CSS.rowLabel,
								children: "登录态"
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
								className: CSS.rowValue,
								children: ["剩余 ", humanLeft(left)]
							})]
						}) : null,
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: CSS.row,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: CSS.rowLabel,
								children: "令牌"
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								className: CSS.rowValue,
								children: wallet === void 0 ? "-" : `${fmt(wallet.availTokens)} / ${fmt(wallet.totalTokens)}`
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: CSS.modelBox,
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
									className: CSS.modelName,
									children: modelId ?? "未知模型"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
									className: CSS.modelMeta,
									children: model === void 0 ? `槽位 ${modelId === void 0 ? "-" : "未在上游实测到"}` : `槽位 ${model.slot}`
								}),
								model?.name !== void 0 && model.name !== model.id ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									className: CSS.modelMeta,
									children: ["上游实际返回 ", model.name]
								}) : null,
								model === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									className: CSS.modelMeta,
									children: [
										"上下文 ",
										formatWindow(model.contextWindow),
										" · 输出 ",
										formatWindow(model.maxTokens),
										model.supportsImages ? " · 图片" : "",
										model.reasoningEfforts.length > 0 ? ` · 推理 ${model.reasoningEfforts.join("/")}` : ""
									]
								})
							]
						}),
						signedIn ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
							className: CSS.hint,
							children: "未登录：到设置 → 插件 → Marvis 完成登录。"
						})
					] }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: CSS.foot,
						children: "直连腾讯 Marvis · 令牌额度按账号每日重置"
					})
				]
			}) : null
		]
	});
}
// src/client/index.tsx
const name = "dsh-marvis-connect-client";
const inject = ["slots"];
function apply(ctx) {
	const scope = ctx;
	try {
		scope.slots.inject("plugins.bundle.config", () => scope.slots.register({
			name: "plugins.bundle.config",
			key: "dsh-marvis-connect"
		}, () => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(MarvisCard, {})));
	} catch (error) {
		console.error("[dsh-marvis-connect] client card failed to load:", error);
	}
	try {
		scope.inject(["slots", "modelDirectories"], (inner) => {
			const directories = inner.modelDirectories;
			inner.slots.inject("conversation.input.right", () => inner.slots.register({
				name: "conversation.input.right",
				id: "dsh-marvis-connect:status",
				order: 110,
				inject: () => ({ ...directories === void 0 ? {} : { directoryFor: (sessionId) => directories.directoryFor(sessionId).store } })
			}, MarvisComposerBadge));
		});
	} catch (error) {
		console.error("[dsh-marvis-connect] composer badge failed to load:", error);
	}
}
exports.MarvisCard = MarvisCard;
exports.apply = apply;
exports.inject = inject;
exports.name = name;

    return module.exports;
  }
});
