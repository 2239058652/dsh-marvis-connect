/**
 * 请求头与签名。
 *
 * 两个上游，两套鉴权，**不能混**（混了会从 403 风控变成 401 登录态过期）。
 *
 * @module dsh-marvis-connect/protocol
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  ACCESS_KEY,
  BROWSER_UA,
  BUSINESS_ID,
  CLIENT_UA,
  CLIENT_VERSION,
  OS_VERSION,
  USKEY_BYTES,
  USKEY_PREFIX,
} from './constants.ts'

/** 一个已登录的 Marvis 账号（模型请求要的就是这四件套） */
export interface Credentials {
  openid: string
  accessToken: string
  guid: string
  loginType: string
}

/** 一个登录态（比 Credentials 多出续期要用、UI 要显示的字段） */
export interface MarvisAccount extends Credentials {
  refreshToken?: string
  nickname?: string
  avatar?: string
  /** 绝对毫秒时间戳 */
  expiresAt: number
}

/**
 * 现签一个 uskey。
 *
 * ⚠ 每次请求都必须重新生成 —— 上游只校验「每请求唯一」。
 *   这是本地调用，毫秒级，不联网。
 *
 * ⚠ 前缀是真实客户端的固定值（`CsDVDCER`），后面跟随机字节：
 *   内容仍然每请求不同，但整体形态与 Qimei SDK 生成的一致。
 */
export function localUskey(): string {
  return USKEY_PREFIX + randomBytes(USKEY_BYTES).toString('base64')
}

/**
 * `Ual-Access-MarvisExt` 的值。
 *
 * 字段照抄 Marvis agent 的 `build_llm_auth_headers`。
 * ⚠ 序列化不能有空格：服务端按原文字符串校验。
 * ⚠ 2026-11-18 实测：`qimei36` / `clientPlatform` / `clientPlatformVersion` 三项
 *   真实客户端都会发，配合真 uskey 才能过风控（见 `uskey.ts`）。
 */
export function marvisExt(
  acct: Pick<Credentials, 'guid'>,
  extra: {
    qimei36?: string
    uskey?: string
    nonce?: string
    reqScene?: number
    clientPlatform?: string
    clientPlatformVersion?: string
  } = {},
): string {
  const base: Record<string, unknown> = {
    osVersion: OS_VERSION,
    guid: acct.guid,
    uskey: extra.uskey ?? localUskey(),
    nonce: extra.nonce ?? randomUUID(),
    reqScene: extra.reqScene ?? 1,
    taskType: 'user',
    clientVersion: CLIENT_VERSION,
    isIoa: false,
  }
  // qimei36 必须排在最前（客户端就是那个顺序），且只有拿到真值才发
  const out: Record<string, unknown> = {}
  if (extra.qimei36 !== undefined && extra.qimei36 !== '') out.qimei36 = extra.qimei36
  Object.assign(out, base)
  if (extra.clientPlatform !== undefined) out.clientPlatform = extra.clientPlatform
  if (extra.clientPlatformVersion !== undefined) out.clientPlatformVersion = extra.clientPlatformVersion
  return JSON.stringify(out)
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
export function llmHeaders(
  acct: Credentials & { loginType?: string },
  opts: {
    agentTag?: string
    conversationId?: string
    responseId?: string
    scene?: string
    requestId?: string
    ext?: {
      qimei36?: string
      uskey?: string
      nonce?: string
      reqScene?: number
      clientPlatform?: string
      clientPlatformVersion?: string
    }
  } = {},
): Record<string, string> {
  const requestId = opts.requestId ?? opts.responseId ?? ''
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': CLIENT_UA,
    'X-Stainless-Lang': 'python',
    'X-Stainless-Package-Version': '2.32.0',
    'X-Stainless-OS': 'Windows',
    'X-Stainless-Arch': 'other:amd64',
    'X-Stainless-Runtime': 'CPython',
    'X-Stainless-Runtime-Version': '3.11.9',
    'X-Stainless-Async': 'async:asyncio',
    'X-Stainless-Raw-Response': 'true',
    'X-Stainless-Retry-Count': '0',
    'X-Stainless-Read-Timeout': '600.0',
    Authorization: 'Bearer placeholder',
    'Ual-Access-Openid': acct.openid,
    'Ual-Access-Access-Token': acct.accessToken,
    // 真实客户端发 6；旧实现发 1，实测两者都能过（鉴权之后才查风控）
    'Ual-Access-Login-Type': acct.loginType ?? '6',
    'Ual-Access-Guid': acct.guid,
    'Marvis-AgentTag': opts.agentTag ?? 'main',
    'Marvis-Conversation-ID': opts.conversationId ?? '',
    'Marvis-Response-ID': opts.responseId ?? '',
    'Marvis-Scene': opts.scene ?? 'agent_chat',
    'Marvis-Protocol-Version': '1000',
    'X-Device-GUID': acct.guid,
    'Ual-Access-MarvisExt': marvisExt(acct, {
      ...(opts.ext ?? {}),
      ...(opts.ext?.reqScene === undefined && opts.scene !== undefined
        ? { reqScene: opts.scene === 'agent_chat' ? 0 : 1 }
        : {}),
    }),
  }
  if (requestId !== '') headers['Ual-Access-Requestid'] = requestId
  return headers
}

/**
 * `/v3/*` 与 `/marvis_client_login/*` 的签名：`md5(query + timestamp + accessKey + nonce)`。
 *
 * @param query 签名原文 —— GET 是查询串（不含 `?`），POST 是 JSON body
 */
export function ualSignature(query: string, timestamp: string, nonce: string): string {
  return createHash('md5').update(query + timestamp + ACCESS_KEY + nonce).digest('hex')
}

/** `ua1Signature` 生成一次签名所需的随机 nonce（4 位数字） */
export function newNonce(): string {
  return String(1000 + Math.floor(Math.random() * 9000))
}

/**
 * 业务接口的完整请求头。
 *
 * @param query 签名原文 —— GET 是查询串（不含 `?`），POST 是 JSON body
 */
export function businessHeaders(acct: Credentials, opts: { query: string; method?: string }): Record<string, string> {
  const timestamp = String(Date.now())
  const nonce = newNonce()
  return {
    Accept: '*/*',
    'Content-Type': 'application/json; charset=utf-8',
    'User-Agent': BROWSER_UA,
    'Ual-Access-Businessid': BUSINESS_ID,
    'Ual-Access-Timestamp': timestamp,
    'Ual-Access-Nonce': nonce,
    'Ual-Access-Signature': ualSignature(opts.query, timestamp, nonce),
    'Ual-Access-Guid': acct.guid,
    'Ual-Access-Access-Token': acct.accessToken,
    'Ual-Access-Login-Type': acct.loginType,
    'Ual-Access-Openid': acct.openid,
  }
}
