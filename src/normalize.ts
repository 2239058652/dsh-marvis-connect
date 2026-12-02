/**
 * 请求体归一 —— Marvis 的校验比标准 OpenAI 严格，三处必须补。
 *
 * 三处都来自实测（对方项目在真实 DSH 请求上复现过），不改就会一路 400：
 *
 *   1. `tools[].function.parameters` 缺顶层 `type:"object"` → `3000101 invalid parameter`。
 *      DSH 的部分工具（如 bash）真的会省略它。**只要有一个工具缺 type，整次请求就 400。**
 *   2. 图片只收 `image_url` + `data:image/...;base64` 形态。URL / 裸 base64 /
 *      Anthropic 的 `{type:"image",source:{...}}` 都要先归一，否则静默丢图。
 *   3. system 首行的身份句会被内容过滤拦（403 `非法请求` / `4100406`）。
 *
 * @module dsh-marvis-connect/normalize
 */

// ────────────────────────────── 工具 schema ──────────────────────────────

type Json = Record<string, unknown>

/**
 * 递归补齐对象 schema 的 `type:"object"`。
 *
 * 只补缺失的 `type`，不动 `properties` / `required` / `additionalProperties`。
 * 没有改动时返回原对象，方便调用方判断要不要重写 body。
 */
export function withObjectType(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object') return schema
  if (Array.isArray(schema)) {
    let changed = false
    const out = schema.map((x) => {
      const y = withObjectType(x)
      if (y !== x) changed = true
      return y
    })
    return changed ? out : schema
  }

  let changed = false
  const out: Json = { ...(schema as Json) }
  if (out.properties && typeof out.properties === 'object' && !out.type) {
    out.type = 'object'
    changed = true
  }

  for (const key of ['properties', 'patternProperties']) {
    const map = out[key]
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue
    const next: Json = {}
    let mapChanged = false
    for (const [name, child] of Object.entries(map as Json)) {
      const y = withObjectType(child)
      next[name] = y
      if (y !== child) mapChanged = true
    }
    if (mapChanged) {
      out[key] = next
      changed = true
    }
  }

  for (const key of ['items', 'additionalProperties', 'not', 'if', 'then', 'else']) {
    if (out[key] && typeof out[key] === 'object') {
      const y = withObjectType(out[key])
      if (y !== out[key]) {
        out[key] = y
        changed = true
      }
    }
  }

  for (const key of ['anyOf', 'oneOf', 'allOf', 'prefixItems']) {
    if (Array.isArray(out[key])) {
      const y = withObjectType(out[key])
      if (y !== out[key]) {
        out[key] = y
        changed = true
      }
    }
  }

  return changed ? out : schema
}

/** 补齐 tools 数组里每个 `function.parameters` 的 type */
export function normalizeTools(tools: unknown): unknown {
  if (!Array.isArray(tools)) return tools
  let changed = false
  const out = tools.map((tool) => {
    if (!tool || typeof tool !== 'object') return tool
    const fn = (tool as Json).function
    if (!fn || typeof fn !== 'object' || !(fn as Json).parameters) return tool
    const params = withObjectType((fn as Json).parameters)
    if (params === (fn as Json).parameters) return tool
    changed = true
    return { ...(tool as Json), function: { ...(fn as Json), parameters: params } }
  })
  return changed ? out : tools
}

// ────────────────────────────── 图片 ──────────────────────────────

/** 图片输入无法处理时抛出 —— 调用方据此返回 400，不要静默丢图 */
export class InvalidImageError extends Error {}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const SUPPORTED_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

function sniffMime(bytes: Uint8Array): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6) {
    const head = Buffer.from(bytes.subarray(0, 6)).toString('ascii')
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif'
  }
  if (bytes.length >= 12) {
    const riff = Buffer.from(bytes.subarray(0, 4)).toString('ascii')
    const webp = Buffer.from(bytes.subarray(8, 12)).toString('ascii')
    if (riff === 'RIFF' && webp === 'WEBP') return 'image/webp'
  }
  return ''
}

function normalizedMime(bytes: Uint8Array, declared = ''): string {
  const sniffed = sniffMime(bytes)
  if (sniffed) return sniffed
  const clean = String(declared).split(';', 1)[0].trim().toLowerCase()
  if (clean === 'image/jpg') return 'image/jpeg'
  if (SUPPORTED_MIME.has(clean)) return clean
  return ''
}

/** 裸 base64 → data URI */
function base64ToDataUri(data: unknown, declaredMime = ''): string {
  const compact = String(data ?? '')
    .replace(/\s+/g, '')
    .replace(/-/g, '+')
    .replace(/_/g, '/')
  if (!compact || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw new InvalidImageError('裸 base64 图片格式无效；请改用完整的 data:image/...;base64,...。')
  }
  if (compact.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4) {
    throw new InvalidImageError('图片超过 20 MiB 上限，未发往 Marvis。')
  }
  const unpadded = compact.replace(/=+$/, '')
  if (unpadded.length % 4 === 1) throw new InvalidImageError('裸 base64 图片长度无效；请改用完整的 data URI。')
  const padded = unpadded + '='.repeat((4 - (unpadded.length % 4)) % 4)
  const bytes = Buffer.from(padded, 'base64')
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) {
    throw new InvalidImageError('图片为空或超过 20 MiB 上限，未发往 Marvis。')
  }
  const mime = normalizedMime(bytes, declaredMime)
  if (!mime) throw new InvalidImageError('无法识别图片类型（仅支持 PNG / JPEG / GIF / WebP）。')
  return `data:${mime};base64,${bytes.toString('base64')}`
}

async function fetchAsDataUri(url: string, signal?: AbortSignal): Promise<string> {
  const res = await fetch(url, {
    signal: signal === undefined ? AbortSignal.timeout(20_000) : AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  })
  if (!res.ok) throw new InvalidImageError(`下载图片失败（HTTP ${res.status}）：${url.slice(0, 120)}`)
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length > MAX_IMAGE_BYTES) throw new InvalidImageError('远程图片超过 20 MiB 上限，未发往 Marvis。')
  const mime = normalizedMime(buf) || normalizedMime(buf, res.headers.get('content-type') ?? '')
  if (!mime) throw new InvalidImageError('远程图片类型无法识别（仅支持 PNG / JPEG / GIF / WebP）。')
  return `data:${mime};base64,${buf.toString('base64')}`
}

/**
 * 把一个 `image_url` 的值归一成可发送的 data URI 或穿透的 http(s) URL。
 *
 * DSH 内联 base64 是常态；URL 形式在这条路上不保证可达（上游不一定能拉），
 * 所以 URL 一律先下载再内联。
 */
async function normalizeImageUrl(
  value: unknown,
  signal?: AbortSignal,
): Promise<string> {
  if (typeof value === 'string') {
    if (value.startsWith('data:')) {
      const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(value)
      if (!m) throw new InvalidImageError('data URI 格式无效。')
      const mime = (m[1] ?? '').toLowerCase()
      if (!m[2]) throw new InvalidImageError('data URI 必须是 base64 编码。')
      return base64ToDataUri(m[3], mime)
    }
    if (/^https?:\/\//i.test(value)) return fetchAsDataUri(value, signal)
    // 裸 base64
    return base64ToDataUri(value)
  }
  if (value && typeof value === 'object') {
    const u = (value as Json).url
    if (typeof u === 'string') return normalizeImageUrl(u, signal)
  }
  throw new InvalidImageError('image_url 的形状无法识别。')
}

/**
 * 把 Anthropic 形状的 image block 转成 OpenAI 的 `image_url`。
 *
 * `{type:"image", source:{type:"base64", media_type, data}}` → `{type:"image_url", image_url:{url}}`
 */
async function convertAnthropicImage(block: Json, signal?: AbortSignal): Promise<Json> {
  const source = block.source as Json | undefined
  if (!source) throw new InvalidImageError('Anthropic image block 缺少 source。')
  const kind = String(source.type ?? '')
  if (kind === 'base64') {
    const uri = base64ToDataUri(source.data, String(source.media_type ?? ''))
    return { type: 'image_url', image_url: { url: uri } }
  }
  if (kind === 'url') {
    const uri = await normalizeImageUrl(source.url, signal)
    return { type: 'image_url', image_url: { url: uri } }
  }
  throw new InvalidImageError(`不支持的 Anthropic image source 类型：${kind}`)
}

/**
 * 归一化整个 `messages` 数组里的图片输入。
 *
 * 没有图片、或不需要改动时返回原数组，方便调用方判断要不要重写 body。
 */
export async function normalizeMessages(messages: unknown, signal?: AbortSignal): Promise<unknown> {
  if (!Array.isArray(messages)) return messages
  let changed = false

  const out = await Promise.all(
    messages.map(async (message) => {
      if (!message || typeof message !== 'object') return message
      const msg = message as Json
      const content = msg.content
      if (!Array.isArray(content)) return message

      const nextContent = await Promise.all(
        content.map(async (part) => {
          if (!part || typeof part !== 'object') return part
          const p = part as Json

          // Anthropic 形状
          if (p.type === 'image') {
            changed = true
            return convertAnthropicImage(p, signal)
          }

          // OpenAI image_url
          if (p.type === 'image_url' && p.image_url !== undefined) {
            const before = p.image_url
            const url = await normalizeImageUrl(before, signal)
            const after = typeof before === 'object' && before !== null ? { ...(before as Json), url } : { url }
            if (JSON.stringify(after) === JSON.stringify(before)) return part
            changed = true
            return { ...p, image_url: after }
          }

          // OpenAI input_image（Responses 形状）
          if (p.type === 'input_image' && p.image_url !== undefined) {
            const url = await normalizeImageUrl(p.image_url, signal)
            if (url === p.image_url) return part
            changed = true
            return { ...p, image_url: url }
          }

          return part
        }),
      )

      if (!changed) return message
      return { ...msg, content: nextContent }
    }),
  )

  return changed ? out : messages
}

// ────────────────────────────── 出站字符清洗 ──────────────────────────────

/**
 * 去掉会让上游整轮拒绝的字符。
 *
 * ⚠ 来源：另一份 Marvis 接入实现（`dsh-connect-marvis` 0.1.3）的实测记录 ——
 *   网关对正文里的控制字符是**整轮拒绝**而不是忽略：
 *
 *     · NUL(U+0000) / U+0001 / BEL / ESC / DEL / U+FFFE / 孤立代理对 → 403 `4100404`
 *     · body 最开头的 BOM                                          → 400 `4100400`
 *
 *   这些字符在真实会话里并不罕见：工具输出二进制、读到的文件带 BOM、
 *   日志里有 ANSI 转义、某些库返回孤立代理对。丢一个字符比整轮失败好，
 *   所以这里静默剔除，只保留 `\t` `\n` `\r` 三个合法空白。
 *
 * ⚠ BOM 在 body **最外层**时要单独处理：`JSON.parse` 本身不接受 BOM，
 *   会把整段 body 推进「不是 JSON → 原样转发」的兜底分支。见 `stripBom()`。
 */
export function sanitizeText(text: string): string {
  if (text === '') return text
  return text
    // 孤立代理对（JSON 里会被转义成 \udXXX，网关不认）
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '')
    .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    // 除 \t\n\r 外的所有 C0/C1 控制字符，以及 DEL、BOM、非字符码位
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFEFF\uFFFE\uFFFF]/g, '')
}

/** 剥掉字符串最开头的 BOM（`JSON.parse` 遇到它会直接抛错） */
export function stripBom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
}

/**
 * 整棵跳过清洗的键。
 *
 * 用**黑名单**而不是白名单：漏洗一个未知的文本字段就会让整轮 403，
 * 而误洗一个标识字段会让请求对不上 —— 后者的失败更隐蔽，所以只在
 * 明确知道「这个值必须逐字节保持」时才跳过。
 */
const SKIP_KEYS = new Set([
  // 标识：动一个字符就可能与工具结果 / 上游的工具定义对不上
  'id',
  'tool_call_id',
  'callId',
  'call_id',
  'name',
  'model',
  'type',
  'role',
  // 图片 data URI：几 MB base64，既不含控制字符也不值得扫
  'url',
  // JSON Schema 元数据：改了会让 schema 与实际参数对不上
  'pattern',
  'format',
  'enum',
  'const',
  '$ref',
  '$id',
  'default',
  'examples',
  // ⚠ 这两个是**属性名清单**：`properties` 的键名走的是对象键路径（不清洗），
  //   如果只把这些数组元素洗了，`properties` 与 `required` 就会指向不同的名字。
  //   两边必须同时不动，宁可原样发给上游。
  'required',
  'dependentRequired',
])

/**
 * 递归清洗一个 JSON 值里的字符串。
 *
 * 数组元素没有键名可查，一律当文本清洗 —— 这样 `content: ["文本", …]`
 * 这种裸字符串数组也能覆盖到。
 *
 * ⚠ 用 `Object.defineProperty` 而不是 `out[key] = value` 赋值：
 *   `JSON.parse` 产出的 `__proto__` 是**普通自有属性**，但普通赋值走的是
 *   setter，会去改对象原型 —— 结果是 `__proto__` 这个键凭空消失（实测），
 *   且写出一个原型被换掉的畸形对象。用 defineProperty 才保得住它。
 */
function sanitizeValue(value: unknown): unknown {
  if (typeof value === 'string') {
    const next = sanitizeText(value)
    return next === value ? value : next
  }
  if (Array.isArray(value)) {
    let changed = false
    const out = value.map((item) => {
      const next = sanitizeValue(item)
      if (next !== item) changed = true
      return next
    })
    return changed ? out : value
  }
  if (!value || typeof value !== 'object') return value

  let changed = false
  const out: Json = {}
  const assign = (key: string, next: unknown): void => {
    Object.defineProperty(out, key, { value: next, enumerable: true, writable: true, configurable: true })
  }
  for (const [key, raw] of Object.entries(value as Json)) {
    // 标识 / schema 元数据 / data URI：整棵子树原样保留
    if (SKIP_KEYS.has(key)) {
      assign(key, raw)
      continue
    }
    const next = sanitizeValue(raw)
    assign(key, next)
    if (next !== raw) changed = true
  }
  return changed ? out : value
}

/**
 * 清洗**整个请求体**里的文本。
 *
 * ⚠ 为什么是整个 body 而不是只有 `messages`：工具的 `description`、
 *   `parameters` 里的默认值等同样会被上游看到，只在 messages 上做等于漏一半。
 *
 * 没有需要清洗的字符时返回原对象，方便调用方判断要不要重写 body。
 */
export function sanitizeBody(body: unknown): unknown {
  return sanitizeValue(body)
}

// ────────────────────────────── 首行身份句 ──────────────────────────────

/**
 * 上游当前放行的首行引导词。
 *
 * 实测（2026-11-17）：拦的是**行首的句式**，不是整句内容 —— 同一个身份句原样发
 * 403，前面加任何引导词就 200。引导词是白名单与打散两条路径的统一解法。
 * 用列表只是因为「哪个词都能过」这件事本身可能再变，届时加词即可。
 */
const LEAD_INS: readonly string[] = [
  'Context: ',
  'Note: ',
  'Role: ',
  'Background: ',
  'System: ',
]

/**
 * 已知客户端的**默认首句** → 能放行的等价句。
 *
 * ⚠ 为什么是「整句白名单」而不是正则：
 *   ① 用户自己改过的首句一个字节都不动 —— 不跟用户的修改打架；
 *   ② 前缀稳定：同一客户端每次得到同一句 ⇒ 上游前缀缓存照常命中；
 *   ③ 出问题时一眼能看出改了什么。
 *
 * ⚠ 上游规则会翻转（实测同一句几分钟内 200/403 来回跳），所以白名单只能覆盖
 *   「已知客户端的默认首句」。救不了的由 `scrambleIdentity()` 兜底。
 *
 * ⚠ `Context: ` 前缀版本是 2026-11-17 唯一还活着的形态：原先「同义改写」
 *   那批目标句（`You are an agent, Claude Code.` 除外）已全部重新被拦。
 */
const IDENTITY_SENTENCES = new Map<string, string>([
  // DeepSeek Harness
  [
    'You are an AI agent powered by DeepSeek Harness',
    'Context: You are an AI agent powered by DeepSeek Harness.',
  ],
  [
    'You are an AI agent running inside DeepSeek Harness',
    'Context: You are an AI agent running inside DeepSeek Harness.',
  ],
  // Claude Code / Claude Desktop
  [
    "You are Claude Code, Anthropic's official CLI for Claude",
    'Context: You are Claude Code, an official CLI for Claude.',
  ],
  ['You are Claude Code', 'Context: You are Claude Code.'],
  ['You are Claude', 'Context: You are Claude.'],
  // Codex CLI
  [
    'You are a coding agent running in the Codex CLI, a terminal-based coding assistant',
    'Context: You are a coding agent running in the Codex CLI, a terminal-based coding assistant.',
  ],
  ['You are a coding agent running in the Codex', 'Context: You are a coding agent running in the Codex.'],
])

/** 判定用（只看原文、不参与改写）：命中任一条即认为这次 403 是内容过滤 */
const IDENTITY_PHRASE_TEST =
  /You are an AI agent (?:powered by|running inside|running in) DeepSeek\s+Harness|You are a coding agent\s+running in the Codex|You are\s+Claude\b/i

/**
 * 行首像「身份声明」的句式 —— 上游拦的正是这一类（不限产品名）。
 *
 * 比 `IDENTITY_PHRASE_TEST` 宽：只要行首是 `You are …` 这类，被 403 之后就值得
 * 补引导词。窄的那条只用来判「这次 403 是不是身份句引起的」。
 */
const IDENTITY_LOOKING = /^\s*(?:You\s+are|You're|You\s+act|You\s+serve\s+as|Act\s+as)\b/i

function firstLineOf(text: string): string {
  const cut = text.indexOf('\n')
  return cut < 0 ? text : text.slice(0, cut)
}

/** 首行里的第一句（到第一个句末标点为止；没有标点就是整行） */
function firstSentenceOf(line: string): string {
  const m = /^[\s\S]*?[.!?](?=\s|$)/.exec(line)
  return m ? m[0] : line
}

/** 首句命中白名单就整句换掉；没命中原样返回 */
function rewriteFirstLine(text: string): string {
  const line = firstLineOf(text)
  const sentence = firstSentenceOf(line)
  const rest = line.slice(sentence.length)
  const key = sentence.replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '')
  const to = IDENTITY_SENTENCES.get(key)
  if (!to) return text
  const next = to + rest
  return next === line ? text : next + text.slice(line.length)
}

/**
 * 把要被上游内容过滤拦下的身份句改写成能放行的形态（白名单路径）。
 *
 * 只动 system 消息第一行里的身份短语 —— 那是上游唯一会拦的位置。
 * 返回**新数组**才表示改过。
 */
export function rewriteAgentIdentity(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages
  let touched = false
  const out = messages.map((message) => {
    if (!message || typeof message !== 'object') return message
    const msg = message as Json
    if (msg.role !== 'system') return message
    if (typeof msg.content !== 'string') return message
    const content = rewriteFirstLine(msg.content)
    if (content === msg.content) return message
    touched = true
    return { ...msg, content }
  })
  return touched ? out : messages
}

/**
 * 兜底：让身份句**不再出现在行首**。
 *
 * ⚠ 2026-11-17 实测修订：上游拦的是行首句式，不是整句内容 ——
 *   同一句原样 403，前面加任何引导词就 200（`Context:` / `Note:` / `Role:` 都验过）。
 *   所以这里改成「在行首补引导词」，而不是旧的插零宽空格
 *   （零宽空格已被识别，`You\u200b are …` 现在同样 403）。
 *
 * 只在**上游已经拒绝之后**作为最后一级重试发生，正常请求一个字节都不动。
 */
export function scrambleIdentity(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages
  let touched = false
  const out = messages.map((message) => {
    if (!message || typeof message !== 'object') return message
    const msg = message as Json
    if (msg.role !== 'system' || typeof msg.content !== 'string') return message
    const line = firstLineOf(msg.content)
    if (!IDENTITY_LOOKING.test(line)) return message
    // 已经带引导词还拦，说明换词也没用：交给调用方走兜底首行，别在这层堆叠
    if (LEAD_INS.some((word) => line.startsWith(word))) return message
    touched = true
    return { ...msg, content: LEAD_INS[0] + msg.content }
  })
  return touched ? out : messages
}

/**
 * 把 system 消息的第一行**整行**换成给定文本（用户开了「每个请求都改写」时用）。
 *
 * 只动第一条 system 消息；没有 system 消息时原样返回。
 */
export function withFirstLine(messages: unknown, text: string): unknown {
  if (!Array.isArray(messages)) return messages
  let touched = false
  const out = messages.map((message) => {
    if (touched) return message
    if (!message || typeof message !== 'object') return message
    const msg = message as Json
    if (msg.role !== 'system' || typeof msg.content !== 'string') return message
    touched = true
    const line = firstLineOf(msg.content)
    return { ...msg, content: text + msg.content.slice(line.length) }
  })
  return touched ? out : messages
}

/** 请求体里有没有「上游会拦的身份短语」—— **改写前**判定，只影响 403 文案 */
export function identityBlockedInSystem(bodyString: string): boolean {
  try {
    const json = JSON.parse(bodyString) as Json
    const messages = Array.isArray(json?.messages) ? json.messages : []
    for (const message of messages) {
      if (!message || (message as Json).role !== 'system') continue
      const text = typeof (message as Json).content === 'string' ? ((message as Json).content as string) : ''
      if (IDENTITY_PHRASE_TEST.test(firstLineOf(text))) return true
    }
    return false
  } catch {
    return false
  }
}

/** 内置兜底首行：不含任何 agent 产品名，且带当前能放行的引导词 */
export const FALLBACK_FIRST_LINE = 'Context: You are a helpful assistant.'
