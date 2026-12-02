/**
 * Marvis → OpenAI 兼容的 loopback 网关。
 *
 * DSH 的 pi-ai provider 指向这里；shim 做四件事：
 *
 *   1. 每次请求**现签一个 uskey**，换上这个账号的 `Ual-Access-*` 头；
 *   2. 归一化请求体（tools 补 `type`、图片转 data URI、首行身份句改写）；
 *   3. 把「模型不可用」翻成 404、「登录失效」翻成 401、「风控」翻成 503；
 *   4. **把 Response 原样交回去** —— 绝不在转发里读成功响应的流（读了就是「只有第一段」）。
 *
 * ⚠ 上游 `/v1/chat/completions` 本身就是标准 OpenAI 协议（SSE / `tool_calls` / `usage`
 *   全都一致），所以这里**不做 SSE 转换**，只透传。这一点与灵犀/魔兽那些插件都不同。
 *
 * @module dsh-marvis-connect/shim
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { BASE_V1 } from './constants.ts'
import { llmHeaders, type Credentials } from './protocol.ts'
import { buildBusInfo, findNativeDir, generateUskey, newMarvisId } from './uskey.ts'
import {
  FALLBACK_FIRST_LINE,
  InvalidImageError,
  identityBlockedInSystem,
  normalizeMessages,
  normalizeTools,
  rewriteAgentIdentity,
  sanitizeBody,
  scrambleIdentity,
  stripBom,
  withFirstLine,
} from './normalize.ts'
import { canonicalModelId, isUnavailableModel } from './models.ts'
import type { ObservedStore } from './observed.ts'

export interface ShimLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
  debug?(...args: unknown[]): void
}

/** 首行改写的三档模式 */
export type FirstLineMode = 'off' | 'blocked' | 'always'

export interface ShimOptions {
  /** 取当前登录态；没登录返回 undefined */
  credentials: () => Promise<Credentials | undefined>
  /** 首行改写配置 */
  firstLine: () => { mode: FirstLineMode; text: string }
  /**
   * 是否清理请求体里的控制字符。
   *
   * ⚠ 默认 **false**：这条规则来自另一份 Marvis 接入实现的记录，我们自己从未
   *   复现过「正文含控制字符 → 上游 403」。而且正常路径上根本不会出现裸控制
   *   字符 —— wire 上的 body 是 `JSON.stringify` 生成的，控制字符一定被转义成
   *   `\u0000` 这种形式。留着这个开关只是为真有需要时能打开，不开不影响功能。
   */
  sanitize?: () => boolean
  /** 实测结果缓存 —— 记下每个槽位实际跑什么模型 */
  observed?: ObservedStore
  /** 实测到新模型名时的回调（用于刷新 provider 的模型列表） */
  onServedChange?: () => void
  logger?: ShimLogger
}

export interface MarvisShim {
  ready: Promise<void>
  baseUrl(): string
  token(): string
  close(): Promise<void>
}

const REQUEST_BODY_LIMIT = 64 * 1024 * 1024

/** 流式响应空闲超时：上游长时间不吐字就断开，别把 DSH 挂死 */
export const STREAM_IDLE_TIMEOUT_MS = 180_000

// ────────────────────────── 小工具 ──────────────────────────

function readBody(req: IncomingMessage, limit = REQUEST_BODY_LIMIT): Promise<Buffer> {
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
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...headers,
  })
  res.end(payload)
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

/** 上游说「模型不行」的信号 —— 只收**模型级**的，映射成 404（搁置模型，不打死账号） */
const MODEL_ISSUE =
  /model.*not (found|exist|allowed|available)|no such model|不支持.*模型|模型.*(不存在|未开通|不可用)|无效模型\s*id|4130001|4100402/i

/** 风控 —— 可重试（换新 uskey 就能过） */
const RISK_BLOCK = /4100404|风控拦截/

/** 登录态过期 */
const AUTH_EXPIRED = /4100403|登录态过期|未登录/

/** 内容过滤（身份句指纹） */
const CONTENT_FILTER = /4100406|非法请求/

/**
 * 上游内容过滤拦截时的统一提示（本插件自己的文案，不发给上游）。
 *
 * 覆盖的是「已知会被改写、仍被拦」这一种状态：性质是内容过滤，不是密钥或登录。
 */const CONTENT_FILTER_HINT =
  '上游内容过滤拦截：系统提示词首句被当成身份指纹（不是密钥或登录问题）。' +
  '主流客户端的默认首句（DSH / Claude Code / Codex）会按整句白名单换成带引导词的等价句；' +
  '自己改过首句的请求不动。仍被拦说明这句还没进白名单 —— ' +
  '在设置卡片里打开「被拒绝时加引导词重试」，插件会在被拦后给首行补一个引导词重试一次。'

function errorResponse(status: number, code: string, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { type: 'upstream_error', code, message } }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

// ────────────────────────── 请求体准备 ──────────────────────────

interface PrepareResult {
  body: string
  /** 明确不可用的模型 id；非 null 时本地 404，一次 fetch 都不发 */
  unavailableModel: string | null
  /** 归一后的槽位名（记实测结果用）；请求里没带 model 时为空串 */
  slot: string
  /** 请求体里原始的 model 值（喂给 uskey 的 bus_info） */
  model: string
}

/**
 * 归一化请求体。
 *
 * @param sanitize 是否清理控制字符（默认关；见 `ShimOptions.sanitize`）
 * @throws InvalidImageError 图片无法处理时（调用方返回 400）
 */
async function prepareBody(
  raw: string,
  firstLine: { mode: FirstLineMode; text: string },
  signal: AbortSignal,
  sanitize = false,
): Promise<PrepareResult> {
  // ⚠ BOM 必须在这里剥掉：`JSON.parse` 不接受它，会整段掉进下面的「不是 JSON」
  //   兜底分支，那样图片归一 / tools 补 type 全都不会执行，BOM 原样发给上游。
  const text0 = stripBom(raw)

  let json: Record<string, unknown>
  try {
    json = JSON.parse(text0) as Record<string, unknown>
  } catch {
    // 不是 JSON 就原样转发（已剥 BOM）；槽位未知（记不了实测结果）
    return { body: text0, unavailableModel: null, slot: '', model: '' }
  }

  let changed = false

  // 1. 模型 id 归一（旧路由里可能是真实模型名，上游只认槽位名）
  const canonical = canonicalModelId(json.model)
  if (canonical !== json.model) {
    json.model = canonical
    changed = true
  }
  const modelId = json.model === undefined || json.model === null ? '' : String(json.model)
  if (modelId !== '' && isUnavailableModel(modelId)) {
    return { body: text0, unavailableModel: modelId, slot: modelId, model: modelId }
  }

  // 2. tools：补 type:"object"
  const tools = normalizeTools(json.tools)
  if (tools !== json.tools) {
    json.tools = tools
    changed = true
  }

  // 3. 图片归一
  const messages0 = await normalizeMessages(json.messages, signal)
  if (messages0 !== json.messages) {
    json.messages = messages0
    changed = true
  }

  // 3.5 出站字符清洗 —— 默认关闭（见 ShimOptions.sanitize）
  if (sanitize) {
    const cleaned = sanitizeBody(json)
    if (cleaned !== json) {
      json = cleaned as Record<string, unknown>
      changed = true
    }
  }

  // 4. 首行身份句（白名单路径）
  const rewritten = rewriteAgentIdentity(json.messages)
  if (rewritten !== json.messages) {
    json.messages = rewritten
    changed = true
  }

  // 5. mode=always：用户明确要求每个请求都换首行
  if (firstLine.mode === 'always') {
    const forced = withFirstLine(json.messages, firstLine.text)
    if (forced !== json.messages) {
      json.messages = forced
      changed = true
    }
  }

  // 6. 输出上限兜底（上游 default 槽位写的是 32000）
  if (json.max_tokens === undefined && json.max_completion_tokens === undefined) {
    // 不主动加：让上游用它的默认值，避免与 pi-ai 的预算冲突
  }

  return {
    // 剥过 BOM 就必须重新序列化：text0 !== raw 时用原 raw 会把 BOM 又发回去
    body: changed ? JSON.stringify(json) : text0,
    unavailableModel: null,
    slot: canonicalModelId(json.model),
    model: modelId,
  }
}

// ────────────────────────── shim ──────────────────────────

export function createMarvisShim(options: ShimOptions): MarvisShim {
  const { credentials, firstLine, sanitize, observed, onServedChange, logger } = options
  const token = randomBytes(32).toString('hex')
  let server: Server | undefined
  let port = 0

  const ready = new Promise<void>((resolve, reject) => {
    server = createServer((req, res) => {
      const downstream = new AbortController()
      const onClose = (): void => {
        if (!res.writableEnded) downstream.abort()
      }
      res.once('close', onClose)
      void handle(req, res, downstream.signal).catch((err: unknown) => {
        if (downstream.signal.aborted || res.destroyed) return
        logger?.error('dsh-marvis-connect: shim 处理请求失败', err)
        if (!res.headersSent) {
          sendJson(res, 500, { error: { type: 'internal', message: String((err as Error)?.message ?? err) } })
        } else {
          res.end()
        }
      }).finally(() => res.off('close', onClose))
    })

    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server!.address()
      if (addr === null || typeof addr === 'string') {
        reject(new Error('shim 监听失败'))
        return
      }
      port = addr.port
      resolve()
    })
  })

  async function handle(req: IncomingMessage, res: ServerResponse, signal: AbortSignal): Promise<void> {
    // 鉴权：pi-ai 会带 Authorization: Bearer <token>
    const auth = String(req.headers.authorization ?? '')
    const presented = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    if (!safeEqual(presented, token)) {
      sendJson(res, 401, { error: { type: 'unauthorized', message: 'shim token 不匹配' } })
      return
    }

    const url = req.url ?? '/'
    // 只接管补全请求；/models 之类交给上层兜底（上游没有这个端点）
    if (!/\/chat\/completions\b/.test(url)) {
      sendJson(res, 404, { error: { type: 'not_found', message: `shim 不处理 ${url}` } })
      return
    }

    const acct = await credentials()
    signal.throwIfAborted()
    if (acct === undefined) {
      sendJson(res, 401, {
        error: { type: 'unauthorized', code: 'not_signed_in', message: '尚未登录 Marvis，请在设置 → 插件 → Marvis 里登录。' },
      })
      return
    }

    const rawBody = (await readBody(req)).toString('utf8')
    const cfg = firstLine()

    let prepared: PrepareResult
    try {
      // 配置读不出来时按「关闭」处理：清洗是可选的防御，没理由让它把请求打成 500
      let shouldSanitize = false
      try {
        shouldSanitize = sanitize?.() === true
      } catch (err) {
        logger?.warn('dsh-marvis-connect: 读取 sanitize 配置失败，本次按关闭处理', err)
      }
      prepared = await prepareBody(rawBody, cfg, signal, shouldSanitize)
    } catch (err) {
      if (signal.aborted) return
      if (err instanceof InvalidImageError) {
        sendJson(res, 400, { error: { type: 'invalid_image', message: `图片输入无效：${err.message}` } })
        return
      }
      throw err
    }

    if (prepared.unavailableModel !== null) {
      sendJson(
        res,
        404,
        {
          error: {
            type: 'model_unavailable',
            code: 'model_unavailable',
            message: `模型「${prepared.unavailableModel.slice(0, 120)}」已被标记为持续不可用，这次请求没有发往上游。`,
          },
        },
      )
      return
    }

    // ⚠ 每次请求都重新签 uskey —— 它是一次性的。
    // 槽位跟着这次请求走，用来把响应里的真实 model 记到对的槽位上。
    //
    // 2026-11-18：上游加了准入校验，随机 uskey 一律 4100404。
    // 必须用 beacon_wrapper.dll 现算（见 uskey.ts），且 bus_info 里带真实 openid。
    const slot = prepared.slot
    const conversationId = newMarvisId('conv')
    const responseId = newMarvisId('resp')
    const nonce = randomUUID()

    const nav = findNativeDir()
    const generated =
      nav === undefined
        ? undefined
        : await generateUskey(
            nav,
            buildBusInfo(
              {
                model: prepared.model === '' ? slot : prepared.model,
                originOpenID: acct.openid,
                agentTag: 'main',
                conversationId,
                responseId,
                scene: 'agent_chat',
              },
              nonce,
            ),
          )
    signal.throwIfAborted()
    if (generated === undefined && nav !== undefined) {
      logger?.warn('dsh-marvis-connect: beacon 生成 uskey 失败，本次退回随机 uskey（大概率 403）')
    }
    if (nav === undefined) {
      logger?.warn('dsh-marvis-connect: 没找到 beacon_wrapper.dll（未安装 Marvis 客户端），退回随机 uskey（上游会 403）')
    }

    const headers = llmHeaders(acct, {
      agentTag: 'main',
      scene: 'agent_chat',
      conversationId,
      responseId,
      requestId: responseId,
      ext: {
        ...(generated === undefined ? {} : { uskey: generated.uskey, qimei36: generated.qimei36 }),
        nonce,
        reqScene: 0,
        clientPlatform: 'Windows',
        clientPlatformVersion: '1.60.3400.35',
      },
    })

    const callUpstream = (body: string): Promise<Response> =>
      fetch(`${BASE_V1}/chat/completions`, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.any([signal, AbortSignal.timeout(STREAM_IDLE_TIMEOUT_MS)]),
      })

    let upstream: Response
    try {
      upstream = await callUpstream(prepared.body)
    } catch (err) {
      if (signal.aborted) return
      sendJson(res, 503, {
        error: {
          type: 'upstream_unreachable',
          code: 'upstream_unreachable',
          message: `连不上 Marvis 网关：${String((err as Error)?.message ?? err)}`,
        },
      })
      return
    }

    if (upstream.ok) {
      await pipeThrough(upstream, res, slot, signal)
      return
    }

    // —— 错误分流：只读**错误**的 body（成功响应绝不读）——
    const text = await upstream.text().catch(() => '')
    if (signal.aborted) return

    if (AUTH_EXPIRED.test(text) || upstream.status === 401) {
      sendJson(res, 401, {
        error: { type: 'sign_in_expired', code: 'sign_in_expired', message: 'Marvis 登录态已过期，请重新登录。' },
      })
      return
    }

    if (RISK_BLOCK.test(text)) {
      sendJson(res, 503, {
        error: {
          type: 'risk_blocked',
          code: 'risk_blocked',
          message: `上游风控拦截（一次性 uskey 用完或请求过密，重试即可）：${text.slice(0, 300)}`,
        },
      })
      return
    }

    if (MODEL_ISSUE.test(text) || upstream.status === 404) {
      // 上游明确说这个模型不行 —— 记下来，卡片上标成不可用
      const code = /(\d{6,7})/.exec(text)?.[1] ?? String(upstream.status)
      observed?.noteFailure(slot, code, text)
      sendJson(res, 404, {
        error: { type: 'model_unavailable', code: 'model_unavailable', message: `该模型在当前账号不可用：${text.slice(0, 300)}` },
      })
      return
    }

    // 403 + 非法请求 = 内容过滤。先按配置做一次「加引导词」重试。
    if (upstream.status === 403 && CONTENT_FILTER.test(text)) {
      if (cfg.mode !== 'off') {
        // ⚠ 必须传 prepared.body 而不是 rawBody：rawBody 没经过图片归一 /
        //   tools 补 type / 字符清洗 / 首行改写，重试那一次会全部丢掉，
        //   等于用一个更差的请求再试一遍（这个错在 5b231be 之前就有）
        const retried = await retryScrambled(prepared.body, callUpstream, cfg)
        if (retried !== null) {
          await pipeThrough(retried, res, slot, signal)
          return
        }
      }
      if (signal.aborted) return
      const blocked = identityBlockedInSystem(rawBody)
      sendJson(res, 403, {
        error: {
          type: 'content_filtered',
          code: 'content_filtered',
          message: CONTENT_FILTER_HINT,
          ...(blocked ? { detail: 'system 首行含已知身份短语' } : {}),
          upstream: text.slice(0, 300),
        },
      })
      return
    }

    // 其余原样透出
    res.writeHead(upstream.status, {
      'content-type': upstream.headers.get('content-type') ?? 'application/json',
    })
    res.end(text || null)
  }

  /** 403 兜底：给首行补引导词后重试**一次**；成功返回 Response，失败返回 null */
  async function retryScrambled(
    raw: string,
    callUpstream: (body: string) => Promise<Response>,
    cfg: { mode: FirstLineMode; text: string },
  ): Promise<Response | null> {
    let json: Record<string, unknown>
    try {
      json = JSON.parse(raw) as Record<string, unknown>
    } catch {
      return null
    }
    let messages = scrambleIdentity(json.messages)
    if (messages === json.messages) {
      // 没有可打散的身份句：换成兜底首行
      messages = withFirstLine(json.messages, cfg.text || FALLBACK_FIRST_LINE)
      if (messages === json.messages) return null
    }
    try {
      const retry = await callUpstream(JSON.stringify({ ...json, messages }))
      return retry.ok ? retry : null
    } catch {
      return null
    }
  }

  /**
   * 从响应头里取模型名（**兜底**用）。
   *
   * ⚠ 响应头里的名字是腾讯内部的槽位代号，不是真实模型名：
   *     marvis-actual-model: deepseek-v4.1-flash-external   ← 代号
   *     body.model:          deepseek-v4-1-flash-261017     ← 真实模型
   *   所以只有在 body 拿不到真实名（为 `default` 或缺失）时才用它。
   *
   * 三种形态（按可靠性从高到低）：
   *     marvis-routed: true + marvis-routed-model: qwen-finetune-Dpo-1020
   *     marvis-actual-model: hy4
   *     marvis-actual-model: server:289638    ← 内部编号，不能用
   */
  function modelFromHeaders(headers: Headers): string {
    const routedModel = headers.get('marvis-routed-model')
    if (routedModel !== null && routedModel.trim() !== '') return routedModel.trim()

    const actual = headers.get('marvis-actual-model')
    if (actual === null) return ''
    const name = actual.trim()
    // `server:NNNNNN` 是内部编号，不是模型名
    if (name === '' || name.startsWith('server:')) return ''
    return name
  }

  /**
   * 从响应首块的文本里抠出 `model` 字段。
   *
   * 两种形态都要认：
   *   · **流式**：首块是若干行 `data: {...}`，`model` 在每帧里（实测第一帧就有）；
   *   · **非流式**：整块就是 `{"id":…,"model":"…",…}` 一个 JSON 对象。
   *
   * 首块可能把一行 SSE 切断（网络分块与行边界无关），所以拿不到就返回空串，
   * 由调用方继续攒下一块再试。
   */
  function modelFromChunk(text: string): string {
    const trimmed = text.trimStart()
    // 非流式：整块就是 JSON
    if (trimmed.startsWith('{')) {
      try {
        const j = JSON.parse(trimmed) as { model?: unknown }
        return typeof j.model === 'string' ? j.model : ''
      } catch {
        // 可能还没收完，往下按 SSE 行试
      }
    }
    // 流式：找第一条完整的 data: 行
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trimEnd()
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (payload === '' || payload === '[DONE]') continue
      try {
        const j = JSON.parse(payload) as { model?: unknown }
        if (typeof j.model === 'string') return j.model
      } catch {
        continue
      }
    }
    return ''
  }

  /**
   * 把上游响应原样交回客户端。
   *
   * ⚠ 绝不在转发里读整条流 —— 读了就是「只有第一段就结束」。这里只在一开始
   *   留一小段文本用来认 `model`（发现实测模型），认完立刻继续按块透传。
   *
   * 只在收到**第一块**时尝试解析，之后不再检查。
   */
  async function pipeThrough(upstream: Response, res: ServerResponse, slot: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted || res.destroyed) {
      await upstream.body?.cancel().catch(() => {})
      return
    }
    const headers: Record<string, string> = {}
    const ct = upstream.headers.get('content-type') ?? ''
    // 上游流式响应可能带 text/plain，但 body 是标准 SSE —— 归一化
    headers['content-type'] = /event-stream/i.test(ct) || ct === '' ? 'text/event-stream; charset=utf-8' : ct
    headers['cache-control'] = 'no-cache'
    res.writeHead(upstream.status, headers)
    if (upstream.body === null) {
      res.end()
      return
    }

    const reader = upstream.body.getReader()
    /** 首块累积的文本，只用来认 model；认出来或攒够就清掉 */
    let head = ''
    let probed = false

    const record = (served: string): void => {
      if (probed || served === '' || slot === '') return
      // `default` 是上游的占位值（2026-11-18 起 body 里恒为它），不是模型名
      if (served === 'default') return
      probed = true
      const prev = observed?.servedOf(slot)
      observed?.noteServed(slot, served)
      // 槽位对应的真实模型变了：通知上层刷新模型列表
      if (prev !== served) onServedChange?.()
    }

    // 响应头只是兜底：body 里有真名就用 body（响应头是内部代号）
    const headFallback = modelFromHeaders(upstream.headers)

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done || signal.aborted || res.destroyed) break
        if (value === undefined) continue

        // 透传先于解析：字节原样写给客户端，解析失败不影响请求
        res.write(Buffer.from(value))

        if (!probed) {
          head += Buffer.from(value).toString('utf8')
          const served = modelFromChunk(head)
          if (served !== '') {
            // body 给了名字：是 `default` 就说明没真名，用响应头兜底
            record(served === 'default' ? headFallback : served)
            head = ''
          } else if (head.length > 64 * 1024) {
            // 攒太多还没认出来（异常形状）：放弃，别让 head 无限增长
            record(headFallback)
            head = ''
          }
        }
      }
      // 流结束还没确定：用响应头兜底
      if (!probed && !signal.aborted) record(headFallback)
    } catch (err) {
      if (!signal.aborted) logger?.warn('dsh-marvis-connect: 上游流中断', err)
    } finally {
      try {
        await reader.cancel()
      } catch {
        /* 已关闭 */
      }
      if (!res.destroyed) res.end()
    }
  }

  return {
    ready,
    baseUrl: () => `http://127.0.0.1:${port}`,
    token: () => token,
    close: async () => {
      if (server === undefined) return
      server.close()
      await once(server, 'close').catch(() => {})
      server = undefined
    },
  }
}

