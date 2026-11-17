/**
 * 模型表。
 *
 * ⚠ 关键约束（三条来自实测，改动前先读）：
 *
 *   1. `model` 字段要填**槽位名**，不是真实模型名。真实模型 id 传上去会 400「无效模型 id」。
 *      服务端再按槽位路由到真实模型（例：`main-auto` → `deepseek-v4-1-flash-261017`）。
 *      真实模型名只用于**显示**。
 *
 *   2. `main-auto` 家族在服务端是**按账号**改路由的：同一个槽位，A 号服务 261017，
 *      B 号可能被换到某个旧快照，而旧快照名字**不固定**（出现过 `deepseek-v4-flash-ga-260731`、
 *      `deepseek-v4-flash-202605`）。所以别信槽位名，只认响应体里的 `model` 字段。
 *
 *   3. 只列**真实存在**的槽位，不猜、不补。`local_model` / `warmup_model` /
 *      `*placeholder` 是内部占位，不对外。
 *
 * @module dsh-marvis-connect/catalog
 */

/** 一个可选的模型槽位 */
export interface MarvisSlot {
  /** 上游接受的槽位名（请求体里的 `model`） */
  slot: string
  /** 卡片/选择器上显示的真实模型名 */
  name: string
  contextWindow: number
  maxTokens: number
  supportsImages: boolean
  /** 上游接受的推理挡位；空数组表示不支持推理 */
  efforts: readonly string[]
}

/** 默认输出上限（Marvis 的 default 槽位写的是 32000） */
const DEFAULT_OUTPUT = 32_000

/**
 * 静态模型表。
 *
 * 注意：
 *  - 上下文窗口按 1M 声明：实测 `main-auto` 发 190,511 tokens 仍返回 200，
 *    已远超 `config_defaults.yaml` 声明的 128k。
 *  - `deepseek-v4-pro-external` 实测回的是 `deepseek-v4-1-flash-261017`，**不是**名字暗示的 pro。
 *    留这条的理由：auto 家族会被按账号改路由，这条是固定映射，可作为替代槽位。
 *  - `file-auto` / `computer-auto` / `browser-auto` / `app-auto` 实测全部路由到同一个快照，
 *    列出来只会在选择器里重复 4 条同名模型，所以只留 `main-auto`。
 */
const TABLE: readonly MarvisSlot[] = [
  {
    slot: 'main-auto',
    name: 'deepseek-v4-1-flash-261017',
    contextWindow: 1_000_000,
    maxTokens: DEFAULT_OUTPUT,
    supportsImages: true,
    efforts: ['low', 'high', 'max'],
  },
  {
    slot: 'deepseek-v4-pro-external',
    name: 'deepseek-v4-1-flash-261017-antidowngrade',
    contextWindow: 1_000_000,
    maxTokens: DEFAULT_OUTPUT,
    supportsImages: true,
    efforts: ['low', 'high', 'max'],
  },
  {
    slot: 'hy3-preview-agent',
    name: 'deepseek-v4-flash-ga-260731',
    contextWindow: 1_000_000,
    maxTokens: DEFAULT_OUTPUT,
    supportsImages: false,
    efforts: ['low', 'high', 'max'],
  },
  {
    slot: 'hy3-preview-agent-real',
    name: 'hy3',
    contextWindow: 1_000_000,
    maxTokens: DEFAULT_OUTPUT,
    supportsImages: false,
    efforts: ['low', 'high', 'max'],
  },
  {
    slot: 'claude-sonnet-4-6',
    name: 'claude-sonnet-4-6',
    contextWindow: 1_000_000,
    maxTokens: DEFAULT_OUTPUT,
    supportsImages: true,
    efforts: ['low', 'high', 'max'],
  },
  {
    slot: 'claude-opus-4-6',
    name: 'claude-opus-4-6',
    contextWindow: 1_000_000,
    maxTokens: DEFAULT_OUTPUT,
    supportsImages: true,
    efforts: ['low', 'high', 'max'],
  },
  {
    slot: 'gpt-5.4',
    name: 'gpt-5.4-2026-03-05',
    contextWindow: 1_000_000,
    maxTokens: DEFAULT_OUTPUT,
    supportsImages: true,
    efforts: ['low', 'high', 'max'],
  },
  {
    slot: 'hunyuan-turbos-vision',
    name: 'HY-Vision-2.0-instruct',
    contextWindow: 32_000,
    maxTokens: DEFAULT_OUTPUT,
    supportsImages: true,
    efforts: [],
  },
]

/** 全部槽位（展示顺序即此顺序） */
export function allSlots(): readonly MarvisSlot[] {
  return TABLE
}

/** 按显示名查槽位 */
export function slotByName(name: string): MarvisSlot | undefined {
  return TABLE.find((s) => s.name === name)
}

/** 按槽位名查槽位 */
export function slotBySlot(slot: string): MarvisSlot | undefined {
  return TABLE.find((s) => s.slot === slot)
}

/**
 * 默认模型 —— 用于登录前也能显示一条可用项。
 *
 * 取 `main-auto`：主对话槽位，最稳定。
 */
export const DEFAULT_MODEL_NAME = TABLE[0].name

/** 一个槽位的**有效**状态：静态声明 + 实测覆盖 */
export interface ResolvedSlot extends MarvisSlot {
  /** 有效显示名 —— 实测过就用实测值，否则用静态声明 */
  name: string
  /** 静态表里声明的显示名（对照用） */
  declared: string
  /** 是否已实测 */
  observed: boolean
  /** 实测到上游明确拒绝时的错误码；能用时为 undefined */
  failure?: { code: string; message: string }
}

/**
 * 把静态表与实测结果合并成「当前有效」的槽位列表。
 *
 * ⚠ 显示名以**实测为准**：槽位只是服务端的路由槽，真实模型由服务端按账号决定。
 *   没实测过的条目退回静态声明值（并在卡片上标注「未实测」）。
 *
 * @param served 槽位名 → 上游实测到的模型名
 * @param failed 槽位名 → 最后一次失败记录
 */
export function resolveSlots(
  served: Readonly<Record<string, { served: string }>>,
  failed: Readonly<Record<string, { code: string; message: string }>>,
): ResolvedSlot[] {
  return TABLE.map((slot) => {
    const hit = served[slot.slot]?.served
    const fail = failed[slot.slot]
    return {
      ...slot,
      name: hit ?? slot.name,
      declared: slot.name,
      observed: hit !== undefined,
      ...(fail === undefined ? {} : { failure: { code: fail.code, message: fail.message } }),
    }
  })
}
