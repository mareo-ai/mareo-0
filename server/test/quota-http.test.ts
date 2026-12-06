// The quota as the client and the model path meet it: the meter endpoint, the
// refusal, and — most importantly — that `off` changes nothing at all.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { hashToken } from '../src/auth.js'
import { createTokenAccount, openDatabase, storeToken, type GatewayDatabase } from '../src/db.js'
import { createGatewayServer } from '../src/server.js'
import { writeSetting } from '../src/settings.js'

let directory: string
let stub: Server
let gateway: Server
let db: GatewayDatabase
let gatewayUrl: string
const token = 'quota-http-token'
let accountId: string

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('did not bind a port')
      resolve(`http://127.0.0.1:${address.port}`)
    })
  })
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
}

/** A chat call that only ever needs to be answered by the gateway itself. */
function chat(): Promise<Response> {
  return fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] }),
  })
}

function rejections(): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM usage WHERE status = 429').get() as { n: number }).n
}

before(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'mareo-quota-http-'))
  db = openDatabase(path.join(directory, 'quota-http.db'))
  stub = createHttpServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{"ok":true}')
  })
  await listen(stub)
  // The model path is never reached in the blocked cases; point it somewhere
  // harmless so an unblocked request cannot leave the machine either.
  gateway = createGatewayServer({ db, upstreamBaseUrl: 'http://127.0.0.1:1', apiKey: 'sk-test', dailyLimit: 0 })
  gatewayUrl = await listen(gateway)
  accountId = createTokenAccount(db, '额度 HTTP 测试')
  storeToken(db, { userId: accountId, label: 'test', tokenHash: hashToken(token) })
})

after(async () => {
  await close(gateway)
  await close(stub)
  db.close()
  rmSync(directory, { recursive: true, force: true })
})

test('the meter endpoint requires the account token', async () => {
  assert.equal((await fetch(`${gatewayUrl}/quota`)).status, 401)
  assert.equal((await fetch(`${gatewayUrl}/reward/start`, { method: 'POST' })).status, 401)
  assert.equal((await fetch(`${gatewayUrl}/reward/complete`, { method: 'POST' })).status, 401)
})

test('with the quota off the meter is invisible and no request is refused', async () => {
  writeSetting(db, 'quota.mode', 'off')
  // Even with a free allowance of zero: off means off.
  writeSetting(db, 'quota.dailyFreeMicro', '0')

  const meter = await fetch(`${gatewayUrl}/quota`, { headers: { authorization: `Bearer ${token}` } })
  assert.equal(meter.status, 200)
  const body = (await meter.json()) as { quota: { visible: boolean; exhausted: boolean }; reward: unknown }
  assert.equal(body.quota.visible, false)
  assert.equal(body.reward, null)

  const response = await chat()
  assert.notEqual(response.status, 429, 'off must not refuse anything')
  assert.equal(rejections(), 0)
})

test('showing the meter to one allowlisted account does not refuse anyone', async () => {
  writeSetting(db, 'quota.mode', 'shadow')
  writeSetting(db, 'quota.rewardAccounts', accountId)
  const body = (await (await fetch(`${gatewayUrl}/quota`, { headers: { authorization: `Bearer ${token}` } })).json()) as {
    quota: { visible: boolean; exhausted: boolean; usedPercent: number }
  }
  assert.equal(body.quota.visible, true)
  assert.equal(body.quota.exhausted, true)
  assert.equal(body.quota.usedPercent, 100)

  // Shadow measures; it never blocks.
  const response = await chat()
  assert.notEqual(response.status, 429)
  assert.equal(rejections(), 0)
})

test('enforce refuses with the quota in the payload and records the refusal', async () => {
  writeSetting(db, 'quota.mode', 'enforce')
  const response = await chat()
  assert.equal(response.status, 429)
  const body = (await response.json()) as { error: string; message: string; quota: { limitMicro: number; exhausted: boolean } }
  assert.equal(body.error, 'credit-exhausted')
  assert.match(body.message, /余额不足/)
  assert.equal(body.quota.exhausted, true)
  assert.equal(body.quota.limitMicro, 0)
  assert.equal(rejections(), 1)
})

test('the reward endpoints issue a task, refuse an early claim, then credit it', async () => {
  writeSetting(db, 'quota.rewardAmountMicro', '2000000')
  // A zero-second task keeps the test fast; the gateway still owns the clock.
  writeSetting(db, 'quota.rewardMinSeconds', '0')
  writeSetting(db, 'quota.rewardAccounts', accountId)

  const started = await fetch(`${gatewayUrl}/reward/start`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
  assert.equal(started.status, 200)
  const task = ((await started.json()) as { task: { taskId: string; amountMicro: number } }).task
  assert.equal(task.amountMicro, 2_000_000)

  const done = await fetch(`${gatewayUrl}/reward/complete`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ taskId: task.taskId }),
  })
  assert.equal(done.status, 200)
  const credited = (await done.json()) as {
    ok: boolean
    amountMicro: number
    quota: { exhausted: boolean }
    free: { limitMicro: number; remainingMicro: number }
    wallet: { balanceMicro: number }
    total: { remainingMicro: number }
  }
  assert.equal(credited.ok, true)
  assert.equal(credited.amountMicro, 2_000_000)
  // A reward is wallet credit, not a bigger free allowance.
  assert.equal(credited.free.limitMicro, 0)
  assert.equal(credited.wallet.balanceMicro, 2_000_000, 'the credit joins the wallet')
  assert.equal(credited.total.remainingMicro, 2_000_000)
  assert.equal(credited.quota.exhausted, false, 'and it unblocks the account')

  // A second claim for the same task is a no-op, not a second credit.
  const again = await fetch(`${gatewayUrl}/reward/complete`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ taskId: task.taskId }),
  })
  assert.equal(again.status, 200)
  assert.equal(((await again.json()) as { duplicated: boolean }).duplicated, true)

  // And the model path is open again.
  const response = await chat()
  assert.notEqual(response.status, 429)
})

test('an account the operator did not open has no task and gets no offer', async () => {
  writeSetting(db, 'quota.rewardAccounts', '')
  const started = await fetch(`${gatewayUrl}/reward/start`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
  assert.equal(started.status, 429)
  assert.deepEqual(await started.json(), { error: 'reward-unavailable' })
  const meter = (await (await fetch(`${gatewayUrl}/quota`, { headers: { authorization: `Bearer ${token}` } })).json()) as {
    reward: unknown
  }
  assert.equal(meter.reward, null)
})

test('a new account is granted the signup credit, and signing in again grants nothing', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'mareo-signup-credit-'))
  const local = openDatabase(path.join(directory, 'gateway.db'))
  let sentCode = ''
  const gateway = createGatewayServer({
    db: local,
    upstreamBaseUrl: 'http://127.0.0.1:1',
    apiKey: 'unused',
    dailyLimit: 0,
    // The code is stored hashed, so capture it on its way to the mailer.
    mailer: { sendCode: async (_to: string, code: string) => { sentCode = code } },
  })
  const url = await listen(gateway)
  const address = 'signup-credit-test@example.com'

  // The code is generated server-side and stored, so read it from the table the
  // sign-in flow just wrote rather than calling the handler directly.
  const signIn = async (): Promise<Response> => {
    const sent = await fetch(`${url}/auth/email/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: address }),
    })
    assert.equal(sent.status, 200)
    return fetch(`${url}/auth/email/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: address, code: sentCode }),
    })
  }

  try {
    const first = await signIn()
    assert.equal(first.status, 200)
    const account = (await first.json()) as { accountId: string }
    const credits = local
      .prepare("SELECT amountMicro, source, externalRef FROM wallet_ledger WHERE userId = ? AND type = 'credit'")
      .all(account.accountId) as { amountMicro: number; source: string; externalRef: string }[]
    assert.equal(credits.length, 1, '新账号只应当有一条入账')
    assert.equal(credits[0]!.amountMicro, 10_000_000, '赠送金额是 ¥10')
    assert.equal(credits[0]!.source, 'promotion')
    assert.equal(credits[0]!.externalRef, `signup:${account.accountId}`)

    // Signing in again is the same account, not a new one.
    const second = await signIn()
    assert.equal(second.status, 200)
    const again = (await second.json()) as { accountId: string }
    assert.equal(again.accountId, account.accountId)
    const after = local
      .prepare("SELECT COUNT(*) AS n FROM wallet_ledger WHERE userId = ? AND type = 'credit'")
      .get(account.accountId) as { n: number }
    assert.equal(after.n, 1, '老账号再次登录不应当重复赠送')
  } finally {
    await new Promise<void>((resolve) => gateway.close(() => resolve()))
    local.close()
    rmSync(directory, { recursive: true, force: true })
  }
})


test('a search request is not refused for lacking a session id', async () => {
  // Search uses the same Messages endpoint with the same account token, and carries
  // no session. Requiring one there broke every web search.
  const directory = mkdtempSync(path.join(tmpdir(), 'mareo-search-session-'))
  const local = openDatabase(path.join(directory, 'gateway.db'))
  const upstream = createHttpServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{"ok":true}')
  })
  const upstreamUrl = await listen(upstream)
  const gateway = createGatewayServer({ db: local, upstreamBaseUrl: upstreamUrl, apiKey: 'unused', dailyLimit: 0 })
  const url = await listen(gateway)
  const account = createTokenAccount(local, '搜索会话测试')
  const secret = 'search-session-token'
  storeToken(local, { userId: account, label: 'test', tokenHash: hashToken(secret) })

  try {
    const response = await fetch(`${url}/anthropic/v1/messages?nosession=1`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-flash', tools: [{ type: 'web_search_20250305' }], messages: [{ role: 'user', content: 'search' }] }),
    })
    assert.notEqual(response.status, 426, '搜索不应因缺少 session 被拒')
  } finally {
    await new Promise<void>((resolve) => gateway.close(() => resolve()))
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
    local.close()
    rmSync(directory, { recursive: true, force: true })
  }
})




test('with an allow list, only those accounts may use the gateway', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'mareo-allowlist-'))
  const local = openDatabase(path.join(directory, 'gateway.db'))
  const gateway = createGatewayServer({ db: local, upstreamBaseUrl: 'http://127.0.0.1:1', apiKey: 'unused', dailyLimit: 0 })
  const url = await listen(gateway)

  const owner = createTokenAccount(local, '允许的账号')
  const other = createTokenAccount(local, '其他账号')
  const ownerSecret = 'allowlist-owner-token'
  const otherSecret = 'allowlist-other-token'
  storeToken(local, { userId: owner, label: 'owner', tokenHash: hashToken(ownerSecret) })
  storeToken(local, { userId: other, label: 'other', tokenHash: hashToken(otherSecret) })

  const chat = (secret: string): Promise<Response> =>
    fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] }),
    })

  try {
    // Empty list: everyone authenticated gets through to the proxy.
    assert.notEqual((await chat(otherSecret)).status, 403)

    writeSetting(local, 'quota.allowedAccounts', owner)

    const refused = await chat(otherSecret)
    assert.equal(refused.status, 403)
    assert.equal(((await refused.json()) as { error?: string }).error, 'service-paused')

    // The listed account is not refused for this reason.
    assert.notEqual((await chat(ownerSecret)).status, 403)
  } finally {
    await new Promise<void>((resolve) => gateway.close(() => resolve()))
    local.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
