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

import { BROWSER_UA, OAUTH_REDIRECT, QQ_APP_ID, WX_APP_ID } from './constants.ts'
import { expiresAtOf, ttlFor } from './expiry.ts'

/** 登录方式 */
export type LoginKind = 'QC' | 'WX'

/** 换取登录态后的账号形状 */
export interface ExchangedAccount {
  openid: string
  accessToken: string
  refreshToken?: string
  nickname?: string
  avatar?: string
  loginType: string
  /** 绝对毫秒时间戳 */
  expiresAt: number
  guid: string
  appid?: string
  scope?: string
  isLocked?: boolean
}

/**
 * 本机设备 guid —— 见 `device.ts`。
 *
 * ⚠ 没有安装 Marvis 客户端时没有注册表 `svid`，用「机器名 + 用户名」派生。
 *   同一台机器永远算出同一个，不会每次登录变。
 */
export { deviceGuid } from './device.ts'

/**
 * 拼授权页地址。
 *
 * @param loginType `QC` 或 `WX`
 * @param guid 设备 guid（微信的 state 就是它）
 */
export function authorizeUrl(loginType: LoginKind, guid: string): string {
  if (loginType === 'WX') {
    const p = new URLSearchParams({
      appid: WX_APP_ID,
      // ⚠ 必须带 ?login_type=WX，服务端靠它决定用哪个 app 的身份换 code
      redirect_uri: `${OAUTH_REDIRECT}?login_type=${loginType}`,
      response_type: 'code',
      scope: 'snsapi_login',
      state: guid,
    })
    return `https://open.weixin.qq.com/connect/qrconnect?${p}`
  }
  const p = new URLSearchParams({
    which: 'Login',
    display: 'pc',
    response_type: 'code',
    client_id: QQ_APP_ID,
    redirect_uri: `${OAUTH_REDIRECT}?login_type=${loginType}`,
    // ⚠ 必须与客户端逐字一致：`state=${Math.random()*100}` 是**小数**，不是整数
    state: String(Math.random() * 100),
  })
  return `https://graph.qq.com/oauth2.0/authorize?${p}`
}

/**
 * 从用户粘贴的内容里抠出授权码。
 *
 * 支持：纯 code / 完整回调 URL / 整段 JSON 里的 code 字段。
 */
export function extractCode(input: unknown): string | null {
  const s = String(input ?? '').trim()
  if (!s) return null
  try {
    const u = new URL(s)
    const c = u.searchParams.get('code')
    if (c) return c
  } catch {
    /* 不是 URL，往下走 */
  }
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s) as Record<string, unknown>
      const c = j?.code ?? (j?.user_info as Record<string, unknown> | undefined)?.code
      // 失败响应的 code 是数字错误码，成功时才是字符串
      if (typeof c === 'string' && c.length > 4) return c
    } catch {
      /* 不是 JSON */
    }
  }
  const m = /(?:^|[?&])code=([^&\s]+)/.exec(s)
  if (m) return decodeURIComponent(m[1])
  if (/^[A-Za-z0-9_-]{8,}$/.test(s)) return s
  return null
}

/**
 * 从回调地址里取 `state`。
 *
 * ⚠ 必须按**字符串**原样保留：QQ 的 state 是 `31.1177412` 这种小数，
 *   转成数字再转回字符串会变形，服务端比对就不过。
 */
export function stateOf(callbackUrl: unknown): string {
  try {
    return new URL(String(callbackUrl)).searchParams.get('state') ?? ''
  } catch {
    const m = /[?&]state=([^&\s#]+)/.exec(String(callbackUrl ?? ''))
    return m ? m[1] : ''
  }
}

/**
 * 把响应头里的 `Set-Cookie` 拆成 `name -> value`（同名只留第一个）。
 *
 * ⚠ 不能 `headers.get('set-cookie')` 再 `split(',')` —— `Expires=Wed, 01 Jan…`
 *   里的那个逗号会把一条 cookie 劈成两半。
 */
export function parseSetCookies(headers: Headers): Map<string, string> {
  const lines: string[] =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : String(headers.get('set-cookie') ?? '')
          .split(/,(?=\s*[^;=]+=)/)
          .filter(Boolean)

  const jar = new Map<string, string>()
  for (const line of lines) {
    const pair = String(line).split(';')[0]
    const i = pair.indexOf('=')
    if (i <= 0) continue
    const name = pair.slice(0, i).trim()
    const value = pair.slice(i + 1).trim()
    if (!name || jar.has(name)) continue
    jar.set(name, value)
  }
  return jar
}

/** `login_type`（QC / WX）→ `Ual-Access-Login-Type` 的取值：QC = 1、WX = 2 */
export function loginTypeCode(raw: unknown): string {
  const s = String(raw ?? '')
  if (s === '2') return '2'
  return /^WX/i.test(s) ? '2' : '1'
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
export function accountFromCookies(
  jar: Map<string, string>,
  opts: { loginType?: string; guid?: string } = {},
): ExchangedAccount | null {
  const openid = jar.get('openid')
  const accessToken = jar.get('accesstoken') ?? jar.get('access_token')
  if (!openid || !accessToken) return null

  const expire = jar.get('access_token_expire_time')
  const rawLoginType = jar.get('logintype') || opts.loginType || ''
  const typeCode = loginTypeCode(rawLoginType)

  return {
    openid,
    accessToken,
    refreshToken: jar.get('refreshtoken') || undefined,
    nickname: jar.get('nickname') ? safeDecode(jar.get('nickname')!) : undefined,
    avatar: jar.get('head_img_url') ? safeDecode(jar.get('head_img_url')!) : undefined,
    loginType: typeCode,
    expiresAt: expiresAtOf(
      { access_token_expire_time: expire },
      { fallbackMs: ttlFor(typeCode) },
    ),
    guid: opts.guid ?? '',
    appid: jar.get('appid'),
    scope: jar.get('scope'),
    isLocked: /^(1|true|yes)$/i.test(jar.get('is_locked') ?? ''),
  }
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/**
 * 换登录态失败时的两个死码 —— **都不是「账号错」**。
 *
 *   `-109 RC_PARAMS_INVALID` 参数检查没通过（最常见是缺 guid）。
 *        参数检查发生在 code 校验之前，所以**不能**从 -109 反推 code 是否过期。
 *   `-107` 参数已通过，认证/会话校验失败（code 无效、已过期或已被消费）。
 */
function loginError(errCode: unknown, msg: string): Error {
  const code = Number(errCode)
  const hint =
    code === -109
      ? '（-109 RC_PARAMS_INVALID：请求参数检查未通过 —— 最常见是缺设备 guid。参数检查在 code 校验之前，不能据此判断 code 是否过期）'
      : code === -107
        ? '（-107：参数已通过，认证/会话校验失败 —— code 无效、已过期或已被消费。请重新走一遍登录）'
        : ''
  return new Error(`登录失败（code=${String(errCode)}）：${msg}${hint}`)
}

/**
 * 用授权码换登录态。
 *
 * ⚠ 必须 `redirect: "manual"`：跟着 302 跳过去只会落到「正在完成授权…」的落地页，
 *   登录态（那串 Set-Cookie）就丢了。
 * ⚠ 这里**不要**复用 `businessHeaders()`：`Ual-Access-*` 签名头会让 WAF 直接 400。
 *   `Ual-Access-Guid` 是唯一必须的 `Ual-` 头，且它不是签名，只是设备标识。
 */
export async function exchangeCode(
  code: string,
  loginType: LoginKind,
  guid: string,
  state?: string,
): Promise<ExchangedAccount> {
  if (!code) throw new Error('换取登录态失败：没有授权码。请重新走一遍登录。')
  if (!guid) {
    throw new Error(
      '换取登录态失败：缺少设备 guid（请求头 Ual-Access-Guid）。不带它服务端一律 -109。',
    )
  }

  // ⚠ query 里只能有 login_type / code / state：多一个参数服务端就 -109
  const params: Record<string, string> = { login_type: loginType, code }
  if (state) params.state = String(state)
  const url = `${OAUTH_REDIRECT}?${new URLSearchParams(params).toString()}`

  const res = await fetch(url, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      'User-Agent': BROWSER_UA,
      'Ual-Access-Guid': guid,
    },
    signal: AbortSignal.timeout(30_000),
  })

  // ① 成功形态：302 + Set-Cookie
  const fromCookie = accountFromCookies(parseSetCookies(res.headers), { loginType, guid })
  if (fromCookie) return fromCookie

  // 3xx 却没给登录 cookie：风控页 / 协议变更
  if (res.status >= 300 && res.status < 400) {
    const to = res.headers.get('location') ?? ''
    throw new Error(
      `登录失败：服务端返回 ${res.status}，但没有下发登录 Cookie（Location=${to || '空'}）。请重新走一遍登录。`,
    )
  }

  // ② 兼容形态：200 + JSON
  const text = await res.text()
  let body: Record<string, unknown>
  try {
    body = JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new Error(
      `登录接口返回的既不是 302 + Cookie 也不是 JSON（HTTP ${res.status}）：${text.slice(0, 200) || '空响应'}`,
    )
  }

  const info = (body?.user_info ?? body?.data ?? body) as Record<string, unknown> | null
  const accessToken = String(info?.access_token ?? info?.accessToken ?? '')
  const openid = String(info?.openid ?? info?.openId ?? info?.open_id ?? '')
  const biz = Number(body?.code ?? 0)

  if (accessToken && openid && (biz === 0 || Number.isNaN(biz))) {
    const typeCode = loginTypeCode(info?.login_type ?? loginType)
    return {
      openid,
      accessToken,
      refreshToken: info?.refresh_token ? String(info.refresh_token) : undefined,
      nickname: info?.nick_name ? safeDecode(String(info.nick_name)) : undefined,
      avatar: info?.head_img_url ? safeDecode(String(info.head_img_url)) : undefined,
      loginType: typeCode,
      expiresAt: expiresAtOf(info as never, { fallbackMs: ttlFor(typeCode) }),
      guid,
    }
  }

  throw loginError(biz || res.status, String(body?.msg ?? '未返回 access_token / openid'))
}
