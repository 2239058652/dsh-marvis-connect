/**
 * uskey / qimei36 生成器 —— 调用 Marvis 自带的 `beacon_wrapper.dll`。
 *
 * 为什么需要它（2026-11-18 实测）：
 *   上游 `/v1/chat/completions` 从 11-17 16:42 起加了准入校验，**随机 uskey 一律 403
 *   （4100404）**。逐变量隔离后的结论：
 *
 *     · 请求体内容无关（末尾加空格仍 200）
 *     · 只换 uskey → 403；只换 nonce → 403（两者必须成对）
 *     · beacon 现算 uskey **且 `bus_info` 的 `originOpenID` 填真实 openid** → 200
 *     · 全新会话连发 5 次全 200（不是窗口期巧合）
 *     · `originOpenID` 留空串 → 403（这一项是整条链路的关键）
 *
 *   `bus_info` 必须是 `k=v&k=v` 查询串（不是 JSON），键序照抄客户端字节码：
 *     marvisAgentTag, marvisConversationID, marvisResponseID, marvisScene,
 *     model, nonce, originOpenID
 *
 * 实现方式：拉起一个常驻 Python 子进程（`scripts/uskey-provider.py`）持有 DLL 句柄，
 * 逐行收发 JSON。为什么不用 Node 直接调：Node 没有内置 FFI，而 Marvis 客户端
 * 本身依赖 Python，装了客户端的机器一定有可用的解释器。
 *
 * ⚠ 找不到 DLL / Python 时静默退回随机 uskey —— 行为与旧版本一致，不会让插件崩掉。
 *
 * @module dsh-marvis-connect/uskey
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 候选安装根（按优先级） */
const INSTALL_ROOTS = [
  'C:\\Program Files\\Tencent\\Marvis',
  'C:\\Program Files (x86)\\Tencent\\Marvis',
]

/**
 * 插件自带的 native 目录（**优先于**系统安装目录）。
 *
 * 期望布局：`<插件根>/native/beacon_wrapper.dll` + 同目录的依赖 DLL。
 *
 * ⚠ 之所以要自带：客户端一卸载，`Program Files` 下的 DLL 就没了，
 *   插件立刻退回随机 uskey（上游 403）。把 DLL 随插件分发才不依赖客户端装没装。
 */
function bundledNativeDir(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url))
  // 编译产物在 lib/，native/ 与 package.json 同级
  const candidates = [join(here, '..', 'native'), join(here, 'native')]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'beacon_wrapper.dll'))) return dir
  }
  return undefined
}

/** `UskeyConfig.busiid` 的默认值（pyd 字节码里的字面量） */
export const USKEY_BUSIID = '7800255'

/** python 解释器候选（按优先级） */
const PYTHON_CANDIDATES = ['python', 'python3', 'py']

/** 一个可用的 native 目录 */
export interface NativeDir {
  /** `win32-native` 目录绝对路径 */
  dir: string
  /** Marvis 版本号（目录名） */
  version: string
}

/**
 * 找一个含 `beacon_wrapper.dll` 的 native 目录。
 *
 * 优先级：
 *   1. 插件自带的 `<插件根>\native`（推荐：不依赖客户端是否安装）
 *   2. 系统已装的 Marvis 客户端 `<root>\Application\<version>\win32-native`
 *
 * 多个客户端版本时取版本号最大的。腾讯用定宽数字分段，字符串比较即可。
 */
export function findNativeDir(): NativeDir | undefined {
  if (process.platform !== 'win32') return undefined

  const bundled = bundledNativeDir()
  if (bundled !== undefined) return { dir: bundled, version: 'bundled' }

  for (const root of INSTALL_ROOTS) {
    const appDir = join(root, 'Application')
    if (!existsSync(appDir)) continue
    let best: NativeDir | undefined
    try {
      for (const entry of readdirSync(appDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const native = join(appDir, entry.name, 'win32-native')
        if (!existsSync(join(native, 'beacon_wrapper.dll'))) continue
        if (best === undefined || entry.name > best.version) {
          best = { dir: native, version: entry.name }
        }
      }
    } catch {
      // 目录不可读：当作没装
    }
    if (best !== undefined) return best
  }
  return undefined
}

/** 一次 uskey 生成所需的上下文（对应 pyd 里的 `UskeyRequestContext`） */
export interface UskeyContext {
  /** 请求体里的 `model`（槽位名） */
  model: string
  /** 上游 openid —— **必须填真实值**，空串会被风控拦 */
  originOpenID: string
  /** Marvis 的 agent 标签：主对话是 `main` */
  agentTag?: string
  /** 会话 id；没有就现造一个 `conv_<32hex>` */
  conversationId?: string
  /** 响应 id；没有就现造一个 `resp_<32hex>` */
  responseId?: string
  /** 场景：主对话 `agent_chat` */
  scene?: string
}

/** bus_info 的键序 —— 照抄 `ai_agent/services/client_env/uskey.py` 的字节码 */
export function buildBusInfo(ctx: UskeyContext, nonce: string): string {
  const pairs: [string, string][] = [
    ['marvisAgentTag', ctx.agentTag ?? 'main'],
    ['marvisConversationID', ctx.conversationId ?? ''],
    ['marvisResponseID', ctx.responseId ?? ''],
    ['marvisScene', ctx.scene ?? 'agent_chat'],
    ['model', ctx.model],
    ['nonce', nonce],
    ['originOpenID', ctx.originOpenID],
  ]
  return pairs.map(([k, v]) => `${k}=${v}`).join('&')
}

/** 生成 `conv_` / `resp_` 形态的 id（32 位 hex） */
export function newMarvisId(prefix: 'conv' | 'resp'): string {
  let hex = ''
  for (let i = 0; i < 32; i += 1) hex += '0123456789abcdef'[Math.floor(Math.random() * 16)]
  return `${prefix}_${hex}`
}

/** 一次生成结果 */
export interface UskeyResult {
  uskey: string
  qimei36: string
}

/**
 * 常驻 provider（懒启动，进程挂掉下次调用自动重启）。
 *
 * 为什么常驻：单次 `python -c` 要 500ms+（解释器 + DLL 加载），
 * 常驻后一次请求只要几毫秒。
 */
class UskeyProvider {
  #child: ChildProcessWithoutNullStreams | undefined
  #nativeDir: NativeDir | undefined
  #queue: {
    busInfo: string
    resolve: (v: UskeyResult | undefined) => void
    timer: NodeJS.Timeout
  }[] = []
  #buf = ''
  /** provider 是否已打印 ready */
  #ready = false
  /** 最近一次失败原因，给上层记日志 */
  lastError: string | undefined

  attach(nativeDir: NativeDir): void {
    this.#nativeDir = nativeDir
  }

  #scriptPath(): string {
    // 编译产物在 lib/，脚本在 scripts/（与 package.json 同级）
    const here = dirname(fileURLToPath(import.meta.url))
    const candidates = [
      join(here, '..', 'scripts', 'uskey-provider.py'),
      join(here, 'scripts', 'uskey-provider.py'),
    ]
    return candidates.find((p) => existsSync(p)) ?? candidates[0]
  }

  #spawn(): ChildProcessWithoutNullStreams | undefined {
    const nav = this.#nativeDir
    if (nav === undefined) return undefined
    const script = this.#scriptPath()
    if (!existsSync(script)) {
      this.lastError = `找不到 provider 脚本：${script}`
      return undefined
    }
    for (const py of PYTHON_CANDIDATES) {
      try {
        const child = spawn(py, ['-u', script, nav.dir], {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', (chunk: string) => this.#onData(chunk))
        child.stderr.on('data', (chunk: string) => {
          this.lastError = chunk.slice(0, 300)
        })
        child.on('error', (err) => {
          this.lastError = String(err.message)
          this.#failAll()
        })
        child.on('exit', () => {
          this.#child = undefined
          this.#ready = false
          this.#failAll()
        })
        return child
      } catch (err) {
        this.lastError = String((err as Error)?.message ?? err)
      }
    }
    return undefined
  }

  #onData(chunk: string): void {
    this.#buf += chunk
    let idx = this.#buf.indexOf('\n')
    while (idx >= 0) {
      const line = this.#buf.slice(0, idx).trim()
      this.#buf = this.#buf.slice(idx + 1)
      if (line !== '') this.#handleLine(line)
      idx = this.#buf.indexOf('\n')
    }
  }

  #pending: ((v: UskeyResult | undefined) => void) | undefined

  #handleLine(line: string): void {
    let parsed: { ready?: unknown; uskey?: unknown; qimei36?: unknown; error?: unknown }
    try {
      parsed = JSON.parse(line) as typeof parsed
    } catch {
      return
    }
    if (parsed.ready === true) {
      this.#ready = true
      return
    }
    const resolve = this.#pending
    this.#pending = undefined
    if (resolve === undefined) return
    if (parsed.error !== undefined || typeof parsed.uskey !== 'string' || parsed.uskey === '') {
      this.lastError = String(parsed.error ?? 'uskey 为空')
      resolve(undefined)
      return
    }
    resolve({
      uskey: parsed.uskey,
      qimei36: typeof parsed.qimei36 === 'string' ? parsed.qimei36 : '',
    })
  }

  #failAll(): void {
    const resolve = this.#pending
    this.#pending = undefined
    resolve?.(undefined)
    for (const { resolve: r, timer } of this.#queue) {
      clearTimeout(timer)
      r(undefined)
    }
    this.#queue = []
  }

  /** 生成一次；失败返回 undefined */
  async generate(busInfo: string, timeoutMs = 8000): Promise<UskeyResult | undefined> {
    if (this.#child === undefined) {
      // ⚠ 必须在本进程加载 DLL **之前**清 WAL：
      //   上一次运行留下的 WAL 只有在没有任何进程持有句柄时才删得掉。
      //   放到这里是因为插件 close() 依赖 dispose 钩子，而 DSH 被强杀时
      //   那个钩子不会跑（实测重启后 WAL 原封不动）。
      trimQimeiWal()
      this.#child = this.#spawn()
      if (this.#child === undefined) return undefined
      // 等 provider 打印 ready —— 用标志位 + 轮询，别用 stdout.once('data')：
      // 那样会和 #onData 争抢同一批数据，把首批响应吃掉。
      const deadline = Date.now() + 8000
      while (!this.#ready && Date.now() < deadline && this.#child !== undefined) {
        await new Promise((r) => setTimeout(r, 20))
      }
      if (!this.#ready) return undefined
    }
    const child = this.#child
    if (child === undefined) return undefined

    return await new Promise<UskeyResult | undefined>((resolve) => {
      if (this.#pending !== undefined) {
        // provider 是逐行处理的：前一个还在等就排队，记住各自的 busInfo
        this.#queue.push({ busInfo, resolve, timer: setTimeout(() => resolve(undefined), timeoutMs) })
        return
      }
      this.#send(child, busInfo, timeoutMs, resolve)
    })
  }

  /** 真正写一行给 provider 并等回复（调用前保证没有 pending） */
  #send(
    child: ChildProcessWithoutNullStreams,
    busInfo: string,
    timeoutMs: number,
    resolve: (v: UskeyResult | undefined) => void,
  ): void {
    const timer = setTimeout(() => {
      this.#pending = undefined
      resolve(undefined)
    }, timeoutMs)
    this.#pending = (v) => {
      clearTimeout(timer)
      resolve(v)
      // 唤醒下一个排队者 —— 用它自己的 busInfo，不是当前这个
      const next = this.#queue.shift()
      if (next === undefined) return
      clearTimeout(next.timer)
      this.#send(child, next.busInfo, timeoutMs, next.resolve)
    }
    try {
      child.stdin.write(`${JSON.stringify({ bus_info: busInfo })}\n`)
    } catch (err) {
      this.lastError = String((err as Error)?.message ?? err)
      this.#pending = undefined
      clearTimeout(timer)
      resolve(undefined)
    }
  }

  /**
   * 关掉 provider 并清理 Qimei 的 WAL。
   *
   * ⚠ 不能直接 kill()：Python 侧要靠「stdin EOF → 退出循环 → beacon_shutdown
   *   → 删 WAL」这条路径清理。kill 掉的话它来不及跑，WAL 会一直留着
   *   （实测重启后 2,006,472 字节纹丝不动）。
   *
   * 所以：先 end() stdin 让它自己退，超时才 kill，最后不管怎么退，
   * 都在 Node 侧再删一次 WAL 兜底。
   */
  async close(): Promise<void> {
    const child = this.#child
    this.#child = undefined
    this.#ready = false
    if (child !== undefined) {
      const exited = new Promise<void>((resolve) => {
        child.once('exit', () => resolve())
        // 进程可能已经死了，再兜一次
        if (child.exitCode !== null) resolve()
      })
      try {
        child.stdin.end()
      } catch {
        // stdin 已关
      }
      const timedOut = await Promise.race([
        exited.then(() => false),
        new Promise<boolean>((r) => setTimeout(() => r(true), 2000)),
      ])
      if (timedOut) {
        try {
          child.kill()
        } catch {
          // 已退出
        }
        // 给 kill 一点时间让句柄释放
        await new Promise((r) => setTimeout(r, 300))
      }
    }
    trimQimeiWal()
  }
}

/**
 * 删掉 Qimei SDK 的 SQLite 预写日志。
 *
 * 为什么：`beacon_init` 每启动一次就往
 * `%APPDATA%\Tencent\Marvis\db\bc_*.db-wal` 追加一条 `bugreport_app_launch`
 * 事件，而 provider 常驻期间一直持有句柄，WAL 无法 checkpoint（实测 245 条 /
 * 1.7MB）。只有在 provider 进程真正退出后才删得掉。
 *
 * ⚠ 设备指纹（qimei36）与 guid 存在**主库** `bc-*.db` 里，WAL 只是尚未合并的
 *   上报事件。实测删前删后 `beacon_get_qimei()` 返回同一个值，不影响设备身份。
 *
 * 失败一律忽略：这点磁盘不值得让插件报错。
 */
function trimQimeiWal(): void {
  if (process.platform !== 'win32') return
  const appData = process.env.APPDATA
  if (appData === undefined || appData === '') return
  const dir = join(appData, 'Tencent', 'Marvis', 'db')
  try {
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith('.db-wal')) continue
      try {
        rmSync(join(dir, entry), { force: true })
      } catch {
        // 还被占用：留着，下次退出再试
      }
    }
  } catch {
    // 目录不存在（没装过客户端也没跑过）：正常
  }
}

/** 全局单例（跨请求复用同一个 Python 进程） */
export const uskeyProvider = new UskeyProvider()

/**
 * 关掉常驻 provider（插件卸载时调用，避免孤儿进程）。
 *
 * 返回 Promise：内部要等进程退出、再删 WAL，调用方不必等它完成
 * （插件 dispose 是同步的，`void` 掉即可）。
 */
export function closeUskeyProvider(): Promise<void> {
  return uskeyProvider.close()
}

/**
 * 调 `beacon_wrapper.dll` 现算 uskey 与 qimei36。
 *
 * @returns 生成结果；DLL 缺失或调用失败返回 undefined（调用方退回随机 uskey）
 */
export async function generateUskey(nativeDir: NativeDir, busInfo: string): Promise<UskeyResult | undefined> {
  uskeyProvider.attach(nativeDir)
  return await uskeyProvider.generate(busInfo)
}
