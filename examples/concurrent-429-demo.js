// Replay two overlapping requests against a local mock. A, B and C label
// credential slots in the trace; their values never appear in the output.
import assert from 'node:assert/strict'
import { KeyRotator } from 'llm-keyrot'
import { createRetryInterceptor } from 'llm-keyrot/adapters/http-interceptor.js'

const slots = new Map([
  ['demo-primary', 'A'],
  ['demo-backup-1', 'B'],
  ['demo-backup-2', 'C'],
])
const switches = []
const rotator = new KeyRotator({
  providers: { demo: { activeKey: 'demo-primary', pool: ['demo-backup-1', 'demo-backup-2'] } },
  onActivate(key) {
    switches.push(slots.get(key))
  },
  logger: { info() {}, warn() {} },
})

let releaseLateResponse
const lateResponse = new Promise(resolve => { releaseLateResponse = resolve })
const attempts = []
const send = createRetryInterceptor(rotator, 'demo', async (task, options, capturedKey) => {
  const slot = slots.get(capturedKey)
  attempts.push(`${task}/${slot}`)
  if (task === 'task-2' && slot === 'A') await lateResponse

  const status = slot === 'A' || (task === 'task-3' && slot === 'B') ? 429 : 200
  console.log(`${task} on ${slot} returned ${status}`)
  return { status, body: status }
}, { maxRetries: 1 })

try {
  // Both tasks leave on A. Deliver task-2's original 429 after B succeeds.
  const first = send('task-1')
  const second = send('task-2')
  assert.equal(await first, 200)
  releaseLateResponse()
  assert.equal(await second, 200)
  assert.deepEqual(switches, ['B'])

  // A fresh 429 from B should now activate C.
  assert.equal(await send('task-3'), 200)
  assert.deepEqual(switches, ['B', 'C'])
  assert.deepEqual(attempts, ['task-1/A', 'task-2/A', 'task-1/B', 'task-2/B', 'task-3/B', 'task-3/C'])
  console.log('3 tasks completed in 6 attempts. The late 429 from A left B active.')
} finally {
  rotator.dispose()
}
