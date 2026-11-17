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

import { allSlots } from './catalog.ts'

/** 真实模型名 → 槽位名 */
const SLOT_BY_NAME: ReadonlyMap<string, string> = new Map(
  allSlots().map((s) => [s.name, s.slot] as const),
)

/** 槽位名 → 真实模型名 */
const NAME_BY_SLOT: ReadonlyMap<string, string> = new Map(
  allSlots().map((s) => [s.slot, s.name] as const),
)

/**
 * 明确不可用的模型 id。
 *
 * ⚠ 不能用「模型表 allowlist」代替：模型表是对外展示目录，
 *   旧版本里仍可能可用的真实槽位不在表里，拿表当准入会误伤它们。
 */
const UNAVAILABLE_MODEL_IDS: readonly string[] = ['kimi-k2.5']

/** 旧版存量的模型 id 别名：数字下标 → 槽位名（老版本把模型表持久化成了数组下标） */
const MODEL_ALIASES: Readonly<Record<string, string>> = Object.fromEntries(
  allSlots().map((s, index) => [String(index), s.slot] as const),
)

/** 已下线的旧显示名 → 当前槽位 */
const LEGACY_DISPLAY_ALIASES: Readonly<Record<string, string>> = {
  'deepseek-v4-pro-202606': 'deepseek-v4-pro-external',
}

/**
 * 把任意模型 id 归一成上游接受的**槽位名**；未知 id 原样返回。
 *
 * 支持：旧数字下标、已下线的旧显示名、真实模型名、已经是槽位名。
 */
export function canonicalModelId(model: unknown): string {
  const id = String(model ?? '')
  return MODEL_ALIASES[id] ?? LEGACY_DISPLAY_ALIASES[id] ?? SLOT_BY_NAME.get(id) ?? id
}

/** 槽位名 → 真实模型名（卡片与选择器显示用）；未知 id 原样返回 */
export function displayModelId(model: unknown): string {
  const id = String(model ?? '')
  return NAME_BY_SLOT.get(id) ?? id
}

/** 该模型是否属于明确不可用名单 */
export function isUnavailableModel(model: unknown): boolean {
  const id = String(model ?? '')
    .trim()
    .toLowerCase()
  if (UNAVAILABLE_MODEL_IDS.includes(id)) return true
  return UNAVAILABLE_MODEL_IDS.includes(canonicalModelId(id).toLowerCase())
}
