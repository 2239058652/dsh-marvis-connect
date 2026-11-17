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
function humanLeft(ms) {
	if (ms <= 0) return "已过期";
	const hours = Math.floor(ms / 36e5);
	if (hours >= 24) return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
	const minutes = Math.floor(ms % 36e5 / 6e4);
	return hours > 0 ? `${hours} 小时 ${minutes} 分` : `${minutes} 分`;
}
function fmt(n) {
	return Number.isFinite(n) ? n.toLocaleString("en-US") : "0";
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
							children: ["剩余 ", humanLeft(left)]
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
						fmt(wallet.availTokens),
						" 可用 / 共 ",
						fmt(wallet.totalTokens)
					]
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: {
						fontSize: 12,
						color: C.labelSecondary
					},
					children: [
						"已用 ",
						fmt(wallet.usedTokens),
						wallet.frozenTokens > 0 && ` · 冻结 ${fmt(wallet.frozenTokens)}`,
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
						["blocked", "被拒绝时打散重试（推荐）"],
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
							title: dead ? `上游拒绝：${m.unavailable?.code} ${m.unavailable?.message ?? ""}` : m.declared !== void 0 && m.declared !== m.id ? `声明名 ${m.declared} → 上游实测 ${m.id}` : void 0,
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
								!dead && m.declared !== void 0 && m.declared !== m.id && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: {
										color: C.warn,
										fontSize: 11
									},
									children: "实测"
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
// src/client/index.tsx
const name = "dsh-marvis-connect-client";
const inject = ["slots"];
function apply(ctx) {
	try {
		ctx.slots.inject("plugins.bundle.config", () => ctx.slots.register({
			name: "plugins.bundle.config",
			key: "dsh-marvis-connect"
		}, () => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(MarvisCard, {})));
	} catch (error) {
		console.error("[dsh-marvis-connect] client card failed to load:", error);
	}
}
exports.MarvisCard = MarvisCard;
exports.apply = apply;
exports.inject = inject;
exports.name = name;

    return module.exports;
  }
});
