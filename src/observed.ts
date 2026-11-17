/**
 * 实测结果 —— 记录每个槽位「上游实际跑的是什么模型」。
 *
 * 为什么需要它：
 *
 *   · 槽位名（`main-auto`）只是服务端的**路由槽**，真正跑哪个模型由服务端按账号决定。
 *     同一个槽位，A 号可能是 `deepseek-v4-1-flash-261017`，B 号被换到某个旧快照，
 *     而旧快照的名字**不固定**（出现过 `deepseek-v4-flash-ga-260731`、`deepseek-v4-flash-202605`）。
 *   · 有的槽位在某个账号上根本不存在，上游回 `4130001 无效模型id`。
 *
 * 所以「显示名」不能写死 —— 只能跟着响应体里的 `model` 字段走。
 * 这份缓存就是实测结果的落盘处：每次成功响应更新一次，卡片读它来显示。
 *
 * 存储位置：`$DSH_HOME/.marvis-observed.json`。**不含任何凭据**，只有槽位名和模型名。
 *
 * @module dsh-marvis-connect/observed
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { dshHome } from './auth.ts'

/** 一个槽位的实测状态 */
export interface ObservedEntry {
  /** 上游响应体里实际返回的 model */
  served: string
  /** 最后一次成功的时间（毫秒） */
  at: number
}

/** 一个槽位的失败记录 */
export interface ObservedFailure {
  /** 上游错误码，例如 `4130001` */
  code: string
  /** 错误文案（截断，不含凭据） */
  message: string
  at: number
}

export interface ObservedFile {
  /** 槽位名 → 实测成功记录 */
  served: Record<string, ObservedEntry>
  /** 槽位名 → 最后一次失败记录 */
  failed: Record<string, ObservedFailure>
}

function observedPath(): string {
  return join(dshHome(), '.marvis-observed.json')
}

const EMPTY: ObservedFile = { served: {}, failed: {} }

/**
 * 实测结果缓存。
 *
 * 全部是内存操作 + 异步落盘 —— 请求热路径上只读内存，不 await 磁盘。
 */
export class ObservedStore {
  readonly path: string
  #data: ObservedFile = { served: {}, failed: {} }
  #loaded = false
  #writing: Promise<void> | undefined
  #dirty = false
  /** 上一次落盘失败的原因；成功后清空。给上层记日志用（不要静默吞掉） */
  lastWriteError: string | undefined
  /** 落盘失败时的回调 */
  onWriteError: ((message: string) => void) | undefined

  constructor(path: string = observedPath()) {
    this.path = path
  }

  async load(): Promise<void> {
    if (this.#loaded) return
    this.#loaded = true
    try {
      const raw = await readFile(this.path, 'utf8')
      const parsed = JSON.parse(raw) as Partial<ObservedFile>
      this.#data = {
        served: typeof parsed.served === 'object' && parsed.served !== null ? parsed.served : {},
        failed: typeof parsed.failed === 'object' && parsed.failed !== null ? parsed.failed : {},
      }
    } catch {
      // 不存在或损坏：从空开始
      this.#data = { served: {}, failed: {} }
    }
  }

  /** 同步读 —— 热路径用这个 */
  get(): ObservedFile {
    return this.#data
  }

  /** 某个槽位实测到的模型名；没测过返回 undefined */
  servedOf(slot: string): string | undefined {
    return this.#data.served[slot]?.served
  }

  /** 某个槽位最后一次失败记录；没失败过返回 undefined */
  failureOf(slot: string): ObservedFailure | undefined {
    return this.#data.failed[slot]
  }

  /** 记一次成功：槽位 → 上游真实模型名 */
  noteServed(slot: string, served: string, now = Date.now()): void {
    if (!slot || !served) return
    const prev = this.#data.served[slot]
    // 值没变就不重写，避免每次请求都写盘
    if (prev?.served === served) {
      prev.at = now
      return
    }
    this.#data.served[slot] = { served, at: now }
    // 成功一次就把失败记录清掉
    delete this.#data.failed[slot]
    this.#scheduleWrite()
  }

  /** 记一次失败（上游明确说这个模型不行时） */
  noteFailure(slot: string, code: string, message: string, now = Date.now()): void {
    if (!slot) return
    const prev = this.#data.failed[slot]
    // 同样的错误码不重写
    if (prev?.code === code) {
      prev.at = now
      return
    }
    this.#data.failed[slot] = { code, message: message.slice(0, 200), at: now }
    // 明确失败时把旧的成功记录也作废 —— 否则卡片上还显示着「能用」
    delete this.#data.served[slot]
    this.#scheduleWrite()
  }

  /** 清空（重新登录时用） */
  async clear(): Promise<void> {
    this.#data = { served: {}, failed: {} }
    await this.#flush()
  }

  /**
   * 合并写：连续多次 note 只落一次盘。
   *
   * ⚠ `#writing` 必须在 flush **开始前**清掉，而不是 finally 里 ——
   *   否则 flush 进行中产生的新改动会被挂到那个已经开始的 promise 上，
   *   等它完成时新数据没被写进去。
   */
  #scheduleWrite(): void {
    if (this.#writing !== undefined) {
      // 已有一次写盘在跑：标记「跑完后还要再写一次」
      this.#dirty = true
      return
    }
    this.#dirty = true
    this.#writing = (async () => {
      while (this.#dirty) {
        this.#dirty = false
        await this.#flush()
      }
    })().finally(() => {
      this.#writing = undefined
    })
  }

  async #flush(): Promise<void> {
    try {
      await mkdir(dirname(this.path), { recursive: true })
      await writeFile(this.path, `${JSON.stringify(this.#data, null, 2)}\n`, 'utf8')
      this.lastWriteError = undefined
    } catch (err) {
      // 写不进去不影响请求本身，但**必须让上层知道** ——
      // 否则会出现「卡片上看着正常、重启后实测记录全丢」这种查不出来的问题
      const message = String((err as Error)?.message ?? err)
      if (this.lastWriteError !== message) {
        this.lastWriteError = message
        this.onWriteError?.(message)
      }
    }
  }

  /** 等落盘完成（测试用） */
  async flush(): Promise<void> {
    // 可能正在跑，也可能马上要跑：两边都等
    while (this.#writing !== undefined || this.#dirty) {
      if (this.#writing !== undefined) {
        await this.#writing
      } else if (this.#dirty) {
        this.#scheduleWrite()
      }
    }
  }
}

export { EMPTY as EMPTY_OBSERVED }
