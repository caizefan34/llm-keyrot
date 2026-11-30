/**
 * OpenAI Node SDK adapter for llm-keyrot.
 *
 * Wraps `openai.ChatCompletion.create` (and similar methods) with automatic
 * key rotation: on a 429 / rate‑limit, the adapter rotates to the next pool
 * key and retries transparently.
 *
 * @example
 * ```js
 * import OpenAI from 'openai'
 * import { wrapOpenAI } from 'llm-keyrot/adapters/openai-node'
 * import { KeyRotator } from 'llm-keyrot'
 *
 * const rotator = new KeyRotator({
 *   providers: {
 *     openai: {
 *       activeKey: process.env.OPENAI_API_KEY,
 *       pool: [process.env.OPENAI_KEY_2].filter(Boolean),
 *       cooldownMs: 30_000,
 *     },
 *   },
 *   onActivate(key) { client.apiKey = key },
 * })
 *
 * const client = wrapOpenAI(new OpenAI(), rotator, 'openai')
 * ```
 * @module llm-keyrot/adapters/openai-node
 */

import { isRateLimited } from '../lib/index.js'
import { parseRetryAfterMs } from './http-interceptor.js'

function hasAuthOverride(headers) {
  if (!headers) return false
  if (typeof headers.has === 'function') return headers.has('authorization') || headers.has('api-key')
  const names = Array.isArray(headers) ? headers.map(([name]) => name) : Object.keys(headers)
  return names.some(name => ['authorization', 'api-key'].includes(name.toLowerCase()))
}

/**
 * Wrap an OpenAI client instance so chat completion calls automatically retry
 * with a rotated key on rate‑limit errors.
 *
 * @param {import('openai').OpenAI} client
 * @param {import('../lib/index.js').KeyRotator} rotator
 * @param {string} providerId  Provider id used in the rotator's provider map.
 * @param {object} [options]
 * @param {number} [options.maxRetries=3]  Max retry attempts per call.
 * @returns {import('openai').OpenAI}  The same client, with wrapped methods.
 */
export function wrapOpenAI(client, rotator, providerId, options = {}) {
  const maxRetries = options.maxRetries ?? 3
  const completions = client.chat?.completions
  const originalCreate = completions?.create

  if (typeof originalCreate !== 'function') {
    throw new Error('wrapOpenAI: client.chat.completions.create not found — is the OpenAI SDK imported?')
  }

  completions.create = async function wrappedCreate(...args) {
    // A caller-supplied credential is outside this pool.
    if (hasAuthOverride(args[1]?.headers)) return originalCreate.apply(completions, args)
    let lastError = null
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const context = rotator.captureAttempt?.(providerId)
      const key = context?.getKey()
      try {
        // The SDK builds auth headers asynchronously. Give this attempt a
        // client with a fixed credential, preserving its request options.
        const resource = key && typeof client.apiKey === 'string' && typeof client.withOptions === 'function'
          ? client.withOptions({ apiKey: key }).chat.completions
          : completions
        return await originalCreate.apply(resource, args)
      } catch (err) {
        lastError = err

        // Check if this is a rate‑limit error
        const status = err?.status ?? err?.response?.status
        const code = err?.code ?? err?.error?.code
        const failure = {
          status,
          code,
          providerRetryAfterMs: parseRetryAfterMs(err?.headers ?? err?.response?.headers),
        }
        if (!isRateLimited(failure)) throw err  // Non‑retryable — rethrow

        const onRateLimit = context?.onRateLimit ?? rotator.onRateLimit.bind(rotator, providerId)
        const action = await onRateLimit(failure, args[1]?.signal)

        if (!action) throw err  // No recovery path
        // Continue to retry with the new key
      }
    }
    throw lastError
  }

  return client
}
