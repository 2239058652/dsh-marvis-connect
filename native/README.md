# native/

上游 `/v1/chat/completions` 从 2026-11-17 起要求 `Ual-Access-MarvisExt.uskey` 必须是
用腾讯 Qimei SDK 现算出来的真值（随机串一律 `403 4100404`）。这组 DLL 就是那个 SDK。

插件优先从这里加载；找不到才回落到已安装的 Marvis 客户端目录。

## 需要哪些文件

从 Marvis 客户端的 `win32-native` 目录拷过来（版本号随客户端更新会变）：

```
%ProgramFiles%\Tencent\Marvis\Application\<版本>\win32-native\
```

必须拷这几个（缺一个都会导致 `DLL load failed`）：

| 文件 | 说明 |
|---|---|
| `beacon_wrapper.dll` | 提供 `beacon_init` / `beacon_get_qimei` / `beacon_get_uskey` |
| `qimei.dll` | Qimei SDK 本体，`beacon_wrapper` 依赖它 |
| `beacon_sdk.dll` | 同上，`beacon_wrapper` 的间接依赖 |

可能还需要（装不下时优先试前三个，报缺什么补什么）：

| 文件 | 说明 |
|---|---|
| `marvis_seckv.dll` | 安全键值库，`beacon_wrapper` 初始化路径上可能用到 |
| `libcrypto-1_1-x64.dll` | OpenSSL，`beacon_sdk` 的依赖 |
| `libssl-1_1-x64.dll` | 同上 |

## 用法

```powershell
$src = "C:\Program Files\Tencent\Marvis\Application\1.60.3400.35\win32-native"
$dst = "C:\Users\22390\Desktop\dsh-plugins\dsh-marvis-connect\native"
New-Item -ItemType Directory -Force -Path $dst | Out-Null
foreach ($f in 'beacon_wrapper.dll','qimei.dll','beacon_sdk.dll','marvis_seckv.dll') {
  Copy-Item (Join-Path $src $f) $dst -Force
}
```

拷完重启 DSH。插件设置卡片里的 uskey 一栏如果显示真值（`CsDVDCER` 开头、504 字符），
说明加载成功。

## 自检

```powershell
python scripts/uskey-provider.py .\native
```

期望第一行输出 `{"ready": true, "qimei36": "..."}`。若报 `DLL load failed`，
缺哪个 DLL 就补哪个（错误信息里会带模块名）。

## 为什么不用客户端的安装目录

客户端一卸载，`Program Files` 下的整棵目录就没了，插件立刻退回随机 uskey，
上游 403。把这几个 DLL 随插件分发才不依赖客户端是否安装。

## 合法性

这几个 DLL 是腾讯随 Marvis 客户端分发的二进制文件，不是密钥或凭据。
这里只调用其中的设备指纹接口
（`beacon_get_uskey` / `beacon_get_qimei`），用途是让第三方客户端能以
「本机已登录的 Marvis 用户」身份访问官方接口，不绕过计费、不访问他人数据。
分发前请自行确认许可条款。
