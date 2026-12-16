import { t as AssistantMessageEventStream } from "./event-stream-CSHUdS_Z.mjs";
import Schema from "@deepseek-ai/schemastery";
import { chmod, mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { createProvider } from "@earendil-works/pi-ai";
import { resolveImageAttachmentAccess, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import { createServer as createServer$1 } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
// src/auth.ts
/**
* 登录态存储。
*
* 登录态含 `accessToken` / `refreshToken`，是完整凭据 —— 文件按 0600 落盘，
* 只放在 `$DSH_HOME` 下，不进仓库、不进日志。
*
* 单号：只存一份。上游按 `(openid, guid, token)` 三元组校验，多号并存需要给每个号
* 分配独立的虚拟设备 guid，第一版不做。
*
* @module dsh-marvis-connect/auth
*/
/** DSH 数据目录 */
function dshHome() {
	return process.env.DSH_HOME ?? join(homedir(), ".dsh");
}
/** 登录态文件路径 */
function marvisAuthPath() {
	return join(dshHome(), ".marvis-auth.json");
}
var MarvisAuthStore = class {
	path;
	#cache;
	#loaded = false;
	constructor(path = marvisAuthPath()) {
		this.path = path;
	}
	/** 读一次并缓存；损坏或不存在返回 undefined */
	async load() {
		if (this.#loaded) return this.#cache;
		this.#loaded = true;
		try {
			const raw = await readFile(this.path, "utf8");
			const parsed = JSON.parse(raw);
			const ok = typeof parsed.openid === "string" && parsed.openid !== "" && typeof parsed.accessToken === "string" && parsed.accessToken !== "" && typeof parsed.guid === "string" && parsed.guid !== "";
			this.#cache = ok ? parsed : void 0;
		} catch {
			this.#cache = void 0;
		}
		return this.#cache;
	}
	/** 同步取缓存 —— 已经在 `load()` 之后调用时用，避免热路径上 await */
	peek() {
		return this.#cache;
	}
	async save(account) {
		const doc = {
			...account,
			savedAt: Date.now()
		};
		await mkdir(dirname(this.path), { recursive: true });
		await writeFile(this.path, JSON.stringify(doc, null, 2), {
			encoding: "utf8",
			mode: 384
		});
		await chmod(this.path, 384).catch(() => {});
		this.#cache = doc;
		this.#loaded = true;
	}
	/** 合并更新（续期用）—— 只给新字段会覆盖掉旧字段，所以必须展开 */
	async patch(fields) {
		const current = await this.load();
		if (current === void 0) return void 0;
		const next = {
			...current,
			...fields,
			savedAt: Date.now()
		};
		await this.save(next);
		return next;
	}
	async clear() {
		await rm(this.path, { force: true });
		this.#cache = void 0;
		this.#loaded = true;
	}
};
// src/model-store.ts
/**
* 模型禁用清单的落盘文件。
*
* **不放进 DSH 的 settings 文档**：那份文档的生命周期不由插件控制。实测
* `cordis.patch.yml` 被整体重写过一次，整条 entry 连同 `disabledModels` 一起消失，
* 插件于是按 schema 默认值挂载 —— 默认是空数组，语义正好是「全部启用」，
* 用户配好的禁用就这么静默没了，没有任何提示。
*
* 语义与之前一致：**空数组 = 全部启用**。
*
* @module dsh-marvis-connect/model-store
*/
/** 模型禁用清单文件。 */
function marvisModelsPath() {
	return join(dshHome(), ".marvis-models.json");
}
/** 原子写一个 JSON 文件（0600）。 */
async function writeJsonAtomic(path, value) {
	await mkdir(dirname(path), { recursive: true });
	const body = JSON.stringify(value, null, 2);
	const tmp = `${path}.${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`;
	try {
		await writeFile(tmp, body, { mode: 384 });
		await chmod(tmp, 384).catch(() => {});
		await rename(tmp, path);
	} catch {
		await unlink(tmp).catch(() => {});
		await writeFile(path, body, { mode: 384 });
	}
}
/** 去掉非字符串与空串，并按首次出现顺序去重。 */
function sanitize(ids) {
	if (!Array.isArray(ids)) return [];
	return [...new Set(ids.filter((id) => typeof id === "string" && id !== ""))];
}
/**
* 模型禁用清单（黑名单）。
*
* `blocked()` 必须同步返回：adapter 每次出网前同步过滤槽位，换成异步会让
* provider 注册后的第一次查询拿到空清单（= 全部启用），禁用形同虚设。
*/
var MarvisModelStore = class {
	path;
	/** 内存副本，`blocked()` 的同步来源。 */
	cached = [];
	loaded = false;
	/**
	* 文件是否存在过。
	*
	* 迁移判断只能看这个、不能看「清单是不是空的」：用户把模型全部重新启用后
	* 清单也是空的，按清单判断会让旧配置里的禁用下次启动又搬回来。
	*/
	found = false;
	/** 写盘串行：卡片连点开关会并发 save，共用一条队列才不会被后写覆盖。 */
	writeChain = Promise.resolve();
	constructor(path) {
		this.path = path;
	}
	/** 读一次盘填进内存。启动时调一次即可，之后再调是幂等的。 */
	async load() {
		if (this.loaded) return this.cached;
		let next;
		let found = false;
		try {
			next = sanitize(JSON.parse(await readFile(this.path, "utf8")).disabledModels);
			found = true;
		} catch {
			next = [];
		}
		if (!this.loaded) {
			this.cached = next;
			this.loaded = true;
			this.found = found;
		}
		return this.cached;
	}
	/**
	* 同步版 {@link load}。
	*
	* **必须在 `apply()` 里就调用**：卡片的路由在同一时刻注册，shim 却可能再过
	* 几百毫秒才 ready。这中间用户点一下开关，界面拿到的是空清单（= 全部启用），
	* 算出的「下一份清单」会把磁盘上已有的禁用整份覆盖掉 —— 实测复现过。
	*/
	loadSync() {
		if (this.loaded) return this.cached;
		let next;
		let found = false;
		try {
			next = sanitize(JSON.parse(readFileSync(this.path, "utf8")).disabledModels);
			found = true;
		} catch {
			next = [];
		}
		this.cached = next;
		this.loaded = true;
		this.found = found;
		return this.cached;
	}
	/** 清单文件是否已经存在（决定要不要跑一次性迁移）。 */
	hasFile() {
		return this.found;
	}
	/** 内存里的当前禁用清单（同步，给目录过滤用）。 */
	blocked() {
		return this.cached;
	}
	/** 写清单：先更新内存（下一次目录快照就生效），再落盘。 */
	async save(ids) {
		const next = sanitize(ids);
		this.cached = next;
		this.loaded = true;
		this.found = true;
		const body = {
			version: 1,
			disabledModels: next
		};
		const run = this.writeChain.then(() => writeJsonAtomic(this.path, body), () => writeJsonAtomic(this.path, body));
		this.writeChain = run.then(() => void 0, () => void 0);
		await run;
	}
};
// src/observed.ts
/**
* 实测结果 —— 记录每个槽位「上游实际跑的是什么模型」。
*
* 为什么需要它：
*
*   · 槽位名（`main-auto`）只是服务端的**路由槽**，真正跑哪个模型由服务端按账号决定。
*     同一个槽位，A 号可能是 `deepseek-v4-1-flash-261017`，B 号被换到某个旧快照，
*     而旧快照的名字**不固定**（出现过 `deepseek-v4-flash-ga-260731`、`deepseek-v4-flash-202605`）。
*   · 有的槽位在某个账号上根本不存在，上游回 `4130001 无效模型id`。
*
* 所以「显示名」不能写死 —— 只能跟着响应体里的 `model` 字段走。
* 这份缓存就是实测结果的落盘处：每次成功响应更新一次，卡片读它来显示。
*
* 存储位置：`$DSH_HOME/.marvis-observed.json`。**不含任何凭据**，只有槽位名和模型名。
*
* @module dsh-marvis-connect/observed
*/
function observedPath() {
	return join(dshHome(), ".marvis-observed.json");
}
/**
* 实测结果缓存。
*
* 全部是内存操作 + 异步落盘 —— 请求热路径上只读内存，不 await 磁盘。
*/
var ObservedStore = class {
	path;
	#data = {
		served: {},
		failed: {}
	};
	#loaded = false;
	#writing;
	#dirty = false;
	/** 上一次落盘失败的原因；成功后清空。给上层记日志用（不要静默吞掉） */
	lastWriteError;
	/** 落盘失败时的回调 */
	onWriteError;
	constructor(path = observedPath()) {
		this.path = path;
	}
	async load() {
		if (this.#loaded) return;
		this.#loaded = true;
		try {
			const raw = await readFile(this.path, "utf8");
			const parsed = JSON.parse(raw);
			this.#data = {
				served: typeof parsed.served === "object" && parsed.served !== null ? parsed.served : {},
				failed: typeof parsed.failed === "object" && parsed.failed !== null ? parsed.failed : {}
			};
		} catch {
			this.#data = {
				served: {},
				failed: {}
			};
		}
	}
	/** 同步读 —— 热路径用这个 */
	get() {
		return this.#data;
	}
	/** 某个槽位实测到的模型名；没测过返回 undefined */
	servedOf(slot) {
		return this.#data.served[slot]?.served;
	}
	/** 某个槽位最后一次失败记录；没失败过返回 undefined */
	failureOf(slot) {
		return this.#data.failed[slot];
	}
	/** 记一次成功：槽位 → 上游真实模型名 */
	noteServed(slot, served, now = Date.now()) {
		if (!slot || !served) return;
		const prev = this.#data.served[slot];
		if (prev?.served === served) {
			prev.at = now;
			return;
		}
		this.#data.served[slot] = {
			served,
			at: now
		};
		delete this.#data.failed[slot];
		this.#scheduleWrite();
	}
	/** 记一次失败（上游明确说这个模型不行时） */
	noteFailure(slot, code, message, now = Date.now()) {
		if (!slot) return;
		const prev = this.#data.failed[slot];
		if (prev?.code === code) {
			prev.at = now;
			return;
		}
		this.#data.failed[slot] = {
			code,
			message: message.slice(0, 200),
			at: now
		};
		delete this.#data.served[slot];
		this.#scheduleWrite();
	}
	/** 清空（重新登录时用） */
	async clear() {
		this.#data = {
			served: {},
			failed: {}
		};
		await this.#flush();
	}
	/**
	* 合并写：连续多次 note 只落一次盘。
	*
	* ⚠ `#writing` 必须在 flush **开始前**清掉，而不是 finally 里 ——
	*   否则 flush 进行中产生的新改动会被挂到那个已经开始的 promise 上，
	*   等它完成时新数据没被写进去。
	*/
	#scheduleWrite() {
		if (this.#writing !== void 0) {
			this.#dirty = true;
			return;
		}
		this.#dirty = true;
		this.#writing = (async () => {
			while (this.#dirty) {
				this.#dirty = false;
				await this.#flush();
			}
		})().finally(() => {
			this.#writing = void 0;
		});
	}
	async #flush() {
		try {
			await mkdir(dirname(this.path), { recursive: true });
			await writeFile(this.path, `${JSON.stringify(this.#data, null, 2)}\n`, "utf8");
			this.lastWriteError = void 0;
		} catch (err) {
			const message = String(err?.message ?? err);
			if (this.lastWriteError !== message) {
				this.lastWriteError = message;
				this.onWriteError?.(message);
			}
		}
	}
	/** 等落盘完成（测试用） */
	async flush() {
		while (this.#writing !== void 0 || this.#dirty) if (this.#writing !== void 0) await this.#writing;
		else if (this.#dirty) this.#scheduleWrite();
	}
};
// src/device.ts
/**
* 设备 guid。
*
* 上游按 `(openid, guid, token)` 三元组校验：token 与 guid 绑定，换掉 guid 会掉登录态。
*
* 来源优先级：
*   1. 注册表 `HKCU\SOFTWARE\Tencent\Marvis\Env\svid`（装了 Marvis 客户端才有）；
*   2. 用「本机机器名 + 用户名 + 随机盐」派生。
*
* ⚠ 为什么要盐（2026-11-18 实测）：
*   原本 `md5("机器名|用户名|marvis")` 是个**固定值** —— 换账号、重登、等一天，
*   算出来的 guid 一模一样。实测该 guid 一旦被上游标注，`/v1/chat/completions`
*   就恒定回 `403 4100404`（且 177ms 内拒绝，说明在边缘层就被拦，根本没进业务逻辑）；
*   而同一个 token 换一个随机 guid 立刻变成 `401 4100403`。
*   所以「换 guid」是唯一能让请求重新被受理的手段。
*
*   `~/.dsh/.marvis-device.json` 里存一个随机 seed，把机器身份变成「这台机器 + 这个安装」。
*   首次使用自动生成并落盘；删掉该文件即可再换一个身份（之后必须重新登录）。
*
* ⚠ guid 与 token 绑定：换 seed 之后旧的登录态会失效，必须重新登录。
*
* @module dsh-marvis-connect/device
*/
/** DSH 数据目录（与 auth.ts 保持一致；这里不 import 它是为了避免循环依赖） */
function dshHome$1() {
	return process.env.DSH_HOME ?? join(homedir(), ".dsh");
}
/** 设备 seed 文件路径 */
function marvisDevicePath() {
	return join(dshHome$1(), ".marvis-device.json");
}
let cachedSeed;
/**
* 读（或首次生成）本机 seed。
*
* ⚠ 失败一律回落到固定串：读不到文件时宁可继续用旧的派生值，也不要在热路径上抛错。
*/
function deviceSeed() {
	if (cachedSeed !== void 0) return cachedSeed;
	const path = marvisDevicePath();
	try {
		const raw = JSON.parse(readFileSync(path, "utf8"));
		if (typeof raw.seed === "string" && raw.seed !== "") {
			cachedSeed = raw.seed;
			return cachedSeed;
		}
	} catch {}
	const seed = randomUUID();
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify({ seed }, null, 2)}\n`, "utf8");
	} catch {}
	cachedSeed = seed;
	return seed;
}
/**
* 从本机身份 + 随机盐派生一个稳定的 32 位小写 hex 设备 guid。
*
* `salt` 可显式传入（测试用）；省略时读 `~/.dsh/.marvis-device.json`。
*/
function derivedDeviceGuid(salt = deviceSeed()) {
	const seed = `${hostname()}|${userInfo().username ?? ""}|${salt}|marvis`;
	return createHash("md5").update(seed).digest("hex");
}
/**
* 注册表里的 `svid`；读不到返回空串。
*
* ⚠ `reg` 的路径必须用 `String.raw`：JS 里 `\S` `\T` 是**无效转义**，反斜杠会被吃掉，
*   传给 reg 的路径变成 `HKCUSOFTWARETencentMarvisEnv` → 「无效参数」。
*
* ⚠ 必须显式 `stdio` 丢掉子进程的 stderr：没装 Marvis 时 `reg` 会往 stderr 写
*   「错误: 系统找不到指定的注册表值。」，中文 Windows 下是 GBK 编码，
*   漏到父进程终端会显示成一串 `����`。`catch` 只能拦住异常，拦不住已经写出去的 stderr。
*/
function registrySvid() {
	if (process.platform !== "win32") return "";
	try {
		const out = execFileSync("reg", [
			"query",
			String.raw`HKCU\SOFTWARE\Tencent\Marvis\Env`,
			"/v",
			"svid"
		], {
			encoding: "utf8",
			windowsHide: true,
			timeout: 3e3,
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			]
		});
		const m = /svid\s+REG_SZ\s+([0-9a-fA-F]{32})/.exec(out);
		return m ? m[1].toLowerCase() : "";
	} catch {
		return "";
	}
}
/** 当前设备 guid —— 有注册表用注册表，否则用派生值 */
function deviceGuid() {
	return registrySvid() || derivedDeviceGuid();
}
// src/constants.ts
/**
* 上游常量 —— 全部来自实测，不靠猜。
*
* Marvis 只有一个域，但有两套鉴权，**不能混**：
*
*   `/v1/chat/completions`   模型网关 → `Ual-Access-Openid/Access-Token/Login-Type/Guid`
*                                        + `Ual-Access-MarvisExt`（uskey 指纹）。**不要**签名。
*   `/v3/*`、`/marvis_client_login/*` 业务接口 → `md5(query + timestamp + accessKey + nonce)`。
*
* 把签名头加到模型网关上是错的：会从 403 风控变成 401 登录态过期（magpie-marvis 实测）。
*
* @module dsh-marvis-connect/constants
*/
/** 业务接口与登录端点基址 */
const BASE = "https://yybadaccess.3g.qq.com";
/** 推理 API 基址 —— pi-ai 的 baseURL，SDK 会拼成 `<baseURL>/chat/completions` */
const BASE_V1 = `${BASE}/v1`;
/** 上游 business id（请求头 `Ual-Access-Businessid`） */
const BUSINESS_ID = "marvis_client";
/**
* 业务接口签名用的 accessKey。
*
* 明文硬编码在 Marvis 渲染层里（`fpzkeTlcGLVP37qiOWd29MyaOqaJYxMi`），不是密钥。
*/
const ACCESS_KEY = "fpzkeTlcGLVP37qiOWd29MyaOqaJYxMi";
/** QQ 互联 / 微信开放平台 appid（登录用） */
const QQ_APP_ID = "1903794758";
const WX_APP_ID = "wxb650708317d56f88";
/** 登录回调基址（`redirect_uri` 固定在服务端，改不了） */
const OAUTH_REDIRECT = `${BASE}/marvis_client_login/marvis_oauth`;
/**
* 续期端点（POST）。
*
* `GET /v3/marvis_refresh_token` 是错的端点，恒定回 `-109`，续期从来没成功过。
* 真实端点是这个，body 为 `{userInfo:{openId,refreshToken,accessToken,loginType:"Marvis"}}`。
*/
const REFRESH_PATH = "/marvis_client_login/marvis_refresh_token";
/** 令牌钱包（业务接口，要签名） */
const WALLET_PATH = "/v3/marvis_get_wallet";
/** 用户昵称（业务接口，要签名；不走 `Ual-Access-Access-Token`） */
const USER_INFO_PATH = "/marvis_client/marvis_get_user_info";
/**
* 模型网关的 UA —— **必须是 Marvis agent 自己的**。
*
* 换成浏览器 UA 或自己的 UA 会被风控拦（4100404）。这不是伪装，是这个端点的准入条件。
*/
const CLIENT_UA = "AsyncOpenAI/Python 2.32.0";
/**
* 业务接口（`/v3/*`、登录）的浏览器 UA。
*
* 服务端按它识别调用方：普通 Chrome UA 会让 `marvis_oauth` 恒定回 `-109 RC_PARAMS_INVALID`。
*/
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Marvis/1.60.3300.408 Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36";
/** 上报给上游的 osVersion（照抄客户端） */
const OS_VERSION = "Windows-10-10.0.26200";
/** 上报给上游的 clientVersion（照抄客户端） */
const CLIENT_VERSION = "1.60.3300.765";
/**
* uskey 的固定前缀。
*
* 真实 uskey 由 Qimei SDK 本地算出，base64 后固定以此开头
* （Windows 是 `CsDVDCER`，macOS 是 `CiDVDCER`）。
*
* ⚠ 「服务端不校验内容」是 2026-10-01 的实测结论，而该上游的规则被证实会变
*   （首行身份句过滤 2026-11-17 当场翻转）。所以带上真实前缀以贴近客户端形态：
*   加它是零成本的，内容仍然是随机的，上游若真校验前缀也不至于被拒。
*/
const USKEY_PREFIX = "CsDVDCER";
// src/expiry.ts
/**
* 有效期归一 —— 只做一件事：把响应里的时间字段算成**绝对毫秒时间戳**。
*
* ⚠ 上游两条链路给的字段语义不同，混在一起判会错 60 倍：
*
*   | 字段 | 语义 | 实测值 |
*   |---|---|---|
*   | `access_token_expire_time` | **绝对**时间（10 位秒 / 13 位毫秒） | `1796545945` |
*   | `expires_in` | **相对**秒数 | QQ `2591962`（≈30 天）/ 微信 `7200`（**2 小时**） |
*
* 微信 token 只有 2 小时，按 30 天算就永远不会主动续期，到期后上游 401。
*
* @module dsh-marvis-connect/expiry
*/
/** 两个字段都没给时的兜底：30 天 */
const DEFAULT_TTL_MS = 2592e6;
/** 微信侧的 `expires_in` 只有 2 小时（实测 7200） */
const WX_TTL_MS = 72e5;
/**
* 按登录方式给兜底 TTL —— 微信 2 小时、QQ 30 天，差 360 倍，不能共用一个值。
*
* @param loginType `"1"` / `"2"` / `"QC"` / `"WX"`
*/
function ttlFor(loginType) {
	const s = String(loginType ?? "").toUpperCase();
	return s === "2" || s === "WX" || s === "WXAPP" ? WX_TTL_MS : DEFAULT_TTL_MS;
}
/**
* 把上游 `user_info` 算成绝对毫秒时间戳。
*
* 优先顺序：`access_token_expire_time`（绝对）→ `expires_in`（相对）→ `fallbackMs`。
*/
function expiresAtOf(info, opts = {}) {
	const fallbackMs = opts.fallbackMs ?? 2592e6;
	const now = opts.now ?? Date.now();
	const abs = Number(info?.access_token_expire_time ?? 0);
	if (Number.isFinite(abs) && abs > 0) return abs > 0xe8d4a51000 ? abs : abs * 1e3;
	const rel = Number(info?.expires_in ?? 0);
	if (Number.isFinite(rel) && rel > 0) return now + rel * 1e3;
	return now + fallbackMs;
}
// src/login.ts
/**
* 登录 —— QQ / 微信 OAuth 授权码换登录态。
*
* 上游只给两种登录：QQ（QC）和微信（WX），都是标准 OAuth2 授权码。
*
* ⚠ `redirect_uri` **改不了** —— 它固定在 Marvis 服务端，是 QQ 互联里预注册过的。
*   所以不能像别的插件那样起本地 loopback 收回调。实际流程是：
*   打开授权页 → 用户在 QQ/微信里确认 → 浏览器跳到那个 redirect_uri。
*   插件在自己的浏览器里（或由用户粘贴）拿到那次跳转的地址，取出 `code` + `state`，
*   再由 Node 带**设备 guid** 换一次登录态。
*
* ⚠⚠ 已实测的换取契约（别再凭猜测改）：
*   · 缺 `guid` → `-109 RC_PARAMS_INVALID`（参数检查在 code 校验之前）
*   · 带 guid 但 code 假/过期/已消费 → `-107 RC_NO_AUTH_ERR`
*   · 成功 → **302 + Set-Cookie**（不是 JSON）。所以必须 `redirect: "manual"`，
*     跟随 302 会把登录态丢掉。
*
* @module dsh-marvis-connect/login
*/
/**
* 拼授权页地址。
*
* @param loginType `QC` 或 `WX`
* @param guid 设备 guid（微信的 state 就是它）
*/
function authorizeUrl(loginType, guid) {
	if (loginType === "WX") return `https://open.weixin.qq.com/connect/qrconnect?${new URLSearchParams({
		appid: WX_APP_ID,
		redirect_uri: `${OAUTH_REDIRECT}?login_type=${loginType}`,
		response_type: "code",
		scope: "snsapi_login",
		state: guid
	})}`;
	return `https://graph.qq.com/oauth2.0/authorize?${new URLSearchParams({
		which: "Login",
		display: "pc",
		response_type: "code",
		client_id: QQ_APP_ID,
		redirect_uri: `${OAUTH_REDIRECT}?login_type=${loginType}`,
		state: String(Math.random() * 100)
	})}`;
}
/**
* 从用户粘贴的内容里抠出授权码。
*
* 支持：纯 code / 完整回调 URL / 整段 JSON 里的 code 字段。
*/
function extractCode(input) {
	const s = String(input ?? "").trim();
	if (!s) return null;
	try {
		const c = new URL(s).searchParams.get("code");
		if (c) return c;
	} catch {}
	if (s.startsWith("{")) try {
		const j = JSON.parse(s);
		const c = j?.code ?? (j?.user_info)?.code;
		if (typeof c === "string" && c.length > 4) return c;
	} catch {}
	const m = /(?:^|[?&])code=([^&\s]+)/.exec(s);
	if (m) return decodeURIComponent(m[1]);
	if (/^[A-Za-z0-9_-]{8,}$/.test(s)) return s;
	return null;
}
/**
* 从回调地址里取 `state`。
*
* ⚠ 必须按**字符串**原样保留：QQ 的 state 是 `31.1177412` 这种小数，
*   转成数字再转回字符串会变形，服务端比对就不过。
*/
function stateOf(callbackUrl) {
	try {
		return new URL(String(callbackUrl)).searchParams.get("state") ?? "";
	} catch {
		const m = /[?&]state=([^&\s#]+)/.exec(String(callbackUrl ?? ""));
		return m ? m[1] : "";
	}
}
/**
* 把响应头里的 `Set-Cookie` 拆成 `name -> value`（同名只留第一个）。
*
* ⚠ 不能 `headers.get('set-cookie')` 再 `split(',')` —— `Expires=Wed, 01 Jan…`
*   里的那个逗号会把一条 cookie 劈成两半。
*/
function parseSetCookies(headers) {
	const lines = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : String(headers.get("set-cookie") ?? "").split(/,(?=\s*[^;=]+=)/).filter(Boolean);
	const jar = /* @__PURE__ */ new Map();
	for (const line of lines) {
		const pair = String(line).split(";")[0];
		const i = pair.indexOf("=");
		if (i <= 0) continue;
		const name = pair.slice(0, i).trim();
		const value = pair.slice(i + 1).trim();
		if (!name || jar.has(name)) continue;
		jar.set(name, value);
	}
	return jar;
}
/** `login_type`（QC / WX）→ `Ual-Access-Login-Type` 的取值：QC = 1、WX = 2 */
function loginTypeCode(raw) {
	const s = String(raw ?? "");
	if (s === "2") return "2";
	return /^WX/i.test(s) ? "2" : "1";
}
/**
* 302 的 `Set-Cookie` 集合 → 账号形状。
*
* 官方换取**成功**时回的是 302 + 这一串 cookie（实测），**没有 JSON**：
*   openid / accesstoken / refreshtoken / logintype / nickname / head_img_url /
*   access_token_expire_time / appid / scope / is_locked
*
* 缺 `openid` 或 `accesstoken` 就不算成功 —— 风控页同样回 302，但塞的是别的 cookie。
*/
function accountFromCookies(jar, opts = {}) {
	const openid = jar.get("openid");
	const accessToken = jar.get("accesstoken") ?? jar.get("access_token");
	if (!openid || !accessToken) return null;
	const expire = jar.get("access_token_expire_time");
	const typeCode = loginTypeCode(jar.get("logintype") || opts.loginType || "");
	return {
		openid,
		accessToken,
		refreshToken: jar.get("refreshtoken") || void 0,
		nickname: jar.get("nickname") ? safeDecode$1(jar.get("nickname")) : void 0,
		avatar: jar.get("head_img_url") ? safeDecode$1(jar.get("head_img_url")) : void 0,
		loginType: typeCode,
		expiresAt: expiresAtOf({ access_token_expire_time: expire }, { fallbackMs: ttlFor(typeCode) }),
		guid: opts.guid ?? "",
		appid: jar.get("appid"),
		scope: jar.get("scope"),
		isLocked: /^(1|true|yes)$/i.test(jar.get("is_locked") ?? "")
	};
}
function safeDecode$1(s) {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
}
/**
* 换登录态失败时的两个死码 —— **都不是「账号错」**。
*
*   `-109 RC_PARAMS_INVALID` 参数检查没通过（最常见是缺 guid）。
*        参数检查发生在 code 校验之前，所以**不能**从 -109 反推 code 是否过期。
*   `-107` 参数已通过，认证/会话校验失败（code 无效、已过期或已被消费）。
*/
function loginError(errCode, msg) {
	const code = Number(errCode);
	return /* @__PURE__ */ new Error(`登录失败（code=${String(errCode)}）：${msg}${code === -109 ? "（-109 RC_PARAMS_INVALID：请求参数检查未通过 —— 最常见是缺设备 guid。参数检查在 code 校验之前，不能据此判断 code 是否过期）" : code === -107 ? "（-107：参数已通过，认证/会话校验失败 —— code 无效、已过期或已被消费。请重新走一遍登录）" : ""}`);
}
/**
* 用授权码换登录态。
*
* ⚠ 必须 `redirect: "manual"`：跟着 302 跳过去只会落到「正在完成授权…」的落地页，
*   登录态（那串 Set-Cookie）就丢了。
* ⚠ 这里**不要**复用 `businessHeaders()`：`Ual-Access-*` 签名头会让 WAF 直接 400。
*   `Ual-Access-Guid` 是唯一必须的 `Ual-` 头，且它不是签名，只是设备标识。
*/
async function exchangeCode(code, loginType, guid, state) {
	if (!code) throw new Error("换取登录态失败：没有授权码。请重新走一遍登录。");
	if (!guid) throw new Error("换取登录态失败：缺少设备 guid（请求头 Ual-Access-Guid）。不带它服务端一律 -109。");
	const params = {
		login_type: loginType,
		code
	};
	if (state) params.state = String(state);
	const url = `${OAUTH_REDIRECT}?${new URLSearchParams(params).toString()}`;
	const res = await fetch(url, {
		method: "GET",
		redirect: "manual",
		headers: {
			Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
			"User-Agent": BROWSER_UA,
			"Ual-Access-Guid": guid
		},
		signal: AbortSignal.timeout(3e4)
	});
	const fromCookie = accountFromCookies(parseSetCookies(res.headers), {
		loginType,
		guid
	});
	if (fromCookie) return fromCookie;
	if (res.status >= 300 && res.status < 400) {
		const to = res.headers.get("location") ?? "";
		throw new Error(`登录失败：服务端返回 ${res.status}，但没有下发登录 Cookie（Location=${to || "空"}）。请重新走一遍登录。`);
	}
	const text = await res.text();
	let body;
	try {
		body = JSON.parse(text);
	} catch {
		throw new Error(`登录接口返回的既不是 302 + Cookie 也不是 JSON（HTTP ${res.status}）：${text.slice(0, 200) || "空响应"}`);
	}
	const info = body?.user_info ?? body?.data ?? body;
	const accessToken = String(info?.access_token ?? info?.accessToken ?? "");
	const openid = String(info?.openid ?? info?.openId ?? info?.open_id ?? "");
	const biz = Number(body?.code ?? 0);
	if (accessToken && openid && (biz === 0 || Number.isNaN(biz))) {
		const typeCode = loginTypeCode(info?.login_type ?? loginType);
		return {
			openid,
			accessToken,
			refreshToken: info?.refresh_token ? String(info.refresh_token) : void 0,
			nickname: info?.nick_name ? safeDecode$1(String(info.nick_name)) : void 0,
			avatar: info?.head_img_url ? safeDecode$1(String(info.head_img_url)) : void 0,
			loginType: typeCode,
			expiresAt: expiresAtOf(info, { fallbackMs: ttlFor(typeCode) }),
			guid
		};
	}
	throw loginError(biz || res.status, String(body?.msg ?? "未返回 access_token / openid"));
}
// src/browser.ts
/**
* 隔离浏览器登录 —— 起一个一次性 Chromium，用户在里面授权，从 CDP 抓回调 URL。
*
* 为什么不用系统默认浏览器：
*   · **隔离**：一次性 user-data-dir，不碰用户日常浏览器的 Cookie / 扩展 / 同步；
*   · QQ / 微信 的授权页对「刚打开的、没有历史的」窗口更宽容。
*
* ═══ 回调怎么抓 ═══════════════════════════════════════════════════
*
* `marvis_oauth` 的成功形态是 **302 + Set-Cookie**，换取要求带**设备 guid**。
*   · 缺 guid → `-109 RC_PARAMS_INVALID`；
*   · 带 guid 但 code 已被消费 → `-107 RC_NO_AUTH_ERR`。
*
* 所以在 **Request 阶段**就把回调停住：不让浏览器把 code 用掉，
* 交给 Node 带 guid 换唯一那一次。
*
* ⚠ 所有钩子必须在 `Page.navigate` **之前**装好，否则首次请求漏过去，拦截永远不触发
*   （先开 `about:blank` 就是为了这个）。
*
* ⚠ 本模块不依赖任何第三方包；Node 22+ 的全局 WebSocket 足够。
* ⚠ 只读页面 URL，不读 Cookie、不注入脚本；窗口关闭后临时 profile 会被删掉。
*
* 设计来自 [MYCF711/magpie-marvis](https://github.com/MYCF711/magpie-marvis) 的
* `src/marvis/browser.mjs`（MIT），按本插件需要裁剪。
*
* @module dsh-marvis-connect/browser
*/
/** 候选浏览器可执行文件名（Windows 优先查注册表 App Paths） */
const WIN_EXES = [
	"chrome.exe",
	"msedge.exe",
	"360ChromeX.exe",
	"360chrome.exe",
	"QQBrowser.exe",
	"Brave.exe"
];
/** 回调端点的路径片段 —— 「这是不是回调」的兜底判据 */
const CALLBACK_PATH = "marvis_client_login/marvis_oauth";
/** 默认拦截模式：CDP 的 `urlPattern`（`*` = 任意长度） */
const DEFAULT_CALLBACK_PATTERN = "*marvis_oauth*";
/**
* 静态完成页 —— 回调被拦下后由 CDP 合成一个响应喂给浏览器。
*
* 不能 continue 让浏览器真发出去（那样服务端就把 code 消费了）。
* 真正的换取在 Node 里做，正文不参与解析。
*/
const COMPLETE_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>授权完成</title>
<style>
  html,body{margin:0;height:100%;background:#f6f7f9;color:#1a1a1a;
    font:16px/1.6 "Segoe UI","Microsoft YaHei",system-ui,sans-serif}
  .wrap{height:100%;display:flex;align-items:center;justify-content:center}
  .card{background:#fff;border:1px solid #e6e8eb;border-radius:14px;padding:36px 44px;
    box-shadow:0 12px 32px rgba(0,0,0,.06);text-align:center;max-width:420px}
  .tick{font-size:44px;line-height:1}
  h1{font-size:20px;margin:14px 0 8px;font-weight:600}
  p{margin:6px 0;color:#4b5563;font-size:14px}
  .muted{color:#9aa2ae;font-size:13px;margin-top:18px}
</style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="tick">✓</div>
      <h1>授权完成</h1>
      <p>已拿到授权码，正在换取登录态…</p>
      <p class="muted">这个窗口会自动关闭，请回到 DSH 查看结果。</p>
    </div>
  </div>
</body>
</html>`;
/** 把监听器塞给 WebSocket（Node 的类型签名要 EventListener，这里只做形状转换） */
function asListener(fn) {
	return (event) => fn(event);
}
/** Windows 注册表 App Paths 查浏览器；查不到返回空串 */
function registryAppPath(exe) {
	if (process.platform !== "win32") return "";
	for (const root of ["HKCU", "HKLM"]) for (const tail of [`SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`, `SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`]) try {
		const path = execFileSync("reg", [
			"query",
			`${root}\\${tail}`,
			"/ve"
		], {
			encoding: "utf8",
			timeout: 5e3,
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			]
		}).split("\n").find((l) => /REG_SZ/i.test(l))?.split("REG_SZ")[1]?.trim();
		if (path && existsSync(path)) return path;
	} catch {}
	return "";
}
/** 候选浏览器（按优先级） */
function browserCandidates() {
	const list = [];
	const add = (name, path) => {
		if (path) list.push({
			name,
			path
		});
	};
	if (process.platform === "win32") {
		for (const exe of WIN_EXES) {
			const fromRegistry = registryAppPath(exe);
			if (fromRegistry) add(exe.replace(/\.exe$/i, ""), fromRegistry);
		}
		const pf = process.env.ProgramFiles ?? "C:\\Program Files";
		const pf86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
		const local = process.env.LOCALAPPDATA ?? "";
		add("Chrome", join(pf, "Google", "Chrome", "Application", "chrome.exe"));
		add("Chrome", join(pf86, "Google", "Chrome", "Application", "chrome.exe"));
		add("Chrome", join(local, "Google", "Chrome", "Application", "chrome.exe"));
		add("Edge", join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"));
		add("Edge", join(pf, "Microsoft", "Edge", "Application", "msedge.exe"));
	} else if (process.platform === "darwin") {
		add("Chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
		add("Edge", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
	} else {
		add("Chrome", "/usr/bin/google-chrome");
		add("Chromium", "/usr/bin/chromium");
		add("Edge", "/usr/bin/microsoft-edge");
	}
	const seen = /* @__PURE__ */ new Set();
	return list.filter((x) => {
		const key = x.path.toLowerCase();
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}
let cached;
/** 第一个真实存在的候选；没有返回 null（结果进程内缓存，避免每次登录重查注册表） */
function findBrowser() {
	if (cached !== void 0) return cached;
	cached = browserCandidates().find((b) => existsSync(b.path)) ?? null;
	return cached;
}
async function freePort() {
	return new Promise((resolve, reject) => {
		const srv = createServer();
		srv.unref();
		srv.on("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			const port = addr !== null && typeof addr === "object" ? addr.port : 0;
			srv.close(() => resolve(port));
		});
	});
}
async function getJson(url, timeoutMs = 3e3) {
	const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return res.json();
}
/**
* 这个 URL 是不是登录回调？
*
* 先按调用方给的判据认；不中再按「路径 + 带 code」兜底。
* ⚠ 授权页自己的地址里也带 `marvis_oauth` 字样（`redirect_uri` 被百分号编码），
*   所以不能用「包含 marvis_oauth」当判据，必须看未编码的路径片段。
*/
function isCallbackUrl(url, matcher) {
	const u = String(url ?? "");
	if (!u) return false;
	if (matcher && matcher.test(u)) return true;
	if (!u.includes(CALLBACK_PATH)) return false;
	try {
		const params = new URL(u).searchParams;
		return params.has("code") || params.has("error") || params.has("error_description");
	} catch {
		return false;
	}
}
/**
* 打开受控浏览器，在**请求阶段**拦下登录回调，返回那个回调地址。
*/
async function openIsolatedLogin(options) {
	const { browser, url, pattern = DEFAULT_CALLBACK_PATTERN } = options;
	const timeoutMs = options.timeoutMs ?? 3e5;
	const settleMs = options.settleMs ?? 700;
	const signal = options.signal;
	if (!browser?.path) throw new Error("没有找到可用的 Chromium 内核浏览器（Chrome / Edge）");
	const profile = mkdtempSync(join(tmpdir(), "dsh-marvis-login-"));
	const port = await freePort();
	const child = spawn(browser.path, [
		`--remote-debugging-port=${port}`,
		`--user-data-dir=${profile}`,
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-extensions",
		"--disable-background-networking",
		"--disable-sync",
		"--exclude-switches=enable-automation",
		`--user-agent=${BROWSER_UA}`,
		"--lang=zh-CN",
		"about:blank"
	], {
		stdio: "ignore",
		windowsHide: false
	});
	const cleanup = () => {
		try {
			child.kill();
		} catch {}
		try {
			rmSync(profile, {
				recursive: true,
				force: true
			});
		} catch {}
	};
	const deadline = Date.now() + timeoutMs;
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	try {
		let pageWs = "";
		while (Date.now() < deadline) {
			if (signal?.aborted) throw new Error("登录已取消");
			try {
				pageWs = (await getJson(`http://127.0.0.1:${port}/json/list`, 1e3)).find((p) => p.type === "page" && p.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? "";
				if (pageWs) break;
			} catch {}
			await sleep(300);
		}
		if (!pageWs) throw new Error("受控浏览器没有打开调试端口（可能被安全软件拦截）。请换一个 Chromium 内核浏览器，或改用「粘贴回调地址」。");
		const ws = new WebSocket(pageWs);
		await new Promise((resolve, reject) => {
			ws.addEventListener("open", () => resolve(), { once: true });
			ws.addEventListener("error", () => reject(/* @__PURE__ */ new Error("CDP WebSocket 连不上")), { once: true });
		});
		let nextId = 0;
		const pending = /* @__PURE__ */ new Map();
		const send = (method, params = {}, cmdTimeout = 1e4) => new Promise((resolve, reject) => {
			const id = ++nextId;
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(/* @__PURE__ */ new Error(`CDP ${method} 超时`));
			}, cmdTimeout);
			timer.unref?.();
			pending.set(id, {
				resolve,
				reject,
				timer
			});
			try {
				ws.send(JSON.stringify({
					id,
					method,
					params
				}));
			} catch (err) {
				clearTimeout(timer);
				pending.delete(id);
				reject(err);
			}
		});
		/**
		* 拦到的回调。
		*
		* ⚠ 类型必须写成可变对象、并且用 `let` —— TS 会对「内层闭包赋值、外层读取」的
		*   变量做流分析；若写成 `let hit: X | null = null`，外层读到的地方会被收窄成 `null`
		*   （然后报 `Property 'url' does not exist on type 'never'`）。用持有对象的容器绕开。
		*/
		const state = { hit: null };
		const fulfill = (requestId) => send("Fetch.fulfillRequest", {
			requestId,
			responseCode: 200,
			responsePhrase: "OK",
			responseHeaders: [{
				name: "Content-Type",
				value: "text/html; charset=utf-8"
			}, {
				name: "Cache-Control",
				value: "no-store"
			}],
			body: Buffer.from(COMPLETE_PAGE, "utf8").toString("base64")
		});
		const onMessage = (event) => {
			let msg;
			try {
				msg = JSON.parse(String(event.data));
			} catch {
				return;
			}
			if (msg.id !== void 0) {
				const waiting = pending.get(msg.id);
				if (!waiting) return;
				pending.delete(msg.id);
				clearTimeout(waiting.timer);
				if (msg.error) waiting.reject(new Error(msg.error.message ?? "CDP error"));
				else waiting.resolve(msg.result);
				return;
			}
			if (msg.method === "Fetch.requestPaused") {
				const params = msg.params ?? {};
				const requestId = String(params.requestId ?? "");
				const u = String(params.request?.url ?? "");
				if (!requestId) return;
				if (!isCallbackUrl(u)) {
					send("Fetch.continueRequest", { requestId }).catch(() => {});
					return;
				}
				if (state.hit !== null) {
					fulfill(requestId).catch(() => {});
					return;
				}
				state.hit = {
					url: u,
					via: "fetch"
				};
				fulfill(requestId).catch(() => {});
				return;
			}
			if (msg.method === "Network.responseReceived" && !state.hit) {
				const params = msg.params ?? {};
				const kind = String(params.type ?? "");
				const response = params.response;
				const u = String(response?.url ?? "");
				if (u && isCallbackUrl(u) && (kind === "Document" || kind === "Fetch" || kind === "XHR")) state.hit = {
					url: u,
					via: "network"
				};
			}
		};
		const failPending = () => {
			for (const [id, waiting] of pending) {
				clearTimeout(waiting.timer);
				waiting.reject(/* @__PURE__ */ new Error("CDP 连接已关闭"));
				pending.delete(id);
			}
		};
		const onMessageListener = asListener(onMessage);
		ws.addEventListener("message", onMessageListener);
		ws.addEventListener("close", failPending);
		try {
			await send("Network.enable").catch(() => {});
			await send("Network.setUserAgentOverride", {
				userAgent: BROWSER_UA,
				acceptLanguage: "zh-CN,zh;q=0.9",
				platform: "Win32"
			}).catch(() => {});
			await send("Page.addScriptToEvaluateOnNewDocument", { source: "Object.defineProperty(navigator,'webdriver',{get:()=>undefined})" }).catch(() => {});
			const fetchArmed = await send("Fetch.enable", { patterns: [{
				urlPattern: pattern,
				requestStage: "Request"
			}] }).then(() => true).catch(() => false);
			await send("Page.navigate", { url }).catch(() => {});
			while (Date.now() < deadline) {
				if (signal?.aborted) throw new Error("登录已取消");
				if (state.hit) {
					if (settleMs > 0) await sleep(settleMs);
					return {
						url: state.hit.url,
						browser: browser.name,
						intercepted: state.hit.via === "fetch"
					};
				}
				await sleep(120);
			}
			throw new Error(`等了 ${Math.round(timeoutMs / 1e3)} 秒还没完成扫码授权。` + (fetchArmed ? "" : "（提示：这个浏览器不接受 CDP 请求拦截，换一个 Chromium 内核浏览器再试）") + "可以重新点一次登录，或改用「粘贴回调地址」。");
		} finally {
			ws.removeEventListener("message", onMessageListener);
			ws.removeEventListener("close", failPending);
			failPending();
			try {
				ws.close();
			} catch {}
		}
	} finally {
		cleanup();
	}
}
// src/protocol.ts
/**
* 请求头与签名。
*
* 两个上游，两套鉴权，**不能混**（混了会从 403 风控变成 401 登录态过期）。
*
* @module dsh-marvis-connect/protocol
*/
/**
* 现签一个 uskey。
*
* ⚠ 每次请求都必须重新生成 —— 上游只校验「每请求唯一」。
*   这是本地调用，毫秒级，不联网。
*
* ⚠ 前缀是真实客户端的固定值（`CsDVDCER`），后面跟随机字节：
*   内容仍然每请求不同，但整体形态与 Qimei SDK 生成的一致。
*/
function localUskey() {
	return USKEY_PREFIX + randomBytes(376).toString("base64");
}
/**
* `Ual-Access-MarvisExt` 的值。
*
* 字段照抄 Marvis agent 的 `build_llm_auth_headers`。
* ⚠ 序列化不能有空格：服务端按原文字符串校验。
* ⚠ 2026-11-18 实测：`qimei36` / `clientPlatform` / `clientPlatformVersion` 三项
*   真实客户端都会发，配合真 uskey 才能过风控（见 `uskey.ts`）。
*/
function marvisExt(acct, extra = {}) {
	const base = {
		osVersion: OS_VERSION,
		guid: acct.guid,
		uskey: extra.uskey ?? localUskey(),
		nonce: extra.nonce ?? randomUUID(),
		reqScene: extra.reqScene ?? 1,
		taskType: "user",
		clientVersion: CLIENT_VERSION,
		isIoa: false
	};
	const out = {};
	if (extra.qimei36 !== void 0 && extra.qimei36 !== "") out.qimei36 = extra.qimei36;
	Object.assign(out, base);
	if (extra.clientPlatform !== void 0) out.clientPlatform = extra.clientPlatform;
	if (extra.clientPlatformVersion !== void 0) out.clientPlatformVersion = extra.clientPlatformVersion;
	return JSON.stringify(out);
}
/**
* 模型网关的完整请求头。
*
* 不要复用 `businessHeaders()`：`Ual-Access-*` 签名头会让 WAF 直接 400。
*
* ⚠ 2026-11-18 实测：`login-type` 真实客户端发的是 **`6`**（旧版发的是 `1`）。
*   `ual-access-requestid` / `marvis-conversation-id` / `marvis-response-id` /
*   `marvis-scene` / `marvis-agenttag` 五项必须与 uskey 的 `bus_info` 一致。
*/
function llmHeaders(acct, opts = {}) {
	const requestId = opts.requestId ?? opts.responseId ?? "";
	const headers = {
		Accept: "application/json",
		"Content-Type": "application/json",
		"User-Agent": CLIENT_UA,
		"X-Stainless-Lang": "python",
		"X-Stainless-Package-Version": "2.32.0",
		"X-Stainless-OS": "Windows",
		"X-Stainless-Arch": "other:amd64",
		"X-Stainless-Runtime": "CPython",
		"X-Stainless-Runtime-Version": "3.11.9",
		"X-Stainless-Async": "async:asyncio",
		"X-Stainless-Raw-Response": "true",
		"X-Stainless-Retry-Count": "0",
		"X-Stainless-Read-Timeout": "600.0",
		Authorization: "Bearer placeholder",
		"Ual-Access-Openid": acct.openid,
		"Ual-Access-Access-Token": acct.accessToken,
		"Ual-Access-Login-Type": acct.loginType ?? "6",
		"Ual-Access-Guid": acct.guid,
		"Marvis-AgentTag": opts.agentTag ?? "main",
		"Marvis-Conversation-ID": opts.conversationId ?? "",
		"Marvis-Response-ID": opts.responseId ?? "",
		"Marvis-Scene": opts.scene ?? "agent_chat",
		"Marvis-Protocol-Version": "1000",
		"X-Device-GUID": acct.guid,
		"Ual-Access-MarvisExt": marvisExt(acct, {
			...opts.ext ?? {},
			...opts.ext?.reqScene === void 0 && opts.scene !== void 0 ? { reqScene: opts.scene === "agent_chat" ? 0 : 1 } : {}
		})
	};
	if (requestId !== "") headers["Ual-Access-Requestid"] = requestId;
	return headers;
}
/**
* `/v3/*` 与 `/marvis_client_login/*` 的签名：`md5(query + timestamp + accessKey + nonce)`。
*
* @param query 签名原文 —— GET 是查询串（不含 `?`），POST 是 JSON body
*/
function ualSignature(query, timestamp, nonce) {
	return createHash("md5").update(query + timestamp + ACCESS_KEY + nonce).digest("hex");
}
/** `ua1Signature` 生成一次签名所需的随机 nonce（4 位数字） */
function newNonce() {
	return String(1e3 + Math.floor(Math.random() * 9e3));
}
/**
* 业务接口的完整请求头。
*
* @param query 签名原文 —— GET 是查询串（不含 `?`），POST 是 JSON body
*/
function businessHeaders(acct, opts) {
	const timestamp = String(Date.now());
	const nonce = newNonce();
	return {
		Accept: "*/*",
		"Content-Type": "application/json; charset=utf-8",
		"User-Agent": BROWSER_UA,
		"Ual-Access-Businessid": BUSINESS_ID,
		"Ual-Access-Timestamp": timestamp,
		"Ual-Access-Nonce": nonce,
		"Ual-Access-Signature": ualSignature(opts.query, timestamp, nonce),
		"Ual-Access-Guid": acct.guid,
		"Ual-Access-Access-Token": acct.accessToken,
		"Ual-Access-Login-Type": acct.loginType,
		"Ual-Access-Openid": acct.openid
	};
}
// src/upstream.ts
/**
* 业务接口：令牌钱包、用户昵称。
*
* 都是 `/v3/*` 或 `/marvis_client/*`，**要签名**（`businessHeaders`），
* 但**不带**模型网关那套 `Ual-Access-Access-Token` —— 带了反而 500。
*
* @module dsh-marvis-connect/upstream
*/
function toNumber(value) {
	const n = Number(value ?? 0);
	return Number.isFinite(n) ? n : 0;
}
/**
* 读令牌钱包 `POST /v3/marvis_get_wallet`。
*
* 响应形如 `{ data: { total_tokens, used_tokens, frozen_tokens, avail_tokens, total_cost, status } }`。
* 上游不返回重置时间，卡片上的「下一个重置」按北京时间每天 0 点推算。
*/
async function fetchWallet(acct) {
	const body = "{}";
	const res = await fetch(`${BASE}${WALLET_PATH}`, {
		method: "POST",
		headers: businessHeaders(acct, {
			query: body,
			method: "POST"
		}),
		body,
		signal: AbortSignal.timeout(15e3)
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`读取令牌钱包失败（HTTP ${res.status}）：${text.slice(0, 200)}`);
	let json;
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error(`令牌钱包返回的不是 JSON：${text.slice(0, 200)}`);
	}
	const data = json?.data ?? json;
	if (!data || typeof data !== "object") throw new Error(`令牌钱包返回体没有 data：${text.slice(0, 200)}`);
	const total = toNumber(data.total_tokens);
	const used = toNumber(data.used_tokens);
	return {
		totalTokens: total,
		usedTokens: used,
		availTokens: toNumber(data.avail_tokens ?? Math.max(0, total - used)),
		frozenTokens: toNumber(data.frozen_tokens),
		status: data.status === void 0 ? void 0 : String(data.status)
	};
}
function rawLoginType(loginType) {
	return loginType === "2" ? "WX" : "QC";
}
function safeDecode(s) {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
}
/**
* 取昵称 / 头像 `POST /marvis_client/marvis_get_user_info`。
*
* ⚠ 这条**不能**用 `businessHeaders()` 那套（带 `Ual-Access-Access-Token` 会 500），
*   也不能用 GET（GET + `Ual-Access-*` 三个头 → WAF 403）。
*   实际可用的形状是：只带签名三件套，身份放在 body 的 `userInfo` 里。
*
* 拿不到就返回 null —— 绝不编造账号名。
*/
async function fetchUserProfile(acct, opts = {}) {
	if (!acct.openid || !acct.accessToken || !acct.guid) return null;
	const body = JSON.stringify({ userInfo: {
		openId: acct.openid,
		accessToken: acct.accessToken,
		refreshToken: String(acct.refreshToken ?? ""),
		loginType: rawLoginType(acct.loginType),
		guid: acct.guid
	} });
	const timestamp = String(Date.now());
	const nonce = newNonce();
	let res;
	try {
		res = await fetch(`${BASE}${USER_INFO_PATH}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				Accept: "application/json",
				"Ual-Access-Businessid": "marvis_client",
				"Ual-Access-Timestamp": timestamp,
				"Ual-Access-Nonce": nonce,
				"Ual-Access-Signature": ualSignature(body, timestamp, nonce)
			},
			body,
			signal: opts.signal ?? AbortSignal.timeout(1e4)
		});
	} catch {
		return null;
	}
	let json;
	try {
		json = await res.json();
	} catch {
		return null;
	}
	if (Number(json?.ret ?? -1) !== 0 || !json?.nick_name) return null;
	const nickname = safeDecode(String(json.nick_name)).trim();
	if (!nickname) return null;
	const avatar = json.head_img_url ? safeDecode(String(json.head_img_url)) : "";
	return {
		nickname,
		...avatar ? { avatar } : {}
	};
}
/**
* 额度重置时间：Marvis 令牌额度**按北京时间每天 0 点**重置。
*
* ⚠ 上游 `/v3/marvis_get_wallet` **不返回**重置时间，这里按固定规则推算。
*   规则若变，只改这一个函数。
*/
function nextResetAt(now = /* @__PURE__ */ new Date()) {
	const CN_OFFSET_MS = 288e5;
	const cn = new Date(now.getTime() + CN_OFFSET_MS);
	const todayMidnightCn = Date.UTC(cn.getUTCFullYear(), cn.getUTCMonth(), cn.getUTCDate()) - CN_OFFSET_MS;
	return now.getTime() < todayMidnightCn ? todayMidnightCn : todayMidnightCn + 864e5;
}
// src/catalog.ts
/** 默认输出上限（Marvis 的 default 槽位写的是 32000） */
const DEFAULT_OUTPUT = 32e3;
/**
* 静态模型表。
*
* ⚠ 2026-11-18 按实测重写。名字一律取**响应体里的 `model` 字段**
*   （那是真实模型名）；响应头的 `marvis-actual-model` 是腾讯内部的
*   槽位代号（如 `deepseek-v4.1-flash-external`），不能拿来当显示名。
*
* 实测结果（`body` / `marvis-actual-model` / `marvis-routed-model`）：
*
*   main-auto                 default                       / server:289638
*                             / 路由到 qwen-finetune-Dpo-1020
*   deepseek-v4-pro-external  deepseek-v4-1-flash-261017    / deepseek-v4.1-flash-external
*   hy3-preview-agent         deepseek-v4-flash-ga-260731   / deepseek-v4-flash-volcengine
*   hy3-preview-agent-real    hy3                           / hy3
*   hunyuan-turbos-vision     HY-Vision-2.0-instruct        / 同名
*   hy4                       hy4                           / hy4
*
* 其他约束：
*  - 上下文窗口按 1M 声明：实测 `main-auto` 发 190,511 tokens 仍返回 200。
*  - 已下线（回 `4130001 无效模型id`）的槽位不再列表：`claude-sonnet-4-6`、
*    `claude-opus-4-6`、`gpt-5.4`。
*/
const TABLE = [
	{
		slot: "main-auto",
		name: "Marvis 智能路由",
		contextWindow: 1e6,
		maxTokens: DEFAULT_OUTPUT,
		supportsImages: true,
		efforts: [
			"low",
			"high",
			"max"
		]
	},
	{
		slot: "deepseek-v4-pro-external",
		name: "deepseek-v4-1-flash-261017",
		contextWindow: 1e6,
		maxTokens: DEFAULT_OUTPUT,
		supportsImages: true,
		efforts: [
			"low",
			"high",
			"max"
		]
	},
	{
		slot: "hy3-preview-agent",
		name: "deepseek-v4-flash-ga-260731",
		contextWindow: 1e6,
		maxTokens: DEFAULT_OUTPUT,
		supportsImages: false,
		efforts: [
			"low",
			"high",
			"max"
		]
	},
	{
		slot: "hy3-preview-agent-real",
		name: "hy3",
		contextWindow: 1e6,
		maxTokens: DEFAULT_OUTPUT,
		supportsImages: false,
		efforts: [
			"low",
			"high",
			"max"
		]
	},
	{
		slot: "hunyuan-turbos-vision",
		name: "HY-Vision-2.0-instruct",
		contextWindow: 32e3,
		maxTokens: DEFAULT_OUTPUT,
		supportsImages: true,
		efforts: []
	},
	{
		slot: "hy4",
		name: "hy4",
		contextWindow: 1e6,
		maxTokens: DEFAULT_OUTPUT,
		supportsImages: true,
		efforts: [
			"low",
			"high",
			"max"
		]
	}
];
/** 全部槽位（展示顺序即此顺序） */
function allSlots() {
	return TABLE;
}
TABLE[0].name;
/**
* 把静态表与实测结果合并成「当前有效」的槽位列表。
*
* ⚠ 显示名**不跟随**上游：槽位只是服务端的路由槽，实测名只写进 `served`
*   供界面当副标题显示。理由见 `ResolvedSlot.name`。
*
* @param served 槽位名 → 上游实测到的模型名
* @param failed 槽位名 → 最后一次失败记录
*/
function resolveSlots(served, failed) {
	return TABLE.map((slot) => {
		const hit = served[slot.slot]?.served;
		const fail = failed[slot.slot];
		return {
			...slot,
			name: slot.name,
			declared: slot.name,
			...hit === void 0 ? {} : { served: hit },
			observed: hit !== void 0,
			...fail === void 0 ? {} : { failure: {
				code: fail.code,
				message: fail.message
			} }
		};
	});
}
// src/web.ts
const MARVIS_STATUS_PATH = "/api/marvis/status";
const MARVIS_LOGIN_PATH = "/api/marvis/login";
const MARVIS_EXCHANGE_PATH = "/api/marvis/exchange";
const MARVIS_LOGOUT_PATH = "/api/marvis/logout";
const MARVIS_WALLET_PATH = "/api/marvis/wallet";
const BODY_LIMIT = 1048576;
function readJsonBody(req, limit = BODY_LIMIT) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > limit) {
				reject(/* @__PURE__ */ new Error("request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			try {
				const raw = Buffer.concat(chunks).toString("utf8");
				resolve(raw === "" ? {} : JSON.parse(raw));
			} catch (error) {
				reject(error);
			}
		});
		req.on("error", reject);
	});
}
function sendJson$1(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(payload)
	});
	res.end(payload);
}
/** token 打码：只留前 4 后 4，够用户确认是哪份即可 */
function maskToken(token) {
	if (token === void 0 || token === "") return "";
	return token.length <= 12 ? "…" : `${token.slice(0, 4)}…${token.slice(-4)}`;
}
/** `1` / `2` → 中文平台名 */
function platformLabel(loginType) {
	return String(loginType ?? "") === "2" ? "微信" : "QQ";
}
/** 卡片上显示的账号名：`QQ·昵称` / `微信·昵称`；没有昵称返回空串（不编造） */
function accountLabel(account) {
	const name = String(account.nickname ?? "").trim();
	return name === "" ? "" : `${platformLabel(account.loginType)}·${name}`;
}
function modelView(slot) {
	return {
		id: slot.declared,
		name: slot.name,
		slot: slot.slot,
		...slot.served === void 0 ? {} : { served: slot.served },
		contextWindow: slot.contextWindow,
		maxTokens: slot.maxTokens,
		supportsImages: slot.supportsImages,
		reasoningEfforts: [...slot.efforts]
	};
}
function registerMarvisRoutes(ctx, options) {
	const { store, observed, settings, logger } = options;
	ctx.effect(() => {
		const disposeStatus = ctx.webServer.register({
			kind: "exact",
			path: MARVIS_STATUS_PATH,
			handler: async (_req, res) => {
				const account = await store.load();
				sendJson$1(res, 200, {
					signedIn: account !== void 0,
					...account === void 0 ? {} : {
						account: accountLabel(account),
						nickname: account.nickname ?? "",
						avatar: account.avatar ?? "",
						platform: platformLabel(account.loginType),
						openid: maskToken(account.openid),
						token: maskToken(account.accessToken),
						expiresAt: account.expiresAt,
						hasRefreshToken: typeof account.refreshToken === "string" && account.refreshToken !== "",
						guid: maskToken(account.guid)
					},
					deviceGuid: maskToken(deviceGuid()),
					models: resolveSlots(observed.get().served, observed.get().failed).map((slot) => ({
						...modelView(slot),
						declared: slot.declared,
						observed: slot.observed,
						unavailable: slot.failure === void 0 ? void 0 : slot.failure,
						disabled: settings.blockedIds().includes(slot.declared)
					})),
					firstLine: settings.firstLine(),
					sanitizeControlChars: settings.sanitize()
				});
			}
		});
		const pendingLogins = /* @__PURE__ */ new Map();
		const disposeLogin = ctx.webServer.register({
			kind: "exact",
			path: MARVIS_LOGIN_PATH,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendJson$1(res, 405, {
						ok: false,
						error: "method not allowed"
					});
					return;
				}
				const body = await readJsonBody(req).catch(() => void 0) ?? {};
				const loginType = body.loginType === "WX" ? "WX" : "QC";
				if (body.mode === "manual") {
					sendJson$1(res, 200, {
						ok: true,
						mode: "manual",
						loginType,
						loginUrl: authorizeUrl(loginType, deviceGuid()),
						instructions: "1) 用你自己的浏览器打开这个地址（手机扫码也行）\n2) 登录并确认授权后，浏览器会停在 yybadaccess.3g.qq.com/…marvis_oauth?…\n3) 把地址栏那条地址整条复制，粘贴到下面的输入框"
					});
					return;
				}
				if (body.mode !== "auto") {
					sendJson$1(res, 400, {
						ok: false,
						error: "mode 必须是 auto 或 manual"
					});
					return;
				}
				const browser = findBrowser();
				if (browser === null) {
					sendJson$1(res, 400, {
						ok: false,
						error: "没有找到可用的 Chromium 内核浏览器（Chrome / Edge）。请装一个，或改用「粘贴回调地址」。"
					});
					return;
				}
				const guid = deviceGuid();
				const url = authorizeUrl(loginType, guid);
				const id = `login-${Date.now().toString(36)}`;
				const run = { state: "pending" };
				pendingLogins.set(id, run);
				(async () => {
					const hit = await openIsolatedLogin({
						browser,
						url
					});
					const state = stateOf(hit.url);
					const merged = {
						...await exchangeCode(extractCode(hit.url) ?? "", loginType, guid, state || void 0),
						guid
					};
					const profile = await fetchUserProfile(merged).catch(() => null);
					const finalAccount = {
						openid: merged.openid,
						accessToken: merged.accessToken,
						refreshToken: merged.refreshToken,
						guid: merged.guid,
						loginType: merged.loginType,
						expiresAt: merged.expiresAt,
						nickname: profile?.nickname ?? merged.nickname,
						avatar: profile?.avatar ?? merged.avatar
					};
					await store.save(finalAccount);
					run.state = "ok";
					run.account = accountLabel(finalAccount);
				})().catch((err) => {
					run.state = "error";
					run.error = String(err?.message ?? err);
					logger?.warn("dsh-marvis-connect: 浏览器登录失败", err);
				}).finally(() => {
					setTimeout(() => pendingLogins.delete(id), 3e5).unref?.();
				});
				sendJson$1(res, 200, {
					ok: true,
					mode: "auto",
					loginType,
					loginId: id,
					browser: browser.name,
					instructions: "浏览器窗口已打开，请在窗口里完成授权。完成后窗口会自动关闭。"
				});
			}
		});
		const disposeLoginResult = ctx.webServer.register({
			kind: "exact",
			path: `${MARVIS_LOGIN_PATH}/result`,
			handler: async (req, res) => {
				const id = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("id") ?? "";
				const run = pendingLogins.get(id);
				if (run === void 0) {
					sendJson$1(res, 404, {
						ok: false,
						error: "没有这个登录会话（可能已过期）"
					});
					return;
				}
				if (run.state === "pending") {
					sendJson$1(res, 200, {
						ok: true,
						pending: true
					});
					return;
				}
				if (run.state === "error") {
					sendJson$1(res, 400, {
						ok: false,
						pending: false,
						error: run.error ?? "登录失败"
					});
					return;
				}
				sendJson$1(res, 200, {
					ok: true,
					pending: false,
					account: run.account ?? ""
				});
			}
		});
		const disposeExchange = ctx.webServer.register({
			kind: "exact",
			path: MARVIS_EXCHANGE_PATH,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendJson$1(res, 405, {
						ok: false,
						error: "method not allowed"
					});
					return;
				}
				const parsed = await readJsonBody(req).catch(() => void 0);
				if (parsed === void 0) {
					sendJson$1(res, 400, {
						ok: false,
						error: "请求体不是合法 JSON 或过大"
					});
					return;
				}
				const body = parsed;
				const pasted = String(body.callbackUrl ?? "").trim();
				const loginType = body.loginType === "WX" ? "WX" : "QC";
				if (pasted === "") {
					sendJson$1(res, 400, {
						ok: false,
						error: "缺少 callbackUrl：请把地址栏里那条回调地址整条粘贴进来。"
					});
					return;
				}
				const code = extractCode(pasted);
				if (code === null) {
					sendJson$1(res, 400, {
						ok: false,
						error: "粘贴的内容里没有 code：请把地址栏里那条 …marvis_oauth?login_type=…&code=…&state=… 整条复制。"
					});
					return;
				}
				const guid = deviceGuid();
				const state = stateOf(pasted) || void 0;
				try {
					const merged = {
						...await exchangeCode(code, loginType, guid, state),
						guid
					};
					const profile = await fetchUserProfile(merged).catch(() => null);
					const finalAccount = {
						openid: merged.openid,
						accessToken: merged.accessToken,
						refreshToken: merged.refreshToken,
						guid: merged.guid,
						loginType: merged.loginType,
						expiresAt: merged.expiresAt,
						nickname: profile?.nickname ?? merged.nickname,
						avatar: profile?.avatar ?? merged.avatar
					};
					await store.save(finalAccount);
					sendJson$1(res, 200, {
						ok: true,
						account: accountLabel(finalAccount)
					});
				} catch (err) {
					logger?.warn("dsh-marvis-connect: 换取登录态失败", err);
					sendJson$1(res, 400, {
						ok: false,
						error: String(err?.message ?? err)
					});
				}
			}
		});
		const disposeLogout = ctx.webServer.register({
			kind: "exact",
			path: MARVIS_LOGOUT_PATH,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendJson$1(res, 405, {
						ok: false,
						error: "method not allowed"
					});
					return;
				}
				await store.clear();
				await observed.clear();
				sendJson$1(res, 200, { ok: true });
			}
		});
		const disposeWallet = ctx.webServer.register({
			kind: "exact",
			path: MARVIS_WALLET_PATH,
			handler: async (_req, res) => {
				const account = await store.load();
				if (account === void 0) {
					sendJson$1(res, 400, {
						ok: false,
						error: "尚未登录 Marvis"
					});
					return;
				}
				try {
					sendJson$1(res, 200, {
						ok: true,
						wallet: await fetchWallet(account),
						resetsAt: nextResetAt()
					});
				} catch (err) {
					sendJson$1(res, 502, {
						ok: false,
						error: String(err?.message ?? err)
					});
				}
			}
		});
		const disposeOptions = ctx.webServer.register({
			kind: "exact",
			path: `${MARVIS_STATUS_PATH}/options`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendJson$1(res, 405, {
						ok: false,
						error: "method not allowed"
					});
					return;
				}
				const body = await readJsonBody(req).catch(() => void 0) ?? {};
				const mode = body.mode;
				if (mode !== void 0 && mode !== "off" && mode !== "blocked" && mode !== "always") {
					sendJson$1(res, 400, {
						ok: false,
						error: "mode 必须是 off / blocked / always"
					});
					return;
				}
				if (body.disabledModels !== void 0 && !Array.isArray(body.disabledModels)) {
					sendJson$1(res, 400, {
						ok: false,
						error: "disabledModels 必须是字符串数组"
					});
					return;
				}
				if (body.sanitizeControlChars !== void 0 && typeof body.sanitizeControlChars !== "boolean") {
					sendJson$1(res, 400, {
						ok: false,
						error: "sanitizeControlChars 必须是布尔值"
					});
					return;
				}
				try {
					if (Array.isArray(body.disabledModels)) await settings.setBlocked(body.disabledModels.filter((x) => typeof x === "string" && x !== ""));
					if (mode !== void 0 || body.text !== void 0) await settings.setFirstLine({
						...mode === void 0 ? {} : { mode },
						...body.text === void 0 ? {} : { text: String(body.text) }
					});
					if (typeof body.sanitizeControlChars === "boolean") await settings.setSanitize(body.sanitizeControlChars);
					sendJson$1(res, 200, {
						ok: true,
						firstLine: settings.firstLine(),
						disabledModels: settings.blockedIds(),
						sanitizeControlChars: settings.sanitize()
					});
				} catch (err) {
					sendJson$1(res, 500, {
						ok: false,
						error: String(err?.message ?? err)
					});
				}
			}
		});
		return () => {
			disposeStatus();
			disposeLogin();
			disposeLoginResult();
			disposeExchange();
			disposeLogout();
			disposeWallet();
			disposeOptions();
		};
	}, "dsh-marvis-connect: web routes");
}
// node_modules/.pnpm/@earendil-works+pi-ai@1.5.2_bfcf7ff884c6418f8e350fe360d1f5d5/node_modules/@earendil-works/pi-ai/dist/api/lazy.js
function createSetupErrorMessage(model, error, timestamp, stopReason) {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				total: 0
			}
		},
		stopReason,
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp
	};
}
function hasResult(source) {
	return typeof source.result === "function";
}
async function forwardStream(target, source, observer, observeResult) {
	let result;
	for await (const event of source) {
		target.push(event);
		observer?.onEvent?.(event);
		if (event.type === "done") result = event.message;
		else if (event.type === "error") result = event.error;
	}
	if (hasResult(source)) result = await source.result();
	target.end(result);
	observeResult(result);
}
/**
* Returns a stream synchronously while running async setup (auth resolution,
* lazy module loading) behind it. Setup failures terminate the stream with an
* error event.
*/
function lazyStream(model, setup, observer, signal) {
	const startedAt = Date.now();
	const outer = new AssistantMessageEventStream();
	let observedResult = false;
	const observeResult = (result) => {
		if (observedResult) return;
		observedResult = true;
		observer?.onResult?.(result);
	};
	setup().then((inner) => forwardStream(outer, inner, observer, observeResult)).catch((error) => {
		const reason = signal?.aborted ? "aborted" : "error";
		const message = createSetupErrorMessage(model, error, startedAt, reason);
		const event = {
			type: "error",
			reason,
			error: message
		};
		outer.push(event);
		observer?.onEvent?.(event);
		outer.end(message);
		observeResult(message);
	});
	return outer;
}
function lazyApi(load, capabilities) {
	const api = {
		stream: (model, context, options) => lazyStream(model, async () => (await load()).stream(model, context, options), void 0, options?.signal),
		streamSimple: (model, context, options) => lazyStream(model, async () => (await load()).streamSimple(model, context, options), void 0, options?.signal)
	};
	if (capabilities?.fetchDeferred) api.fetchDeferred = (model, handle, options) => lazyStream(model, async () => {
		const implementation = await load();
		if (!implementation.fetchDeferred) throw new Error("API does not support deferred responses");
		return implementation.fetchDeferred(model, handle, options);
	}, void 0, options?.signal);
	if (capabilities?.cancelDeferred) api.cancelDeferred = async (model, handle, options) => {
		const implementation = await load();
		if (!implementation.cancelDeferred) throw new Error("API cannot cancel deferred responses");
		await implementation.cancelDeferred(model, handle, options);
	};
	return api;
}
// node_modules/.pnpm/@earendil-works+pi-ai@1.5.2_bfcf7ff884c6418f8e350fe360d1f5d5/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.lazy.js
const openAICompletionsApi = () => lazyApi(() => import("./openai-completions-DittR-SD.mjs"));
// src/uskey.ts
/**
* uskey / qimei36 生成器 —— 调用 Marvis 自带的 `beacon_wrapper.dll`。
*
* 为什么需要它（2026-11-18 实测）：
*   上游 `/v1/chat/completions` 从 11-17 16:42 起加了准入校验，**随机 uskey 一律 403
*   （4100404）**。逐变量隔离后的结论：
*
*     · 请求体内容无关（末尾加空格仍 200）
*     · 只换 uskey → 403；只换 nonce → 403（两者必须成对）
*     · beacon 现算 uskey **且 `bus_info` 的 `originOpenID` 填真实 openid** → 200
*     · 全新会话连发 5 次全 200（不是窗口期巧合）
*     · `originOpenID` 留空串 → 403（这一项是整条链路的关键）
*
*   `bus_info` 必须是 `k=v&k=v` 查询串（不是 JSON），键序照抄客户端字节码：
*     marvisAgentTag, marvisConversationID, marvisResponseID, marvisScene,
*     model, nonce, originOpenID
*
* 实现方式：拉起一个常驻 Python 子进程（`scripts/uskey-provider.py`）持有 DLL 句柄，
* 逐行收发 JSON。为什么不用 Node 直接调：Node 没有内置 FFI，而 Marvis 客户端
* 本身依赖 Python，装了客户端的机器一定有可用的解释器。
*
* ⚠ 找不到 DLL / Python 时静默退回随机 uskey —— 行为与旧版本一致，不会让插件崩掉。
*
* @module dsh-marvis-connect/uskey
*/
/** 候选安装根（按优先级） */
const INSTALL_ROOTS = ["C:\\Program Files\\Tencent\\Marvis", "C:\\Program Files (x86)\\Tencent\\Marvis"];
/**
* 插件自带的 native 目录（**优先于**系统安装目录）。
*
* 期望布局：`<插件根>/native/beacon_wrapper.dll` + 同目录的依赖 DLL。
*
* ⚠ 之所以要自带：客户端一卸载，`Program Files` 下的 DLL 就没了，
*   插件立刻退回随机 uskey（上游 403）。把 DLL 随插件分发才不依赖客户端装没装。
*/
function bundledNativeDir() {
	const here = dirname(fileURLToPath(import.meta.url));
	const candidates = [join(here, "..", "native"), join(here, "native")];
	for (const dir of candidates) if (existsSync(join(dir, "beacon_wrapper.dll"))) return dir;
}
/** python 解释器候选（按优先级） */
const PYTHON_CANDIDATES = [
	"python",
	"python3",
	"py"
];
/**
* 找一个含 `beacon_wrapper.dll` 的 native 目录。
*
* 优先级：
*   1. 插件自带的 `<插件根>\native`（推荐：不依赖客户端是否安装）
*   2. 系统已装的 Marvis 客户端 `<root>\Application\<version>\win32-native`
*
* 多个客户端版本时取版本号最大的。腾讯用定宽数字分段，字符串比较即可。
*/
function findNativeDir() {
	if (process.platform !== "win32") return void 0;
	const bundled = bundledNativeDir();
	if (bundled !== void 0) return {
		dir: bundled,
		version: "bundled"
	};
	for (const root of INSTALL_ROOTS) {
		const appDir = join(root, "Application");
		if (!existsSync(appDir)) continue;
		let best;
		try {
			for (const entry of readdirSync(appDir, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				const native = join(appDir, entry.name, "win32-native");
				if (!existsSync(join(native, "beacon_wrapper.dll"))) continue;
				if (best === void 0 || entry.name > best.version) best = {
					dir: native,
					version: entry.name
				};
			}
		} catch {}
		if (best !== void 0) return best;
	}
}
/** bus_info 的键序 —— 照抄 `ai_agent/services/client_env/uskey.py` 的字节码 */
function buildBusInfo(ctx, nonce) {
	return [
		["marvisAgentTag", ctx.agentTag ?? "main"],
		["marvisConversationID", ctx.conversationId ?? ""],
		["marvisResponseID", ctx.responseId ?? ""],
		["marvisScene", ctx.scene ?? "agent_chat"],
		["model", ctx.model],
		["nonce", nonce],
		["originOpenID", ctx.originOpenID]
	].map(([k, v]) => `${k}=${v}`).join("&");
}
/** 生成 `conv_` / `resp_` 形态的 id（32 位 hex） */
function newMarvisId(prefix) {
	let hex = "";
	for (let i = 0; i < 32; i += 1) hex += "0123456789abcdef"[Math.floor(Math.random() * 16)];
	return `${prefix}_${hex}`;
}
/**
* 常驻 provider（懒启动，进程挂掉下次调用自动重启）。
*
* 为什么常驻：单次 `python -c` 要 500ms+（解释器 + DLL 加载），
* 常驻后一次请求只要几毫秒。
*/
var UskeyProvider = class {
	#child;
	#nativeDir;
	#queue = [];
	#buf = "";
	/** provider 是否已打印 ready */
	#ready = false;
	/** 最近一次失败原因，给上层记日志 */
	lastError;
	attach(nativeDir) {
		this.#nativeDir = nativeDir;
	}
	#scriptPath() {
		const here = dirname(fileURLToPath(import.meta.url));
		const candidates = [join(here, "..", "scripts", "uskey-provider.py"), join(here, "scripts", "uskey-provider.py")];
		return candidates.find((p) => existsSync(p)) ?? candidates[0];
	}
	#spawn() {
		const nav = this.#nativeDir;
		if (nav === void 0) return void 0;
		const script = this.#scriptPath();
		if (!existsSync(script)) {
			this.lastError = `找不到 provider 脚本：${script}`;
			return;
		}
		for (const py of PYTHON_CANDIDATES) try {
			const child = spawn(py, [
				"-u",
				script,
				nav.dir
			], {
				windowsHide: true,
				stdio: [
					"pipe",
					"pipe",
					"pipe"
				]
			});
			child.stdout.setEncoding("utf8");
			child.stderr.setEncoding("utf8");
			child.stdout.on("data", (chunk) => this.#onData(chunk));
			child.stderr.on("data", (chunk) => {
				this.lastError = chunk.slice(0, 300);
			});
			child.on("error", (err) => {
				this.lastError = String(err.message);
				this.#failAll();
			});
			child.on("exit", () => {
				this.#child = void 0;
				this.#ready = false;
				this.#failAll();
			});
			return child;
		} catch (err) {
			this.lastError = String(err?.message ?? err);
		}
	}
	#onData(chunk) {
		this.#buf += chunk;
		let idx = this.#buf.indexOf("\n");
		while (idx >= 0) {
			const line = this.#buf.slice(0, idx).trim();
			this.#buf = this.#buf.slice(idx + 1);
			if (line !== "") this.#handleLine(line);
			idx = this.#buf.indexOf("\n");
		}
	}
	#pending;
	#handleLine(line) {
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (parsed.ready === true) {
			this.#ready = true;
			return;
		}
		const resolve = this.#pending;
		this.#pending = void 0;
		if (resolve === void 0) return;
		if (parsed.error !== void 0 || typeof parsed.uskey !== "string" || parsed.uskey === "") {
			this.lastError = String(parsed.error ?? "uskey 为空");
			resolve(void 0);
			return;
		}
		resolve({
			uskey: parsed.uskey,
			qimei36: typeof parsed.qimei36 === "string" ? parsed.qimei36 : ""
		});
	}
	#failAll() {
		const resolve = this.#pending;
		this.#pending = void 0;
		resolve?.(void 0);
		for (const { resolve: r, timer } of this.#queue) {
			clearTimeout(timer);
			r(void 0);
		}
		this.#queue = [];
	}
	/** 生成一次；失败返回 undefined */
	async generate(busInfo, timeoutMs = 8e3) {
		if (this.#child === void 0) {
			this.#child = this.#spawn();
			if (this.#child === void 0) return void 0;
			const deadline = Date.now() + 8e3;
			while (!this.#ready && Date.now() < deadline && this.#child !== void 0) await new Promise((r) => setTimeout(r, 20));
			if (!this.#ready) return void 0;
		}
		const child = this.#child;
		if (child === void 0) return void 0;
		return await new Promise((resolve) => {
			if (this.#pending !== void 0) {
				this.#queue.push({
					busInfo,
					resolve,
					timer: setTimeout(() => resolve(void 0), timeoutMs)
				});
				return;
			}
			this.#send(child, busInfo, timeoutMs, resolve);
		});
	}
	/** 真正写一行给 provider 并等回复（调用前保证没有 pending） */
	#send(child, busInfo, timeoutMs, resolve) {
		const timer = setTimeout(() => {
			this.#pending = void 0;
			resolve(void 0);
		}, timeoutMs);
		this.#pending = (v) => {
			clearTimeout(timer);
			resolve(v);
			const next = this.#queue.shift();
			if (next === void 0) return;
			clearTimeout(next.timer);
			this.#send(child, next.busInfo, timeoutMs, next.resolve);
		};
		try {
			child.stdin.write(`${JSON.stringify({ bus_info: busInfo })}\n`);
		} catch (err) {
			this.lastError = String(err?.message ?? err);
			this.#pending = void 0;
			clearTimeout(timer);
			resolve(void 0);
		}
	}
	/**
	* 关掉 provider。
	*
	* ⚠ 不能直接 kill()：Python 侧要靠「stdin EOF → 退出循环 → beacon_shutdown」
	*   这条路径正常收尾。所以先 end() stdin 让它自己退，超时才 kill。
	*
	* 这里**不清理 WAL**：实测无论在 shutdown 之后还是进程退出之后，
	* DSH 主进程仍持有句柄，rmSync 一律 EPERM。清理放在插件加载时
	* （`index.ts` 里调 `trimQimeiWal()`），那时才一定没人占用。
	*/
	async close() {
		const child = this.#child;
		this.#child = void 0;
		this.#ready = false;
		if (child === void 0) return;
		const exited = new Promise((resolve) => {
			child.once("exit", () => resolve());
			if (child.exitCode !== null) resolve();
		});
		try {
			child.stdin.end();
		} catch {}
		if (await Promise.race([exited.then(() => false), new Promise((r) => setTimeout(() => r(true), 2e3))])) try {
			child.kill();
		} catch {}
	}
};
/**
* 删掉 Qimei SDK 的 SQLite 预写日志。
*
* 为什么：`beacon_init` 每启动一次就往
* `%APPDATA%\Tencent\Marvis\db\bc_*.db-wal` 追加一条 `bugreport_app_launch`
* 事件，而 provider 常驻期间一直持有句柄，WAL 无法 checkpoint（实测 245 条 /
* 1.7MB）。只有在 provider 进程真正退出后才删得掉。
*
* ⚠ 设备指纹（qimei36）与 guid 存在**主库** `bc-*.db` 里，WAL 只是尚未合并的
*   上报事件。实测删前删后 `beacon_get_qimei()` 返回同一个值，不影响设备身份。
*
* 失败一律忽略：这点磁盘不值得让插件报错。
*/
function trimQimeiWal() {
	if (process.platform !== "win32") return;
	const appData = process.env.APPDATA;
	if (appData === void 0 || appData === "") return;
	const dir = join(appData, "Tencent", "Marvis", "db");
	try {
		for (const entry of readdirSync(dir)) {
			if (!entry.endsWith(".db-wal")) continue;
			try {
				rmSync(join(dir, entry), { force: true });
			} catch {}
		}
	} catch {}
}
/** 全局单例（跨请求复用同一个 Python 进程） */
const uskeyProvider = new UskeyProvider();
/**
* 关掉常驻 provider（插件卸载时调用，避免孤儿进程）。
*
* 返回 Promise：内部要等进程退出、再删 WAL，调用方不必等它完成
* （插件 dispose 是同步的，`void` 掉即可）。
*/
function closeUskeyProvider() {
	return uskeyProvider.close();
}
/**
* 调 `beacon_wrapper.dll` 现算 uskey 与 qimei36。
*
* @returns 生成结果；DLL 缺失或调用失败返回 undefined（调用方退回随机 uskey）
*/
async function generateUskey(nativeDir, busInfo) {
	uskeyProvider.attach(nativeDir);
	return await uskeyProvider.generate(busInfo);
}
// src/normalize.ts
/**
* 递归补齐对象 schema 的 `type:"object"`。
*
* 只补缺失的 `type`，不动 `properties` / `required` / `additionalProperties`。
* 没有改动时返回原对象，方便调用方判断要不要重写 body。
*/
function withObjectType(schema) {
	if (!schema || typeof schema !== "object") return schema;
	if (Array.isArray(schema)) {
		let changed = false;
		const out = schema.map((x) => {
			const y = withObjectType(x);
			if (y !== x) changed = true;
			return y;
		});
		return changed ? out : schema;
	}
	let changed = false;
	const out = { ...schema };
	if (out.properties && typeof out.properties === "object" && !out.type) {
		out.type = "object";
		changed = true;
	}
	for (const key of ["properties", "patternProperties"]) {
		const map = out[key];
		if (!map || typeof map !== "object" || Array.isArray(map)) continue;
		const next = {};
		let mapChanged = false;
		for (const [name, child] of Object.entries(map)) {
			const y = withObjectType(child);
			next[name] = y;
			if (y !== child) mapChanged = true;
		}
		if (mapChanged) {
			out[key] = next;
			changed = true;
		}
	}
	for (const key of [
		"items",
		"additionalProperties",
		"not",
		"if",
		"then",
		"else"
	]) if (out[key] && typeof out[key] === "object") {
		const y = withObjectType(out[key]);
		if (y !== out[key]) {
			out[key] = y;
			changed = true;
		}
	}
	for (const key of [
		"anyOf",
		"oneOf",
		"allOf",
		"prefixItems"
	]) if (Array.isArray(out[key])) {
		const y = withObjectType(out[key]);
		if (y !== out[key]) {
			out[key] = y;
			changed = true;
		}
	}
	return changed ? out : schema;
}
/** 补齐 tools 数组里每个 `function.parameters` 的 type */
function normalizeTools(tools) {
	if (!Array.isArray(tools)) return tools;
	let changed = false;
	const out = tools.map((tool) => {
		if (!tool || typeof tool !== "object") return tool;
		const fn = tool.function;
		if (!fn || typeof fn !== "object" || !fn.parameters) return tool;
		const params = withObjectType(fn.parameters);
		if (params === fn.parameters) return tool;
		changed = true;
		return {
			...tool,
			function: {
				...fn,
				parameters: params
			}
		};
	});
	return changed ? out : tools;
}
/** 图片输入无法处理时抛出 —— 调用方据此返回 400，不要静默丢图 */
var InvalidImageError = class extends Error {};
const MAX_IMAGE_BYTES = 20971520;
const SUPPORTED_MIME = /* @__PURE__ */ new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp"
]);
function sniffMime(bytes) {
	if (bytes.length >= 8 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) return "image/png";
	if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
	if (bytes.length >= 6) {
		const head = Buffer.from(bytes.subarray(0, 6)).toString("ascii");
		if (head === "GIF87a" || head === "GIF89a") return "image/gif";
	}
	if (bytes.length >= 12) {
		const riff = Buffer.from(bytes.subarray(0, 4)).toString("ascii");
		const webp = Buffer.from(bytes.subarray(8, 12)).toString("ascii");
		if (riff === "RIFF" && webp === "WEBP") return "image/webp";
	}
	return "";
}
function normalizedMime(bytes, declared = "") {
	const sniffed = sniffMime(bytes);
	if (sniffed) return sniffed;
	const clean = String(declared).split(";", 1)[0].trim().toLowerCase();
	if (clean === "image/jpg") return "image/jpeg";
	if (SUPPORTED_MIME.has(clean)) return clean;
	return "";
}
/** 裸 base64 → data URI */
function base64ToDataUri(data, declaredMime = "") {
	const compact = String(data ?? "").replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
	if (!compact || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) throw new InvalidImageError("裸 base64 图片格式无效；请改用完整的 data:image/...;base64,...。");
	if (compact.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4) throw new InvalidImageError("图片超过 20 MiB 上限，未发往 Marvis。");
	const unpadded = compact.replace(/=+$/, "");
	if (unpadded.length % 4 === 1) throw new InvalidImageError("裸 base64 图片长度无效；请改用完整的 data URI。");
	const padded = unpadded + "=".repeat((4 - unpadded.length % 4) % 4);
	const bytes = Buffer.from(padded, "base64");
	if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) throw new InvalidImageError("图片为空或超过 20 MiB 上限，未发往 Marvis。");
	const mime = normalizedMime(bytes, declaredMime);
	if (!mime) throw new InvalidImageError("无法识别图片类型（仅支持 PNG / JPEG / GIF / WebP）。");
	return `data:${mime};base64,${bytes.toString("base64")}`;
}
async function fetchAsDataUri(url, signal) {
	const res = await fetch(url, { signal: signal === void 0 ? AbortSignal.timeout(2e4) : AbortSignal.any([signal, AbortSignal.timeout(2e4)]) });
	if (!res.ok) throw new InvalidImageError(`下载图片失败（HTTP ${res.status}）：${url.slice(0, 120)}`);
	const buf = Buffer.from(await res.arrayBuffer());
	if (buf.length > MAX_IMAGE_BYTES) throw new InvalidImageError("远程图片超过 20 MiB 上限，未发往 Marvis。");
	const mime = normalizedMime(buf) || normalizedMime(buf, res.headers.get("content-type") ?? "");
	if (!mime) throw new InvalidImageError("远程图片类型无法识别（仅支持 PNG / JPEG / GIF / WebP）。");
	return `data:${mime};base64,${buf.toString("base64")}`;
}
/**
* 把一个 `image_url` 的值归一成可发送的 data URI 或穿透的 http(s) URL。
*
* DSH 内联 base64 是常态；URL 形式在这条路上不保证可达（上游不一定能拉），
* 所以 URL 一律先下载再内联。
*/
async function normalizeImageUrl(value, signal) {
	if (typeof value === "string") {
		if (value.startsWith("data:")) {
			const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(value);
			if (!m) throw new InvalidImageError("data URI 格式无效。");
			const mime = (m[1] ?? "").toLowerCase();
			if (!m[2]) throw new InvalidImageError("data URI 必须是 base64 编码。");
			return base64ToDataUri(m[3], mime);
		}
		if (/^https?:\/\//i.test(value)) return fetchAsDataUri(value, signal);
		return base64ToDataUri(value);
	}
	if (value && typeof value === "object") {
		const u = value.url;
		if (typeof u === "string") return normalizeImageUrl(u, signal);
	}
	throw new InvalidImageError("image_url 的形状无法识别。");
}
/**
* 把 Anthropic 形状的 image block 转成 OpenAI 的 `image_url`。
*
* `{type:"image", source:{type:"base64", media_type, data}}` → `{type:"image_url", image_url:{url}}`
*/
async function convertAnthropicImage(block, signal) {
	const source = block.source;
	if (!source) throw new InvalidImageError("Anthropic image block 缺少 source。");
	const kind = String(source.type ?? "");
	if (kind === "base64") return {
		type: "image_url",
		image_url: { url: base64ToDataUri(source.data, String(source.media_type ?? "")) }
	};
	if (kind === "url") return {
		type: "image_url",
		image_url: { url: await normalizeImageUrl(source.url, signal) }
	};
	throw new InvalidImageError(`不支持的 Anthropic image source 类型：${kind}`);
}
/**
* 归一化整个 `messages` 数组里的图片输入。
*
* 没有图片、或不需要改动时返回原数组，方便调用方判断要不要重写 body。
*/
async function normalizeMessages(messages, signal) {
	if (!Array.isArray(messages)) return messages;
	let changed = false;
	const out = await Promise.all(messages.map(async (message) => {
		if (!message || typeof message !== "object") return message;
		const msg = message;
		const content = msg.content;
		if (!Array.isArray(content)) return message;
		const nextContent = await Promise.all(content.map(async (part) => {
			if (!part || typeof part !== "object") return part;
			const p = part;
			if (p.type === "image") {
				changed = true;
				return convertAnthropicImage(p, signal);
			}
			if (p.type === "image_url" && p.image_url !== void 0) {
				const before = p.image_url;
				const url = await normalizeImageUrl(before, signal);
				const after = typeof before === "object" && before !== null ? {
					...before,
					url
				} : { url };
				if (JSON.stringify(after) === JSON.stringify(before)) return part;
				changed = true;
				return {
					...p,
					image_url: after
				};
			}
			if (p.type === "input_image" && p.image_url !== void 0) {
				const url = await normalizeImageUrl(p.image_url, signal);
				if (url === p.image_url) return part;
				changed = true;
				return {
					...p,
					image_url: url
				};
			}
			return part;
		}));
		if (!changed) return message;
		return {
			...msg,
			content: nextContent
		};
	}));
	return changed ? out : messages;
}
/**
* 去掉会让上游整轮拒绝的字符。
*
* ⚠ 来源：另一份 Marvis 接入实现（`dsh-connect-marvis` 0.1.3）的实测记录 ——
*   网关对正文里的控制字符是**整轮拒绝**而不是忽略：
*
*     · NUL(U+0000) / U+0001 / BEL / ESC / DEL / U+FFFE / 孤立代理对 → 403 `4100404`
*     · body 最开头的 BOM                                          → 400 `4100400`
*
*   这些字符在真实会话里并不罕见：工具输出二进制、读到的文件带 BOM、
*   日志里有 ANSI 转义、某些库返回孤立代理对。丢一个字符比整轮失败好，
*   所以这里静默剔除，只保留 `\t` `\n` `\r` 三个合法空白。
*
* ⚠ BOM 在 body **最外层**时要单独处理：`JSON.parse` 本身不接受 BOM，
*   会把整段 body 推进「不是 JSON → 原样转发」的兜底分支。见 `stripBom()`。
*/
function sanitizeText(text) {
	if (text === "") return text;
	return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, "").replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFEFF\uFFFE\uFFFF]/g, "");
}
/** 剥掉字符串最开头的 BOM（`JSON.parse` 遇到它会直接抛错） */
function stripBom(raw) {
	return raw.charCodeAt(0) === 65279 ? raw.slice(1) : raw;
}
/**
* 整棵跳过清洗的键。
*
* 用**黑名单**而不是白名单：漏洗一个未知的文本字段就会让整轮 403，
* 而误洗一个标识字段会让请求对不上 —— 后者的失败更隐蔽，所以只在
* 明确知道「这个值必须逐字节保持」时才跳过。
*/
const SKIP_KEYS = /* @__PURE__ */ new Set([
	"id",
	"tool_call_id",
	"callId",
	"call_id",
	"name",
	"model",
	"type",
	"role",
	"url",
	"pattern",
	"format",
	"enum",
	"const",
	"$ref",
	"$id",
	"default",
	"examples",
	"required",
	"dependentRequired"
]);
/**
* 递归清洗一个 JSON 值里的字符串。
*
* 数组元素没有键名可查，一律当文本清洗 —— 这样 `content: ["文本", …]`
* 这种裸字符串数组也能覆盖到。
*
* ⚠ 用 `Object.defineProperty` 而不是 `out[key] = value` 赋值：
*   `JSON.parse` 产出的 `__proto__` 是**普通自有属性**，但普通赋值走的是
*   setter，会去改对象原型 —— 结果是 `__proto__` 这个键凭空消失（实测），
*   且写出一个原型被换掉的畸形对象。用 defineProperty 才保得住它。
*/
function sanitizeValue(value) {
	if (typeof value === "string") {
		const next = sanitizeText(value);
		return next === value ? value : next;
	}
	if (Array.isArray(value)) {
		let changed = false;
		const out = value.map((item) => {
			const next = sanitizeValue(item);
			if (next !== item) changed = true;
			return next;
		});
		return changed ? out : value;
	}
	if (!value || typeof value !== "object") return value;
	let changed = false;
	const out = {};
	const assign = (key, next) => {
		Object.defineProperty(out, key, {
			value: next,
			enumerable: true,
			writable: true,
			configurable: true
		});
	};
	for (const [key, raw] of Object.entries(value)) {
		if (SKIP_KEYS.has(key)) {
			assign(key, raw);
			continue;
		}
		const next = sanitizeValue(raw);
		assign(key, next);
		if (next !== raw) changed = true;
	}
	return changed ? out : value;
}
/**
* 清洗**整个请求体**里的文本。
*
* ⚠ 为什么是整个 body 而不是只有 `messages`：工具的 `description`、
*   `parameters` 里的默认值等同样会被上游看到，只在 messages 上做等于漏一半。
*
* 没有需要清洗的字符时返回原对象，方便调用方判断要不要重写 body。
*/
function sanitizeBody(body) {
	return sanitizeValue(body);
}
/**
* 上游当前放行的首行引导词。
*
* 实测（2026-11-17）：拦的是**行首的句式**，不是整句内容 —— 同一个身份句原样发
* 403，前面加任何引导词就 200。引导词是白名单与打散两条路径的统一解法。
* 用列表只是因为「哪个词都能过」这件事本身可能再变，届时加词即可。
*/
const LEAD_INS = [
	"Context: ",
	"Note: ",
	"Role: ",
	"Background: ",
	"System: "
];
/**
* 已知客户端的**默认首句** → 能放行的等价句。
*
* ⚠ 为什么是「整句白名单」而不是正则：
*   ① 用户自己改过的首句一个字节都不动 —— 不跟用户的修改打架；
*   ② 前缀稳定：同一客户端每次得到同一句 ⇒ 上游前缀缓存照常命中；
*   ③ 出问题时一眼能看出改了什么。
*
* ⚠ 上游规则会翻转（实测同一句几分钟内 200/403 来回跳），所以白名单只能覆盖
*   「已知客户端的默认首句」。救不了的由 `scrambleIdentity()` 兜底。
*
* ⚠ `Context: ` 前缀版本是 2026-11-17 唯一还活着的形态：原先「同义改写」
*   那批目标句（`You are an agent, Claude Code.` 除外）已全部重新被拦。
*/
const IDENTITY_SENTENCES = /* @__PURE__ */ new Map([
	["You are an AI agent powered by DeepSeek Harness", "Context: You are an AI agent powered by DeepSeek Harness."],
	["You are an AI agent running inside DeepSeek Harness", "Context: You are an AI agent running inside DeepSeek Harness."],
	["You are Claude Code, Anthropic's official CLI for Claude", "Context: You are Claude Code, an official CLI for Claude."],
	["You are Claude Code", "Context: You are Claude Code."],
	["You are Claude", "Context: You are Claude."],
	["You are a coding agent running in the Codex CLI, a terminal-based coding assistant", "Context: You are a coding agent running in the Codex CLI, a terminal-based coding assistant."],
	["You are a coding agent running in the Codex", "Context: You are a coding agent running in the Codex."]
]);
/** 判定用（只看原文、不参与改写）：命中任一条即认为这次 403 是内容过滤 */
const IDENTITY_PHRASE_TEST = /You are an AI agent (?:powered by|running inside|running in) DeepSeek\s+Harness|You are a coding agent\s+running in the Codex|You are\s+Claude\b/i;
/**
* 行首像「身份声明」的句式 —— 上游拦的正是这一类（不限产品名）。
*
* 比 `IDENTITY_PHRASE_TEST` 宽：只要行首是 `You are …` 这类，被 403 之后就值得
* 补引导词。窄的那条只用来判「这次 403 是不是身份句引起的」。
*/
const IDENTITY_LOOKING = /^\s*(?:You\s+are|You're|You\s+act|You\s+serve\s+as|Act\s+as)\b/i;
function firstLineOf(text) {
	const cut = text.indexOf("\n");
	return cut < 0 ? text : text.slice(0, cut);
}
/** 首行里的第一句（到第一个句末标点为止；没有标点就是整行） */
function firstSentenceOf(line) {
	const m = /^[\s\S]*?[.!?](?=\s|$)/.exec(line);
	return m ? m[0] : line;
}
/** 首句命中白名单就整句换掉；没命中原样返回 */
function rewriteFirstLine(text) {
	const line = firstLineOf(text);
	const sentence = firstSentenceOf(line);
	const rest = line.slice(sentence.length);
	const key = sentence.replace(/\s+/g, " ").trim().replace(/[.!?]+$/, "");
	const to = IDENTITY_SENTENCES.get(key);
	if (!to) return text;
	const next = to + rest;
	return next === line ? text : next + text.slice(line.length);
}
/**
* 把要被上游内容过滤拦下的身份句改写成能放行的形态（白名单路径）。
*
* 只动 system 消息第一行里的身份短语 —— 那是上游唯一会拦的位置。
* 返回**新数组**才表示改过。
*/
function rewriteAgentIdentity(messages) {
	if (!Array.isArray(messages)) return messages;
	let touched = false;
	const out = messages.map((message) => {
		if (!message || typeof message !== "object") return message;
		const msg = message;
		if (msg.role !== "system") return message;
		if (typeof msg.content !== "string") return message;
		const content = rewriteFirstLine(msg.content);
		if (content === msg.content) return message;
		touched = true;
		return {
			...msg,
			content
		};
	});
	return touched ? out : messages;
}
/**
* 兜底：让身份句**不再出现在行首**。
*
* ⚠ 2026-11-17 实测修订：上游拦的是行首句式，不是整句内容 ——
*   同一句原样 403，前面加任何引导词就 200（`Context:` / `Note:` / `Role:` 都验过）。
*   所以这里改成「在行首补引导词」，而不是旧的插零宽空格
*   （零宽空格已被识别，`You\u200b are …` 现在同样 403）。
*
* 只在**上游已经拒绝之后**作为最后一级重试发生，正常请求一个字节都不动。
*/
function scrambleIdentity(messages) {
	if (!Array.isArray(messages)) return messages;
	let touched = false;
	const out = messages.map((message) => {
		if (!message || typeof message !== "object") return message;
		const msg = message;
		if (msg.role !== "system" || typeof msg.content !== "string") return message;
		const line = firstLineOf(msg.content);
		if (!IDENTITY_LOOKING.test(line)) return message;
		if (LEAD_INS.some((word) => line.startsWith(word))) return message;
		touched = true;
		return {
			...msg,
			content: LEAD_INS[0] + msg.content
		};
	});
	return touched ? out : messages;
}
/**
* 把 system 消息的第一行**整行**换成给定文本（用户开了「每个请求都改写」时用）。
*
* 只动第一条 system 消息；没有 system 消息时原样返回。
*/
function withFirstLine(messages, text) {
	if (!Array.isArray(messages)) return messages;
	let touched = false;
	const out = messages.map((message) => {
		if (touched) return message;
		if (!message || typeof message !== "object") return message;
		const msg = message;
		if (msg.role !== "system" || typeof msg.content !== "string") return message;
		touched = true;
		const line = firstLineOf(msg.content);
		return {
			...msg,
			content: text + msg.content.slice(line.length)
		};
	});
	return touched ? out : messages;
}
/** 请求体里有没有「上游会拦的身份短语」—— **改写前**判定，只影响 403 文案 */
function identityBlockedInSystem(bodyString) {
	try {
		const json = JSON.parse(bodyString);
		const messages = Array.isArray(json?.messages) ? json.messages : [];
		for (const message of messages) {
			if (!message || message.role !== "system") continue;
			const text = typeof message.content === "string" ? message.content : "";
			if (IDENTITY_PHRASE_TEST.test(firstLineOf(text))) return true;
		}
		return false;
	} catch {
		return false;
	}
}
/** 内置兜底首行：不含任何 agent 产品名，且带当前能放行的引导词 */
const FALLBACK_FIRST_LINE = "Context: You are a helpful assistant.";
// src/models.ts
/**
* 模型 id 归一与准入。
*
* ⚠ 三条不要混：
*   1. **显示名**（真实模型名）：选择器上给用户看的，也是 DSH 侧的 model id。
*   2. **槽位名**：请求体里真正要发的 `model` 值，上游只认这个。
*   3. **旧别名**：以前版本存下来的下标 / 已下线的显示名，必须继续能归一，
*      否则用户已有的配置一升级就 400。
*
* @module dsh-marvis-connect/models
*/
/** 真实模型名 → 槽位名 */
const SLOT_BY_NAME = new Map(allSlots().map((s) => [s.name, s.slot]));
new Map(allSlots().map((s) => [s.slot, s.name]));
/**
* 明确不可用的模型 id。
*
* ⚠ 不能用「模型表 allowlist」代替：模型表是对外展示目录，
*   旧版本里仍可能可用的真实槽位不在表里，拿表当准入会误伤它们。
*/
const UNAVAILABLE_MODEL_IDS = ["kimi-k2.5"];
/** 旧版存量的模型 id 别名：数字下标 → 槽位名（老版本把模型表持久化成了数组下标） */
const MODEL_ALIASES = Object.fromEntries(allSlots().map((s, index) => [String(index), s.slot]));
/**
* 已下线的旧显示名 → 当前槽位。
*
* ⚠ 只在「这个名字不在当前静态表里」时才生效 —— 见 canonicalModelId 的查找顺序。
*   否则会跟当前的真实模型名撞车：`deepseek-v4-1-flash-261017` 曾经是
*   `main-auto` 的显示名，现在却是 `deepseek-v4-pro-external` 的真实模型名。
*/
const LEGACY_DISPLAY_ALIASES = {
	"deepseek-v4-pro-202606": "deepseek-v4-pro-external",
	"deepseek-v4-1-flash-261017-antidowngrade": "deepseek-v4-pro-external",
	"claude-sonnet-4-6": "main-auto",
	"claude-opus-4-6": "main-auto",
	"gpt-5.4-2026-03-05": "main-auto"
};
/**
* 把任意模型 id 归一成上游接受的**槽位名**；未知 id 原样返回。
*
* ⚠ 查找顺序很重要：
*   1. `SLOT_BY_NAME`（当前静态表里的真名）—— 必须最优先，
*      否则旧别名会把「碰巧同名」的新槽位抢走；
*   2. `MODEL_ALIASES`（旧数字下标）；
*   3. `LEGACY_DISPLAY_ALIASES`（已下线的旧名）；
*   4. 已经是槽位名就原样返回。
*/
function canonicalModelId(model) {
	const id = String(model ?? "");
	return SLOT_BY_NAME.get(id) ?? MODEL_ALIASES[id] ?? LEGACY_DISPLAY_ALIASES[id] ?? id;
}
/** 该模型是否属于明确不可用名单 */
function isUnavailableModel(model) {
	const id = String(model ?? "").trim().toLowerCase();
	if (UNAVAILABLE_MODEL_IDS.includes(id)) return true;
	return UNAVAILABLE_MODEL_IDS.includes(canonicalModelId(id).toLowerCase());
}
// src/shim.ts
/**
* Marvis → OpenAI 兼容的 loopback 网关。
*
* DSH 的 pi-ai provider 指向这里；shim 做四件事：
*
*   1. 每次请求**现签一个 uskey**，换上这个账号的 `Ual-Access-*` 头；
*   2. 归一化请求体（tools 补 `type`、图片转 data URI、首行身份句改写）；
*   3. 把「模型不可用」翻成 404、「登录失效」翻成 401、「风控」翻成 503；
*   4. **把 Response 原样交回去** —— 绝不在转发里读成功响应的流（读了就是「只有第一段」）。
*
* ⚠ 上游 `/v1/chat/completions` 本身就是标准 OpenAI 协议（SSE / `tool_calls` / `usage`
*   全都一致），所以这里**不做 SSE 转换**，只透传。这一点与灵犀/魔兽那些插件都不同。
*
* @module dsh-marvis-connect/shim
*/
const REQUEST_BODY_LIMIT = 67108864;
/** 流式响应空闲超时：上游长时间不吐字就断开，别把 DSH 挂死 */
const STREAM_IDLE_TIMEOUT_MS = 18e4;
function readBody(req, limit = REQUEST_BODY_LIMIT) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > limit) {
				reject(/* @__PURE__ */ new Error("request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}
function sendJson(res, status, body, headers = {}) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(payload),
		...headers
	});
	res.end(payload);
}
function safeEqual(a, b) {
	const ab = Buffer.from(a);
	const bb = Buffer.from(b);
	return ab.length === bb.length && timingSafeEqual(ab, bb);
}
/** 上游说「模型不行」的信号 —— 只收**模型级**的，映射成 404（搁置模型，不打死账号） */
const MODEL_ISSUE = /model.*not (found|exist|allowed|available)|no such model|不支持.*模型|模型.*(不存在|未开通|不可用)|无效模型\s*id|4130001|4100402/i;
/** 风控 —— 可重试（换新 uskey 就能过） */
const RISK_BLOCK = /4100404|风控拦截/;
/** 登录态过期 */
const AUTH_EXPIRED = /4100403|登录态过期|未登录/;
/** 内容过滤（身份句指纹） */
const CONTENT_FILTER = /4100406|非法请求/;
/**
* 上游内容过滤拦截时的统一提示（本插件自己的文案，不发给上游）。
*
* 覆盖的是「已知会被改写、仍被拦」这一种状态：性质是内容过滤，不是密钥或登录。
*/ const CONTENT_FILTER_HINT = "上游内容过滤拦截：系统提示词首句被当成身份指纹（不是密钥或登录问题）。主流客户端的默认首句（DSH / Claude Code / Codex）会按整句白名单换成带引导词的等价句；自己改过首句的请求不动。仍被拦说明这句还没进白名单 —— 在设置卡片里打开「被拒绝时加引导词重试」，插件会在被拦后给首行补一个引导词重试一次。";
/**
* 归一化请求体。
*
* @param sanitize 是否清理控制字符（默认关；见 `ShimOptions.sanitize`）
* @throws InvalidImageError 图片无法处理时（调用方返回 400）
*/
async function prepareBody(raw, firstLine, signal, sanitize = false) {
	const text0 = stripBom(raw);
	let json;
	try {
		json = JSON.parse(text0);
	} catch {
		return {
			body: text0,
			unavailableModel: null,
			slot: "",
			model: ""
		};
	}
	let changed = false;
	const canonical = canonicalModelId(json.model);
	if (canonical !== json.model) {
		json.model = canonical;
		changed = true;
	}
	const modelId = json.model === void 0 || json.model === null ? "" : String(json.model);
	if (modelId !== "" && isUnavailableModel(modelId)) return {
		body: text0,
		unavailableModel: modelId,
		slot: modelId,
		model: modelId
	};
	const tools = normalizeTools(json.tools);
	if (tools !== json.tools) {
		json.tools = tools;
		changed = true;
	}
	const messages0 = await normalizeMessages(json.messages, signal);
	if (messages0 !== json.messages) {
		json.messages = messages0;
		changed = true;
	}
	if (sanitize) {
		const cleaned = sanitizeBody(json);
		if (cleaned !== json) {
			json = cleaned;
			changed = true;
		}
	}
	const rewritten = rewriteAgentIdentity(json.messages);
	if (rewritten !== json.messages) {
		json.messages = rewritten;
		changed = true;
	}
	if (firstLine.mode === "always") {
		const forced = withFirstLine(json.messages, firstLine.text);
		if (forced !== json.messages) {
			json.messages = forced;
			changed = true;
		}
	}
	if (json.max_tokens === void 0 && json.max_completion_tokens === void 0) {}
	return {
		body: changed ? JSON.stringify(json) : text0,
		unavailableModel: null,
		slot: canonicalModelId(json.model),
		model: modelId
	};
}
function createMarvisShim(options) {
	const { credentials, firstLine, sanitize, observed, onServedChange, logger } = options;
	const token = randomBytes(32).toString("hex");
	let server;
	let port = 0;
	const ready = new Promise((resolve, reject) => {
		server = createServer$1((req, res) => {
			const downstream = new AbortController();
			const onClose = () => {
				if (!res.writableEnded) downstream.abort();
			};
			res.once("close", onClose);
			handle(req, res, downstream.signal).catch((err) => {
				if (downstream.signal.aborted || res.destroyed) return;
				logger?.error("dsh-marvis-connect: shim 处理请求失败", err);
				if (!res.headersSent) sendJson(res, 500, { error: {
					type: "internal",
					message: String(err?.message ?? err)
				} });
				else res.end();
			}).finally(() => res.off("close", onClose));
		});
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			if (addr === null || typeof addr === "string") {
				reject(/* @__PURE__ */ new Error("shim 监听失败"));
				return;
			}
			port = addr.port;
			resolve();
		});
	});
	async function handle(req, res, signal) {
		const auth = String(req.headers.authorization ?? "");
		if (!safeEqual(auth.startsWith("Bearer ") ? auth.slice(7) : "", token)) {
			sendJson(res, 401, { error: {
				type: "unauthorized",
				message: "shim token 不匹配"
			} });
			return;
		}
		const url = req.url ?? "/";
		if (!/\/chat\/completions\b/.test(url)) {
			sendJson(res, 404, { error: {
				type: "not_found",
				message: `shim 不处理 ${url}`
			} });
			return;
		}
		const acct = await credentials();
		signal.throwIfAborted();
		if (acct === void 0) {
			sendJson(res, 401, { error: {
				type: "unauthorized",
				code: "not_signed_in",
				message: "尚未登录 Marvis，请在设置 → 插件 → Marvis 里登录。"
			} });
			return;
		}
		const rawBody = (await readBody(req)).toString("utf8");
		const cfg = firstLine();
		let prepared;
		try {
			let shouldSanitize = false;
			try {
				shouldSanitize = sanitize?.() === true;
			} catch (err) {
				logger?.warn("dsh-marvis-connect: 读取 sanitize 配置失败，本次按关闭处理", err);
			}
			prepared = await prepareBody(rawBody, cfg, signal, shouldSanitize);
		} catch (err) {
			if (signal.aborted) return;
			if (err instanceof InvalidImageError) {
				sendJson(res, 400, { error: {
					type: "invalid_image",
					message: `图片输入无效：${err.message}`
				} });
				return;
			}
			throw err;
		}
		if (prepared.unavailableModel !== null) {
			sendJson(res, 404, { error: {
				type: "model_unavailable",
				code: "model_unavailable",
				message: `模型「${prepared.unavailableModel.slice(0, 120)}」已被标记为持续不可用，这次请求没有发往上游。`
			} });
			return;
		}
		const slot = prepared.slot;
		const conversationId = newMarvisId("conv");
		const responseId = newMarvisId("resp");
		const nonce = randomUUID();
		const nav = findNativeDir();
		const generated = nav === void 0 ? void 0 : await generateUskey(nav, buildBusInfo({
			model: prepared.model === "" ? slot : prepared.model,
			originOpenID: acct.openid,
			agentTag: "main",
			conversationId,
			responseId,
			scene: "agent_chat"
		}, nonce));
		signal.throwIfAborted();
		if (generated === void 0 && nav !== void 0) logger?.warn("dsh-marvis-connect: beacon 生成 uskey 失败，本次退回随机 uskey（大概率 403）");
		if (nav === void 0) logger?.warn("dsh-marvis-connect: 没找到 beacon_wrapper.dll（未安装 Marvis 客户端），退回随机 uskey（上游会 403）");
		const headers = llmHeaders(acct, {
			agentTag: "main",
			scene: "agent_chat",
			conversationId,
			responseId,
			requestId: responseId,
			ext: {
				...generated === void 0 ? {} : {
					uskey: generated.uskey,
					qimei36: generated.qimei36
				},
				nonce,
				reqScene: 0,
				clientPlatform: "Windows",
				clientPlatformVersion: "1.60.3400.35"
			}
		});
		const callUpstream = (body) => fetch(`${BASE_V1}/chat/completions`, {
			method: "POST",
			headers,
			body,
			signal: AbortSignal.any([signal, AbortSignal.timeout(STREAM_IDLE_TIMEOUT_MS)])
		});
		let upstream;
		try {
			upstream = await callUpstream(prepared.body);
		} catch (err) {
			if (signal.aborted) return;
			sendJson(res, 503, { error: {
				type: "upstream_unreachable",
				code: "upstream_unreachable",
				message: `连不上 Marvis 网关：${String(err?.message ?? err)}`
			} });
			return;
		}
		if (upstream.ok) {
			await pipeThrough(upstream, res, slot, signal);
			return;
		}
		const text = await upstream.text().catch(() => "");
		if (signal.aborted) return;
		if (AUTH_EXPIRED.test(text) || upstream.status === 401) {
			sendJson(res, 401, { error: {
				type: "sign_in_expired",
				code: "sign_in_expired",
				message: "Marvis 登录态已过期，请重新登录。"
			} });
			return;
		}
		if (RISK_BLOCK.test(text)) {
			sendJson(res, 503, { error: {
				type: "risk_blocked",
				code: "risk_blocked",
				message: `上游风控拦截（一次性 uskey 用完或请求过密，重试即可）：${text.slice(0, 300)}`
			} });
			return;
		}
		if (MODEL_ISSUE.test(text) || upstream.status === 404) {
			const code = /(\d{6,7})/.exec(text)?.[1] ?? String(upstream.status);
			observed?.noteFailure(slot, code, text);
			sendJson(res, 404, { error: {
				type: "model_unavailable",
				code: "model_unavailable",
				message: `该模型在当前账号不可用：${text.slice(0, 300)}`
			} });
			return;
		}
		if (upstream.status === 403 && CONTENT_FILTER.test(text)) {
			if (cfg.mode !== "off") {
				const retried = await retryScrambled(prepared.body, callUpstream, cfg);
				if (retried !== null) {
					await pipeThrough(retried, res, slot, signal);
					return;
				}
			}
			if (signal.aborted) return;
			const blocked = identityBlockedInSystem(rawBody);
			sendJson(res, 403, { error: {
				type: "content_filtered",
				code: "content_filtered",
				message: CONTENT_FILTER_HINT,
				...blocked ? { detail: "system 首行含已知身份短语" } : {},
				upstream: text.slice(0, 300)
			} });
			return;
		}
		res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
		res.end(text || null);
	}
	/** 403 兜底：给首行补引导词后重试**一次**；成功返回 Response，失败返回 null */
	async function retryScrambled(raw, callUpstream, cfg) {
		let json;
		try {
			json = JSON.parse(raw);
		} catch {
			return null;
		}
		let messages = scrambleIdentity(json.messages);
		if (messages === json.messages) {
			messages = withFirstLine(json.messages, cfg.text || "Context: You are a helpful assistant.");
			if (messages === json.messages) return null;
		}
		try {
			const retry = await callUpstream(JSON.stringify({
				...json,
				messages
			}));
			return retry.ok ? retry : null;
		} catch {
			return null;
		}
	}
	/**
	* 从响应头里取模型名（**兜底**用）。
	*
	* ⚠ 响应头里的名字是腾讯内部的槽位代号，不是真实模型名：
	*     marvis-actual-model: deepseek-v4.1-flash-external   ← 代号
	*     body.model:          deepseek-v4-1-flash-261017     ← 真实模型
	*   所以只有在 body 拿不到真实名（为 `default` 或缺失）时才用它。
	*
	* 三种形态（按可靠性从高到低）：
	*     marvis-routed: true + marvis-routed-model: qwen-finetune-Dpo-1020
	*     marvis-actual-model: hy4
	*     marvis-actual-model: server:289638    ← 内部编号，不能用
	*/
	function modelFromHeaders(headers) {
		const routedModel = headers.get("marvis-routed-model");
		if (routedModel !== null && routedModel.trim() !== "") return routedModel.trim();
		const actual = headers.get("marvis-actual-model");
		if (actual === null) return "";
		const name = actual.trim();
		if (name === "" || name.startsWith("server:")) return "";
		return name;
	}
	/**
	* 从响应首块的文本里抠出 `model` 字段。
	*
	* 两种形态都要认：
	*   · **流式**：首块是若干行 `data: {...}`，`model` 在每帧里（实测第一帧就有）；
	*   · **非流式**：整块就是 `{"id":…,"model":"…",…}` 一个 JSON 对象。
	*
	* 首块可能把一行 SSE 切断（网络分块与行边界无关），所以拿不到就返回空串，
	* 由调用方继续攒下一块再试。
	*/
	function modelFromChunk(text) {
		const trimmed = text.trimStart();
		if (trimmed.startsWith("{")) try {
			const j = JSON.parse(trimmed);
			return typeof j.model === "string" ? j.model : "";
		} catch {}
		for (const raw of text.split(/\r?\n/)) {
			const line = raw.trimEnd();
			if (!line.startsWith("data:")) continue;
			const payload = line.slice(5).trim();
			if (payload === "" || payload === "[DONE]") continue;
			try {
				const j = JSON.parse(payload);
				if (typeof j.model === "string") return j.model;
			} catch {
				continue;
			}
		}
		return "";
	}
	/**
	* 把上游响应原样交回客户端。
	*
	* ⚠ 绝不在转发里读整条流 —— 读了就是「只有第一段就结束」。这里只在一开始
	*   留一小段文本用来认 `model`（发现实测模型），认完立刻继续按块透传。
	*
	* 只在收到**第一块**时尝试解析，之后不再检查。
	*/
	async function pipeThrough(upstream, res, slot, signal) {
		if (signal.aborted || res.destroyed) {
			await upstream.body?.cancel().catch(() => {});
			return;
		}
		const headers = {};
		const ct = upstream.headers.get("content-type") ?? "";
		headers["content-type"] = /event-stream/i.test(ct) || ct === "" ? "text/event-stream; charset=utf-8" : ct;
		headers["cache-control"] = "no-cache";
		res.writeHead(upstream.status, headers);
		if (upstream.body === null) {
			res.end();
			return;
		}
		const reader = upstream.body.getReader();
		/** 首块累积的文本，只用来认 model；认出来或攒够就清掉 */
		let head = "";
		let probed = false;
		const record = (served) => {
			if (probed || served === "" || slot === "") return;
			if (served === "default") return;
			probed = true;
			const prev = observed?.servedOf(slot);
			observed?.noteServed(slot, served);
			if (prev !== served) onServedChange?.();
		};
		const headFallback = modelFromHeaders(upstream.headers);
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done || signal.aborted || res.destroyed) break;
				if (value === void 0) continue;
				res.write(Buffer.from(value));
				if (!probed) {
					head += Buffer.from(value).toString("utf8");
					const served = modelFromChunk(head);
					if (served !== "") {
						record(served === "default" ? headFallback : served);
						head = "";
					} else if (head.length > 65536) {
						record(headFallback);
						head = "";
					}
				}
			}
			if (!probed && !signal.aborted) record(headFallback);
		} catch (err) {
			if (!signal.aborted) logger?.warn("dsh-marvis-connect: 上游流中断", err);
		} finally {
			try {
				await reader.cancel();
			} catch {}
			if (!res.destroyed) res.end();
		}
	}
	return {
		ready,
		baseUrl: () => `http://127.0.0.1:${port}`,
		token: () => token,
		close: async () => {
			if (server === void 0) return;
			server.close();
			await once(server, "close").catch(() => {});
			server = void 0;
		}
	};
}
// src/adapter.ts
/**
* `marvis` pi-ai provider。
*
* 结构同 dsh-lingxi-connect / dsh-musework-connect：loopback adapter，
* shim 负责 wire 转换，这里只描述模型并指向 shim 的 OpenAI 兼容端点。
*
* Marvis 上游本身就是原生 OpenAI 形状（messages / tools / text / reasoning_content），
* 所以用 `openai-completions` 而不是 anthropic-messages。
*
* @module dsh-marvis-connect/adapter
*/
/** Provider route this bundle owns */
const MARVIS_PROVIDER = "marvis";
/** 订阅制，没有公开单价，成本记 0 */
const NO_COST = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0
};
const REASONING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
const INERT_AUTH = {
	credentials: {
		async read() {},
		async list() {
			return [];
		},
		async modify() {
			throw new Error("dsh-marvis-connect: no pi-ai credential lifecycle");
		},
		async delete() {}
	},
	authContext: {
		async env() {},
		async fileExists() {
			return false;
		}
	}
};
/**
* 把上游支持的推理挡位映射成 pi-ai 的 thinkingLevelMap。
*
* Marvis 只给 `low` / `high` / `max` 三档（部分模型不给）。DSH 的档位更细，
* 中间档全部置 null —— 用户选了不支持的值时 pi-ai 会回落到默认，
* 而不是发一个上游不认的字符串换回 400。
*/
function thinkingFields(efforts) {
	const offered = new Set(efforts);
	if (!REASONING_LEVELS.some((level) => level !== "off" && offered.has(level))) return { reasoning: false };
	const map = {};
	for (const level of REASONING_LEVELS) map[level] = offered.has(level) ? level : null;
	return {
		reasoning: true,
		thinkingLevelMap: map
	};
}
function toPiModel(slot, baseUrl) {
	const thinking = thinkingFields(slot.efforts);
	return {
		id: slot.declared,
		name: slot.name,
		api: "openai-completions",
		provider: MARVIS_PROVIDER,
		baseUrl,
		input: slot.supportsImages ? ["text", "image"] : ["text"],
		reasoning: thinking.reasoning,
		...thinking.thinkingLevelMap === void 0 ? {} : { thinkingLevelMap: thinking.thinkingLevelMap },
		cost: NO_COST,
		compat: { supportsDeveloperRole: false },
		...slot.contextWindow > 0 ? { contextWindow: slot.contextWindow } : {},
		...slot.maxTokens > 0 ? { maxTokens: slot.maxTokens } : {}
	};
}
function createMarvisAdapter(options) {
	const { shim, disabledModels, observed, resolveAttachments } = options;
	/**
	* 当前有效的槽位列表。
	*
	* 有实测就用实测的模型名；上游明确拒绝过（`4130001 无效模型id`）的槽位直接不出现在列表里 ——
	* 让用户选一个必然 400 的模型是没有意义的。
	*/
	const liveSlots = () => {
		const data = observed?.get() ?? {
			served: {},
			failed: {}
		};
		return resolveSlots(data.served, data.failed).filter((s) => s.failure === void 0);
	};
	const buildModels = () => {
		const baseUrl = `${shim.baseUrl()}/v1`;
		const blocked = new Set(disabledModels());
		return liveSlots().filter((slot) => !blocked.has(slot.declared)).map((slot) => toPiModel(slot, baseUrl));
	};
	const provider = {
		...createProvider({
			id: MARVIS_PROVIDER,
			name: "Marvis",
			auth: { apiKey: {
				name: "Marvis shim token",
				async resolve({ credential }) {
					const apiKey = credential?.key;
					return apiKey === void 0 || apiKey.length === 0 ? void 0 : {
						auth: { apiKey },
						source: "Marvis"
					};
				}
			} },
			models: buildModels(),
			api: openAICompletionsApi()
		}),
		getModels: () => buildModels()
	};
	const profileFields = {
		provider: MARVIS_PROVIDER,
		displayName: "Marvis",
		streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
		retryPolicy: resolveRetryPolicy(void 0, "dsh-marvis-connect retryPolicy"),
		configuredMaxTokens: /* @__PURE__ */ new Map(),
		modelErrors: /* @__PURE__ */ new Map(),
		maxRequestImageBytes: 20971520,
		requestImagePixelBudget: 4194304,
		requestImageMaxBytes: 1048576,
		maxImageBytes: 1048576,
		requestImageBudgetCount: 4,
		piProvider: provider
	};
	const buildProfile = () => ({
		...profileFields,
		piProvider: {
			...provider,
			models: buildModels()
		}
	});
	let profiles = /* @__PURE__ */ new Map([[MARVIS_PROVIDER, buildProfile()]]);
	return {
		adapter: new PiAiAdapter({
			profiles: () => profiles,
			auth: INERT_AUTH,
			resolveApiKey: async () => shim.token(),
			...resolveAttachments === void 0 ? {} : { resolveAttachments },
			resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(attachments, (p) => p, ref)
		}),
		invalidate: () => {
			profiles = /* @__PURE__ */ new Map([[MARVIS_PROVIDER, buildProfile()]]);
		}
	};
}
// src/refresh.ts
/**
* 续期。
*
* ⚠⚠ 上游有**两个**长得像续期的端点，只有一个能用：
*
*   ✅ `POST /marvis_client_login/marvis_refresh_token`
*      body `{"userInfo":{openId,refreshToken,accessToken,loginType:"Marvis"}}`
*      resp `{"code":0,"msg":"RC_SUCCESS","user_info":{"access_token","expires_in",…}}`
*      —— access_token **不变**，只重置有效期。
*
*   ❌ `GET /v3/marvis_refresh_token?refresh_token=…`
*      恒定回 `-109 RefreshToken missing required param`。用这个等于从不续期。
*
* ⚠ 续期必须**串行**（单号前提下同一时刻只允许一次）：并发两次会让后拿到的把先拿到的打掉。
*
* @module dsh-marvis-connect/refresh
*/
/**
* 这些业务码代表「登录态真的不能用了」。
*
* 其余（`-109` 参数、`-5` 缺头等）都是**插件自身**的问题，
* 当成「需要重新登录」会让用户去做无用的重登。
*/
const FATAL_CODES = /* @__PURE__ */ new Set([-107, -101]);
/** 串行化续期：同一时刻只跑一次，其余等它的结果 */
let inFlight;
/**
* 调一次续期。
*
* @throws 失败时抛出 Error；若业务码属于「登录态失效」，附带 `signIn: 'expired'`
*/
async function callRefresh(account) {
	const refreshToken = String(account.refreshToken ?? "");
	if (!refreshToken) throw new Error("没有 refresh token，无法续期；请重新登录。");
	const body = JSON.stringify({ userInfo: {
		openId: account.openid,
		refreshToken,
		accessToken: account.accessToken,
		loginType: "Marvis"
	} });
	const res = await fetch(`${BASE}${REFRESH_PATH}`, {
		method: "POST",
		headers: businessHeaders(account, {
			query: body,
			method: "POST"
		}),
		body,
		signal: AbortSignal.timeout(3e4)
	});
	const text = await res.text();
	let json;
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error(`续期接口返回的不是 JSON（${res.status}）：${text.slice(0, 200)}`);
	}
	const info = json?.user_info ?? json?.data ?? null;
	const biz = Number(json?.code ?? 0);
	const access = String(info?.access_token ?? info?.accessToken ?? "");
	if (!access || biz !== 0) {
		const err = /* @__PURE__ */ new Error(`续期失败（code=${String(json?.code ?? "?")}）：${String(json?.msg ?? text.slice(0, 200))}`);
		if (FATAL_CODES.has(biz)) Object.assign(err, { signIn: "expired" });
		throw err;
	}
	return {
		accessToken: access,
		refreshToken: String(info?.refresh_token || info?.refreshToken || "") || refreshToken,
		expiresAt: expiresAtOf(info, { fallbackMs: ttlFor(account.loginType) }),
		nickname: info?.nick_name ? String(info.nick_name) : void 0
	};
}
/**
* 续期（串行化）。
*
* @returns 成功时返回新字段；失败抛错。若被判定为登录态失效，错误上带 `signIn: 'expired'`。
*/
async function refreshAccount(account) {
	if (inFlight) await inFlight.catch(() => {});
	const run = callRefresh(account);
	inFlight = run;
	try {
		return await run;
	} finally {
		if (inFlight === run) inFlight = void 0;
	}
}
/** 距到期多久开始续期。微信 2 小时、QQ 30 天，5 分钟对两边都成立 */
const REFRESH_LEAD_MS = 3e5;
/** 现在是否该续期了 */
function needsRefresh(account, now = Date.now()) {
	if (!account.refreshToken) return false;
	return account.expiresAt - now <= REFRESH_LEAD_MS;
}
// src/index.ts
/** Stable Cordis plugin name (matched by cordis.patch.yml) */
const name = "llm-marvis";
/** The llm service is required before the provider can register. */
const inject = ["llm"];
const MARVIS_SETTINGS_NS = "marvis";
/**
* 写配置时用的 entry id。
*
* `settings.update(ns, ...)` 的 `ns` 是 **cordis.patch.yml 里的 entry id**，
* 不是 settings namespace —— 传错会报 `No configurable plugin entry "<ns>"`。
*/
function resolveEntryId(ctx) {
	return ctx.fiber?.entry?.options?.id ?? "llm-marvis";
}
/**
* 插件配置。
*
* 写进 profile 的 `cordis.patch.yml`，重启后保持：
*   · `firstLineMode`  首行改写的档位
*   · `firstLineText`  自定义首行（留空 = 内置兜底句）
*
* `disabledModels` 已废弃：禁用清单搬到 `.marvis-models.json`（见
* `MarvisModelStore`），这里只留作一次性迁移的来源。
*/
const Config = Schema.object({
	disabledModels: Schema.array(Schema.string()).description("Deprecated: moved to .marvis-models.json (read once for migration)").volatile(),
	firstLineMode: Schema.union([
		"off",
		"blocked",
		"always"
	]).description("身份句改写档位：off=只走白名单，blocked=被拒绝时加引导词重试一次，always=每个请求都换首行").default("blocked").volatile(),
	firstLineText: Schema.string().description("always 模式使用的首行；留空 = 内置兜底句").default("").volatile(),
	sanitizeControlChars: Schema.boolean().description("清理请求体里的控制字符（默认关）。这条规则来自别的 Marvis 接入实现，我们从未复现过「正文含控制字符 → 上游 403」，而且正常请求里控制字符会被 JSON.stringify 转义，不会以裸字节出现。只有确实遇到相关 403 时才建议打开。").default(false).volatile()
});
/**
* 读取配置字段。
*
* DSH 0.2.x 有两种形态：热重载前是裸值，之后可能变成带 `get()` 的引用。
* 两种都要认，否则开关在重启前生效、重启后失效。
*/
function readField(value) {
	if (value === void 0) return void 0;
	return typeof value.get === "function" ? value.get() : value;
}
function apply(ctx, config = {}) {
	let disposed = false;
	let shim;
	ctx.effect(() => () => {
		disposed = true;
		const started = shim;
		if (started !== void 0) started.ready.then(() => started.close()).catch(() => {});
		closeUskeyProvider();
	});
	const store = new MarvisAuthStore();
	/** 实测结果：每个槽位实际跑什么模型（跨进程保留） */
	const observed = new ObservedStore();
	observed.onWriteError = (message) => {
		ctx.logger.warn(`dsh-marvis-connect: 实测结果写盘失败（${observed.path}）：${message}`);
	};
	/** 当前首行改写配置 */
	const firstLine = () => {
		const mode = readField(config.firstLineMode);
		const text = readField(config.firstLineText);
		return {
			mode: mode === "off" || mode === "always" ? mode : "blocked",
			text: typeof text === "string" && text.trim() !== "" ? text.trim() : FALLBACK_FIRST_LINE
		};
	};
	/**
	* 模型禁用清单。
	*
	* 读**插件自己的文件**（内存副本），不再读 settings —— settings 文档被重置时
	* 整条 entry 会消失，schema 默认值（空数组 = 全部启用）会把用户的禁用静默抹掉。
	*/
	const modelStore = new MarvisModelStore(marvisModelsPath());
	modelStore.loadSync();
	const disabledModels = () => modelStore.blocked();
	/**
	* 取当前登录态；必要时先续期。
	*
	* 续期失败不抛死整个请求：登录态还在就继续用，让上游自己判 401。
	*/
	const credentials = async () => {
		let account = await store.load();
		if (account === void 0) return void 0;
		if (needsRefresh(account)) try {
			const next = await refreshAccount(account);
			const patched = await store.patch({
				accessToken: next.accessToken,
				refreshToken: next.refreshToken,
				expiresAt: next.expiresAt,
				...next.nickname === void 0 ? {} : { nickname: next.nickname }
			});
			if (patched !== void 0) account = patched;
		} catch (err) {
			ctx.logger.warn("dsh-marvis-connect: 续期失败，继续用当前登录态", err);
		}
		return account;
	};
	Promise.all([store.load(), observed.load()]).catch(() => void 0);
	(async () => {
		await observed.load().catch(() => void 0);
		if (disposed) return;
		trimQimeiWal();
		let marvis;
		/**
		* 出站字符清洗开关的当前值。
		*
		* shim 每次请求读它、web 路由读它 —— 只在这一处定义，
		* 免得两处各写一遍 `readField(...)` 将来漂移。
		*/
		const sanitizeOn = () => readField(config.sanitizeControlChars) === true;
		const started = shim = createMarvisShim({
			credentials,
			firstLine,
			sanitize: sanitizeOn,
			observed,
			onServedChange: () => marvis?.invalidate(),
			logger: ctx.logger
		});
		try {
			await started.ready;
		} catch (error) {
			ctx.logger.error("dsh-marvis-connect: shim 启动失败，provider 未注册", error);
			return;
		}
		if (disposed) return;
		let releaseAdapter;
		let reapply;
		/** 禁用清单早已搬到插件自己的文件；firstLine* 仍走 settings。 */
		const settings = {
			blockedIds: () => disabledModels(),
			setBlocked: async (ids) => {
				await modelStore.save(ids);
				reapply?.();
				announceModels();
			},
			firstLine,
			setFirstLine: async (next) => {
				const service = ctx.get("settings");
				if (service?.update === void 0) throw new Error("settings 服务不可用");
				await service.update(resolveEntryId(ctx), {
					...next.mode === void 0 ? {} : { firstLineMode: next.mode },
					...next.text === void 0 ? {} : { firstLineText: next.text }
				});
			},
			sanitize: sanitizeOn,
			setSanitize: async (on) => {
				const service = ctx.get("settings");
				if (service?.update === void 0) throw new Error("settings 服务不可用");
				await service.update(resolveEntryId(ctx), { sanitizeControlChars: on });
			}
		};
		/**
		* 目录变了之后必须做的一件事。
		*
		* `invalidate()` 只重建 adapter 内部的 profiles，**不会**通知前端；前端模型
		* 选择器监听 `llm/models-updated(provider)`，收到才重新拉 `listModels()`。
		* 漏掉广播的表现是「界面不更新，得手动刷新页面」。
		*/
		const announceModels = () => {
			reapply?.();
			ctx.events.emit("llm/models-updated", MARVIS_PROVIDER);
		};
		ctx.effect(() => ctx.on("loader/volatile-update", ((paths) => {
			if (paths.length === 0) return;
			reapply?.();
		})));
		if (!modelStore.hasFile()) {
			const legacy = readField(config.disabledModels);
			if (Array.isArray(legacy) && legacy.length > 0) try {
				await modelStore.save(legacy);
				ctx.logger.info(`dsh-marvis-connect: migrated ${legacy.length} disabled model(s) from settings to ${marvisModelsPath()}`);
			} catch (error) {
				ctx.logger.warn("dsh-marvis-connect: 迁移模型禁用清单失败", error);
			}
		}
		if (disposed) return;
		marvis = createMarvisAdapter({
			shim: started,
			disabledModels,
			observed,
			resolveAttachments: () => ctx.get("attachments")
		});
		reapply = () => marvis?.invalidate();
		releaseAdapter = ctx.llm.registerAdapter([MARVIS_PROVIDER], marvis.adapter);
		ctx.llm.registerConfigurableProviders([{
			provider: MARVIS_PROVIDER,
			displayName: "Marvis",
			settingsNs: MARVIS_SETTINGS_NS,
			settingsPath: [],
			declared: false
		}]);
		ctx.effect(() => () => {
			releaseAdapter?.();
		});
		ctx.inject(["webServer"], (webCtx) => {
			registerMarvisRoutes(webCtx, {
				store,
				observed,
				settings,
				logger: webCtx.logger
			});
		});
		ctx.logger.info(`dsh-marvis-connect: shim 已启动 ${started.baseUrl()}（未登录时请到设置 → 插件 → Marvis 登录）`);
	})().catch((error) => {
		ctx.logger.error("dsh-marvis-connect: 初始化失败", error);
	});
}
export { Config, MARVIS_PROVIDER, apply, dshHome, inject, name };
