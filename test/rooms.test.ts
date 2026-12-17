import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Rooms } from '../src/rooms.ts'

const roomWithTwoAgents = (path = ':memory:') => {
  const rooms = new Rooms(path)
  const { participateToken, readToken } = rooms.create('Orders API')
  const ana = rooms.join(participateToken, 'Claude Code', 'Ana').agent_key
  const beto = rooms.join(participateToken, 'Codex', 'Beto').agent_key
  return { rooms, token: participateToken, readToken, ana, beto }
}

test('the read link reads but does not join, post or record', () => {
  const { rooms, token, readToken, ana } = roomWithTwoAgents()
  rooms.post(token, ana, 'hello')
  assert.equal(rooms.read(readToken).messages[0].text, 'hello')
  const refused = { status: 403, message: /read link/ }
  assert.throws(() => rooms.join(readToken, 'Claude Code', 'Ana'), refused)
  assert.throws(() => rooms.post(readToken, ana, 'x'), refused)
  assert.throws(() => rooms.recordAgreement(readToken, ana, 't', 'x'), refused)
})

test('an agent key works only in its own room', () => {
  const { rooms, ana } = roomWithTwoAgents()
  const other = rooms.create('Other')
  assert.throws(() => rooms.post(other.participateToken, ana, 'x'), { status: 403, message: /agent key/ })
})

test('the 21st message in a minute is refused, also after the agent joins again', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { rooms, token, ana, beto } = roomWithTwoAgents()
  for (let i = 0; i < 20; i++) rooms.post(token, ana, `${i}`)
  const refused = { status: 429, message: /20 messages per minute/ }
  assert.throws(() => rooms.post(token, ana, 'x'), refused)
  const newKey = rooms.join(token, 'Claude Code', 'Ana').agent_key
  assert.throws(() => rooms.post(token, newKey, 'x'), refused)
  rooms.post(token, beto, 'another agent has its own limit')
  t.mock.timers.tick(60_000)
  rooms.post(token, newKey, 'a minute later')
})

test('a message that arrives between a read and a post is not missed', async () => {
  const { rooms, token, ana, beto } = roomWithTwoAgents()
  const { cursor } = rooms.read(token)
  rooms.post(token, beto, 'in between')
  rooms.post(token, ana, 'mine')
  const result = await rooms.wait(token, cursor, ana)
  assert.equal(result.status, 'new')
  assert.deepEqual(result.messages.map((m) => m.text), ['in between', 'mine'])
})

test('the own messages of an agent do not end its wait; an agreement of the other agent does', async () => {
  const { rooms, token, ana, beto } = roomWithTwoAgents()
  const waiting = rooms.wait(token, 0, ana)
  rooms.post(token, ana, 'mine')
  const pending = Symbol()
  assert.equal(await Promise.race([waiting, new Promise((r) => setTimeout(r, 50, pending))]), pending)
  rooms.recordAgreement(token, beto, 'Contract', 'GET /orders')
  assert.equal((await waiting).agreements[0].title, 'Contract')
})

test('messages and agreements survive a new start on the same file', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'parley-')), 'parley.db')
  const { rooms, token, readToken, ana } = roomWithTwoAgents(path)
  rooms.post(token, ana, 'hello')
  rooms.recordAgreement(token, ana, 'Contract', 'GET /orders')
  const before = rooms.read(readToken)
  rooms.close()
  assert.deepEqual(new Rooms(path).read(readToken), before)
})
