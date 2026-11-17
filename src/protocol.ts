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
 */
export function localUskey(): string {
  return randomBytes(USKEY_BYTES).toString('base64')
}

/**
 * `Ual-Access-MarvisExt` 的值。
 *
 * 字段照抄 Marvis agent 的 `build_llm_auth_headers`。
 * ⚠ 序列化不能有空格：服务端按原文字符串校验。
 * ⚠ `qimei36` 要求与设备一致，拿不到真值就**整条字段不发**，不要用占位值冒充。
 */
export function marvisExt(acct: Pick<Credentials, 'guid'>): string {
  return JSON.stringify({
    osVersion: OS_VERSION,
    guid: acct.guid,
    uskey: localUskey(),
    nonce: randomUUID(),
    reqScene: 1,
    taskType: 'user',
    clientVersion: CLIENT_VERSION,
    isIoa: false,
  })
}

/**
 * 模型网关的完整请求头。
 *
 * 不要复用 `businessHeaders()`：`Ual-Access-*` 签名头会让 WAF 直接 400。
 */
export function llmHeaders(
  acct: Credentials,
  opts: { agentTag?: string; conversationId?: string; responseId?: string; scene?: string } = {},
): Record<string, string> {
  return {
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
    Authorization: 'Bearer placeholder',
    'Ual-Access-Openid': acct.openid,
    'Ual-Access-Access-Token': acct.accessToken,
    'Ual-Access-Login-Type': acct.loginType,
    'Ual-Access-Guid': acct.guid,
    'Marvis-AgentTag': opts.agentTag ?? 'auto_discovery',
    'Marvis-Conversation-ID': opts.conversationId ?? '',
    'Marvis-Response-ID': opts.responseId ?? '',
    'Marvis-Scene': opts.scene ?? 'preload_summary',
    'Marvis-Protocol-Version': '1000',
    'X-Device-GUID': acct.guid,
    'Ual-Access-MarvisExt': marvisExt(acct),
  }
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
