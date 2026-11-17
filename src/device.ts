/**
 * 设备 guid。
 *
 * 上游按 `(openid, guid, token)` 三元组校验：token 与 guid 绑定，换掉 guid 会掉登录态。
 *
 * 来源优先级：
 *   1. 注册表 `HKCU\SOFTWARE\Tencent\Marvis\Env\svid`（装了 Marvis 客户端才有）；
 *   2. 用「本机机器名 + 用户名」派生 —— 同一台机器永远算出同一个值，不会每次登录都变。
 *
 * ⚠ 没有安装客户端时走第 2 条，已实测可用：拿派生 guid + 随机 uskey 打上游
 *   回的是 `401 4100403 登录态过期`（说明风控放行），不是 `4100404 风控拦截`。
 *
 * @module dsh-marvis-connect/device
 */

import { createHash } from 'node:crypto'
import { hostname, userInfo } from 'node:os'
import { execFileSync } from 'node:child_process'

/** 从本机身份派生一个稳定的 32 位小写 hex 设备 guid */
export function derivedDeviceGuid(): string {
  const seed = `${hostname()}|${userInfo().username ?? ''}|marvis`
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
