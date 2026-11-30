import assert from 'node:assert/strict'
import test from 'node:test'
import OpenAI from 'openai'
import { KeyRotator } from 'llm-keyrot'
import { wrapOpenAI } from 'llm-keyrot/adapters/openai-node.js'

// CI copies this file to a consumer project that has installed the tarball.
function fixture(t, Client = OpenAI) {
  const calls = []
  const activations = []
  const client = new Client({
    baseURL: 'https://sdk-fixture.invalid/v1',
    apiKey: 'primary',
    maxRetries: 0,
    async fetch(url, init) {
      const id = new URL(url).searchParams.get('job')
      const headers = new Headers(init.headers)
      assert.equal(headers.get('x-test-job'), id)
      assert.equal(JSON.parse(init.body).messages[0].content, id)
      const auth = headers.get('authorization')
      calls.push([id, auth])
      if (auth === 'Bearer primary' || auth === 'Bearer external') {
        return Response.json({ error: { message: 'limited' } }, { status: 429 })
      }
      return Response.json({ id })
    },
  })
  const rotator = new KeyRotator({
    providers: { demo: { activeKey: 'primary', pool: ['backup', 'spare'] } },
    onActivate(key) {
      client.apiKey = key
      activations.push(key)
    },
    logger: { info() {}, warn() {} },
  })
  t.after(() => rotator.dispose())
  wrapOpenAI(client, rotator, 'demo', { maxRetries: 1 })

  function send(id, extraHeaders = {}) {
    return client.chat.completions.create({
      model: 'fixture', messages: [{ role: 'user', content: id }],
    }, {
      headers: new Headers({ 'x-test-job': id, ...extraHeaders }),
      query: { job: id },
    })
  }
  return { send, calls, activations }
}

test('the SDK uses the captured key even when it builds headers after a rotation', async t => {
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  class DelayedOpenAI extends OpenAI {
    async prepareOptions(options) {
      await super.prepareOptions(options)
      if (options.query?.job === 'slow') {
        entered.resolve()
        await resume.promise
      }
    }
  }
  const { send, calls, activations } = fixture(t, DelayedOpenAI)
  const slow = send('slow')
  await entered.promise
  try {
    assert.equal((await send('fast')).id, 'fast')
  } finally {
    resume.resolve()
  }
  assert.equal((await slow).id, 'slow')
  assert.deepEqual(calls, [
    ['fast', 'Bearer primary'], ['fast', 'Bearer backup'],
    ['slow', 'Bearer primary'], ['slow', 'Bearer backup'],
  ])
  assert.deepEqual(activations, ['backup'])
})

test('a caller-supplied Authorization header leaves the pool untouched', async t => {
  const { send, calls, activations } = fixture(t)
  await assert.rejects(send('override', { Authorization: 'Bearer external' }), { status: 429 })
  assert.deepEqual(activations, [])
  assert.deepEqual(calls, [['override', 'Bearer external']])
})
