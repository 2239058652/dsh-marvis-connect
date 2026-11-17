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

import { BASE, REFRESH_PATH } from './constants.ts'
import { businessHeaders } from './protocol.ts'
import { expiresAtOf, ttlFor } from './expiry.ts'
import type { StoredAccount } from './auth.ts'

/**
 * 这些业务码代表「登录态真的不能用了」。
 *
 * 其余（`-109` 参数、`-5` 缺头等）都是**插件自身**的问题，
 * 当成「需要重新登录」会让用户去做无用的重登。
 */
const FATAL_CODES = new Set([-107, -101])

/** 串行化续期：同一时刻只跑一次，其余等它的结果 */
let inFlight: Promise<unknown> | undefined

export interface RefreshResult {
  accessToken: string
  refreshToken: string
  expiresAt: number
  nickname?: string
}

/** 上游续期响应里的 user_info */
interface RefreshInfo {
  access_token?: unknown
  accessToken?: unknown
  refresh_token?: unknown
  refreshToken?: unknown
  nick_name?: unknown
  access_token_expire_time?: unknown
  expires_in?: unknown
}

/**
 * 调一次续期。
 *
 * @throws 失败时抛出 Error；若业务码属于「登录态失效」，附带 `signIn: 'expired'`
 */
async function callRefresh(account: StoredAccount): Promise<RefreshResult> {
  const refreshToken = String(account.refreshToken ?? '')
  if (!refreshToken) throw new Error('没有 refresh token，无法续期；请重新登录。')

  // ⚠ `loginType` 恒为 "Marvis"：这不是 `Ual-Access-Login-Type`（那个是 QC→1 / WX→2）
  const body = JSON.stringify({
    userInfo: {
      openId: account.openid,
      refreshToken,
      accessToken: account.accessToken,
      loginType: 'Marvis',
    },
  })

  const res = await fetch(`${BASE}${REFRESH_PATH}`, {
    method: 'POST',
    headers: businessHeaders(account, { query: body, method: 'POST' }),
    body,
    signal: AbortSignal.timeout(30_000),
  })

  const text = await res.text()
  let json: Record<string, unknown>
  try {
    json = JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new Error(`续期接口返回的不是 JSON（${res.status}）：${text.slice(0, 200)}`)
  }

  const info = (json?.user_info ?? json?.data ?? null) as RefreshInfo | null
  const biz = Number(json?.code ?? 0)
  const access = String(info?.access_token ?? info?.accessToken ?? '')

  if (!access || biz !== 0) {
    const err = new Error(`续期失败（code=${String(json?.code ?? '?')}）：${String(json?.msg ?? text.slice(0, 200))}`)
    if (FATAL_CODES.has(biz)) Object.assign(err, { signIn: 'expired' })
    throw err
  }

  // ⚠ `refresh_token` 可能回**空串**（实测微信就回 ""）。
  //   空串是「这次没给新值」，不是「清空」—— 必须回退到旧的，否则下次直接短路，永不续期。
  const nextRefresh = String(info?.refresh_token || info?.refreshToken || '') || refreshToken

  return {
    accessToken: access,
    refreshToken: nextRefresh,
    expiresAt: expiresAtOf(info as never, { fallbackMs: ttlFor(account.loginType) }),
    nickname: info?.nick_name ? String(info.nick_name) : undefined,
  }
}

/**
 * 续期（串行化）。
 *
 * @returns 成功时返回新字段；失败抛错。若被判定为登录态失效，错误上带 `signIn: 'expired'`。
 */
export async function refreshAccount(account: StoredAccount): Promise<RefreshResult> {
  if (inFlight) await inFlight.catch(() => {})
  const run = callRefresh(account)
  inFlight = run
  try {
    return await run
  } finally {
    if (inFlight === run) inFlight = undefined
  }
}

/** 距到期多久开始续期。微信 2 小时、QQ 30 天，5 分钟对两边都成立 */
export const REFRESH_LEAD_MS = 5 * 60_000

/** 现在是否该续期了 */
export function needsRefresh(account: StoredAccount, now = Date.now()): boolean {
  if (!account.refreshToken) return false
  return account.expiresAt - now <= REFRESH_LEAD_MS
}
