/**
 * Marvis 设置卡片。
 *
 * 卡片负责：登录（自动浏览器 / 粘贴回调）、显示账号与到期、令牌余额、
 * 模型清单开关、首行改写开关、退出登录。
 *
 * 配色全部走 DSH 的主题变量 `--dsw-alias-*`，跟着浅色/深色主题变，不写死颜色。
 */

import type * as React from 'react'
import { useCallback, useEffect, useState } from 'react'

interface ModelInfo {
  /** DSH 侧的 model id —— 恒等于静态声明名，不随上游路由漂 */
  id: string
  /** 选择器/卡片上的显示名 —— 恒等于 id，不随上游漂 */
  name?: string
  /**
   * 上游实测到的真实模型名，只做展示。
   *
   * ⚠ 不参与任何标识或过滤：上游会在同一个槽位上改路由，value 会变，
   *   还会回 `default`（占位）或 `server:NNNNNN`（内部编号）。
   */
  served?: string
  slot: string
  contextWindow: number
  maxTokens: number
  supportsImages: boolean
  reasoningEfforts: string[]
  disabled: boolean
  /** 静态表里声明的显示名（对照用） */
  declared?: string
  /** 是否已实测到上游真实模型 */
  observed?: boolean
  /** 上游明确拒绝过的记录 */
  unavailable?: { code: string; message: string }
}

interface FirstLineConfig {
  mode: 'off' | 'blocked' | 'always'
  text: string
}

interface StatusResponse {
  signedIn: boolean
  account?: string
  nickname?: string
  avatar?: string
  platform?: string
  openid?: string
  token?: string
  expiresAt?: number
  hasRefreshToken?: boolean
  guid?: string
  deviceGuid: string
  models: ModelInfo[]
  firstLine: FirstLineConfig
  /** 出站字符清洗开关（默认 false） */
  sanitizeControlChars?: boolean
}

interface Wallet {
  totalTokens: number
  usedTokens: number
  availTokens: number
  frozenTokens: number
  status?: string
}

const C = {
  bgLayer1: 'var(--dsw-alias-bg-layer-1, #ffffff)',
  bgLayer2: 'var(--dsw-alias-bg-layer-2, #f5f5f5)',
  borderL2: 'var(--dsw-alias-border-l2, #e5e5e5)',
  labelPrimary: 'var(--dsw-alias-label-primary, #171717)',
  labelSecondary: 'var(--dsw-alias-label-secondary, #737373)',
  labelTertiary: 'var(--dsw-alias-label-tertiary, #a3a3a3)',
  brand: 'var(--dsw-alias-brand-primary, #2563eb)',
  error: 'var(--dsw-alias-state-error-primary, #dc2626)',
  warn: 'var(--dsw-alias-state-warn-primary, #d97706)',
  success: 'var(--dsw-alias-state-business-primary, #15803d)',
  radiusSm: 'var(--dsw-radius-sm, 4px)',
  radiusMd: 'var(--dsw-radius-md, 8px)',
} as const

const MONO: React.CSSProperties = {
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
}

const CARD: React.CSSProperties = {
  background: C.bgLayer1,
  border: `1px solid ${C.borderL2}`,
  borderRadius: C.radiusMd,
  padding: 16,
  display: 'flex',
  flexDirection: 'column',
  gap: 14,
}

const LABEL: React.CSSProperties = {
  fontSize: 12,
  color: C.labelSecondary,
  marginBottom: 4,
}

const INPUT: React.CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  padding: '7px 10px',
  fontSize: 13,
  border: `1px solid ${C.borderL2}`,
  borderRadius: C.radiusSm,
  background: C.bgLayer1,
  color: C.labelPrimary,
  ...MONO,
}

function buttonStyle(primary: boolean): React.CSSProperties {
  return {
    padding: '7px 14px',
    fontSize: 13,
    borderRadius: C.radiusSm,
    cursor: 'pointer',
    border: `1px solid ${primary ? 'var(--dsw-alias-button-primary-fill, #2563eb)' : C.borderL2}`,
    background: primary ? 'var(--dsw-alias-button-primary-fill, #2563eb)' : C.bgLayer1,
    color: primary ? 'var(--dsw-alias-label-primary-foreground, #ffffff)' : C.labelPrimary,
  }
}

function humanLeft(ms: number): string {
  if (ms <= 0) return '已过期'
  const hours = Math.floor(ms / 3_600_000)
  if (hours >= 24) return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`
  const minutes = Math.floor((ms % 3_600_000) / 60_000)
  return hours > 0 ? `${hours} 小时 ${minutes} 分` : `${minutes} 分`
}

/** 按中文习惯 4 位一组：`9,944,836` → `994,4836`（与输入框徽标一致）。 */
function fmt(n: number): string {
  if (!Number.isFinite(n)) return '0'
  const whole = String(Math.trunc(Math.abs(n)))
  return `${n < 0 ? '-' : ''}${whole.replace(/\B(?=(\d{4})+(?!\d))/g, ',')}`
}

export function MarvisCard(): React.JSX.Element {
  const [status, setStatus] = useState<StatusResponse | null>(null)
  const [wallet, setWallet] = useState<Wallet | null>(null)
  const [walletError, setWalletError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null)

  // 登录表单
  const [loginType, setLoginType] = useState<'QC' | 'WX'>('QC')
  const [manualUrl, setManualUrl] = useState('')
  const [pasted, setPasted] = useState('')
  const [showManual, setShowManual] = useState(false)

  const refreshStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/marvis/status')
      setStatus((await res.json()) as StatusResponse)
    } catch (error) {
      setMessage({ type: 'err', text: error instanceof Error ? error.message : String(error) })
    }
  }, [])

  const refreshWallet = useCallback(async () => {
    try {
      const res = await fetch('/api/marvis/wallet')
      const json = (await res.json()) as { ok?: boolean; wallet?: Wallet; error?: string }
      if (json.ok === true && json.wallet !== undefined) {
        setWallet(json.wallet)
        setWalletError(null)
      } else {
        setWalletError(json.error ?? '读取失败')
      }
    } catch (error) {
      setWalletError(error instanceof Error ? error.message : String(error))
    }
  }, [])

  useEffect(() => {
    void refreshStatus()
  }, [refreshStatus])

  useEffect(() => {
    if (status?.signedIn === true) void refreshWallet()
  }, [status?.signedIn, refreshWallet])

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])

  /** 自动登录：起隔离浏览器，轮询结果 */
  const startAutoLogin = useCallback(async () => {
    setBusy(true)
    setMessage(null)
    try {
      const res = await fetch('/api/marvis/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'auto', loginType }),
      })
      const json = (await res.json()) as { ok?: boolean; loginId?: string; browser?: string; error?: string }
      if (json.ok !== true || json.loginId === undefined) {
        setMessage({ type: 'err', text: json.error ?? '启动登录失败' })
        return
      }
      setMessage({ type: 'ok', text: `已打开 ${json.browser ?? '浏览器'} 窗口，请在其中完成授权…` })

      // 轮询结果，最多 6 分钟
      const deadline = Date.now() + 6 * 60_000
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1500))
        const r2 = await fetch(`/api/marvis/login/result?id=${encodeURIComponent(json.loginId)}`)
        const j2 = (await r2.json()) as {
          ok?: boolean
          pending?: boolean
          account?: string
          error?: string
        }
        if (j2.pending === true) continue
        if (j2.ok === true) {
          setMessage({ type: 'ok', text: `登录成功：${j2.account ?? ''}` })
          await refreshStatus()
          return
        }
        setMessage({ type: 'err', text: j2.error ?? '登录失败' })
        return
      }
      setMessage({ type: 'err', text: '登录超时（6 分钟未完成授权）。' })
    } catch (error) {
      setMessage({ type: 'err', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }, [loginType, refreshStatus])

  /** 手动模式第一步：拿授权页地址 */
  const startManualLogin = useCallback(async () => {
    setBusy(true)
    setMessage(null)
    try {
      const res = await fetch('/api/marvis/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'manual', loginType }),
      })
      const json = (await res.json()) as { ok?: boolean; loginUrl?: string; error?: string }
      if (json.ok !== true || json.loginUrl === undefined) {
        setMessage({ type: 'err', text: json.error ?? '获取授权页失败' })
        return
      }
      setManualUrl(json.loginUrl)
      setShowManual(true)
      window.open(json.loginUrl, '_blank', 'noopener,noreferrer')
    } catch (error) {
      setMessage({ type: 'err', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }, [loginType])

  /** 手动模式第二步：粘贴回调地址 */
  const submitCallback = useCallback(async () => {
    if (pasted.trim() === '') {
      setMessage({ type: 'err', text: '请先粘贴回调地址。' })
      return
    }
    setBusy(true)
    setMessage(null)
    try {
      const res = await fetch('/api/marvis/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ callbackUrl: pasted.trim(), loginType }),
      })
      const json = (await res.json()) as { ok?: boolean; account?: string; error?: string }
      if (json.ok === true) {
        setMessage({ type: 'ok', text: `登录成功：${json.account ?? ''}` })
        setPasted('')
        setShowManual(false)
        await refreshStatus()
      } else {
        setMessage({ type: 'err', text: json.error ?? '换取登录态失败' })
      }
    } catch (error) {
      setMessage({ type: 'err', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }, [pasted, loginType, refreshStatus])

  const logout = useCallback(async () => {
    setBusy(true)
    try {
      await fetch('/api/marvis/logout', { method: 'POST' })
      setWallet(null)
      setMessage({ type: 'ok', text: '已退出登录。' })
      await refreshStatus()
    } finally {
      setBusy(false)
    }
  }, [refreshStatus])

  const toggleModel = useCallback(
    async (id: string, disabled: boolean) => {
      setBusy(true)
      try {
        if (status === null) return
        const next = status.models
          .map((m) => (m.id === id ? disabled : m.disabled))
          .reduce<string[]>((acc, d, i) => {
            if (d) acc.push(status.models[i].id)
            return acc
          }, [])
        await fetch('/api/marvis/status/options', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ disabledModels: next }),
        })
        await refreshStatus()
      } finally {
        setBusy(false)
      }
    },
    [status, refreshStatus],
  )

  const setFirstLineMode = useCallback(
    async (mode: 'off' | 'blocked' | 'always') => {
      setBusy(true)
      try {
        await fetch('/api/marvis/status/options', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode }),
        })
        await refreshStatus()
      } finally {
        setBusy(false)
      }
    },
    [refreshStatus],
  )

  const setSanitize = useCallback(
    async (on: boolean) => {
      setBusy(true)
      try {
        await fetch('/api/marvis/status/options', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sanitizeControlChars: on }),
        })
        await refreshStatus()
      } finally {
        setBusy(false)
      }
    },
    [refreshStatus],
  )

  const signedIn = status?.signedIn === true
  const models = status?.models ?? []
  const left = status?.expiresAt === undefined ? 0 : status.expiresAt - now

  return (
    <div style={CARD}>
      {/* ── 标题 ── */}
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
        <div style={{ fontSize: 15, fontWeight: 600, color: C.labelPrimary }}>Marvis</div>
        <div style={{ fontSize: 12, color: C.labelTertiary }}>
          腾讯 Marvis · QQ / 微信登录 · 无需安装客户端
        </div>
      </div>

      {message !== null && (
        <div
          style={{
            fontSize: 12,
            padding: '8px 10px',
            borderRadius: C.radiusSm,
            background: C.bgLayer2,
            color: message.type === 'ok' ? C.success : C.error,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}
        >
          {message.text}
        </div>
      )}

      {/* ── 登录态 ── */}
      <div>
        <div style={LABEL}>登录状态</div>
        {signedIn ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontSize: 13, color: C.labelPrimary }}>
              {status.account !== undefined && status.account !== '' ? status.account : '已登录'}
              <span style={{ color: left <= 0 ? C.error : left < 12 * 3_600_000 ? C.warn : C.success, marginLeft: 10, fontSize: 12 }}>
                剩余 {humanLeft(left)}
              </span>
            </div>
            <div style={{ fontSize: 12, color: C.labelSecondary, ...MONO }}>
              openid {status.openid} · token {status.token} · guid {status.guid}
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
              <button type="button" style={buttonStyle(false)} disabled={busy} onClick={() => void logout()}>
                退出登录
              </button>
              <button type="button" style={buttonStyle(false)} disabled={busy} onClick={() => void refreshStatus()}>
                刷新
              </button>
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <select
                value={loginType}
                onChange={(e) => setLoginType(e.target.value === 'WX' ? 'WX' : 'QC')}
                style={{ ...INPUT, width: 110 }}
                disabled={busy}
              >
                <option value="QC">QQ 登录</option>
                <option value="WX">微信登录</option>
              </select>
              <button type="button" style={buttonStyle(true)} disabled={busy} onClick={() => void startAutoLogin()}>
                打开浏览器登录
              </button>
              <button type="button" style={buttonStyle(false)} disabled={busy} onClick={() => void startManualLogin()}>
                粘贴回调地址
              </button>
            </div>
            {showManual && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 12, color: C.labelSecondary }}>
                  授权完成后，把浏览器地址栏里那条 <span style={{ ...MONO }}>…marvis_oauth?login_type=…&amp;code=…&amp;state=…</span> 整条粘贴到下面：
                </div>
                {manualUrl !== '' && (
                  <div style={{ fontSize: 11, color: C.labelTertiary, ...MONO, wordBreak: 'break-all' }}>
                    {manualUrl}
                  </div>
                )}
                <textarea
                  value={pasted}
                  onChange={(e) => setPasted(e.target.value)}
                  placeholder="粘贴回调地址"
                  rows={2}
                  style={{ ...INPUT, resize: 'vertical' }}
                  disabled={busy}
                />
                <button type="button" style={buttonStyle(true)} disabled={busy} onClick={() => void submitCallback()}>
                  提交
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* ── 令牌余额 ── */}
      {signedIn && (
        <div>
          <div style={LABEL}>令牌额度</div>
          {walletError !== null ? (
            <div style={{ fontSize: 12, color: C.error }}>{walletError}</div>
          ) : wallet === null ? (
            <div style={{ fontSize: 12, color: C.labelTertiary }}>读取中…</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ fontSize: 13, color: C.labelPrimary }}>
                {fmt(wallet.availTokens)} 可用 / 共 {fmt(wallet.totalTokens)}
              </div>
              <div style={{ fontSize: 12, color: C.labelSecondary }}>
                已用 {fmt(wallet.usedTokens)}
                {wallet.frozenTokens > 0 && ` · 冻结 ${fmt(wallet.frozenTokens)}`}
                {' · 北京时间每天 0 点重置'}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── 首行改写 ── */}
      <div>
        <div style={LABEL}>上游内容过滤（首行身份句）</div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {(
            [
              ['blocked', '被拒绝时加引导词重试（推荐）'],
              ['always', '每个请求都换首行'],
              ['off', '只走白名单'],
            ] as const
          ).map(([mode, label]) => (
            <label
              key={mode}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12,
                color: C.labelSecondary,
                cursor: busy ? 'default' : 'pointer',
              }}
            >
              <input
                type="radio"
                name="marvis-first-line"
                checked={status?.firstLine.mode === mode}
                disabled={busy}
                onChange={() => void setFirstLineMode(mode)}
              />
              {label}
            </label>
          ))}
        </div>
        <div style={{ fontSize: 11, color: C.labelTertiary, marginTop: 4 }}>
          白名单会把你没改过的默认首句换成等价句；被上游拦下后按所选档位再重试一次。
        </div>
      </div>

      {/* ── 出站字符清洗 ── */}
      <div>
        <div style={LABEL}>请求体字符清洗</div>
        <label
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 12,
            color: C.labelSecondary,
            cursor: busy ? 'default' : 'pointer',
          }}
        >
          <input
            type="checkbox"
            checked={status?.sanitizeControlChars === true}
            disabled={busy}
            onChange={(e) => void setSanitize(e.target.checked)}
          />
          清理控制字符（实验性）
        </label>
        <div style={{ fontSize: 11, color: C.labelTertiary, marginTop: 4 }}>
          剔除请求体里的控制字符、孤立代理对与 BOM。默认关闭：这条规则来自别的 Marvis
          接入实现，我们没有独立复现过；正常请求里控制字符会被 JSON 转义，不会以裸字节出现。
          只有确实遇到相关 403 时再打开。
        </div>
      </div>

      {/* ── 模型清单 ── */}
      <div>
        <div style={LABEL}>
          模型（可用 {models.filter((m) => m.unavailable === undefined && !m.disabled).length} /{' '}
          {models.length}）
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {models.map((m) => {
            const dead = m.unavailable !== undefined
            return (
              <label
                key={m.id}
                title={
                  dead
                    ? `上游拒绝：${m.unavailable?.code} ${m.unavailable?.message ?? ''}`
                    : m.served !== undefined && m.served !== m.id
                      ? `声明名 ${m.id} → 上游实测 ${m.served}`
                      : undefined
                }
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 12,
                  padding: '4px 0',
                  color: dead ? C.labelTertiary : m.disabled ? C.labelTertiary : C.labelPrimary,
                  cursor: busy ? 'default' : 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={!m.disabled && !dead}
                  disabled={busy || dead}
                  onChange={(e) => void toggleModel(m.id, !e.target.checked)}
                />
                <span
                  style={{
                    ...MONO,
                    flex: 1,
                    textDecoration: m.disabled || dead ? 'line-through' : 'none',
                  }}
                >
                  {m.id}
                </span>
                {dead && (
                  <span style={{ color: C.error, fontSize: 11 }}>不可用 {m.unavailable?.code}</span>
                )}
                {!dead && m.observed === false && (
                  <span style={{ color: C.labelTertiary, fontSize: 11 }}>未实测</span>
                )}
                {!dead && m.served !== undefined && m.served !== m.id && (
                  <span style={{ color: C.warn, fontSize: 11 }}>实测 {m.served}</span>
                )}
                <span style={{ color: C.labelTertiary, fontSize: 11 }}>
                  {m.supportsImages ? '图片 ' : ''}
                  {m.reasoningEfforts.length > 0 ? `推理 ${m.reasoningEfforts.join('/')}` : '无推理'}
                </span>
              </label>
            )
          })}
        </div>
        <div style={{ fontSize: 11, color: C.labelTertiary, marginTop: 6 }}>
          模型名来自上游响应里的真实 model 字段；槽位只是服务端的路由槽。
          标「不可用」的是上游明确拒绝过的（换账号可能不同）。
        </div>
      </div>
    </div>
  )
}
