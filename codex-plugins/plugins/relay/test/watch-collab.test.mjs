import assert from 'node:assert/strict'
import test from 'node:test'

import { DependencyWatcher, diffTasks } from '../lib/watch-collab.js'

const task = (overrides = {}) => ({
  id: 'acme/demo#1',
  repo: 'acme/demo',
  number: 1,
  title: '任务',
  status: 'todo',
  owner: '',
  handoffTo: '',
  deps: [],
  deliverable: '',
  url: 'https://github.com/acme/demo/issues/1',
  ...overrides,
})

test('diffTasks raises only the three task signals for changes since the last snapshot', () => {
  const prev = [
    task({ id: 'acme/demo#1', status: 'todo', owner: 'alice', deps: ['acme/demo#2'] }),
    task({ id: 'acme/demo#2', status: 'todo', owner: 'bob' }),
    task({ id: 'acme/demo#3', status: 'todo', owner: 'bob' }),
    task({ id: 'acme/demo#4', status: 'todo', owner: 'bob' }),
  ]
  const next = [
    task({ id: 'acme/demo#1', status: 'todo', owner: 'alice', deps: ['acme/demo#2'] }),
    task({ id: 'acme/demo#2', status: 'done', owner: 'bob' }),
    task({ id: 'acme/demo#3', status: 'todo', owner: 'alice' }),
    task({ id: 'acme/demo#4', status: 'todo', owner: 'bob', handoffTo: 'alice' }),
  ]
  const events = diffTasks(prev, next, { login: 'alice', now: 123 })
  const signals = events.map((event) => event.signal).sort()
  assert.deepEqual(signals, ['assigned-to-me', 'dependency-done', 'handoff-waiting'])
  assert.ok(events.every((event) => event.at === 123))
  assert.equal(events.find((event) => event.signal === 'dependency-done').dep, 'acme/demo#2')
  assert.equal(events.find((event) => event.signal === 'dependency-done').reason, 'task_dependency_done')
  assert.equal(events.find((event) => event.signal === 'assigned-to-me').reason, 'task_assigned')
  assert.equal(events.find((event) => event.signal === 'handoff-waiting').reason, 'task_handoff_requested')
})

test('DependencyWatcher takes a baseline first and does not repeat a signal', async () => {
  let now = 1_000
  let tasks = [task({ id: 'acme/demo#1', owner: 'bob' })]
  const notified = []
  const watcher = new DependencyWatcher({
    listTasks: async () => tasks.map((item) => ({ ...item, deps: [...item.deps] })),
    notify: (event) => { notified.push(event) },
    login: () => 'alice',
    intervalMs: 5 * 60_000,
    now: () => now,
  })
  assert.deepEqual(await watcher.tick({ force: true }), [], 'first poll only records the baseline')
  tasks = [task({ id: 'acme/demo#1', owner: 'alice' })]
  now += 60_000
  assert.deepEqual(await watcher.tick(), [], 'interval has not elapsed yet')
  now += 5 * 60_000
  const fresh = await watcher.tick()
  assert.equal(fresh.length, 1)
  assert.equal(fresh[0].signal, 'assigned-to-me')
  assert.equal(notified.length, 1)
  now += 5 * 60_000
  tasks = [task({ id: 'acme/demo#1', owner: 'bob' })]
  assert.deepEqual(await watcher.tick(), [], 'moving the task away is not a signal')
  now += 5 * 60_000
  tasks = [task({ id: 'acme/demo#1', owner: 'alice' })]
  assert.deepEqual(await watcher.tick(), [], 'the same task signal is not announced twice')
  assert.equal(notified.length, 1)
})
