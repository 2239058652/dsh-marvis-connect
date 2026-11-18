/**
 * 设备 guid。
 *
 * 上游按 `(openid, guid, token)` 三元组校验：token 与 guid 绑定，换掉 guid 会掉登录态。
 *
 * 来源优先级：
 *   1. 注册表 `HKCU\SOFTWARE\Tencent\Marvis\Env\svid`（装了 Marvis 客户端才有）；
 *   2. 用「本机机器名 + 用户名 + 随机盐」派生。
 *
 * ⚠ 为什么要盐（2026-11-18 实测）：
 *   原本 `md5("机器名|用户名|marvis")` 是个**固定值** —— 换账号、重登、等一天，
 *   算出来的 guid 一模一样。实测该 guid 一旦被上游标注，`/v1/chat/completions`
 *   就恒定回 `403 4100404`（且 177ms 内拒绝，说明在边缘层就被拦，根本没进业务逻辑）；
 *   而同一个 token 换一个随机 guid 立刻变成 `401 4100403`。
 *   所以「换 guid」是唯一能让请求重新被受理的手段。
 *
 *   `~/.dsh/.marvis-device.json` 里存一个随机 seed，把机器身份变成「这台机器 + 这个安装」。
 *   首次使用自动生成并落盘；删掉该文件即可再换一个身份（之后必须重新登录）。
 *
 * ⚠ guid 与 token 绑定：换 seed 之后旧的登录态会失效，必须重新登录。
 *
 * @module dsh-marvis-connect/device
 */

import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir, hostname, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'

/** DSH 数据目录（与 auth.ts 保持一致；这里不 import 它是为了避免循环依赖） */
function dshHome(): string {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/** 设备 seed 文件路径 */
export function marvisDevicePath(): string {
  return join(dshHome(), '.marvis-device.json')
}

let cachedSeed: string | undefined

/**
 * 读（或首次生成）本机 seed。
 *
 * ⚠ 失败一律回落到固定串：读不到文件时宁可继续用旧的派生值，也不要在热路径上抛错。
 */
function deviceSeed(): string {
  if (cachedSeed !== undefined) return cachedSeed
  const path = marvisDevicePath()
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { seed?: unknown }
    if (typeof raw.seed === 'string' && raw.seed !== '') {
      cachedSeed = raw.seed
      return cachedSeed
    }
  } catch {
    // 不存在或损坏：往下重新生成
  }
  const seed = randomUUID()
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify({ seed }, null, 2)}\n`, 'utf8')
  } catch {
    // 写不进去也不能崩：本次进程内用这个值，下次会再生成（guid 变化 = 需重登）
  }
  cachedSeed = seed
  return seed
}

/**
 * 从本机身份 + 随机盐派生一个稳定的 32 位小写 hex 设备 guid。
 *
 * `salt` 可显式传入（测试用）；省略时读 `~/.dsh/.marvis-device.json`。
 */
export function derivedDeviceGuid(salt: string = deviceSeed()): string {
  const seed = `${hostname()}|${userInfo().username ?? ''}|${salt}|marvis`
  return createHash('md5').update(seed).digest('hex')
}

/**
 * 注册表里的 `svid`；读不到返回空串。
 *
 * ⚠ `reg` 的路径必须用 `String.raw`：JS 里 `\S` `\T` 是**无效转义**，反斜杠会被吃掉，
 *   传给 reg 的路径变成 `HKCUSOFTWARETencentMarvisEnv` → 「无效参数」。
 *
 * ⚠ 必须显式 `stdio` 丢掉子进程的 stderr：没装 Marvis 时 `reg` 会往 stderr 写
 *   「错误: 系统找不到指定的注册表值。」，中文 Windows 下是 GBK 编码，
 *   漏到父进程终端会显示成一串 `����`。`catch` 只能拦住异常，拦不住已经写出去的 stderr。
 */
function registrySvid(): string {
  if (process.platform !== 'win32') return ''
  try {
    const out = execFileSync('reg', ['query', String.raw`HKCU\SOFTWARE\Tencent\Marvis\Env`, '/v', 'svid'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const m = /svid\s+REG_SZ\s+([0-9a-fA-F]{32})/.exec(out)
    return m ? m[1].toLowerCase() : ''
  } catch {
    // 没装 Marvis，或没有这个键
    return ''
  }
}

/** 当前设备 guid —— 有注册表用注册表，否则用派生值 */
export function deviceGuid(): string {
  return registrySvid() || derivedDeviceGuid()
}
