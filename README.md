<div align="center">

# llm-keyrot

**Zero-dependency, in-process API key rotation for LLM apps (Node.js / JavaScript).**

Recover from `429` without adding a gateway: rotate keys, honor `Retry-After`, and optionally fail over to another provider.

[![CI](https://github.com/caizefan34/llm-keyrot/actions/workflows/ci.yml/badge.svg)](https://github.com/caizefan34/llm-keyrot/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/llm-keyrot)](https://www.npmjs.com/package/llm-keyrot)
[![npm downloads](https://img.shields.io/npm/dm/llm-keyrot)](https://www.npmjs.com/package/llm-keyrot)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![dependencies](https://img.shields.io/badge/runtime%20dependencies-0-brightgreen)](package.json)

</div>

## Install

In a Node.js 18+ project, run this command. If you are starting in an empty folder, run `npm init -y` there first.

```bash
npm install llm-keyrot
```

## Try a 429 locally

Save this as `demo.mjs` next to your `package.json`. The mock returns 429 for the first key and 200 for the backup. It runs offline with two demo credentials.

```js
import { KeyRotator } from 'llm-keyrot'
import { createRetryInterceptor } from 'llm-keyrot/adapters/http-interceptor.js'

let activeKey = 'demo-primary'
const rotator = new KeyRotator({
  providers: { demo: { activeKey, pool: ['demo-backup'] } },
  onActivate(key) { activeKey = key },
})

const send = createRetryInterceptor(rotator, 'demo', async () => {
  const status = activeKey === 'demo-primary' ? 429 : 200
  console.log(`Mock request returned ${status}`)
  return { status, body: 'OK' }
}, { maxRetries: 1 })

await send('https://example.invalid')
rotator.dispose()
```

```bash
node demo.mjs
```

Look for `Mock request returned 429` followed by `Mock request returned 200`. The rotation log between them shows when the backup took over.

Use the [fetch example](#quickstart-minimal-fetch-integration) to connect a provider. If this solves a problem in your app, [star llm-keyrot on GitHub](https://github.com/caizefan34/llm-keyrot).

`llm-keyrot` is a **provider-agnostic** helper for developers building LLM apps, batch jobs, agents, and eval scripts with Node.js.  
It keeps retry logic inside your process, with **no runtime dependencies** and **no external key gateway**.

## Why use it

- Your current request got `429` / quota → rotate to another key in the same provider.
- All keys are cooling down → wait for the earliest recovery instead of failing immediately.
- One provider is repeatedly exhausted → temporarily route to a fallback provider/model.

## 30-second runnable demo (no real API key required)

From the root of a cloned repository, run either example.

```bash
node examples/mock-rotation-demo.js
node examples/mock-fallback-demo.js
```

Both demos are deterministic and safe for a fresh clone.

### Replay overlapping requests

From a checkout of this revision, run the batch example below. The concurrent request API and replay first appear in `0.3.0-beta.1`.

```bash
node examples/concurrent-429-demo.js
```

In a project with the beta installed, run `node node_modules/llm-keyrot/examples/concurrent-429-demo.js`. The stable `0.2.0` package predates this example.

Two tasks start on credential A. The first 429 activates B. After B succeeds, the second task receives its original 429 from A and retries on B. A third task then gets a fresh 429 on B and retries on C. The demo checks all six attempts and prints only slot labels.

| Task | First attempt | Retry |
| --- | --- | --- |
| 1 | A → 429 | B → 200 |
| 2 | A → late 429 | B → 200 |
| 3 | B → 429 | C → 200 |

---

## Table of contents

- [Install](#install)
- [Try a 429 locally](#try-a-429-locally)
- [Requirements and safety model](#requirements-and-safety-model)
- [Quickstart: minimal fetch integration](#quickstart-minimal-fetch-integration)
- [OpenAI SDK integration](#openai-sdk-integration)
- [Generic HTTP / axios style integration](#generic-http--axios-style-integration)
- [Cross-provider fallback route](#cross-provider-fallback-route)
- [Configuration reference](#configuration-reference)
- [Error handling, retry limit, and idempotency](#error-handling-retry-limit-and-idempotency)
- [When not to use llm-keyrot](#when-not-to-use-llm-keyrot)
- [Performance and behavior boundaries](#performance-and-behavior-boundaries)
- [Troubleshooting](#troubleshooting)
- [Security notes](#security-notes)
- [FAQ](#faq)
- [Docs and examples](#docs-and-examples)

## Requirements and safety model

- **Node.js >= 18**
- **Pure ESM** (`"type": "module"`)
- **Zero runtime dependencies**
- `llm-keyrot` does **not** proxy network traffic and does **not** send your API keys to any external gateway.

## Quickstart: minimal fetch integration

Set `OPENAI_API_KEY` and at least one backup key (`OPENAI_KEY_2` or `OPENAI_KEY_3`) to try rotation. The request reads the active credential on each attempt.

```js
import { KeyRotator } from 'llm-keyrot'
import { createRetryInterceptor } from 'llm-keyrot/adapters/http-interceptor.js'

let activeKey = process.env.OPENAI_API_KEY

const rotator = new KeyRotator({
  providers: {
    openai: {
      activeKey,
      pool: [process.env.OPENAI_KEY_2, process.env.OPENAI_KEY_3].filter(Boolean),
      cooldownMs: 30_000,
    },
  },
  onActivate(nextKey) {
    activeKey = nextKey
  },
})

const send = createRetryInterceptor(rotator, 'openai', async (url, options) => {
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${activeKey}`,
      'Content-Type': 'application/json',
    },
  })
  return { status: res.status, headers: Object.fromEntries(res.headers), body: await res.json() }
}, { maxRetries: 2 })

function callOpenAI(body) {
  return send('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}
```

## OpenAI SDK integration

```js
import OpenAI from 'openai'
import { KeyRotator } from 'llm-keyrot'
import { wrapOpenAI } from 'llm-keyrot/adapters/openai-node.js'

const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, maxRetries: 0 })

const rotator = new KeyRotator({
  providers: {
    openai: {
      activeKey: process.env.OPENAI_API_KEY,
      pool: [process.env.OPENAI_KEY_2].filter(Boolean),
      cooldownMs: 30_000,
    },
  },
  onActivate(nextKey) {
    client.apiKey = nextKey
  },
})

wrapOpenAI(client, rotator, 'openai', { maxRetries: 3 })
```

Setting the SDK's `maxRetries` to zero gives the wrapper control of the retry budget. For concurrent static API-key requests, use a client with `withOptions` (tested with `openai@7.65.0`): each attempt gets its own fixed SDK credential. Per-request `Authorization` or `api-key` headers use the caller's authentication directly.

## Generic HTTP / axios style integration

```js
import { KeyRotator } from 'llm-keyrot'
import { createRetryInterceptor } from 'llm-keyrot/adapters/http-interceptor.js'

let activeKey = process.env.PROVIDER_A_KEY

const rotator = new KeyRotator({
  providers: {
    providerA: {
      activeKey,
      pool: [process.env.PROVIDER_A_KEY_2].filter(Boolean),
      cooldownMs: 15_000,
    },
  },
  onActivate(nextKey) { activeKey = nextKey },
})

const sendWithRetry = createRetryInterceptor(
  rotator,
  'providerA',
  async (url, options) => {
    const headers = new Headers(options?.headers)
    headers.set('Authorization', `Bearer ${activeKey}`)
    const res = await fetch(url, { ...options, headers })
    return {
      status: res.status,
      headers: Object.fromEntries(res.headers),
      body: await res.json(),
    }
  },
  { maxRetries: 3 }
)
```

## Cross-provider fallback route

```js
import { KeyRotator } from 'llm-keyrot'

const rotator = new KeyRotator({
  providers: {
    openai: { activeKey: 'k1', pool: ['k2'], cooldownMs: 1000 },
    anthropic: { activeKey: 'a1', pool: ['a2'], cooldownMs: 1000 },
  },
  fallbacks: {
    openai: { provider: 'anthropic', model: 'claude-3-5-sonnet' },
  },
  onActivate() {},
})

await rotator.onRateLimit('openai', { status: 429 })
await rotator.onRateLimit('openai', { status: 429 })
await rotator.onRateLimit('openai', { status: 429 })

console.log(rotator.getRoute('openai', 'gpt-4o-mini'))
// -> { provider: 'anthropic', model: 'claude-3-5-sonnet' }
```

## Configuration reference

### `new KeyRotator(options)`

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `providers` | `Record<string, { activeKey: string, pool?: string[], cooldownMs?: number }>` | yes | provider map |
| `fallbacks` | `Record<string, { provider: string, model: string }>` | no | fallback route map |
| `onActivate` | `(nextKey: string) => void \| Promise<void>` | yes | set active key in your client/env |
| `onDeactivate` | `(prevKey: string) => void \| Promise<void>` | no | called after successful rotation |
| `logger` | `{ info?: Function, warn?: Function }` | no | defaults to `console` |

### Methods

- `await rotator.onRateLimit(provider, failure, signal?)`
  - handles `status: 429` and common rate-limit codes.
  - supports `failure.providerRetryAfterMs` for server hints.
  - returns `{ kind: 'retry' }` or `undefined`.
- `rotator.getRoute(provider, model)` → resolved provider/model with fallback applied.
- `rotator.isInFallback(provider)` → whether provider is in fallback mode.
- `rotator.dispose()` → cancel fallback timers and waiting cooldown retries.

On the current GitHub revision, custom transports can call `rotator.captureAttempt(provider)` immediately before sending. Build the auth header with `attempt.getKey()` and report a 429 through `await attempt.onRateLimit(failure, signal)`. Capture a fresh handle for every retry. The HTTP interceptor passes the captured key as the third argument to `sendRequest(url, options, key)`; use that argument when preparing headers asynchronously. Existing two-argument callbacks can still read their active credential synchronously at dispatch.

## Error handling, retry limit, and idempotency

- `createRetryInterceptor(..., { maxRetries })` and `wrapOpenAI(..., { maxRetries })` enforce a maximum retry count.
- `Retry-After` is parsed from:
  - `retry-after-ms`
  - `retry-after` seconds
  - `retry-after` HTTP-date
- Non-rate-limit errors (for example `500`, auth errors, validation errors) are **not swallowed**.
- Retrying can re-send requests; only auto-retry idempotent operations unless your application can tolerate duplicates.

## When not to use llm-keyrot

- You need centralized cross-team quota governance, billing aggregation, or policy enforcement at the gateway layer.
- You must coordinate key state across many independent processes/hosts via shared storage.
- You cannot accept any automatic retries in your workflow.

## Performance and behavior boundaries

- Rotation state is in-process memory only.
- Credentials that share an exhausted quota can receive the same 429. For example, OpenAI enforces project and organization limits; waiting for recovery or routing to an independently available deployment is appropriate. [OpenAI rate limits](https://developers.openai.com/api/docs/guides/rate-limits)
- Rotation is serialized per provider to avoid concurrent key activation races.
- Cooldown hints are clamped to a safe range in core logic.
- Fallback mode auto-recovers after a timer; it is not a permanent circuit breaker.

## Troubleshooting

- **No rotation happens**: ensure your code calls `onRateLimit` on 429 or mapped rate-limit failures.
- **Wrong key still used**: verify `onActivate` actually updates the key used by your HTTP client/SDK.
- **Unexpected retries**: lower `maxRetries` in adapters or call `dispose()` when shutting down.
- **Import errors**: this package is ESM only. Use `import`, not `require`.

## Security notes

- Never commit real API keys.
- Avoid logging full keys; only log masked key ids.
- See [SECURITY.md](./SECURITY.md) for reporting guidance.

## FAQ

**Does llm-keyrot send keys to an external service?**  
No. It is in-process logic only.

**Can I use it without OpenAI SDK?**  
Yes. The core `KeyRotator` works with any HTTP client.

**Will it retry every error automatically?**  
No. Adapters retry only rate-limit failures up to `maxRetries`.

## Docs and examples

- [Quickstart guide](./docs/quickstart.md)
- [Discovery metadata suggestions (topics/about)](./docs/discovery.md)
- [Deterministic key-rotation demo](./examples/mock-rotation-demo.js)
- [Deterministic fallback demo](./examples/mock-fallback-demo.js)
- [Legacy real-provider standalone example](./examples/standalone.js)

## License

MIT
