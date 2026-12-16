# DSH Marvis Connect

把 **腾讯 Marvis**（应用宝 AI 助手）的模型接进 [DeepSeek Harness](https://github.com/deepseek-ai)。

用 QQ / 微信 登录，不需要 API key。**需要一份 `beacon_wrapper.dll`**（见下）。

> 非官方插件。Marvis 是腾讯的产品，本插件只是把它的模型网关接到 DSH，与腾讯无关。

## 它能给你什么

| | |
|---|---|
| **模型** | Marvis 智能路由、DeepSeek V4.1 Flash、DeepSeek V4 Flash、Hy3、Hy4、HY-Vision 2.0 |
| **流式** | ✅ SSE 逐 token（上游本来就是标准 OpenAI 协议，原样透传） |
| **思考** | ✅ `reasoning_content` 可见 |
| **工具调用** | ✅ 完整 function calling |
| **系统提示词** | ✅ 完全可替换 |
| **额度** | 一个号每天 1000 万**计费** token（缓存免费 + 输入输出五折） |

## 关于 native/ 里的 DLL

请求头 `Ual-Access-MarvisExt` 里要带两部分设备指纹：

| 字段 | 作用 | 从哪来 |
|---|---|---|
| `qimei36` | 设备指纹（36 位 hex） | `beacon_get_qimei()`，由 Qimei SDK 算出 |
| `uskey` | 每请求一次的签名串（504 字符） | `beacon_get_uskey()`，按 `bus_info` 现算 |

**2026-11-17 16:42 起上游收紧了校验**：随机 uskey 一律 `403 4100404`。
实测逐变量隔离后确认，只有一种组合能过：

```
beacon 现算的 uskey  +  bus_info 里 originOpenID 填真实 openid
```

而这两个 API 都在腾讯的 `beacon_wrapper.dll` 里。所以插件的 `native/` 目录要放：

```
native/
  beacon_wrapper.dll   3.5 MB
  qimei.dll            0.9 MB
  beacon_sdk.dll       2.6 MB
  marvis_seckv.dll     6.1 MB
```

从已安装的 Marvis 客户端 `Application\<版本>\win32-native\` 拷来。
**拷完就可以卸载客户端了** —— 插件只依赖这几个文件，不依赖客户端运行。

详见 [native/README.md](native/README.md)。这几个 DLL **不进 git 仓库**（
不是我们的代码，也有再分发问题）。

找不到 DLL 时插件会静默退回随机 uskey，请求会被上游 403。

## 装

```bash
pnpm install
pnpm run build
```

然后把 `~/.dsh/profiles/web/package.json` 的 `dependencies` 加一行：

```json
"dsh-marvis-connect": "link:C:/Users/<你>/Desktop/dsh-plugins/dsh-marvis-connect"
```

并确认 `dsh.profile.bundles` 里有 `dsh-marvis-connect`。改完在那个目录跑一次
`pnpm install`，重启 DSH。

> `scripts/deploy.mjs` 本仓库没有带 —— 落地方式按你的习惯来。

## 登录

装完在 **设置 → 插件 → Marvis** 里选登录方式：

- **打开浏览器登录**：插件起一个一次性 Chrome/Edge 窗口（不碰你日常浏览器的 Cookie / 扩展），
  你在里面授权，窗口自动关闭。
- **粘贴回调地址**：用你自己的浏览器打开授权页，授权完把地址栏那条
  `…marvis_oauth?login_type=…&code=…&state=…` 整条粘回设置页。

两种方式都只支持 QQ / 微信。

## 输入框徽标

选中任意 Marvis 模型后，输入框右侧会出现「Marvis」小徽标；切到别的 provider 就自动消失。

点开是一个弹窗，只在打开时各请求一次 `/api/marvis/status` 和 `/api/marvis/wallet`：

- 账号（`QQ·昵称`）与登录态剩余时间
- 令牌额度：可用 / 总计
- 当前模型：真实模型名、对应的上游槽位、上下文与输出上限、是否支持图片和推理档位

## 三个上游怪癖（插件已内置处理）

### 1. 工具 schema 必须带 `type`

Marvis 要求每个 `tools[].function.parameters` 显式带顶层 `type: "object"`。
DSH 的部分工具（如 `bash`）会省略它，**只要有一个工具缺 type，整次请求就 400**
（`3000101 invalid parameter`）。插件会递归补齐。

### 2. 上游按 system 首句做内容过滤

`You are an AI agent powered by DeepSeek Harness.` 这类身份句会被拦
（`403 非法请求` / `4100406`）。插件有两道处理：

- **整句白名单**：只把「完全等于已知客户端默认首句」的那一句换成带引导词的等价句。
  你自己改过的首句一个字节都不动。
- **加引导词重试**：白名单救不了的，被 403 拦下后给首行补一个引导词（`Context: ` 等）重试一次。
  正常请求不受影响。

上游拦的是**行首句式**而不是整句内容：同一句原样发 403，前面加任何引导词就 200；
第二行及以后完全不检查。因为这条规则本身会翻转（同一句几分钟内 200/403 来回跳），
所以不贴着某条具体规则改。

设置卡片里可以切换这三档：`被拒绝时加引导词重试`（默认）/ `每个请求都换首行` / `只走白名单`。

### 3. 模型 id 是槽位名，真实模型由服务端决定

请求体里的 `model` 必须是**槽位名**（`main-auto`、`hy4`…），
传真实模型名会回 400「无效模型 id」。

但槽位只是**服务端的路由槽**，真实模型由服务端按账号决定。实测（2026-11-18）：

| 界面显示 | 内部槽位 | 上游实际返回 |
|---|---|---|
| Marvis 智能路由 | `main-auto` | `qwen-finetune-Dpo-1020` |
| deepseek-v4-1-flash-261017 | `deepseek-v4-pro-external` | 同名 |
| deepseek-v4-flash-ga-260731 | `hy3-preview-agent` | 同名 |
| hy3 | `hy3-preview-agent-real` | 同名 |
| HY-Vision-2.0-instruct | `hunyuan-turbos-vision` | 同名 |
| hy4 | `hy4` | 同名 |

`main-auto` 是唯一的智能路由槽位，服务端按任务难度挑模型。

**已下线的槽位**（回 `4130001 无效模型id`）不再列表：
`claude-sonnet-4-6`、`claude-opus-4-6`、`gpt-5.4`。

模型名跟着上游响应里的 `model` 字段走：

- 成功一次，就把这个槽位实际跑的模型名记进 `$DSH_HOME/.marvis-observed.json`，
  选择器和卡片改用实测名显示（和静态声明不同时标「实测」）。
- 上游明确拒绝过的槽位标「不可用」，不再出现在选择器里。
- 换账号后实测结果可能不同，卡片上会重新累积。

> ⚠ 响应头里的 `marvis-actual-model` 是腾讯内部的**槽位代号**
> （如 `deepseek-v4.1-flash-external`），**不是**模型名，不能拿来显示。
> 只有响应体的 `model` 字段才是真名；它是 `default` 时才回退到响应头。

## 常驻的 Python 进程

插件第一次请求 Marvis 模型时，会拉起一个常驻的 Python 进程：

```
python -u scripts/uskey-provider.py <native 目录>
```

它只做一件事：持有 `beacon_wrapper.dll`，从 stdin 逐行收 `bus_info`、
算出 uskey 从 stdout 吐回。为什么要常驻：单次 `python -c` 要 500ms+，
常驻后一次生成约 100ms。

几个要点：

- **只有请求 Marvis 模型时才启动**。用别家的 provider 不会拉起它。
- DSH 退出时插件会关掉它；即使进程被强杀，stdin 一断它也会自己退。
- 每次启动前会清掉上一次留下的 `%APPDATA%\Tencent\Marvis\db\bc_*.db-wal`
  （Qimei SDK 的上报日志，实测每次调用追加一条、只涨不落）。
  设备指纹在主库 `bc_*.db` 里，删 WAL 不影响设备身份。

## 测试

```bash
node --experimental-strip-types test/offline.test.mjs      # 离线逻辑，不出网
node --experimental-strip-types test/verify-observed.mjs   # 实测机制端到端（需登录态）
node test/probe-served-model.mjs                            # 逐槽位探测真实模型
```

> `node --test` 在受限环境里会 `spawn EPERM`，所以测试文件自带运行器。

## 额度

一个号每天 **1000 万计费 token**：

```
计费 token = 缓存读取 × 0 + （输入 + 输出）× 0.5
```

缓存命中免费，输入输出五折。实际可用量通常是计费额度的 2～5 倍。
额度按**北京时间每天 0 点**重置。耗尽后上游回 403。

## 已知边界

- **非官方**：Marvis 随时可能改协议。
- **单号**：只保存一份登录态。
- **登录态有效期**：QQ 约 30 天、微信约 2 小时。插件自动续期（提前 5 分钟），
  续期会成对轮换 token。
- **`/v1/chat/completions` 不需要 UAL 签名**：那是 `/v3/*` 业务接口的事。
  把签名头加到模型网关上会从 `403 风控` 变成 `401 登录态过期`。
- **发图要带全图片预算字段**：profile 是手工构造的，不走宿主 `resolveProfiles()`；DSH 0.2.3 起读的 `maxImageBytes` 与 `requestImageBudgetCount` 都写在 `src/adapter.ts` 的 `profileFields` 里（除数取 4，单图上限仍是 1 MiB）。漏掉 `requestImageBudgetCount` 会让单图上限算成 `NaN`，带图请求报 `Image request maxImageBytes must be a positive integer.`（`INVALID_ATTACHMENT_REF`）。

## 许可

MIT。
