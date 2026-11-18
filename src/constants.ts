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
export const BASE = 'https://yybadaccess.3g.qq.com'

/** 推理 API 基址 —— pi-ai 的 baseURL，SDK 会拼成 `<baseURL>/chat/completions` */
export const BASE_V1 = `${BASE}/v1`

/** 上游 business id（请求头 `Ual-Access-Businessid`） */
export const BUSINESS_ID = 'marvis_client'

/**
 * 业务接口签名用的 accessKey。
 *
 * 明文硬编码在 Marvis 渲染层里（`fpzkeTlcGLVP37qiOWd29MyaOqaJYxMi`），不是密钥。
 */
export const ACCESS_KEY = 'fpzkeTlcGLVP37qiOWd29MyaOqaJYxMi'

/** QQ 互联 / 微信开放平台 appid（登录用） */
export const QQ_APP_ID = '1903794758'
export const WX_APP_ID = 'wxb650708317d56f88'

/** 登录回调基址（`redirect_uri` 固定在服务端，改不了） */
export const OAUTH_REDIRECT = `${BASE}/marvis_client_login/marvis_oauth`

/**
 * 续期端点（POST）。
 *
 * `GET /v3/marvis_refresh_token` 是错的端点，恒定回 `-109`，续期从来没成功过。
 * 真实端点是这个，body 为 `{userInfo:{openId,refreshToken,accessToken,loginType:"Marvis"}}`。
 */
export const REFRESH_PATH = '/marvis_client_login/marvis_refresh_token'

/** 令牌钱包（业务接口，要签名） */
export const WALLET_PATH = '/v3/marvis_get_wallet'

/** 用户昵称（业务接口，要签名；不走 `Ual-Access-Access-Token`） */
export const USER_INFO_PATH = '/marvis_client/marvis_get_user_info'

/** 登录类型码：QC = QQ（1），WX = 微信（2）。对应 `Ual-Access-Login-Type` */
export const LOGIN_TYPE = { QC: '1', WX: '2' } as const

/**
 * 模型网关的 UA —— **必须是 Marvis agent 自己的**。
 *
 * 换成浏览器 UA 或自己的 UA 会被风控拦（4100404）。这不是伪装，是这个端点的准入条件。
 */
export const CLIENT_UA = 'AsyncOpenAI/Python 2.32.0'

/**
 * 业务接口（`/v3/*`、登录）的浏览器 UA。
 *
 * 服务端按它识别调用方：普通 Chrome UA 会让 `marvis_oauth` 恒定回 `-109 RC_PARAMS_INVALID`。
 */
export const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Marvis/1.60.3300.408 Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36'

/** 上报给上游的 osVersion（照抄客户端） */
export const OS_VERSION = 'Windows-10-10.0.26200'

/** 上报给上游的 clientVersion（照抄客户端） */
export const CLIENT_VERSION = '1.60.3300.765'

/**
 * uskey 的字节长度。
 *
 * ⚠ 服务端**不校验 uskey 内容**（marvis2api 实测：纯随机 32 字节、带真实前缀、空串都过），
 *   只要求每请求唯一。长度选 376 是为了与历史实现保持同一形态，不是硬性要求。
 */
export const USKEY_BYTES = 376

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
export const USKEY_PREFIX = 'CsDVDCER'

/** 默认输出上限（Marvis 的 default 槽位写的是 32000） */
export const DEFAULT_OUTPUT = 32_000
