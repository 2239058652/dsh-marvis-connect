// 离线测试：只验证纯逻辑，不出网、不碰账号。
//
// 跑法（沙箱里 `node --test` 会 spawn EPERM，所以本文件自己串行跑）：
//   node --experimental-strip-types test/offline.test.mjs
import assert from 'node:assert/strict'

const normalize = await import('../src/normalize.ts')
const protocol = await import('../src/protocol.ts')
const expiry = await import('../src/expiry.ts')
const models = await import('../src/models.ts')
const catalog = await import('../src/catalog.ts')
const login = await import('../src/login.ts')
const device = await import('../src/device.ts')
const uskey = await import('../src/uskey.ts')

const cases = []
const test = (name, fn) => cases.push({ name, fn })

test('模型名 → 槽位名 的归一', () => {
  // `deepseek-v4-1-flash-261017` 现在是 deepseek-v4-pro-external 的真实模型名，
  // 优先于它历史上作为 main-auto 显示名的旧身份
  assert.equal(models.canonicalModelId('deepseek-v4-1-flash-261017'), 'deepseek-v4-pro-external')
  assert.equal(models.canonicalModelId('Marvis 智能路由'), 'main-auto')
  // 已下线的槽位：老会话里存过，归一到一个能用的槽位上
  assert.equal(models.canonicalModelId('claude-opus-4-6'), 'main-auto')
  assert.equal(models.canonicalModelId('main-auto'), 'main-auto')
  // 旧数字下标
  assert.equal(models.canonicalModelId('0'), 'main-auto')
  assert.equal(models.canonicalModelId('1'), 'deepseek-v4-pro-external')
  // 未知 id 原样返回
  assert.equal(models.canonicalModelId('something-else'), 'something-else')
})

test('槽位名 → 显示名', () => {
  assert.equal(models.displayModelId('main-auto'), 'Marvis 智能路由')
  assert.equal(models.displayModelId('hy3-preview-agent-real'), 'hy3')
  assert.equal(models.displayModelId('unknown'), 'unknown')
})

test('已下线的旧显示名仍能归一到可用槽位', () => {
  // 2026-11-18 静态表按实测重写。下面这些名字现在都不在表里，
  // 老会话里存的必须兜底到能用的槽位，否则会 400 无效模型id。
  for (const dead of ['claude-sonnet-4-6', 'claude-opus-4-6', 'gpt-5.4-2026-03-05']) {
    assert.equal(models.canonicalModelId(dead), 'main-auto', `${dead} 应当兜底到 main-auto`)
  }
  assert.equal(
    models.canonicalModelId('deepseek-v4-1-flash-261017-antidowngrade'),
    'deepseek-v4-pro-external',
  )
})

test('不可用模型名单', () => {
  assert.equal(models.isUnavailableModel('kimi-k2.5'), true)
  assert.equal(models.isUnavailableModel('  Kimi-K2.5  '), true)
  assert.equal(models.isUnavailableModel('main-auto'), false)
})

test('tools 缺 type:"object" 时递归补齐', async () => {
  const tools = [
    { type: 'function', function: { name: 'a', parameters: { properties: { x: { type: 'string' } } } } },
    { type: 'function', function: { name: 'b', parameters: { type: 'object', properties: {} } } },
  ]
  const out = normalize.normalizeTools(tools)
  assert.notEqual(out, tools, '应当返回新数组')
  assert.equal(out[0].function.parameters.type, 'object')
  assert.equal(out[1].function.parameters.type, 'object')
  // 幂等
  assert.equal(normalize.normalizeTools(out), out)
})

test('工具已经完整时返回原数组（不重写 body）', async () => {
  const tools = [{ type: 'function', function: { name: 'a', parameters: { type: 'object' } } }]
  assert.equal(normalize.normalizeTools(tools), tools)
})

test('首行白名单只改整句完全匹配的', async () => {
  const exact = [
    {
      role: 'system',
      content: 'You are an AI agent powered by DeepSeek Harness.\n\nSecond line stays.',
    },
  ]
  const out = normalize.rewriteAgentIdentity(exact)
  assert.notEqual(out, exact)
  assert.equal(out[0].content, 'Context: You are an AI agent powered by DeepSeek Harness.\n\nSecond line stays.')

  // 用户改过的首句：一个字节都不动
  const custom = [{ role: 'system', content: 'You are my custom agent.\nrest' }]
  assert.equal(normalize.rewriteAgentIdentity(custom), custom)

  // 幂等：改完再改不动
  assert.equal(normalize.rewriteAgentIdentity(out), out)
})

test('打散身份句：行首补引导词且幂等', async () => {
  const msg = [{ role: 'system', content: 'You are an AI agent running inside DeepSeek Harness.\nrest' }]
  const out = normalize.scrambleIdentity(msg)
  assert.notEqual(out, msg)
  assert.ok(out[0].content.startsWith('Context: '), '应当在行首补引导词')
  // 幂等
  assert.equal(normalize.scrambleIdentity(out), out)
})

test('首行不像身份声明时不打散', async () => {
  const msg = [{ role: 'system', content: 'Be helpful and concise.' }]
  assert.equal(normalize.scrambleIdentity(msg), msg)
})

test('首行是任意 "You are …" 都会被补引导词', async () => {
  const msg = [{ role: 'system', content: 'You are a helpful assistant.' }]
  const out = normalize.scrambleIdentity(msg)
  assert.notEqual(out, msg)
  assert.equal(out[0].content, 'Context: You are a helpful assistant.')
})

test('withFirstLine 只换第一行', async () => {
  const msg = [{ role: 'system', content: 'Old first line.\nKeep this.' }]
  const out = normalize.withFirstLine(msg, 'New first line.')
  assert.equal(out[0].content, 'New first line.\nKeep this.')
})

test('签名是 md5(query+timestamp+accessKey+nonce)', async () => {
  const sig = protocol.ualSignature('{}', '1700000000000', '1234')
  assert.match(sig, /^[0-9a-f]{32}$/)
  // 同一组输入必须稳定
  assert.equal(sig, protocol.ualSignature('{}', '1700000000000', '1234'))
  // 换任一参数都要变
  assert.notEqual(sig, protocol.ualSignature('{}', '1700000000001', '1234'))
})

test('每次生成的 uskey 都不同且带真实前缀', async () => {
  const a = protocol.localUskey()
  const b = protocol.localUskey()
  assert.notEqual(a, b, 'uskey 必须每请求唯一')
  // 真实客户端的 uskey 固定以这个前缀开头（Windows）
  assert.ok(a.startsWith('CsDVDCER'), 'uskey 应带 CsDVDCER 前缀')
  // 前缀之后是 376 字节的随机内容的 base64
  assert.equal(Buffer.from(a.slice('CsDVDCER'.length), 'base64').length, 376)
})

test('MarvisExt 是紧凑 JSON 且每次 uskey 不同', async () => {
  const acct = { openid: 'o', accessToken: 't', guid: 'g'.repeat(32), loginType: '1' }
  const ext = JSON.parse(protocol.marvisExt(acct))
  assert.equal(ext.guid, acct.guid)
  assert.equal(ext.reqScene, 1)
  assert.equal(ext.taskType, 'user')
  assert.equal(ext.isIoa, false)
  // 不能带 qimei36（拿不到真值就不发）
  assert.equal('qimei36' in ext, false)
  // 不能有空格
  assert.equal(protocol.marvisExt(acct).includes(': '), false)

  const a = JSON.parse(protocol.marvisExt(acct)).uskey
  const b = JSON.parse(protocol.marvisExt(acct)).uskey
  assert.notEqual(a, b)
})

test('有效期：绝对 / 相对 / 兜底 三分支', async () => {
  const now = 1_700_000_000_000
  // 10 位秒
  assert.equal(expiry.expiresAtOf({ access_token_expire_time: 1796545945 }, { now }), 1_796_545_945_000)
  // 13 位毫秒
  assert.equal(expiry.expiresAtOf({ access_token_expire_time: 1796545945000 }, { now }), 1796545945000)
  // 相对秒
  assert.equal(expiry.expiresAtOf({ expires_in: 7200 }, { now }), now + 7_200_000)
  // 都没有 → 兜底
  assert.equal(expiry.expiresAtOf({}, { now, fallbackMs: 1000 }), now + 1000)
})

test('微信的 TTL 不能被当成 30 天', async () => {
  assert.equal(expiry.ttlFor('2'), 2 * 60 * 60 * 1000)
  assert.equal(expiry.ttlFor('WX'), 2 * 60 * 60 * 1000)
  assert.equal(expiry.ttlFor('1'), 30 * 24 * 60 * 60 * 1000)
})

test('登录类型码归一', async () => {
  assert.equal(login.loginTypeCode('WX'), '2')
  assert.equal(login.loginTypeCode('2'), '2')
  assert.equal(login.loginTypeCode('QC'), '1')
  assert.equal(login.loginTypeCode('1'), '1')
  assert.equal(login.loginTypeCode(''), '1')
})

test('从各种输入里抠授权码', async () => {
  assert.equal(
    login.extractCode('https://yybadaccess.3g.qq.com/marvis_client_login/marvis_oauth?login_type=QC&code=ABC12345&state=1.2'),
    'ABC12345',
  )
  assert.equal(login.extractCode('code=XYZ99999'), 'XYZ99999')
  assert.equal(login.extractCode('ABC12345'), 'ABC12345')
  assert.equal(login.extractCode('not a code'), null)
  assert.equal(login.extractCode(''), null)
})

test('state 按字符串原样保留（QQ 的 state 是小数）', async () => {
  assert.equal(login.stateOf('https://x/y?state=31.1177412'), '31.1177412')
  assert.equal(login.stateOf('no state here'), '')
})

test('Set-Cookie 解析不被 Expires 里的逗号劈开', async () => {
  const headers = new Headers()
  headers.append('set-cookie', 'openid=abc; Path=/; Expires=Wed, 01 Jan 2030 00:00:00 GMT')
  headers.append('set-cookie', 'accesstoken=tok123; Path=/')
  const jar = login.parseSetCookies(headers)
  assert.equal(jar.get('openid'), 'abc')
  assert.equal(jar.get('accesstoken'), 'tok123')
})

test('302 + Cookie → 账号形状', async () => {
  const jar = new Map([
    ['openid', 'oAN1abcdef'],
    ['accesstoken', 'mv_token'],
    ['refreshtoken', 'rt'],
    ['logintype', 'WX'],
    ['nickname', '%E6%B5%8B%E8%AF%95'],
    ['access_token_expire_time', '1796545945'],
  ])
  const acct = login.accountFromCookies(jar, { guid: 'a'.repeat(32), loginType: 'WX' })
  assert.ok(acct)
  assert.equal(acct.loginType, '2')
  assert.equal(acct.nickname, '测试')
  assert.equal(acct.expiresAt, 1796545945000)
  assert.equal(acct.guid, 'a'.repeat(32))

  // 缺 openid 不算成功
  assert.equal(login.accountFromCookies(new Map([['accesstoken', 'x']])), null)
})

test('设备 guid 由 salt 决定，同 salt 恒定', async () => {
  const a = device.derivedDeviceGuid('salt-a')
  const b = device.derivedDeviceGuid('salt-a')
  assert.equal(a, b, '同一 salt 必须恒定')
  assert.match(a, /^[0-9a-f]{32}$/)
  // 换 salt 必须换 guid —— 被上游标注后靠这个换身份
  assert.notEqual(device.derivedDeviceGuid('salt-b'), a)
})

test('bus_info 是 k=v&k=v 且键序固定', async () => {
  const bi = uskey.buildBusInfo(
    {
      model: 'main-auto',
      originOpenID: 'oAN1xyz',
      agentTag: 'main',
      conversationId: 'conv_abc',
      responseId: 'resp_def',
      scene: 'agent_chat',
    },
    'nonce-123',
  )
  assert.equal(
    bi,
    'marvisAgentTag=main&marvisConversationID=conv_abc&marvisResponseID=resp_def' +
      '&marvisScene=agent_chat&model=main-auto&nonce=nonce-123&originOpenID=oAN1xyz',
  )
  // 必须是查询串而不是 JSON（上游按这个形态解析）
  assert.equal(bi.includes('{'), false)
})

test('bus_info 默认值：agentTag=main / scene=agent_chat', async () => {
  const bi = uskey.buildBusInfo({ model: 'main-auto', originOpenID: 'oX' }, 'n1')
  assert.ok(bi.includes('marvisAgentTag=main'))
  assert.ok(bi.includes('marvisScene=agent_chat'))
  // originOpenID 为空会被风控拦 —— 这里只验证它被原样写进去
  assert.ok(bi.endsWith('originOpenID=oX'))
})

test('conv / resp id 形态正确且每次不同', async () => {
  const c1 = uskey.newMarvisId('conv')
  const c2 = uskey.newMarvisId('conv')
  assert.match(c1, /^conv_[0-9a-f]{32}$/)
  assert.match(uskey.newMarvisId('resp'), /^resp_[0-9a-f]{32}$/)
  assert.notEqual(c1, c2)
})

test('catalog 的槽位与模型 id 一一对应', async () => {
  const slots = catalog.allSlots()
  // 2026-11-18 按实测重写后剩 6 条（两个 claude 槽位和 gpt-5.4 已下线，补了 hy4）
  assert.equal(slots.length, 6)
  // 槽位名不能重复，显示名也不能重复
  assert.equal(new Set(slots.map((s) => s.slot)).size, slots.length)
  assert.equal(new Set(slots.map((s) => s.name)).size, slots.length)
  // 每条都要能被双向归一到自己
  for (const s of slots) {
    assert.equal(models.canonicalModelId(s.name), s.slot)
    assert.equal(models.displayModelId(s.slot), s.name)
  }
})

test('实测覆盖：显示名跟随上游真实模型', () => {
  const rows = catalog.resolveSlots(
    { 'deepseek-v4-pro-external': { served: 'deepseek-v4-1-flash-261018' } },
    {},
  )
  const anti = rows.find((r) => r.slot === 'deepseek-v4-pro-external')
  assert.equal(anti.name, 'deepseek-v4-1-flash-261018', '应当用实测值')
  assert.equal(anti.declared, 'deepseek-v4-1-flash-261017', '没实测时是静态表里的真名')
  assert.equal(anti.observed, true)

  const main = rows.find((r) => r.slot === 'main-auto')
  assert.equal(main.observed, false, '没实测过的标记为未实测')
  assert.equal(main.name, main.declared, '未实测时退回声明值')
})

test('实测失败：被上游拒绝的槽位带出错误码', () => {
  const rows = catalog.resolveSlots(
    {},
    { 'main-auto': { code: '4130001', message: '无效模型id' } },
  )
  const main = rows.find((r) => r.slot === 'main-auto')
  assert.equal(main.failure?.code, '4130001')
  assert.equal(main.observed, false)
})

test('model id 用声明名，不随上游路由漂移', () => {
  // 同一个槽位，上游这次返回了别的模型
  const rows = catalog.resolveSlots({ 'main-auto': { served: 'deepseek-v4-flash-ga-260731' } }, {})
  const main = rows.find((r) => r.slot === 'main-auto')
  // 声明名（= DSH 侧 model id）必须稳定；实测名只出现在 name 上
  assert.equal(main.declared, 'Marvis 智能路由')
  assert.equal(main.name, 'deepseek-v4-flash-ga-260731')

  // disabledModels 按声明名匹配时，不会误伤 main-auto
  const blocked = new Set(['deepseek-v4-flash-ga-260731'])
  const visible = rows.filter((r) => !blocked.has(r.declared))
  assert.ok(
    visible.some((r) => r.declared === 'Marvis 智能路由'),
    'main-auto 不该被另一个槽位的同实测名藏掉',
  )
})

test('响应头取真实模型名：routed > actual > 空', () => {
  const pick = (h) => {
    const get = (k) => (k in h ? h[k] : null)
    const routed = get('marvis-routed-model')
    if (routed !== null && routed.trim() !== '') return routed.trim()
    const actual = get('marvis-actual-model')
    if (actual === null) return ''
    const name = actual.trim()
    if (name === '' || name.startsWith('server:')) return ''
    return name
  }
  // 被路由到别的模型时，routed-model 才是真实名
  assert.equal(
    pick({ 'marvis-routed-model': 'qwen-finetune-Dpo-1020', 'marvis-actual-model': 'server:289638' }),
    'qwen-finetune-Dpo-1020',
  )
  // 人类可读的 actual-model
  assert.equal(pick({ 'marvis-actual-model': 'hy3' }), 'hy3')
  // `server:NNNNNN` 是内部编号，不能当显示名
  assert.equal(pick({ 'marvis-actual-model': 'server:289638' }), '')
  // 都没有
  assert.equal(pick({}), '')
  // routed 是空白时回落到 actual
  assert.equal(pick({ 'marvis-routed-model': '   ', 'marvis-actual-model': 'hy3' }), 'hy3')
})

test('body 有真名时优先用 body，响应头只兜底', () => {
  // 响应头是腾讯内部的槽位代号，body 才是真实模型名
  const decide = (bodyModel, headModel) =>
    bodyModel !== '' && bodyModel !== 'default' ? bodyModel : headModel

  // 关键场景：两者不同时必须用 body
  //   实际响应头 marvis-actual-model: deepseek-v4.1-flash-external（代号）
  //   实际响应体 model:               deepseek-v4-1-flash-261017（真名）
  assert.equal(
    decide('deepseek-v4-1-flash-261017', 'deepseek-v4.1-flash-external'),
    'deepseek-v4-1-flash-261017',
  )
  // body 是占位值 default 时用响应头
  assert.equal(decide('default', 'qwen-finetune-Dpo-1020'), 'qwen-finetune-Dpo-1020')
  // 都没有
  assert.equal(decide('default', ''), '')
  assert.equal(decide('', 'hy4'), 'hy4')
})

// ── 运行器 ──────────────────────────────────────────────────────
let pass = 0
const failures = []
for (const { name, fn } of cases) {
  try {
    await fn()
    pass++
    console.log(`  ok   ${name}`)
  } catch (err) {
    failures.push({ name, err })
    console.log(`  FAIL ${name}`)
  }
}
console.log(`\n${pass} 通过 / ${cases.length} 总计`)
for (const { name, err } of failures) {
  console.log(`\n✖ ${name}\n  ${String(err?.message ?? err)}`)
}
process.exitCode = failures.length === 0 ? 0 : 1
test('实测覆盖：显示名跟随上游真实模型', () => {
  const rows = catalog.resolveSlots(
    { 'deepseek-v4-pro-external': { served: 'deepseek-v4-1-flash-261017' } },
    {},
  )
  const anti = rows.find((r) => r.slot === 'deepseek-v4-pro-external')
  assert.equal(anti.name, 'deepseek-v4-1-flash-261017', '应当用实测值')
  assert.equal(anti.declared, 'deepseek-v4-1-flash-261017-antidowngrade', '声明的名字仍可对照')
  assert.equal(anti.observed, true)

  const main = rows.find((r) => r.slot === 'main-auto')
  assert.equal(main.observed, false, '没实测过的标记为未实测')
  assert.equal(main.name, main.declared, '未实测时退回声明值')
})

test('实测失败：被上游拒绝的槽位带出错误码', () => {
  const rows = catalog.resolveSlots(
    {},
    { 'claude-sonnet-4-6': { code: '4130001', message: '无效模型id' } },
  )
  const claude = rows.find((r) => r.slot === 'claude-sonnet-4-6')
  assert.equal(claude.failure?.code, '4130001')
  assert.equal(claude.observed, false)
})
