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
export const DEFAULT_TTL_MS = 30 * 24 * 60 * 60_000

/** 微信侧的 `expires_in` 只有 2 小时（实测 7200） */
export const WX_TTL_MS = 2 * 60 * 60_000

/**
 * 按登录方式给兜底 TTL —— 微信 2 小时、QQ 30 天，差 360 倍，不能共用一个值。
 *
 * @param loginType `"1"` / `"2"` / `"QC"` / `"WX"`
 */
export function ttlFor(loginType: unknown): number {
  const s = String(loginType ?? '').toUpperCase()
  return s === '2' || s === 'WX' || s === 'WXAPP' ? WX_TTL_MS : DEFAULT_TTL_MS
}

/** 上游 `user_info` 里可能出现的有效期字段 */
export interface ExpiryFields {
  access_token_expire_time?: unknown
  expires_in?: unknown
}

/**
 * 把上游 `user_info` 算成绝对毫秒时间戳。
 *
 * 优先顺序：`access_token_expire_time`（绝对）→ `expires_in`（相对）→ `fallbackMs`。
 */
export function expiresAtOf(
  info: ExpiryFields | null | undefined,
  opts: { fallbackMs?: number; now?: number } = {},
): number {
  const fallbackMs = opts.fallbackMs ?? DEFAULT_TTL_MS
  const now = opts.now ?? Date.now()

  const abs = Number(info?.access_token_expire_time ?? 0)
  if (Number.isFinite(abs) && abs > 0) return abs > 1e12 ? abs : abs * 1000

  const rel = Number(info?.expires_in ?? 0)
  if (Number.isFinite(rel) && rel > 0) return now + rel * 1000

  return now + fallbackMs
}
