/**
 * 业务接口：令牌钱包、用户昵称。
 *
 * 都是 `/v3/*` 或 `/marvis_client/*`，**要签名**（`businessHeaders`），
 * 但**不带**模型网关那套 `Ual-Access-Access-Token` —— 带了反而 500。
 *
 * @module dsh-marvis-connect/upstream
 */

import { BASE, USER_INFO_PATH, WALLET_PATH } from './constants.ts'
import { businessHeaders, ualSignature } from './protocol.ts'
import { newNonce } from './protocol.ts'
import type { Credentials } from './protocol.ts'

/** 令牌钱包 */
export interface Wallet {
  totalTokens: number
  usedTokens: number
  availTokens: number
  frozenTokens: number
  status?: string
}

function toNumber(value: unknown): number {
  const n = Number(value ?? 0)
  return Number.isFinite(n) ? n : 0
}

/**
 * 读令牌钱包 `POST /v3/marvis_get_wallet`。
 *
 * 响应形如 `{ data: { total_tokens, used_tokens, frozen_tokens, avail_tokens, total_cost, status } }`。
 * 上游不返回重置时间，卡片上的「下一个重置」按北京时间每天 0 点推算。
 */
export async function fetchWallet(acct: Credentials): Promise<Wallet> {
  const body = '{}'
  const res = await fetch(`${BASE}${WALLET_PATH}`, {
    method: 'POST',
    headers: businessHeaders(acct, { query: body, method: 'POST' }),
    body,
    signal: AbortSignal.timeout(15_000),
  })

  const text = await res.text()
  if (!res.ok) throw new Error(`读取令牌钱包失败（HTTP ${res.status}）：${text.slice(0, 200)}`)

  let json: Record<string, unknown>
  try {
    json = JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new Error(`令牌钱包返回的不是 JSON：${text.slice(0, 200)}`)
  }

  const data = (json?.data ?? json) as Record<string, unknown>
  if (!data || typeof data !== 'object') throw new Error(`令牌钱包返回体没有 data：${text.slice(0, 200)}`)

  const total = toNumber(data.total_tokens)
  const used = toNumber(data.used_tokens)
  return {
    totalTokens: total,
    usedTokens: used,
    availTokens: toNumber(data.avail_tokens ?? Math.max(0, total - used)),
    frozenTokens: toNumber(data.frozen_tokens),
    status: data.status === undefined ? undefined : String(data.status),
  }
}

/** 用户昵称与头像 */
export interface UserProfile {
  nickname?: string
  avatar?: string
}

function rawLoginType(loginType: string): 'QC' | 'WX' {
  return loginType === '2' ? 'WX' : 'QC'
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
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
export async function fetchUserProfile(
  acct: Credentials & { refreshToken?: string },
  opts: { signal?: AbortSignal } = {},
): Promise<UserProfile | null> {
  if (!acct.openid || !acct.accessToken || !acct.guid) return null

  const body = JSON.stringify({
    userInfo: {
      openId: acct.openid,
      accessToken: acct.accessToken,
      refreshToken: String(acct.refreshToken ?? ''),
      loginType: rawLoginType(acct.loginType),
      guid: acct.guid,
    },
  })
  const timestamp = String(Date.now())
  const nonce = newNonce()

  let res: Response
  try {
    res = await fetch(`${BASE}${USER_INFO_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Accept: 'application/json',
        'Ual-Access-Businessid': 'marvis_client',
        'Ual-Access-Timestamp': timestamp,
        'Ual-Access-Nonce': nonce,
        'Ual-Access-Signature': ualSignature(body, timestamp, nonce),
      },
      body,
      signal: opts.signal ?? AbortSignal.timeout(10_000),
    })
  } catch {
    return null
  }

  let json: Record<string, unknown>
  try {
    json = (await res.json()) as Record<string, unknown>
  } catch {
    return null
  }
  if (Number(json?.ret ?? -1) !== 0 || !json?.nick_name) return null

  const nickname = safeDecode(String(json.nick_name)).trim()
  if (!nickname) return null
  const avatar = json.head_img_url ? safeDecode(String(json.head_img_url)) : ''
  return { nickname, ...(avatar ? { avatar } : {}) }
}

/**
 * 额度重置时间：Marvis 令牌额度**按北京时间每天 0 点**重置。
 *
 * ⚠ 上游 `/v3/marvis_get_wallet` **不返回**重置时间，这里按固定规则推算。
 *   规则若变，只改这一个函数。
 */
export function nextResetAt(now = new Date()): number {
  const CN_OFFSET_MS = 8 * 3600_000
  const cn = new Date(now.getTime() + CN_OFFSET_MS)
  const todayMidnightCn =
    Date.UTC(cn.getUTCFullYear(), cn.getUTCMonth(), cn.getUTCDate()) - CN_OFFSET_MS
  return now.getTime() < todayMidnightCn ? todayMidnightCn : todayMidnightCn + 86_400_000
}
