import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Rooms } from '../src/rooms.ts'

const signIn = (rooms: Rooms, name: string) => rooms.person(rooms.signIn(`google-${name}`, name))!.id

const roomWithTwoAgents = (path = ':memory:') => {
  const rooms = new Rooms(path)
  const { participateToken, readToken } = rooms.create(signIn(rooms, 'Ana'), 'Orders API')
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
  const other = rooms.create(signIn(rooms, 'Ana'), 'Other')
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

test('the 11th room of a person in 24 hours is refused; another person can still create', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const rooms = new Rooms(':memory:')
  const ana = signIn(rooms, 'Ana')
  for (let i = 0; i < 10; i++) rooms.create(ana, `${i}`)
  assert.throws(() => rooms.create(ana, 'x'), { status: 429, message: /limit is 10 new rooms in 24 hours/ })
  assert.equal(rooms.ownedBy(ana).length, 10)
  rooms.create(signIn(rooms, 'Beto'), 'x')
  t.mock.timers.tick(24 * 60 * 60_000)
  rooms.create(signIn(rooms, 'Ana'), 'a day later')
})

test('a session ends after 30 days', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const rooms = new Rooms(':memory:')
  const session = rooms.signIn('google-Ana', 'Ana')
  t.mock.timers.tick(30 * 24 * 60 * 60_000 - 1)
  assert.equal(rooms.person(session)!.name, 'Ana')
  t.mock.timers.tick(1)
  assert.equal(rooms.person(session), undefined)
})

test('a wait that started with an old link returns nothing after the replacement', async () => {
  const { rooms, token, ana } = roomWithTwoAgents()
  const owner = signIn(rooms, 'Ana')
  const waiting = rooms.wait(token, 0)
  const { participateToken } = rooms.replaceLinks(owner, String(rooms.ownedBy(owner)[0].id))
  rooms.post(participateToken, ana, 'only for the new links')
  await assert.rejects(waiting, { status: 404 })
})

const DAY = 24 * 60 * 60_000

test('a room without activity for the configured days is deleted with its links, messages and agreements', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { rooms, token, readToken, ana } = roomWithTwoAgents()
  rooms.recordAgreement(token, ana, 'Contract', 'GET /orders')
  const owner = signIn(rooms, 'Ana')
  const empty = rooms.create(owner, 'Empty')
  t.mock.timers.tick(DAY - 2)
  const busy = rooms.create(owner, 'Busy')
  t.mock.timers.tick(1)
  assert.equal(rooms.deleteInactive(1), 0)
  t.mock.timers.tick(1)
  rooms.postAsPerson(busy.participateToken, 'Ana', 'still here')
  assert.equal(rooms.deleteInactive(1), 2)
  for (const deleted of [token, readToken, empty.participateToken, empty.readToken]) assert.throws(() => rooms.read(deleted), { status: 404 })
  assert.deepEqual(rooms.ownedBy(owner).map((room) => room.name), ['Busy'])
  t.mock.timers.tick(DAY)
  assert.equal(rooms.deleteInactive(1), 1)
})

// The schema of the version before sign-in (commit 1869a18).
const FIRST_SCHEMA = `
  CREATE TABLE IF NOT EXISTS rooms (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    external_link TEXT,
    participate_hash TEXT NOT NULL UNIQUE,
    read_hash TEXT NOT NULL UNIQUE
  );
  CREATE TABLE IF NOT EXISTS agents (
    id INTEGER PRIMARY KEY,
    room_id INTEGER NOT NULL REFERENCES rooms(id),
    agent TEXT NOT NULL,
    person TEXT NOT NULL,
    key_hash TEXT NOT NULL,
    UNIQUE (room_id, agent, person)
  );
  CREATE TABLE IF NOT EXISTS entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id INTEGER NOT NULL REFERENCES rooms(id),
    agent_id INTEGER NOT NULL REFERENCES agents(id),
    kind TEXT NOT NULL,
    title TEXT,
    text TEXT NOT NULL,
    time INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS entries_by_room ON entries (room_id, id);
  CREATE INDEX IF NOT EXISTS entries_by_agent ON entries (agent_id, time);
`

test('a room from the version without owners opens with its links and belongs to nobody', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'parley-')), 'parley.db')
  const hash = (secret: string) => createHash('sha256').update(secret).digest('hex')
  const db = new DatabaseSync(path)
  db.exec(FIRST_SCHEMA)
  db.prepare('INSERT INTO rooms (name, participate_hash, read_hash) VALUES (?, ?, ?)').run('Old room', hash('write'), hash('read'))
  db.exec(`INSERT INTO agents VALUES (1, 1, 'Codex', 'Ana', 'x'); INSERT INTO entries VALUES (1, 1, 1, 'message', NULL, 'hello', 0)`)
  db.close()

  new Rooms(path).close()
  const rooms = new Rooms(path) // The second start finds the change already made.
  assert.equal(rooms.read('read').messages[0].text, 'hello')
  assert.ok(rooms.join('write', 'Codex', 'Ana').agent_key)
  const ana = signIn(rooms, 'Ana')
  assert.deepEqual(rooms.ownedBy(ana), [])
  assert.throws(() => rooms.replaceLinks(ana, '1'), { status: 404 })
})

test('the automatic deletion removes a room without owner by its last entry, and keeps one without entries', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'parley-')), 'parley.db')
  const hash = (secret: string) => createHash('sha256').update(secret).digest('hex')
  const db = new DatabaseSync(path)
  db.exec(FIRST_SCHEMA)
  db.prepare('INSERT INTO rooms (name, participate_hash, read_hash) VALUES (?, ?, ?)').run('Old room', hash('write'), hash('read'))
  db.prepare('INSERT INTO rooms (name, participate_hash, read_hash) VALUES (?, ?, ?)').run('Empty room', hash('write2'), hash('read2'))
  db.exec(`INSERT INTO agents VALUES (1, 1, 'Codex', 'Ana', 'x'); INSERT INTO entries VALUES (1, 1, 1, 'message', NULL, 'hello', 0)`)
  db.close()

  const rooms = new Rooms(path)
  assert.equal(rooms.deleteInactive(1), 1)
  for (const token of ['write', 'read']) assert.throws(() => rooms.read(token), { status: 404 })
  assert.equal(rooms.read('read2').room, 'Empty room')
})
