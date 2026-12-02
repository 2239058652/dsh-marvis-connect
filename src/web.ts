/**
 * 同源路由：设置卡片的读写入口。
 *
 * 登录态只经由这些路由进出，且**永不回显完整 token** —— `GET /status` 只返回
 * 「登没登」和打码片段，避免页面脚本或日志把完整凭据带出去。
 *
 * @module dsh-marvis-connect/web
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { deviceGuid } from './device.ts'
import { authorizeUrl, extractCode, exchangeCode, stateOf, type LoginKind } from './login.ts'
import { findBrowser, openIsolatedLogin } from './browser.ts'
import type { MarvisAuthStore } from './auth.ts'
import { fetchUserProfile, fetchWallet, nextResetAt } from './upstream.ts'
import { resolveSlots, type ResolvedSlot } from './catalog.ts'
import type { ObservedStore } from './observed.ts'
import type { MarvisAccount } from './protocol.ts'

export const MARVIS_STATUS_PATH = '/api/marvis/status'
export const MARVIS_LOGIN_PATH = '/api/marvis/login'
export const MARVIS_EXCHANGE_PATH = '/api/marvis/exchange'
export const MARVIS_LOGOUT_PATH = '/api/marvis/logout'
export const MARVIS_WALLET_PATH = '/api/marvis/wallet'

const BODY_LIMIT = 1024 * 1024

function readJsonBody(req: IncomingMessage, limit = BODY_LIMIT): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        resolve(raw === '' ? {} : JSON.parse(raw))
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/** token 打码：只留前 4 后 4，够用户确认是哪份即可 */
function maskToken(token: string | undefined): string {
  if (token === undefined || token === '') return ''
  return token.length <= 12 ? '…' : `${token.slice(0, 4)}…${token.slice(-4)}`
}

/** `1` / `2` → 中文平台名 */
function platformLabel(loginType: unknown): string {
  return String(loginType ?? '') === '2' ? '微信' : 'QQ'
}

/** 卡片上显示的账号名：`QQ·昵称` / `微信·昵称`；没有昵称返回空串（不编造） */
function accountLabel(account: MarvisAccount): string {
  const name = String(account.nickname ?? '').trim()
  return name === '' ? '' : `${platformLabel(account.loginType)}·${name}`
}

function modelView(slot: ResolvedSlot) {
  return {
    // id 与 name 都是静态声明名：选择器上的标签永远不变，实测名单独放 served
    id: slot.declared,
    name: slot.name,
    slot: slot.slot,
    ...(slot.served === undefined ? {} : { served: slot.served }),
    contextWindow: slot.contextWindow,
    maxTokens: slot.maxTokens,
    supportsImages: slot.supportsImages,
    reasoningEfforts: [...slot.efforts],
  }
}

export interface MarvisWebOptions {
  store: MarvisAuthStore
  /** 实测结果缓存：槽位实际跑什么模型、哪个被上游拒绝过 */
  observed: ObservedStore
  /** 模型被禁用/启用的清单读写（写进插件配置） */
  settings: {
    blockedIds: () => readonly string[]
    setBlocked: (ids: string[]) => Promise<void>
    firstLine: () => { mode: 'off' | 'blocked' | 'always'; text: string }
    setFirstLine: (next: { mode?: 'off' | 'blocked' | 'always'; text?: string }) => Promise<void>
    /**
     * 出站字符清洗开关。
     *
     * 这个开关只在**确实遇到**「正文含控制字符 → 上游 403」时才值得打开；
     * 默认关，且规则来自别的实现、我们没有独立复现过。见 `ShimOptions.sanitize`。
     */
    sanitize: () => boolean
    setSanitize: (on: boolean) => Promise<void>
  }
  logger?: { info(...a: unknown[]): void; warn(...a: unknown[]): void; error(...a: unknown[]): void }
}

export function registerMarvisRoutes(ctx: Context, options: MarvisWebOptions): void {
  const { store, observed, settings, logger } = options

  ctx.effect(() => {
    const disposeStatus = ctx.webServer.register({
      kind: 'exact',
      path: MARVIS_STATUS_PATH,
      handler: async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const account = await store.load()
        sendJson(res, 200, {
          signedIn: account !== undefined,
          ...(account === undefined
            ? {}
            : {
                account: accountLabel(account),
                nickname: account.nickname ?? '',
                avatar: account.avatar ?? '',
                platform: platformLabel(account.loginType),
                openid: maskToken(account.openid),
                token: maskToken(account.accessToken),
                expiresAt: account.expiresAt,
                hasRefreshToken: typeof account.refreshToken === 'string' && account.refreshToken !== '',
                guid: maskToken(account.guid),
              }),
          deviceGuid: maskToken(deviceGuid()),
          // name 恒为静态声明名；上游实测名单独给 served（只做展示，不当标签）
          models: resolveSlots(observed.get().served, observed.get().failed).map((slot) => ({
            ...modelView(slot),
            declared: slot.declared,
            observed: slot.observed,
            unavailable: slot.failure === undefined ? undefined : slot.failure,
            disabled: settings.blockedIds().includes(slot.declared),
          })),
          firstLine: settings.firstLine(),
          sanitizeControlChars: settings.sanitize(),
        })
      },
    })

    // 启动一次隔离浏览器登录。
    // ⚠ 不能在这个 HTTP 请求里等浏览器：会一直挂着。这里只返回 `loginId`，
    //   由前端轮询 `/api/marvis/login/result?id=…` 拿结果。
    interface LoginRun {
      state: 'pending' | 'ok' | 'error'
      account?: string
      error?: string
    }
    const pendingLogins = new Map<string, LoginRun>()

    const disposeLogin = ctx.webServer.register({
      kind: 'exact',
      path: MARVIS_LOGIN_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        const parsed = await readJsonBody(req).catch(() => undefined)
        const body = (parsed ?? {}) as { mode?: string; loginType?: string }
        const loginType: LoginKind = body.loginType === 'WX' ? 'WX' : 'QC'

        // 自动模式：起隔离浏览器，等用户授权，抓回调，换登录态
        // 手写模式：只返回授权页地址，由用户自己打开，再用 /exchange 粘贴回调地址
        if (body.mode === 'manual') {
          const guid = deviceGuid()
          sendJson(res, 200, {
            ok: true,
            mode: 'manual',
            loginType,
            loginUrl: authorizeUrl(loginType, guid),
            instructions:
              '1) 用你自己的浏览器打开这个地址（手机扫码也行）\n' +
              '2) 登录并确认授权后，浏览器会停在 yybadaccess.3g.qq.com/…marvis_oauth?…\n' +
              '3) 把地址栏那条地址整条复制，粘贴到下面的输入框',
          })
          return
        }

        if (body.mode !== 'auto') {
          sendJson(res, 400, { ok: false, error: 'mode 必须是 auto 或 manual' })
          return
        }

        const browser = findBrowser()
        if (browser === null) {
          sendJson(res, 400, {
            ok: false,
            error:
              '没有找到可用的 Chromium 内核浏览器（Chrome / Edge）。请装一个，或改用「粘贴回调地址」。',
          })
          return
        }

        const guid = deviceGuid()
        const url = authorizeUrl(loginType, guid)
        const id = `login-${Date.now().toString(36)}`
        const run: LoginRun = { state: 'pending' }
        pendingLogins.set(id, run)

        // 后台跑：起浏览器 → 拦回调 → 换登录态 → 存。结果写回 `run`，前端轮询读。
        void (async () => {
          const hit = await openIsolatedLogin({ browser, url })
          const state = stateOf(hit.url)
          const account = await exchangeCode(extractCode(hit.url) ?? '', loginType, guid, state || undefined)
          const merged = { ...account, guid }
          const profile = await fetchUserProfile(merged).catch(() => null)
          const finalAccount: MarvisAccount = {
            openid: merged.openid,
            accessToken: merged.accessToken,
            refreshToken: merged.refreshToken,
            guid: merged.guid,
            loginType: merged.loginType,
            expiresAt: merged.expiresAt,
            nickname: profile?.nickname ?? merged.nickname,
            avatar: profile?.avatar ?? merged.avatar,
          }
          await store.save(finalAccount)
          run.state = 'ok'
          run.account = accountLabel(finalAccount)
        })()
          .catch((err: unknown) => {
            run.state = 'error'
            run.error = String((err as Error)?.message ?? err)
            logger?.warn('dsh-marvis-connect: 浏览器登录失败', err)
          })
          .finally(() => {
            // 结果保留 5 分钟供轮询读取，之后回收
            setTimeout(() => pendingLogins.delete(id), 5 * 60_000).unref?.()
          })

        sendJson(res, 200, {
          ok: true,
          mode: 'auto',
          loginType,
          loginId: id,
          browser: browser.name,
          instructions: '浏览器窗口已打开，请在窗口里完成授权。完成后窗口会自动关闭。',
        })
      },
    })

    // 自动模式的结果查询（前端轮询）
    const disposeLoginResult = ctx.webServer.register({
      kind: 'exact',
      path: `${MARVIS_LOGIN_PATH}/result`,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const id = url.searchParams.get('id') ?? ''
        const run = pendingLogins.get(id)
        if (run === undefined) {
          sendJson(res, 404, { ok: false, error: '没有这个登录会话（可能已过期）' })
          return
        }
        if (run.state === 'pending') {
          sendJson(res, 200, { ok: true, pending: true })
          return
        }
        if (run.state === 'error') {
          sendJson(res, 400, { ok: false, pending: false, error: run.error ?? '登录失败' })
          return
        }
        sendJson(res, 200, { ok: true, pending: false, account: run.account ?? '' })
      },
    })

    // 粘贴回调地址（手动模式）
    const disposeExchange = ctx.webServer.register({
      kind: 'exact',
      path: MARVIS_EXCHANGE_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        const parsed = await readJsonBody(req).catch(() => undefined)
        if (parsed === undefined) {
          sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON 或过大' })
          return
        }
        const body = parsed as { callbackUrl?: string; loginType?: string }
        const pasted = String(body.callbackUrl ?? '').trim()
        const loginType: LoginKind = body.loginType === 'WX' ? 'WX' : 'QC'

        if (pasted === '') {
          sendJson(res, 400, { ok: false, error: '缺少 callbackUrl：请把地址栏里那条回调地址整条粘贴进来。' })
          return
        }
        const code = extractCode(pasted)
        if (code === null) {
          sendJson(res, 400, {
            ok: false,
            error: '粘贴的内容里没有 code：请把地址栏里那条 …marvis_oauth?login_type=…&code=…&state=… 整条复制。',
          })
          return
        }

        const guid = deviceGuid()
        const state = stateOf(pasted) || undefined
        try {
          const account = await exchangeCode(code, loginType, guid, state)
          const merged = { ...account, guid }
          const profile = await fetchUserProfile(merged).catch(() => null)
          const finalAccount: MarvisAccount = {
            openid: merged.openid,
            accessToken: merged.accessToken,
            refreshToken: merged.refreshToken,
            guid: merged.guid,
            loginType: merged.loginType,
            expiresAt: merged.expiresAt,
            nickname: profile?.nickname ?? merged.nickname,
            avatar: profile?.avatar ?? merged.avatar,
          }
          await store.save(finalAccount)
          sendJson(res, 200, { ok: true, account: accountLabel(finalAccount) })
        } catch (err) {
          logger?.warn('dsh-marvis-connect: 换取登录态失败', err)
          sendJson(res, 400, { ok: false, error: String((err as Error)?.message ?? err) })
        }
      },
    })

    const disposeLogout = ctx.webServer.register({
      kind: 'exact',
      path: MARVIS_LOGOUT_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        await store.clear()
        // 实测结果跟着账号走：换号后旧记录会显示成新号「已实测」的名字，必须一起清
        await observed.clear()
        sendJson(res, 200, { ok: true })
      },
    })

    const disposeWallet = ctx.webServer.register({
      kind: 'exact',
      path: MARVIS_WALLET_PATH,
      handler: async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const account = await store.load()
        if (account === undefined) {
          sendJson(res, 400, { ok: false, error: '尚未登录 Marvis' })
          return
        }
        try {
          const wallet = await fetchWallet(account)
          sendJson(res, 200, { ok: true, wallet, resetsAt: nextResetAt() })
        } catch (err) {
          sendJson(res, 502, { ok: false, error: String((err as Error)?.message ?? err) })
        }
      },
    })

    // 首行改写开关 + 模型启停（卡片上的开关）
    const disposeOptions = ctx.webServer.register({
      kind: 'exact',
      path: `${MARVIS_STATUS_PATH}/options`,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        const parsed = await readJsonBody(req).catch(() => undefined)
        const body = (parsed ?? {}) as {
          mode?: string
          text?: string
          disabledModels?: unknown
          sanitizeControlChars?: unknown
        }
        const mode = body.mode
        if (mode !== undefined && mode !== 'off' && mode !== 'blocked' && mode !== 'always') {
          sendJson(res, 400, { ok: false, error: 'mode 必须是 off / blocked / always' })
          return
        }
        if (body.disabledModels !== undefined && !Array.isArray(body.disabledModels)) {
          sendJson(res, 400, { ok: false, error: 'disabledModels 必须是字符串数组' })
          return
        }
        if (body.sanitizeControlChars !== undefined && typeof body.sanitizeControlChars !== 'boolean') {
          sendJson(res, 400, { ok: false, error: 'sanitizeControlChars 必须是布尔值' })
          return
        }
        try {
          if (Array.isArray(body.disabledModels)) {
            await settings.setBlocked(
              body.disabledModels.filter((x): x is string => typeof x === 'string' && x !== ''),
            )
          }
          if (mode !== undefined || body.text !== undefined) {
            await settings.setFirstLine({
              ...(mode === undefined ? {} : { mode }),
              ...(body.text === undefined ? {} : { text: String(body.text) }),
            })
          }
          if (typeof body.sanitizeControlChars === 'boolean') {
            await settings.setSanitize(body.sanitizeControlChars)
          }
          sendJson(res, 200, {
            ok: true,
            firstLine: settings.firstLine(),
            disabledModels: settings.blockedIds(),
            sanitizeControlChars: settings.sanitize(),
          })
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String((err as Error)?.message ?? err) })
        }
      },
    })

    return () => {
      disposeStatus()
      disposeLogin()
      disposeLoginResult()
      disposeExchange()
      disposeLogout()
      disposeWallet()
      disposeOptions()
    }
  }, 'dsh-marvis-connect: web routes')
}

