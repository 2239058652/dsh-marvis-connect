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
const TABLE: readonly MarvisSlot[] = [
  {
    // 智能路由：服务端按任务难度挑模型。实测被路由到 qwen-finetune-Dpo-1020，
    // 但那是服务端行为，写死成 qwen 会在下次改路由时又误导 —— 保留语义名。
    slot: 'main-auto',
    name: 'Marvis 智能路由',
    contextWindow: 1_000_000,
    maxTokens: DEFAULT_OUTPUT,
    supportsImages: true,
    efforts: ['low', 'high', 'max'],
  },
  {
    slot: 'deepseek-v4-pro-external',
    name: 'deepseek-v4-1-flash-261017',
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
    slot: 'hunyuan-turbos-vision',
    name: 'HY-Vision-2.0-instruct',
    contextWindow: 32_000,
    maxTokens: DEFAULT_OUTPUT,
    supportsImages: true,
    efforts: [],
  },
  {
    // `common-config.json` 的 `model_show_desc` 里写着「Hy4、Deepseek V4.1 flash」。
    // 实测 `hy4` 与 `hy4-preview` 是同一个槽位（都回 actual=hy4）；
    // reasoning_effort 的 low / high / max 三档都接受。
    slot: 'hy4',
    name: 'hy4',
    contextWindow: 1_000_000,
    maxTokens: DEFAULT_OUTPUT,
    supportsImages: true,
    efforts: ['low', 'high', 'max'],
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
  /**
   * 显示名 —— **恒等于静态声明值**，只有静态表能改它。
   *
   * ⚠ 2026-11-18 修正：这里以前会跟随上游实测名，结果是同一个槽位在下拉里
   *   反复改名，甚至改成跟**别的槽位**同名的字符串（`main-auto` 被改叫
   *   `deepseek-v4-1-flash-261017`，与 `deepseek-v4-pro-external` 撞名），
   *   用户点到同名的那条就把模型切走了。上游的 `model` 字段还会回 `default`
   *   （占位）或 `server:NNNNNN`（内部编号），根本不是可用作标签的值。
   *   实测名只放在 `served` 里供展示，不参与任何标识或过滤。
   */
  name: string
  /** 静态表里声明的显示名（与 `name` 相同，保留给老调用方） */
  declared: string
  /** 上游实测到的真实模型名；没测到（或只回 `default`）时为空 */
  served?: string
  /** 是否已实测 */
  observed: boolean
  /** 实测到上游明确拒绝时的错误码；能用时为 undefined */
  failure?: { code: string; message: string }
}

/**
 * 把静态表与实测结果合并成「当前有效」的槽位列表。
 *
 * ⚠ 显示名**不跟随**上游：槽位只是服务端的路由槽，实测名只写进 `served`
 *   供界面当副标题显示。理由见 `ResolvedSlot.name`。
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
      name: slot.name,
      declared: slot.name,
      ...(hit === undefined ? {} : { served: hit }),
      observed: hit !== undefined,
      ...(fail === undefined ? {} : { failure: { code: fail.code, message: fail.message } }),
    }
  })
}
