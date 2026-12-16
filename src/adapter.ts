/**
 * `marvis` pi-ai provider。
 *
 * 结构同 dsh-lingxi-connect / dsh-musework-connect：loopback adapter，
 * shim 负责 wire 转换，这里只描述模型并指向 shim 的 OpenAI 兼容端点。
 *
 * Marvis 上游本身就是原生 OpenAI 形状（messages / tools / text / reasoning_content），
 * 所以用 `openai-completions` 而不是 anthropic-messages。
 *
 * @module dsh-marvis-connect/adapter
 */

import { createProvider } from '@earendil-works/pi-ai'
import type { Api, Model, Provider, ThinkingLevelMap } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { resolveImageAttachmentAccess, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { resolveSlots, type ResolvedSlot } from './catalog.ts'
import type { MarvisShim } from './shim.ts'
import { STREAM_IDLE_TIMEOUT_MS } from './shim.ts'
import type { ObservedStore } from './observed.ts'

/** Provider route this bundle owns */
export const MARVIS_PROVIDER = 'marvis'

/** 订阅制，没有公开单价，成本记 0 */
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const

const REASONING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

const INERT_AUTH = {
  credentials: {
    async read() {
      return undefined
    },
    async list() {
      return []
    },
    async modify() {
      throw new Error('dsh-marvis-connect: no pi-ai credential lifecycle')
    },
    async delete() {},
  },
  authContext: {
    async env() {
      return undefined
    },
    async fileExists() {
      return false
    },
  },
}

/**
 * 把上游支持的推理挡位映射成 pi-ai 的 thinkingLevelMap。
 *
 * Marvis 只给 `low` / `high` / `max` 三档（部分模型不给）。DSH 的档位更细，
 * 中间档全部置 null —— 用户选了不支持的值时 pi-ai 会回落到默认，
 * 而不是发一个上游不认的字符串换回 400。
 */
export function thinkingFields(efforts: readonly string[]): {
  reasoning: boolean
  thinkingLevelMap?: ThinkingLevelMap
} {
  const offered = new Set(efforts)
  if (!REASONING_LEVELS.some((level) => level !== 'off' && offered.has(level))) {
    return { reasoning: false }
  }
  const map = {} as Record<(typeof REASONING_LEVELS)[number], string | null>
  for (const level of REASONING_LEVELS) {
    map[level] = offered.has(level) ? level : null
  }
  return { reasoning: true, thinkingLevelMap: map }
}

function toPiModel(slot: ResolvedSlot, baseUrl: string): Model<Api> {
  const thinking = thinkingFields(slot.efforts)
  return {
    // ⚠ DSH 侧的 model id **必须**用静态声明名，不能跟实测名走。
    //   上游会在同一槽位上随机改路由（实测 main-auto 20 次里 2 次回旧快照），
    //   跟着实测改 id 会让：① 会话里存的 model id 失效（UNKNOWN_MODEL）；
    //   ② 选择器上出现两个同名条目，用户点到另一个就把模型切走了。
    //   实测名只在 `/api/marvis/status` 里以 `served` 字段给界面当副标题。
    id: slot.declared,
    name: slot.name,
    api: 'openai-completions',
    provider: MARVIS_PROVIDER,
    baseUrl,
    input: slot.supportsImages ? (['text', 'image'] as const) : (['text'] as const),
    reasoning: thinking.reasoning,
    ...(thinking.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: thinking.thinkingLevelMap }),
    cost: NO_COST,
    // Marvis 只认 system，不认 OpenAI 新规范的 developer 角色
    compat: { supportsDeveloperRole: false },
    ...(slot.contextWindow > 0 ? { contextWindow: slot.contextWindow } : {}),
    ...(slot.maxTokens > 0 ? { maxTokens: slot.maxTokens } : {}),
  } as unknown as Model<Api>
}

export interface MarvisAdapterOptions {
  shim: MarvisShim
  /**
   * 从选择器里隐藏的模型 id。
   *
   * 匹配的是**静态声明名**（`declared`），不是实测名 —— 实测名会随上游路由变，
   * 拿它做禁用清单会把「恰好同名」的另一个槽位一起藏掉。
   */
  disabledModels: () => readonly string[]
  /**
   * 实测结果缓存。
   *
   * 提供它，模型列表就按**上游实际返回的模型名**显示（槽位只是路由槽，
   * 真实模型由服务端按账号决定）；不提供则退回静态表里写死的名字。
   */
  observed?: ObservedStore
  /**
   * 解析 DSH 的 durable attachment 服务。
   *
   * 不传这个，pi-ai 会走 `textOnlyContext` 分支，一遇到图片就直接抛
   * `pi-ai image input requires the durable attachment service` —— 请求根本到不了 shim。
   */
  resolveAttachments?: () => AttachmentStore | undefined
}

export interface MarvisAdapter {
  adapter: PiAiAdapter
  invalidate: () => void
}

export function createMarvisAdapter(options: MarvisAdapterOptions): MarvisAdapter {
  const { shim, disabledModels, observed, resolveAttachments } = options

  /**
   * 当前有效的槽位列表。
   *
   * 有实测就用实测的模型名；上游明确拒绝过（`4130001 无效模型id`）的槽位直接不出现在列表里 ——
   * 让用户选一个必然 400 的模型是没有意义的。
   */
  const liveSlots = (): ResolvedSlot[] => {
    const data = observed?.get() ?? { served: {}, failed: {} }
    return resolveSlots(data.served, data.failed).filter((s) => s.failure === undefined)
  }

  const buildModels = (): Model<Api>[] => {
    // 官方 openai SDK 会在 baseURL 后拼 /chat/completions，所以这里带到 /v1
    const baseUrl = `${shim.baseUrl()}/v1`
    const blocked = new Set(disabledModels())
    // 按静态声明名过滤：实测名会随上游路由漂，拿它匹配会误伤同名槽位
    return liveSlots()
      .filter((slot) => !blocked.has(slot.declared))
      .map((slot) => toPiModel(slot, baseUrl))
  }

  const base = createProvider({
    id: MARVIS_PROVIDER,
    name: 'Marvis',
    auth: {
      apiKey: {
        name: 'Marvis shim token',
        async resolve({ credential }) {
          const apiKey = credential?.key
          return apiKey === undefined || apiKey.length === 0
            ? undefined
            : { auth: { apiKey }, source: 'Marvis' }
        },
      },
    },
    models: buildModels(),
    api: openAICompletionsApi(),
  })

  const provider: Provider = { ...base, getModels: () => buildModels() }

  const profileFields = {
    provider: MARVIS_PROVIDER,
    displayName: 'Marvis',
    streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    retryPolicy: resolveRetryPolicy(undefined, 'dsh-marvis-connect retryPolicy'),
    configuredMaxTokens: new Map(),
    modelErrors: new Map<string, string>(),
    maxRequestImageBytes: 20_971_520,
    requestImagePixelBudget: 4_194_304,
    requestImageMaxBytes: 1_048_576,
    // 手搓 resolved profile、不走宿主 resolveProfiles()：0.2.3 起读的新名字与
    // 预算除数都要自己写。缺 `requestImageBudgetCount` 会让单图上限算成 NaN，
    // 带图请求在附件层抛 `Image request maxImageBytes must be a positive integer.`。
    maxImageBytes: 1_048_576,
    requestImageBudgetCount: 4,
    piProvider: provider,
  }

  const buildProfile = (): ResolvedPiAiProviderProfile =>
    ({
      ...profileFields,
      piProvider: { ...provider, models: buildModels() },
    }) as unknown as ResolvedPiAiProviderProfile

  let profiles = new Map<string, ResolvedPiAiProviderProfile>([[MARVIS_PROVIDER, buildProfile()]])

  const adapter = new PiAiAdapter({
    profiles: () => profiles,
    auth: INERT_AUTH,
    resolveApiKey: async () => shim.token(),
    ...(resolveAttachments === undefined ? {} : { resolveAttachments }),
    // 第二个参数是「把宿主绝对路径映射进工具执行世界」的函数。我们不上报
    // 文件路径给模型（只内联 base64），所以恒等映射即可。
    resolveImageAccess: (attachments: AttachmentStore, ref: unknown) =>
      resolveImageAttachmentAccess(attachments, (p: string) => p, ref as never),
  })

  return {
    adapter,
    invalidate: () => {
      profiles = new Map<string, ResolvedPiAiProviderProfile>([[MARVIS_PROVIDER, buildProfile()]])
    },
  }
}
