# DSH Marvis Connect

把 **腾讯 Marvis**（应用宝 AI 助手）的模型接进 [DeepSeek Harness](https://github.com/deepseek-ai)。

用 QQ / 微信 登录，不需要 API key，**也不需要安装 Marvis 客户端**。

> 非官方插件。Marvis 是腾讯的产品，本插件只是把它的模型网关接到 DSH，与腾讯无关。

## 它能给你什么

| | |
|---|---|
| **模型** | DeepSeek V4.1 Flash、Claude Sonnet/Opus 4.6、GPT-5.4、Hy3、HY-Vision 2.0 —— 共 8 个 |
| **流式** | ✅ SSE 逐 token（上游本来就是标准 OpenAI 协议，原样透传） |
| **思考** | ✅ `reasoning_content` 可见 |
| **工具调用** | ✅ 完整 function calling |
| **系统提示词** | ✅ 完全可替换 |
| **额度** | 一个号每天 1000 万**计费** token（缓存免费 + 输入输出五折） |

## 为什么不需要安装客户端

请求头 `Ual-Access-MarvisExt` 里要带一个 `uskey`（设备指纹）和一个 `guid`（设备 ID）。

- **`uskey` 由本地随机生成**。上游只校验「**每请求唯一**」，不校验内容 —— 实测纯随机 32 字节、
  带真实前缀、甚至空串都能过（见 [marvis2api 的逆向报告](https://github.com/Zhengyuuuui/marvis2api/blob/main/FINDINGS.md) §2.3）。
- **`guid` 在没有客户端时用「机器名 + 用户名」派生**，同一台机器恒定不变。

本插件实测：拿派生 guid + 随机 uskey 打上游，回的是 `401 4100403 登录态过期`
（说明风控放行，一路走到登录态校验），而不是 `4100404 风控拦截`。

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

### 3. 模型 id 是槽位名，且模型列表跟着实测走

请求体里的 `model` 必须是**槽位名**（`main-auto`、`claude-sonnet-4-6`…），
传真实模型名会回 400「无效模型 id」。

但槽位只是**服务端的路由槽**，真实模型由服务端按账号决定。同一个槽位：

- 不同账号可能落到不同快照，旧快照的名字还不固定；
- 某些槽位在某个账号上根本不存在，上游回 `4130001 无效模型id`。

所以本插件的模型列表**跟随上游响应里的 `model` 字段**：

- 成功一次，就把这个槽位实际跑的模型名记进 `$DSH_HOME/.marvis-observed.json`，
  选择器和卡片改用实测名显示（和静态声明不同时标「实测」）。
- 上游明确拒绝过的槽位标「不可用」，不再出现在选择器里。
- 换账号后实测结果可能不同，卡片上会重新累积。

实测示例（2026-11-17，一个 QQ 号）：

| 槽位 | 上游实际返回 | 结果 |
|---|---|---|
| `main-auto` | deepseek-v4-1-flash-261017 | ✓ |
| `deepseek-v4-pro-external` | deepseek-v4-1-flash-261017 | ✓（和 main-auto 同一个模型） |
| `hy3-preview-agent` | deepseek-v4-flash-ga-260731 | ✓ |
| `hy3-preview-agent-real` | hy3 | ✓ |
| `hunyuan-turbos-vision` | HY-Vision-2.0-instruct | ✓ |
| `claude-sonnet-4-6` / `claude-opus-4-6` / `gpt-5.4` | — | ✗ 4130001 无效模型id |

> 那三个不是插件写错了槽位名，是这个账号没开通。换号可能就通了，
> 所以插件不写死删除它们，只按实测结果标记。

想看当前账号的真实路由，跑：

```bash
node test/probe-served-model.mjs
```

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

## 许可

MIT。
