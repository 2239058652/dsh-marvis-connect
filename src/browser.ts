/**
 * 隔离浏览器登录 —— 起一个一次性 Chromium，用户在里面授权，从 CDP 抓回调 URL。
 *
 * 为什么不用系统默认浏览器：
 *   · **隔离**：一次性 user-data-dir，不碰用户日常浏览器的 Cookie / 扩展 / 同步；
 *   · QQ / 微信 的授权页对「刚打开的、没有历史的」窗口更宽容。
 *
 * ═══ 回调怎么抓 ═══════════════════════════════════════════════════
 *
 * `marvis_oauth` 的成功形态是 **302 + Set-Cookie**，换取要求带**设备 guid**。
 *   · 缺 guid → `-109 RC_PARAMS_INVALID`；
 *   · 带 guid 但 code 已被消费 → `-107 RC_NO_AUTH_ERR`。
 *
 * 所以在 **Request 阶段**就把回调停住：不让浏览器把 code 用掉，
 * 交给 Node 带 guid 换唯一那一次。
 *
 * ⚠ 所有钩子必须在 `Page.navigate` **之前**装好，否则首次请求漏过去，拦截永远不触发
 *   （先开 `about:blank` 就是为了这个）。
 *
 * ⚠ 本模块不依赖任何第三方包；Node 22+ 的全局 WebSocket 足够。
 * ⚠ 只读页面 URL，不读 Cookie、不注入脚本；窗口关闭后临时 profile 会被删掉。
 *
 * 设计来自 [MYCF711/magpie-marvis](https://github.com/MYCF711/magpie-marvis) 的
 * `src/marvis/browser.mjs`（MIT），按本插件需要裁剪。
 *
 * @module dsh-marvis-connect/browser
 */

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BROWSER_UA } from './constants.ts'

/** 候选浏览器可执行文件名（Windows 优先查注册表 App Paths） */
const WIN_EXES = ['chrome.exe', 'msedge.exe', '360ChromeX.exe', '360chrome.exe', 'QQBrowser.exe', 'Brave.exe']

/** 回调端点的路径片段 —— 「这是不是回调」的兜底判据 */
const CALLBACK_PATH = 'marvis_client_login/marvis_oauth'

/** 默认拦截模式：CDP 的 `urlPattern`（`*` = 任意长度） */
export const DEFAULT_CALLBACK_PATTERN = '*marvis_oauth*'

/**
 * 静态完成页 —— 回调被拦下后由 CDP 合成一个响应喂给浏览器。
 *
 * 不能 continue 让浏览器真发出去（那样服务端就把 code 消费了）。
 * 真正的换取在 Node 里做，正文不参与解析。
 */
export const COMPLETE_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>授权完成</title>
<style>
  html,body{margin:0;height:100%;background:#f6f7f9;color:#1a1a1a;
    font:16px/1.6 "Segoe UI","Microsoft YaHei",system-ui,sans-serif}
  .wrap{height:100%;display:flex;align-items:center;justify-content:center}
  .card{background:#fff;border:1px solid #e6e8eb;border-radius:14px;padding:36px 44px;
    box-shadow:0 12px 32px rgba(0,0,0,.06);text-align:center;max-width:420px}
  .tick{font-size:44px;line-height:1}
  h1{font-size:20px;margin:14px 0 8px;font-weight:600}
  p{margin:6px 0;color:#4b5563;font-size:14px}
  .muted{color:#9aa2ae;font-size:13px;margin-top:18px}
</style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="tick">✓</div>
      <h1>授权完成</h1>
      <p>已拿到授权码，正在换取登录态…</p>
      <p class="muted">这个窗口会自动关闭，请回到 DSH 查看结果。</p>
    </div>
  </div>
</body>
</html>`

/**
 * CDP 事件对象的最小形状。
 *
 * tsconfig 的 `lib` 只有 ES2023，没有 DOM —— 全局 `MessageEvent` / `EventListener`
 * 不存在。这里按实际用到的字段自己声明，避免为了两个类型把整个 DOM lib 拉进来。
 */
interface MessageEventLike {
  data: unknown
}

type MessageListener = (event: MessageEventLike) => void

/** 把监听器塞给 WebSocket（Node 的类型签名要 EventListener，这里只做形状转换） */
function asListener(fn: MessageListener): (event: unknown) => void {
  return (event: unknown) => fn(event as MessageEventLike)
}

/** 候选浏览器 */
export interface BrowserCandidate {
  name: string
  path: string
}

/** Windows 注册表 App Paths 查浏览器；查不到返回空串 */
export function registryAppPath(exe: string): string {
  if (process.platform !== 'win32') return ''
  for (const root of ['HKCU', 'HKLM']) {
    for (const tail of [
      `SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
      `SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
    ]) {
      try {
        const out = execFileSync('reg', ['query', `${root}\\${tail}`, '/ve'], {
          encoding: 'utf8',
          timeout: 5000,
          stdio: ['ignore', 'pipe', 'ignore'],
        })
        const line = out.split('\n').find((l) => /REG_SZ/i.test(l))
        const path = line?.split('REG_SZ')[1]?.trim()
        if (path && existsSync(path)) return path
      } catch {
        /* 没有这个键 */
      }
    }
  }
  return ''
}

/** 候选浏览器（按优先级） */
export function browserCandidates(): BrowserCandidate[] {
  const list: BrowserCandidate[] = []
  const add = (name: string, path: string | undefined) => {
    if (path) list.push({ name, path })
  }

  if (process.platform === 'win32') {
    for (const exe of WIN_EXES) {
      const fromRegistry = registryAppPath(exe)
      if (fromRegistry) add(exe.replace(/\.exe$/i, ''), fromRegistry)
    }
    const pf = process.env.ProgramFiles ?? 'C:\\Program Files'
    const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    const local = process.env.LOCALAPPDATA ?? ''
    add('Chrome', join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    add('Chrome', join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    add('Chrome', join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    add('Edge', join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    add('Edge', join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  } else if (process.platform === 'darwin') {
    add('Chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
    add('Edge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
  } else {
    add('Chrome', '/usr/bin/google-chrome')
    add('Chromium', '/usr/bin/chromium')
    add('Edge', '/usr/bin/microsoft-edge')
  }

  const seen = new Set<string>()
  return list.filter((x) => {
    const key = x.path.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

let cached: BrowserCandidate | null | undefined

/** 第一个真实存在的候选；没有返回 null（结果进程内缓存，避免每次登录重查注册表） */
export function findBrowser(): BrowserCandidate | null {
  if (cached !== undefined) return cached
  cached = browserCandidates().find((b) => existsSync(b.path)) ?? null
  return cached
}

/** 测试用：清掉浏览器缓存 */
export function resetBrowserCache(): void {
  cached = undefined
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = addr !== null && typeof addr === 'object' ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

async function getJson(url: string, timeoutMs = 3000): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

/**
 * 这个 URL 是不是登录回调？
 *
 * 先按调用方给的判据认；不中再按「路径 + 带 code」兜底。
 * ⚠ 授权页自己的地址里也带 `marvis_oauth` 字样（`redirect_uri` 被百分号编码），
 *   所以不能用「包含 marvis_oauth」当判据，必须看未编码的路径片段。
 */
export function isCallbackUrl(url: string, matcher?: RegExp | null): boolean {
  const u = String(url ?? '')
  if (!u) return false
  if (matcher && matcher.test(u)) return true
  if (!u.includes(CALLBACK_PATH)) return false
  try {
    const params = new URL(u).searchParams
    return params.has('code') || params.has('error') || params.has('error_description')
  } catch {
    return false
  }
}

export interface OpenIsolatedLoginOptions {
  browser: BrowserCandidate
  url: string
  pattern?: string
  timeoutMs?: number
  settleMs?: number
  signal?: AbortSignal
}

export interface LoginIntercept {
  url: string
  browser: string
  /** 请求是否在发出前被拦下（code 还没被消费，正常路径） */
  intercepted: boolean
}

/**
 * 打开受控浏览器，在**请求阶段**拦下登录回调，返回那个回调地址。
 */
export async function openIsolatedLogin(options: OpenIsolatedLoginOptions): Promise<LoginIntercept> {
  const { browser, url, pattern = DEFAULT_CALLBACK_PATTERN } = options
  const timeoutMs = options.timeoutMs ?? 5 * 60_000
  const settleMs = options.settleMs ?? 700
  const signal = options.signal

  if (!browser?.path) throw new Error('没有找到可用的 Chromium 内核浏览器（Chrome / Edge）')

  const profile = mkdtempSync(join(tmpdir(), 'dsh-marvis-login-'))
  const port = await freePort()
  const child = spawn(
    browser.path,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      // 不用 --disable-blink-features=AutomationControlled：会挂一条「不受支持的命令行标记」警告条。
      // navigator.webdriver 改用 CDP 抹掉。
      '--exclude-switches=enable-automation',
      `--user-agent=${BROWSER_UA}`,
      '--lang=zh-CN',
      // ⚠ 必须先开 about:blank：钩子要在导航之前装好
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: false },
  )

  const cleanup = () => {
    try {
      child.kill()
    } catch {
      /* 已经退出 */
    }
    try {
      rmSync(profile, { recursive: true, force: true })
    } catch {
      /* 临时目录删不掉不影响主流程 */
    }
  }

  const deadline = Date.now() + timeoutMs
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  try {
    let pageWs = ''
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('登录已取消')
      try {
        const pages = (await getJson(`http://127.0.0.1:${port}/json/list`, 1000)) as Array<{
          type?: string
          webSocketDebuggerUrl?: string
        }>
        pageWs = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? ''
        if (pageWs) break
      } catch {
        /* 浏览器还没起好 */
      }
      await sleep(300)
    }
    if (!pageWs) {
      throw new Error(
        '受控浏览器没有打开调试端口（可能被安全软件拦截）。请换一个 Chromium 内核浏览器，或改用「粘贴回调地址」。',
      )
    }

    const ws = new WebSocket(pageWs)
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true })
      ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连不上')), { once: true })
    })

    let nextId = 0
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()

    const send = (method: string, params: Record<string, unknown> = {}, cmdTimeout = 10_000): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const id = ++nextId
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP ${method} 超时`))
        }, cmdTimeout)
        timer.unref?.()
        pending.set(id, { resolve, reject, timer })
        try {
          ws.send(JSON.stringify({ id, method, params }))
        } catch (err) {
          clearTimeout(timer)
          pending.delete(id)
          reject(err as Error)
        }
      })

    /**
     * 拦到的回调。
     *
     * ⚠ 类型必须写成可变对象、并且用 `let` —— TS 会对「内层闭包赋值、外层读取」的
     *   变量做流分析；若写成 `let hit: X | null = null`，外层读到的地方会被收窄成 `null`
     *   （然后报 `Property 'url' does not exist on type 'never'`）。用持有对象的容器绕开。
     */
    const state: { hit: { url: string; via: 'fetch' | 'network' } | null } = { hit: null }

    const fulfill = (requestId: string) =>
      send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responsePhrase: 'OK',
        responseHeaders: [
          { name: 'Content-Type', value: 'text/html; charset=utf-8' },
          { name: 'Cache-Control', value: 'no-store' },
        ],
        body: Buffer.from(COMPLETE_PAGE, 'utf8').toString('base64'),
      })

    const onMessage = (event: MessageEventLike): void => {
      let msg: { id?: number; method?: string; params?: Record<string, unknown>; error?: { message?: string }; result?: unknown }
      try {
        msg = JSON.parse(String(event.data))
      } catch {
        return
      }

      if (msg.id !== undefined) {
        const waiting = pending.get(msg.id)
        if (!waiting) return
        pending.delete(msg.id)
        clearTimeout(waiting.timer)
        if (msg.error) waiting.reject(new Error(msg.error.message ?? 'CDP error'))
        else waiting.resolve(msg.result)
        return
      }

      if (msg.method === 'Fetch.requestPaused') {
        const params = msg.params ?? {}
        const requestId = String(params.requestId ?? '')
        const u = String((params.request as { url?: string } | undefined)?.url ?? '')
        if (!requestId) return
        if (!isCallbackUrl(u)) {
          void send('Fetch.continueRequest', { requestId }).catch(() => {})
          return
        }
        // ⚠ 命中后绝不 continueRequest：请求一旦发出去，服务端就把 code 消费了
        if (state.hit !== null) {
          void fulfill(requestId).catch(() => {})
          return
        }
        // 先记下命中，再喂完成页 —— 顺序反过来的话，下一帧暂停事件会把它当成第二次命中
        state.hit = { url: u, via: 'fetch' }
        void fulfill(requestId).catch(() => {})
        return
      }

      // 兼容路径：Fetch 没装上时只能看响应（此时 code 多半已被消费）
      if (msg.method === 'Network.responseReceived' && !state.hit) {
        const params = msg.params ?? {}
        const kind = String(params.type ?? '')
        const response = params.response as { url?: string } | undefined
        const u = String(response?.url ?? '')
        if (u && isCallbackUrl(u) && (kind === 'Document' || kind === 'Fetch' || kind === 'XHR')) {
          state.hit = { url: u, via: 'network' }
        }
      }
    }

    const failPending = () => {
      for (const [id, waiting] of pending) {
        clearTimeout(waiting.timer)
        waiting.reject(new Error('CDP 连接已关闭'))
        pending.delete(id)
      }
    }

    const onMessageListener = asListener(onMessage)

    ws.addEventListener('message', onMessageListener)
    ws.addEventListener('close', failPending)

    try {
      await send('Network.enable').catch(() => {})
      await send('Network.setUserAgentOverride', {
        userAgent: BROWSER_UA,
        acceptLanguage: 'zh-CN,zh;q=0.9',
        platform: 'Win32',
      }).catch(() => {})
      await send('Page.addScriptToEvaluateOnNewDocument', {
        source: "Object.defineProperty(navigator,'webdriver',{get:()=>undefined})",
      }).catch(() => {})

      // ⚠ 核心：在 Request 阶段拦下回调，请求不会被发出去，code 保持未使用
      const fetchArmed = await send('Fetch.enable', {
        patterns: [{ urlPattern: pattern, requestStage: 'Request' }],
      })
        .then(() => true)
        .catch(() => false)

      await send('Page.navigate', { url }).catch(() => {})

      while (Date.now() < deadline) {
        if (signal?.aborted) throw new Error('登录已取消')

        if (state.hit) {
          // 让合成的完成页有机会画出来，再把一次性窗口关掉
          if (settleMs > 0) await sleep(settleMs)
          return { url: state.hit.url, browser: browser.name, intercepted: state.hit.via === 'fetch' }
        }
        await sleep(120)
      }

      throw new Error(
        `等了 ${Math.round(timeoutMs / 1000)} 秒还没完成扫码授权。` +
          (fetchArmed ? '' : '（提示：这个浏览器不接受 CDP 请求拦截，换一个 Chromium 内核浏览器再试）') +
          '可以重新点一次登录，或改用「粘贴回调地址」。',
      )
    } finally {
      ws.removeEventListener('message', onMessageListener)
      ws.removeEventListener('close', failPending)
      failPending()
      try {
        ws.close()
      } catch {
        /* 已关闭 */
      }
    }
  } finally {
    cleanup()
  }
}
