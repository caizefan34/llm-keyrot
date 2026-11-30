/**
 * Tests for llm-keyrot — run with `npm test` (zero-dependency node:test).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { KeyRotator, isRateLimited, cancellableDelay } from '../lib/index.js'
import { createRetryInterceptor, parseRetryAfterMs } from '../adapters/http-interceptor.js'
import { wrapOpenAI } from '../adapters/openai-node.js'

/** Silent logger to keep test output clean. */
const quiet = { info() {}, warn() {} }

// ─── isRateLimited ──────────────────────────────────────────────────────────

test('isRateLimited detects 429 status', () => {
  assert.equal(isRateLimited({ status: 429 }), true)
})

test('isRateLimited detects RATE_LIMIT / QUOTA codes', () => {
  assert.equal(isRateLimited({ code: 'RATE_LIMIT' }), true)
  assert.equal(isRateLimited({ code: 'QUOTA' }), true)
})

test('isRateLimited ignores other failures', () => {
  assert.equal(isRateLimited({ status: 500 }), false)
  assert.equal(isRateLimited({ code: 'SERVER_ERROR' }), false)
  assert.equal(isRateLimited(null), false)
  assert.equal(isRateLimited(undefined), false)
})

test('isRateLimited detects lowercase provider codes', () => {
  assert.equal(isRateLimited({ code: 'rate_limit_exceeded' }), true)
  assert.equal(isRateLimited({ code: 'insufficient_quota' }), true)
})

// ─── cancellableDelay ───────────────────────────────────────────────────────

test('cancellableDelay resolves true after the delay', async () => {
  const start = Date.now()
  const ok = await cancellableDelay(20)
  assert.equal(ok, true)
  assert.ok(Date.now() - start >= 15)
})

test('cancellableDelay resolves false when already aborted', async () => {
  const ctrl = new AbortController()
  ctrl.abort()
  assert.equal(await cancellableDelay(10, ctrl.signal), false)
})

// ─── KeyRotator: rotation ───────────────────────────────────────────────────

test('onRateLimit rotates to the next pool key', async () => {
  let active = 'key-a'
  const activated = []
  const rotator = new KeyRotator({
    providers: {
      p: { activeKey: 'key-a', pool: ['key-b'], cooldownMs: 60_000 },
    },
    onActivate(key) { activated.push(key); active = key },
    logger: quiet,
  })

  const action = await rotator.onRateLimit('p', { status: 429 })
  assert.equal(action?.kind, 'retry')
  assert.equal(active, 'key-b')
  assert.deepEqual(activated, ['key-b'])
})

test('onRateLimit returns undefined for unknown provider', async () => {
  const rotator = new KeyRotator({ providers: {}, onActivate() {} })
  assert.equal(await rotator.onRateLimit('nope', { status: 429 }), undefined)
})

test('onRateLimit ignores non-rate-limit failures', async () => {
  const rotator = new KeyRotator({
    providers: { p: { activeKey: 'key-a', pool: ['key-b'] } },
    onActivate() {},
  })
  assert.equal(await rotator.onRateLimit('p', { status: 500 }), undefined)
})

test('onRateLimit returns undefined when pool is empty', async () => {
  const rotator = new KeyRotator({
    providers: { p: { activeKey: '', pool: [] } },
    onActivate() {},
    logger: quiet,
  })
  assert.equal(await rotator.onRateLimit('p', { status: 429 }), undefined)
})

test('onRateLimit returns undefined when onActivate throws', async () => {
  const rotator = new KeyRotator({
    providers: { p: { activeKey: 'key-a', pool: ['key-b'] } },
    onActivate() { throw new Error('boom') },
    logger: quiet,
  })
  assert.equal(await rotator.onRateLimit('p', { status: 429 }), undefined)
})

test('rotated-out key is passed to onDeactivate', async () => {
  const deactivated = []
  const rotator = new KeyRotator({
    providers: { p: { activeKey: 'key-a', pool: ['key-b'] } },
    onActivate() {},
    onDeactivate(key) { deactivated.push(key) },
    logger: quiet,
  })
  await rotator.onRateLimit('p', { status: 429 })
  assert.deepEqual(deactivated, ['key-a'])
})

test('captureAttempt sees the activated key even when previous-key cleanup fails', async () => {
  let clientKey = 'key-a'
  const rotator = new KeyRotator({
    providers: { p: { activeKey: clientKey, pool: ['key-b'] } },
    onActivate(key) { clientKey = key },
    onDeactivate() { throw new Error('cleanup failed') },
    logger: quiet,
  })
  await rotator.onRateLimit('p', { status: 429 })
  assert.equal(clientKey, 'key-b')
  assert.equal(rotator.captureAttempt('p').getKey(), clientKey)
})

test('duplicate pool entries are deduplicated', () => {
  const rotator = new KeyRotator({
    providers: { p: { activeKey: 'key-a', pool: ['key-b'] } },
    onActivate() {},
  })
  // activeKey + duplicates collapse to a unique ordered pool: [active, …pool]
  const pool = rotator._buildPool({ activeKey: 'key-a', pool: ['key-a', 'key-b', 'key-b', ''] })
  assert.deepEqual(pool, ['key-a', 'key-b'])
})

test('constructor validates required options', () => {
  assert.throws(() => new KeyRotator(), /options object/)
  assert.throws(() => new KeyRotator({}), /providers map/)
  assert.throws(() => new KeyRotator({ providers: {} }), /onActivate callback/)
})

// ─── KeyRotator: cooldown & waiting ─────────────────────────────────────────

test('waits for recovery when all keys are cooling', async () => {
  const rotator = new KeyRotator({
    providers: { p: { activeKey: 'key-a', pool: ['key-b'], cooldownMs: 50 } },
    onActivate() {},
    logger: quiet,
  })
  // 1st: cool key-a, rotate to key-b
  await rotator.onRateLimit('p', { status: 429 })
  // 2nd: cool key-b — all cooling → waits (min 1s) → key-a recovered → retry
  const action = await rotator.onRateLimit('p', { status: 429 })
  assert.equal(action?.kind, 'retry')
  rotator.dispose()
})

test('aborted signal cancels the recovery wait', async () => {
  const ctrl = new AbortController()
  const rotator = new KeyRotator({
    providers: { p: { activeKey: 'key-a', pool: ['key-b'], cooldownMs: 60_000 } },
    onActivate() {},
    logger: quiet,
  })
  await rotator.onRateLimit('p', { status: 429 })   // rotate to key-b
  ctrl.abort()
  assert.equal(await rotator.onRateLimit('p', { status: 429 }, ctrl.signal), undefined)
})

test('dispose cancels pending recovery wait', async () => {
  const rotator = new KeyRotator({
    providers: { p: { activeKey: 'key-a', pool: ['key-b'], cooldownMs: 60_000 } },
    onActivate() {},
    logger: quiet,
  })
  await rotator.onRateLimit('p', { status: 429 }) // rotate to key-b
  const start = Date.now()
  const waiting = rotator.onRateLimit('p', { status: 429 })
  setTimeout(() => rotator.dispose(), 20)
  assert.equal(await waiting, undefined)
  assert.ok(Date.now() - start < 500, 'dispose should abort without waiting minimum cooldown')
})

test('providerRetryAfterMs hint is respected and clamped', async () => {
  const ctrl = new AbortController()
  const rotator = new KeyRotator({
    providers: { p: { activeKey: 'key-a', pool: ['key-b'], cooldownMs: 60_000 } },
    onActivate() {},
    logger: quiet,
  })
  // hint 1500ms → key-a cools for 1500ms (within [1s, 3min] clamp)
  await rotator.onRateLimit('p', { status: 429, providerRetryAfterMs: 1500 })
  const until = rotator._cooldownUntil.get('key-a')
  const remaining = until - Date.now()
  assert.ok(remaining > 1400 && remaining <= 1500, `expected ~1500ms remaining, got ${remaining}`)

  // hint 10_000_000ms → clamped down to 3 minutes (cooldown is set before the
  // wait, so an aborted signal skips the 3-minute recovery wait)
  ctrl.abort()
  assert.equal(
    await rotator.onRateLimit('p', { status: 429, providerRetryAfterMs: 10_000_000 }, ctrl.signal),
    undefined,
  )
  const clamped = rotator._cooldownUntil.get('key-b') - Date.now()
  assert.ok(clamped > 179_000 && clamped <= 180_000, `expected clamp to ~3min, got ${clamped}ms`)
})

// ─── KeyRotator: fallback ────────────────────────────────────────────────────

test('enters cross-provider fallback after consecutive failures', async () => {
  const rotator = new KeyRotator({
    providers: { p: { activeKey: 'key-a', pool: ['key-b'], cooldownMs: 50 } },
    fallbacks: { p: { provider: 'backup', model: 'gpt-4' } },
    onActivate() {},
    logger: quiet,
  })

  assert.equal(rotator.isInFallback('p'), false)
  assert.deepEqual(rotator.getRoute('p', 'm1'), { provider: 'p', model: 'm1' })

  await rotator.onRateLimit('p', { status: 429 })   // rotate a → b
  await rotator.onRateLimit('p', { status: 429 })   // rotate b → a? no: all cooling → wait → retry
  await rotator.onRateLimit('p', { status: 429 })   // 3rd consecutive failure → fallback

  assert.equal(rotator.isInFallback('p'), true)
  assert.deepEqual(rotator.getRoute('p', 'm1'), { provider: 'backup', model: 'gpt-4' })

  // While in fallback mode, onRateLimit does not rotate
  assert.equal(await rotator.onRateLimit('p', { status: 429 }), undefined)

  rotator.dispose()
})

// ─── KeyRotator: concurrency ─────────────────────────────────────────────────

test('a late shorter Retry-After preserves the captured credential’s longer cooldown', async () => {
  const activations = []
  const rotator = new KeyRotator({
    providers: { p: { activeKey: 'key-a', pool: ['key-b'] } },
    onActivate(key) { activations.push(key) },
    logger: quiet,
  })
  const first = rotator.captureAttempt('p')
  const late = rotator.captureAttempt('p')
  assert.ok(!JSON.stringify(late).includes('key-a'))
  await first.onRateLimit({ status: 429, providerRetryAfterMs: 120_000 })
  const deadline = rotator._cooldownUntil.get('key-a')
  assert.ok(Number.isFinite(deadline))

  assert.equal(late.getKey(), 'key-a')
  const action = await late.onRateLimit({ status: 429, providerRetryAfterMs: 1000 })
  assert.equal(action?.kind, 'retry')
  assert.equal(rotator._cooldownUntil.get('key-a'), deadline)
  assert.deepEqual(activations, ['key-b'])
})

test('concurrent failures are serialized without unhandled rejections', async () => {
  const activated = []
  const rotator = new KeyRotator({
    providers: { p: { activeKey: 'key-a', pool: ['key-b', 'key-c'], cooldownMs: 50 } },
    onActivate(key) { activated.push(key) },
    logger: { info() {}, warn() {} },
  })

  const results = await Promise.all([
    rotator.onRateLimit('p', { status: 429 }),
    rotator.onRateLimit('p', { status: 429 }),
    rotator.onRateLimit('p', { status: 429 }),
  ])
  // Each resolves without throwing; at least one rotation happened.
  assert.ok(activated.length >= 1)
  assert.ok(results.every((r) => r === undefined || r.kind === 'retry'))
})

// ─── adapters: retry-after parsing & retry behavior ──────────────────────────

for (const transport of ['HTTP response', 'HTTP exception', 'OpenAI exception']) {
  test(`${transport}: a late 429 only cools the credential used by that attempt`, async (t) => {
    let activeKey = 'key-a'
    const activations = []
    const rotator = new KeyRotator({
      providers: { p: { activeKey, pool: ['key-b', 'key-c'], cooldownMs: 60_000 } },
      onActivate(key) {
        activeKey = key
        activations.push(key)
      },
      logger: quiet,
    })
    t.after(() => rotator.dispose())

    let releaseLateResponse
    const lateResponse = new Promise(resolve => { releaseLateResponse = resolve })
    async function upstream(request) {
      const sentKey = activeKey
      if (request === 'late' && sentKey === 'key-a') await lateResponse
      if (sentKey === 'key-a' || (request === 'limit-b' && sentKey === 'key-b')) {
        if (transport === 'HTTP response') return { status: 429 }
        throw Object.assign(new Error('rate limited'), { status: 429 })
      }
      return { status: 200, body: sentKey }
    }

    let send
    if (transport === 'OpenAI exception') {
      const completions = {
        async create(request) { return (await upstream(request)).body },
      }
      const client = { chat: { completions } }
      wrapOpenAI(client, rotator, 'p', { maxRetries: 1 })
      send = client.chat.completions.create
    } else {
      send = createRetryInterceptor(rotator, 'p', upstream, { maxRetries: 1 })
    }

    // Both requests were sent with A. Allow the first 429 to rotate to B
    // and finish its retry before delivering the outstanding 429 for A.
    const late = send('late')
    assert.equal(await send('first'), 'key-b')
    releaseLateResponse()
    assert.equal(await late, 'key-b')
    assert.deepEqual(activations, ['key-b'])

    assert.equal(await send('limit-b'), 'key-c')
    assert.deepEqual(activations, ['key-b', 'key-c'])
  })
}

test('parseRetryAfterMs supports retry-after-ms, seconds, and HTTP date', () => {
  assert.equal(parseRetryAfterMs({ 'retry-after-ms': '1500' }), 1500)
  assert.equal(parseRetryAfterMs({ 'Retry-After': '2' }), 2000)
  const future = new Date(Date.now() + 2500).toUTCString()
  const parsed = parseRetryAfterMs({ 'retry-after': future })
  assert.ok(parsed >= 1000 && parsed <= 3000, `expected a positive delay from HTTP-date, got ${parsed}`)
})

test('HTTP request preparation keeps its captured key across an await', async () => {
  const rotator = new KeyRotator({
    providers: { p: { activeKey: 'key-a', pool: ['key-b'] } },
    onActivate() {},
    logger: quiet,
  })
  let finishPreparation
  const preparation = new Promise(resolve => { finishPreparation = resolve })
  const send = createRetryInterceptor(rotator, 'p', async (request, options, key) => {
    if (request === 'delayed') await preparation
    if (request === 'rotate' && key === 'key-a') return { status: 429 }
    const headers = new Headers({ Authorization: `Bearer ${key}` })
    return { status: 200, body: headers.get('Authorization') }
  })

  const delayed = send('delayed')
  assert.equal(await send('rotate'), 'Bearer key-b')
  finishPreparation()
  assert.equal(await delayed, 'Bearer key-a')
})

test('http interceptor enforces maxRetries and keeps non-429 errors', async () => {
  let calls = 0
  const rotator = new KeyRotator({
    providers: { p: { activeKey: 'key-a', pool: ['key-b'], cooldownMs: 0 } },
    onActivate() {},
    logger: quiet,
  })

  const request429 = createRetryInterceptor(rotator, 'p', async () => {
    calls += 1
    return { status: 429, headers: {}, body: { error: 'rate' } }
  }, { maxRetries: 2 })
  await assert.rejects(request429('https://example.invalid'), /after 2 retries/)
  assert.equal(calls, 3)

  const fatal = createRetryInterceptor(rotator, 'p', async () => {
    const err = new Error('server exploded')
    err.status = 500
    throw err
  })
  await assert.rejects(fatal('https://example.invalid'), /server exploded/)
})

test('openai adapter retries rate limits and rethrows non-rate-limit errors', async () => {
  let attempts = 0
  const client = {
    chat: {
      completions: {
        async create() {
          attempts += 1
          if (attempts < 3) {
            const err = new Error('rate')
            err.status = 429
            err.code = 'rate_limit_exceeded'
            throw err
          }
          return { ok: true }
        },
      },
    },
  }

  const rotator = new KeyRotator({
    providers: { openai: { activeKey: 'key-a', pool: ['key-b'], cooldownMs: 0 } },
    onActivate() {},
    logger: quiet,
  })
  wrapOpenAI(client, rotator, 'openai', { maxRetries: 3 })
  assert.deepEqual(await client.chat.completions.create({}), { ok: true })
  assert.equal(attempts, 3)

  const fatalClient = {
    chat: {
      completions: {
        async create() {
          const err = new Error('fatal')
          err.status = 500
          throw err
        },
      },
    },
  }
  wrapOpenAI(fatalClient, rotator, 'openai', { maxRetries: 1 })
  await assert.rejects(fatalClient.chat.completions.create({}), /fatal/)
})
