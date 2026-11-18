/**
 * 输入框右侧徽标：选中 `marvis` 路由的模型时才出现，点开显示账号、令牌余额与当前模型。
 *
 * 不轮询：只有弹窗打开时才各请求一次；关掉就丢弃读数，下次打开重新取。
 *
 * @module dsh-marvis-connect/client/MarvisComposerBadge
 */

import type * as React from 'react'
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { CSS, ensureBadgeStyles } from './badge-styles.ts'
import { MARVIS_ICON_DATA_URI } from './marvis-icon.ts'

/** 本插件注册的 provider 路由。 */
const PROVIDER_ROUTE = 'marvis'

/** 只读模型选择目录里本徽标用到的两个方法，避免为一个字段引入整包依赖。 */
export interface ModelSelectionStore {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => { current: { provider: string; model?: string } | null } | undefined
}

export interface MarvisComposerBadgeProps {
  /** 输入框当前是否禁止交互。 */
  locked?: boolean
  /** 当前会话 id。 */
  sessionId?: string
  directoryFor?: (sessionId: string) => ModelSelectionStore | undefined
}

/** 徽标只用到 `/status` 里这几个字段。 */
interface StatusView {
  signedIn: boolean
  account?: string
  platform?: string
  expiresAt?: number
  models: {
    /** DSH 侧 model id（静态声明名） */
    id: string
    /** 上游实测到的真实模型名 */
    name?: string
    slot: string
    contextWindow: number
    maxTokens: number
    supportsImages: boolean
    reasoningEfforts: string[]
    declared?: string
    observed?: boolean
    disabled: boolean
  }[]
}

interface WalletView {
  totalTokens: number
  usedTokens: number
  availTokens: number
  frozenTokens: number
}

function humanLeft(ms: number): string {
  if (ms <= 0) return '已过期'
  const hours = Math.floor(ms / 3_600_000)
  if (hours >= 24) return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`
  const minutes = Math.floor((ms % 3_600_000) / 60_000)
  return hours > 0 ? `${hours} 小时 ${minutes} 分` : `${minutes} 分`
}

/**
 * 按中文习惯 4 位一组的千分位：`9,944,836` → `994,4836`。
 *
 * 上游的令牌额度是六到八位数，3 位分组在中文语境里要心算才读得出万/亿。
 */
function fmt(n: number): string {
  if (!Number.isFinite(n)) return '-'
  const whole = String(Math.trunc(Math.abs(n)))
  return `${n < 0 ? '-' : ''}${whole.replace(/\B(?=(\d{4})+(?!\d))/g, ',')}`
}

function formatWindow(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '-'
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000
    return `${millions >= 10 ? Math.round(millions) : Number(millions.toFixed(1))}M`
  }
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`
  return String(tokens)
}

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    headers: { accept: 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
    ...(signal === undefined ? {} : { signal }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return (await response.json()) as T
}

/**
 * 请求是否已被取消。
 *
 * 写成函数而不是内联 `signal?.aborted === true`：内联写法会让 tsc 把
 * `aborted` 收窄成 `false`，第二次检查就直接报「两个类型没有重叠」。
 */
function abortedOf(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

export function MarvisComposerBadge({
  locked,
  directoryFor,
  sessionId,
}: MarvisComposerBadgeProps): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<StatusView | undefined>(undefined)
  const [wallet, setWallet] = useState<WalletView | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [now, setNow] = useState(() => Date.now())
  const root = useRef<HTMLDivElement | null>(null)
  const panelId = useId()

  useEffect(() => {
    ensureBadgeStyles()
  }, [])

  const directory = sessionId === undefined ? undefined : directoryFor?.(sessionId)
  const current = useSyncExternalStore(
    useCallback((listener: () => void) => directory?.subscribe(listener) ?? (() => undefined), [directory]),
    useCallback(() => directory?.getSnapshot()?.current ?? null, [directory]),
  )
  const mine = current?.provider === PROVIDER_ROUTE

  // 切走模型时关掉弹窗，避免它描述一个已经不在使用的模型。
  useEffect(() => {
    if (!mine) setOpen(false)
  }, [mine])

  /**
   * 拉一次账号/模型状态。
   *
   * @param signal 取消信号
   * @param silent 静默模式：后台轮询用，不显示 busy、不覆盖已有错误
   * @param skipWallet 不拉余额。后台轮询用 —— 徽标左侧只需要模型名，
   *                   余额走的是另一条会真打上游的接口，没必要 30 秒一次
   */
  const load = useCallback(
    async (signal?: AbortSignal, silent = false, skipWallet = false): Promise<void> => {
      if (!silent) {
        setBusy(true)
        setError(undefined)
      }
      try {
        const value = await getJson<StatusView>('/api/marvis/status', signal)
        if (abortedOf(signal)) return
        setStatus(value)
        setNow(Date.now())
        if (skipWallet) return
        if (value.signedIn) {
          // 余额是另外一条路由；它失败不该让整个面板显示成错误状态
          const walletJson = await getJson<{ ok?: boolean; wallet?: WalletView; error?: string }>(
            '/api/marvis/wallet',
            signal,
          ).catch(() => undefined)
          if (abortedOf(signal)) return
          setWallet(walletJson?.ok === true ? walletJson.wallet : undefined)
        } else {
          setWallet(undefined)
        }
      } catch (failure: unknown) {
        if (abortedOf(signal)) return
        if (!silent) setError(failure instanceof Error ? failure.message : String(failure))
      } finally {
        if (!abortedOf(signal) && !silent) setBusy(false)
      }
    },
    [],
  )

  // 打开弹窗时立刻拉一次（要显示余额等实时数据）
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    void load(controller.signal)
    return () => {
      controller.abort()
    }
  }, [open, load])

  /**
   * 后台轮询状态。
   *
   * 徽标左侧那行字要显示「上游实际返回的模型名」，它来自 `/api/marvis/status`
   * 里的 `models[].name`。之前只在弹窗打开时拉，所以关着弹窗时那行字一直
   * 停在 model id 上，要么点一下弹窗、要么切一次模型才会变。
   *
   * 这里改成常驻轮询：只在 marvis 是当前 provider 时跑，30 秒一次，
   * 切走就停。
   */
  useEffect(() => {
    if (!mine) return
    const controller = new AbortController()
    // 首拉也走静默：刚挂载时不该闪一下 busy
    void load(controller.signal, true, true)
    const timer = setInterval(() => {
      void load(undefined, true, true)
    }, 30_000)
    return () => {
      clearInterval(timer)
      controller.abort()
    }
  }, [mine, load])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      if (root.current !== null && !root.current.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  if (!mine) return null

  const modelId = current?.model
  const model = status?.models.find((item) => item.id === modelId)
  const signedIn = status?.signedIn === true
  const left = status?.expiresAt === undefined ? 0 : status.expiresAt - now

  /**
   * 徽标左侧那行字：**上游实测的真实模型名**。
   *
   * `modelId` 是选择器里选的（静态声明名，永不漂移），`model.name` 是上游这次
   * 实际返回的 —— 两者不同说明服务端改了路由，只显示实测名会让用户以为选错了模型。
   */
  const served = model?.name ?? modelId ?? ''
  const label = served === '' ? 'Marvis' : served
  const labelTitle =
    served === '' || model === undefined
      ? 'Marvis · 上游实际返回的模型'
      : `上游槽位 ${model.slot} · 实际返回 ${served}`

  return (
    <div className={CSS.root} ref={root}>
      <span className={CSS.modelLabel} title={labelTitle}>{label}</span>
      <button
        type="button"
        className={open ? `${CSS.button} ${CSS.buttonOpen}` : CSS.button}
        aria-label="Marvis 状态"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title="Marvis · 账号与令牌额度"
        disabled={locked === true}
        onClick={() => setOpen((value) => !value)}
      >
        <img className={CSS.icon} src={MARVIS_ICON_DATA_URI} alt="" aria-hidden="true" />
      </button>

      {open
        ? (
          <div className={CSS.panel} id={panelId} role="dialog" aria-label="Marvis 状态">
            <div className={CSS.head}>
              <span className={CSS.title}>腾讯 Marvis</span>
              <button
                type="button"
                className={CSS.close}
                aria-label="刷新"
                title="刷新"
                disabled={busy}
                onClick={() => void load()}
              >
                {busy ? '…' : '↻'}
              </button>
            </div>

            {error !== undefined ? <p className={CSS.error}>{error}</p> : null}

            {status === undefined
              ? <p className={CSS.loading}>读取中…</p>
              : (
                <>
                  <div className={CSS.row}>
                    <span className={CSS.rowLabel}>账号</span>
                    <span className={CSS.rowValue}>
                      {signedIn
                        ? status.account !== undefined && status.account !== ''
                          ? status.account
                          : '已登录'
                        : '未登录'}
                    </span>
                  </div>

                  {signedIn
                    ? (
                      <div className={CSS.row}>
                        <span className={CSS.rowLabel}>登录态</span>
                        <span className={CSS.rowValue}>剩余 {humanLeft(left)}</span>
                      </div>
                    )
                    : null}

                  <div className={CSS.row}>
                    <span className={CSS.rowLabel}>令牌</span>
                    <span className={CSS.rowValue}>
                      {wallet === undefined
                        ? '-'
                        : `${fmt(wallet.availTokens)} / ${fmt(wallet.totalTokens)}`}
                    </span>
                  </div>

                  <div className={CSS.modelBox}>
                    <div className={CSS.modelName}>{modelId ?? '未知模型'}</div>
                    <div className={CSS.modelMeta}>
                      {model === undefined
                        ? `槽位 ${modelId === undefined ? '-' : '未在上游实测到'}`
                        : `槽位 ${model.slot}`}
                    </div>
                    {model?.name !== undefined && model.name !== model.id
                      ? <div className={CSS.modelMeta}>上游实际返回 {model.name}</div>
                      : null}
                    {model === undefined
                      ? null
                      : (
                        <div className={CSS.modelMeta}>
                          上下文 {formatWindow(model.contextWindow)} · 输出 {formatWindow(model.maxTokens)}
                          {model.supportsImages ? ' · 图片' : ''}
                          {model.reasoningEfforts.length > 0 ? ` · 推理 ${model.reasoningEfforts.join('/')}` : ''}
                        </div>
                      )}
                  </div>

                  {signedIn ? null : <p className={CSS.hint}>未登录：到设置 → 插件 → Marvis 完成登录。</p>}
                </>
              )}

            <p className={CSS.foot}>直连腾讯 Marvis · 令牌额度按账号每日重置</p>
          </div>
        )
        : null}
    </div>
  )
}
