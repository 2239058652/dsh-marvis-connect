/**
 * 登录态存储。
 *
 * 登录态含 `accessToken` / `refreshToken`，是完整凭据 —— 文件按 0600 落盘，
 * 只放在 `$DSH_HOME` 下，不进仓库、不进日志。
 *
 * 单号：只存一份。上游按 `(openid, guid, token)` 三元组校验，多号并存需要给每个号
 * 分配独立的虚拟设备 guid，第一版不做。
 *
 * @module dsh-marvis-connect/auth
 */

import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { MarvisAccount } from './protocol.ts'

/** DSH 数据目录 */
export function dshHome(): string {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/** 登录态文件路径 */
export function marvisAuthPath(): string {
  return join(dshHome(), '.marvis-auth.json')
}

/** 落盘形状：比 `MarvisAccount` 多一个保存时间 */
export interface StoredAccount extends MarvisAccount {
  savedAt?: number
}

export class MarvisAuthStore {
  readonly path: string
  #cache: StoredAccount | undefined
  #loaded = false

  constructor(path: string = marvisAuthPath()) {
    this.path = path
  }

  /** 读一次并缓存；损坏或不存在返回 undefined */
  async load(): Promise<StoredAccount | undefined> {
    if (this.#loaded) return this.#cache
    this.#loaded = true
    try {
      const raw = await readFile(this.path, 'utf8')
      const parsed = JSON.parse(raw) as StoredAccount
      const ok =
        typeof parsed.openid === 'string' &&
        parsed.openid !== '' &&
        typeof parsed.accessToken === 'string' &&
        parsed.accessToken !== '' &&
        typeof parsed.guid === 'string' &&
        parsed.guid !== ''
      this.#cache = ok ? parsed : undefined
    } catch {
      this.#cache = undefined
    }
    return this.#cache
  }

  /** 同步取缓存 —— 已经在 `load()` 之后调用时用，避免热路径上 await */
  peek(): StoredAccount | undefined {
    return this.#cache
  }

  async save(account: Omit<StoredAccount, 'savedAt'>): Promise<void> {
    const doc: StoredAccount = { ...account, savedAt: Date.now() }
    await mkdir(dirname(this.path), { recursive: true })
    await writeFile(this.path, JSON.stringify(doc, null, 2), { encoding: 'utf8', mode: 0o600 })
    // Windows 上 mode 不生效，显式 chmod 一次；失败不影响可用性
    await chmod(this.path, 0o600).catch(() => {})
    this.#cache = doc
    this.#loaded = true
  }

  /** 合并更新（续期用）—— 只给新字段会覆盖掉旧字段，所以必须展开 */
  async patch(fields: Partial<StoredAccount>): Promise<StoredAccount | undefined> {
    const current = await this.load()
    if (current === undefined) return undefined
    const next: StoredAccount = { ...current, ...fields, savedAt: Date.now() }
    await this.save(next)
    return next
  }

  async clear(): Promise<void> {
    await rm(this.path, { force: true })
    this.#cache = undefined
    this.#loaded = true
  }
}
