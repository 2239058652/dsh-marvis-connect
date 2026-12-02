/**
 * 把腾讯 Marvis 的模型接进 DeepSeek Harness。
 *
 * ## 走的是哪条通道
 *
 * Marvis 只有一个域（`yybadaccess.3g.qq.com`），但有两套鉴权：
 *
 * | | 端点 | 鉴权 |
 * |---|---|---|
 * | 推理 | `/v1/chat/completions` | 4 个 `Ual-Access-*` 头 + `MarvisExt`（uskey 指纹）；**不要**签名 |
 * | 业务 | `/v3/*`、`/marvis_client_login/*` | `md5(query + timestamp + accessKey + nonce)` |
 *
 * 两套**不能混**：把签名头加到模型网关上会从 403 风控变成 401 登录态过期。
 *
 * ## 为什么需要本地 shim
 *
 * 每个请求都要**现签一个 uskey**（上游只校验每请求唯一），还要按账号换
 * `Ual-Access-*` 头、归一化请求体（工具 schema / 图片 / 首行身份句）——
 * 这些没法用静态 `headers` 的 provider 路由表达，必须有个能逐请求介入的地方。
 *
 * ```
 * dsh / pi-ai (openai-completions)
 *    │  Authorization: Bearer <本进程随机密钥>
 *    ▼
 * shim (127.0.0.1:随机端口)
 *    │  Ual-Access-Openid / Access-Token / Login-Type / Guid
 *    │  + Ual-Access-MarvisExt（每次现签 uskey）
 *    ▼
 * https://yybadaccess.3g.qq.com/v1/chat/completions
 * ```
 *
 * 上游本身就是标准 OpenAI 协议（SSE / `tool_calls` / `usage` 全一致），所以 shim **不转换**流。
 *
 * ## 不需要安装 Marvis 客户端
 *
 * uskey 由本地随机生成即可 —— 实测（[marvis2api](https://github.com/Zhengyuuuui/marvis2api)）
 * 服务端**不校验 uskey 内容**，只要求每请求唯一。设备 guid 在没装客户端时
 * 用「机器名 + 用户名」派生，同一台机器恒定。
 *
 * @module dsh-marvis-connect
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-host-webserver'
import Schema from '@deepseek-ai/schemastery'
import { MarvisAuthStore, dshHome } from './auth.ts'
import { MarvisModelStore, marvisModelsPath } from './model-store.ts'
import { ObservedStore } from './observed.ts'
import { registerMarvisRoutes } from './web.ts'
import { createMarvisAdapter, MARVIS_PROVIDER, type MarvisAdapter } from './adapter.ts'
import { createMarvisShim, type FirstLineMode } from './shim.ts'
import { closeUskeyProvider, trimQimeiWal } from './uskey.ts'
import { FALLBACK_FIRST_LINE } from './normalize.ts'
import { refreshAccount, needsRefresh } from './refresh.ts'
import type { MarvisAccount } from './protocol.ts'

/** Stable Cordis plugin name (matched by cordis.patch.yml) */
export const name = 'llm-marvis'

/** The llm service is required before the provider can register. */
export const inject = ['llm']

const MARVIS_SETTINGS_NS = 'marvis' as SettingsNamespace

/**
 * 写配置时用的 entry id。
 *
 * `settings.update(ns, ...)` 的 `ns` 是 **cordis.patch.yml 里的 entry id**，
 * 不是 settings namespace —— 传错会报 `No configurable plugin entry "<ns>"`。
 */
function resolveEntryId(ctx: Context): string {
  const fiber = ctx.fiber as unknown as { entry?: { options?: { id?: string } } } | undefined
  return fiber?.entry?.options?.id ?? 'llm-marvis'
}

/**
 * 插件配置。
 *
 * 写进 profile 的 `cordis.patch.yml`，重启后保持：
 *   · `firstLineMode`  首行改写的档位
 *   · `firstLineText`  自定义首行（留空 = 内置兜底句）
 *
 * `disabledModels` 已废弃：禁用清单搬到 `.marvis-models.json`（见
 * `MarvisModelStore`），这里只留作一次性迁移的来源。
 */
export const Config = Schema.object({
  disabledModels: Schema.array(Schema.string())
    .description('Deprecated: moved to .marvis-models.json (read once for migration)')
    .volatile(),
  firstLineMode: Schema.union(['off', 'blocked', 'always'])
    .description('身份句改写档位：off=只走白名单，blocked=被拒绝时加引导词重试一次，always=每个请求都换首行')
    .default('blocked')
    .volatile(),
  firstLineText: Schema.string()
    .description('always 模式使用的首行；留空 = 内置兜底句')
    .default('')
    .volatile(),
  sanitizeControlChars: Schema.boolean()
    .description(
      '清理请求体里的控制字符（默认关）。这条规则来自别的 Marvis 接入实现，我们从未复现过' +
        '「正文含控制字符 → 上游 403」，而且正常请求里控制字符会被 JSON.stringify 转义，不会以裸字节出现。' +
        '只有确实遇到相关 403 时才建议打开。',
    )
    .default(false)
    // volatile：和 firstLine* 一样，改这个值不该触发插件 remount（那会重启
    // shim 与 uskey provider）。值在每次请求时懒读，所以热更新就够。
    .volatile(),
})

/** 一个配置字段：要么是裸值，要么是 loader 提交写入的引用 */
type Field<T> = T | { get(): T } | undefined

export interface ConfigShape {
  disabledModels?: Field<string[]>
  firstLineMode?: Field<'off' | 'blocked' | 'always'>
  firstLineText?: Field<string>
  sanitizeControlChars?: Field<boolean>
}

/**
 * 读取配置字段。
 *
 * DSH 0.2.x 有两种形态：热重载前是裸值，之后可能变成带 `get()` 的引用。
 * 两种都要认，否则开关在重启前生效、重启后失效。
 */
function readField<T>(value: Field<T>): T | undefined {
  if (value === undefined) return undefined
  const ref = value as { get?: unknown }
  return typeof ref.get === 'function' ? (value as { get(): T }).get() : (value as T)
}

export function apply(ctx: Context, config: ConfigShape = {}): void {
  // 初始化是异步的，而 apply() 同步返回。插件在这段时间里被注销时，
  // 续体里的 ctx.effect / registerAdapter 会落到已销毁的 fiber 上。
  let disposed = false
  let shim: ReturnType<typeof createMarvisShim> | undefined
  ctx.effect(() => () => {
    disposed = true
    const started = shim
    if (started !== undefined) void started.ready.then(() => started.close()).catch(() => {})
    void closeUskeyProvider()
  })

  const store = new MarvisAuthStore()
  /** 实测结果：每个槽位实际跑什么模型（跨进程保留） */
  const observed = new ObservedStore()
  // 落盘失败要说出来：调用的是 ~/.dsh，权限/磁盘问题会让实测记录静默丢失
  observed.onWriteError = (message) => {
    ctx.logger.warn(`dsh-marvis-connect: 实测结果写盘失败（${observed.path}）：${message}`)
  }

  /** 当前首行改写配置 */
  const firstLine = (): { mode: FirstLineMode; text: string } => {
    const mode = readField(config.firstLineMode)
    const text = readField(config.firstLineText)
    return {
      mode: mode === 'off' || mode === 'always' ? mode : 'blocked',
      text: typeof text === 'string' && text.trim() !== '' ? text.trim() : FALLBACK_FIRST_LINE,
    }
  }

  /**
   * 模型禁用清单。
   *
   * 读**插件自己的文件**（内存副本），不再读 settings —— settings 文档被重置时
   * 整条 entry 会消失，schema 默认值（空数组 = 全部启用）会把用户的禁用静默抹掉。
   */
  const modelStore = new MarvisModelStore(marvisModelsPath())
  // 同步读盘必须在 apply() 里完成：卡片路由已经注册、但 shim 可能还没 ready，
  // 这中间点一下开关会用空清单覆盖掉磁盘上已有的禁用清单（实测丢过）。
  modelStore.loadSync()
  const disabledModels = (): readonly string[] => modelStore.blocked()

  /**
   * 取当前登录态；必要时先续期。
   *
   * 续期失败不抛死整个请求：登录态还在就继续用，让上游自己判 401。
   */
  const credentials = async () => {
    let account = await store.load()
    if (account === undefined) return undefined
    if (needsRefresh(account)) {
      try {
        const next = await refreshAccount(account)
        const patched = await store.patch({
          accessToken: next.accessToken,
          refreshToken: next.refreshToken,
          expiresAt: next.expiresAt,
          ...(next.nickname === undefined ? {} : { nickname: next.nickname }),
        })
        if (patched !== undefined) account = patched
      } catch (err) {
        ctx.logger.warn('dsh-marvis-connect: 续期失败，继续用当前登录态', err)
      }
    }
    return account
  }

  // 启动时先读一次登录态与实测缓存，避免第一个请求等磁盘
  void Promise.all([store.load(), observed.load()]).catch(() => undefined)

  void (async () => {
    await observed.load().catch(() => undefined)
    if (disposed) return

    // 插件加载时清一次 Qimei 的 WAL。
    //
    // ⚠ 为什么是这里：这个时刻 provider 进程一定还没起来，文件必然没人占用，
    //   所以删得掉。放到「第一次请求时」或「close() 时」都试过，前者会因为
    //   上一个 DSH 进程的 provider 还没完全退出而 EPERM，后者在 DSH 被强杀时
    //   根本不会执行。
    //
    // 实测：WAL 每个 provider 进程追加约 130KB，与请求次数无关
    //   （连发 20 次请求，大小一点没变）。一次会话一般只建 1-2 个 provider，
    //   所以只要每次启动清一次，就不会累积。
    //   设备指纹存在主库 bc_*.db 里，删 WAL 不影响指纹（实测删前删后
    //   beacon_get_qimei() 返回同一个值）。
    trimQimeiWal()

    // adapter 在 shim 之后就绪；shim 的 onServedChange 要用它，所以先声明后赋值
    let marvis: MarvisAdapter | undefined

    /**
     * 出站字符清洗开关的当前值。
     *
     * shim 每次请求读它、web 路由读它 —— 只在这一处定义，
     * 免得两处各写一遍 `readField(...)` 将来漂移。
     */
    const sanitizeOn = (): boolean => readField(config.sanitizeControlChars) === true

    const started = shim = createMarvisShim({
      credentials,
      firstLine,
      // 清洗默认关闭：这条规则来自别的实现，我们从未复现过，见 ShimOptions.sanitize
      sanitize: sanitizeOn,
      observed,
      // 实测到新的模型名时重建 provider 的模型列表：
      // DSH 选择器里的名字跟着上游真实模型走，不再迷信静态表
      onServedChange: () => marvis?.invalidate(),
      logger: ctx.logger,
    })

    try {
      await started.ready
    } catch (error) {
      ctx.logger.error('dsh-marvis-connect: shim 启动失败，provider 未注册', error)
      return
    }
    if (disposed) return

    // ── 读写插件配置 ──────────────────────────────────────────────
    let releaseAdapter: (() => void) | undefined
    let reapply: (() => void) | undefined

    /** 禁用清单早已搬到插件自己的文件；firstLine* 仍走 settings。 */
    const settings = {
      blockedIds: (): readonly string[] => disabledModels(),
      setBlocked: async (ids: string[]): Promise<void> => {
        // 先落盘，成功后再重建 provider：写失败时界面不能显示「已禁用」。
        await modelStore.save(ids)
        reapply?.()
        announceModels()
      },
      firstLine,
      setFirstLine: async (next: { mode?: FirstLineMode; text?: string }): Promise<void> => {
        const service = ctx.get('settings') as
          | { update?: (ns: string, values: Record<string, unknown>) => Promise<void> }
          | undefined
        if (service?.update === undefined) throw new Error('settings 服务不可用')
        await service.update(resolveEntryId(ctx), {
          ...(next.mode === undefined ? {} : { firstLineMode: next.mode }),
          ...(next.text === undefined ? {} : { firstLineText: next.text }),
        })
      },
      sanitize: sanitizeOn,
      setSanitize: async (on: boolean): Promise<void> => {
        const service = ctx.get('settings') as
          | { update?: (ns: string, values: Record<string, unknown>) => Promise<void> }
          | undefined
        if (service?.update === undefined) throw new Error('settings 服务不可用')
        await service.update(resolveEntryId(ctx), { sanitizeControlChars: on })
      },
    }

    /**
     * 目录变了之后必须做的一件事。
     *
     * `invalidate()` 只重建 adapter 内部的 profiles，**不会**通知前端；前端模型
     * 选择器监听 `llm/models-updated(provider)`，收到才重新拉 `listModels()`。
     * 漏掉广播的表现是「界面不更新，得手动刷新页面」。
     */
    const announceModels = (): void => {
      reapply?.()
      ctx.events.emit('llm/models-updated', MARVIS_PROVIDER)
    }

    // 配置被改写（首行档位、热重载、手改 cordis.patch.yml）时同步一次
    ctx.effect(() =>
      ctx.on('loader/volatile-update' as never, ((paths: readonly (readonly string[])[]) => {
        if (paths.length === 0) return
        reapply?.()
      }) as never),
    )


    // ── provider ────────────────────────────────────────────────
    // 禁用清单在 apply() 里已经同步读进内存（loadSync），这里只剩一次性迁移。
    // 老版本把清单存在 profile 的 `disabledModels` 里。搬一次，否则升级后
    // 用户会看到所有模型又回来了。
    // 只在清单文件还不存在时搬：文件存在但清单为空，说明用户后来把模型
    // 全启用了，这时再搬旧的会把他的选择又改回去。
    if (!modelStore.hasFile()) {
      const legacy = readField(config.disabledModels)
      if (Array.isArray(legacy) && legacy.length > 0) {
        try {
          await modelStore.save(legacy)
          ctx.logger.info(
            `dsh-marvis-connect: migrated ${legacy.length} disabled model(s) from settings to ${marvisModelsPath()}`,
          )
        } catch (error) {
          ctx.logger.warn('dsh-marvis-connect: 迁移模型禁用清单失败', error)
        }
      }
    }

    if (disposed) return
    marvis = createMarvisAdapter({
      shim: started,
      disabledModels,
      observed,
      // 不传这个，pi-ai 遇到图片会在出网前直接抛
      // `pi-ai image input requires the durable attachment service`
      resolveAttachments: () => ctx.get('attachments'),
    })
    reapply = () => marvis?.invalidate()

    releaseAdapter = ctx.llm.registerAdapter([MARVIS_PROVIDER], marvis.adapter)
    ctx.llm.registerConfigurableProviders([
      {
        provider: MARVIS_PROVIDER,
        displayName: 'Marvis',
        settingsNs: MARVIS_SETTINGS_NS,
        settingsPath: [],
        declared: false,
      },
    ])

    ctx.effect(() => () => {
      releaseAdapter?.()
    })

    // ── 同源路由（设置卡片）──────────────────────────────────────
    ctx.inject(['webServer'], (webCtx) => {
      registerMarvisRoutes(webCtx, { store, observed, settings, logger: webCtx.logger })
    })

    ctx.logger.info(`dsh-marvis-connect: shim 已启动 ${started.baseUrl()}（未登录时请到设置 → 插件 → Marvis 登录）`)
  })().catch((error: unknown) => {
    ctx.logger.error('dsh-marvis-connect: 初始化失败', error)
  })
}

export { dshHome, MARVIS_PROVIDER }
export type { MarvisAccount }
