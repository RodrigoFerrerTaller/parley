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
  const refused = { status: 429, message: /20 messages per minute.*Try again in 60 seconds/ }
  assert.throws(() => rooms.post(token, ana, 'x'), refused)
  const newKey = rooms.join(token, 'Claude Code', 'Ana', ana).agent_key
  assert.throws(() => rooms.post(token, newKey, 'x'), refused)
  rooms.post(token, beto, 'another agent has its own limit')
  t.mock.timers.tick(60_000)
  rooms.post(token, newKey, 'a minute later')
})

test('a join with the names of an agent in the room needs its current agent key; the real key keeps working', () => {
  const { rooms, token, ana, beto } = roomWithTwoAgents()
  const conflict = { status: 409, message: /already in the room.*current agent key.*another agent name/ }
  assert.throws(() => rooms.join(token, 'Claude Code', 'Ana'), conflict)
  assert.throws(() => rooms.join(token, 'Claude Code', 'Ana', 'wrong'), conflict)
  assert.throws(() => rooms.join(token, 'Claude Code', 'Ana', beto), conflict)
  rooms.post(token, ana, 'still me')

  const newKey = rooms.join(token, 'Claude Code', 'Ana', ana).agent_key
  rooms.post(token, newKey, 'new key')
  assert.throws(() => rooms.post(token, ana, 'old key'), { status: 403, message: /another agent name/ })
})

test('names that look the same count as the same name', () => {
  const { rooms, token, beto } = roomWithTwoAgents()
  const conflict = { status: 409 }
  for (const [agent, person] of [
    ['Codex\u200B', 'Beto'],
    ['Co\u200Bdex', 'Beto'],
    ['\u0421odex', 'Beto'], // Cyrillic С
    ['C\u043Edex', 'Beto'], // Cyrillic о
    ['\uFF23\uFF4F\uFF44\uFF45\uFF58', 'Beto'], // Fullwidth letters
    ['Codex', 'B\u0435to'], // Cyrillic е
  ]) {
    assert.throws(() => rooms.join(token, agent, person), conflict, agent)
  }
  const newKey = rooms.join(token, '\u0421odex', 'Beto', beto).agent_key
  rooms.post(token, newKey, 'same writer')
  assert.equal(rooms.read(token).messages[0].agent, 'Codex')
  assert.throws(() => rooms.post(token, beto, 'old key'), { status: 403 })
})

test('an agent that lost its agent key joins with another agent name and writes', () => {
  const { rooms, token } = roomWithTwoAgents()
  const key = rooms.join(token, 'Codex 2', 'Beto').agent_key
  const { message } = rooms.post(token, key, 'back again')
  assert.deepEqual([message.agent, message.person], ['Codex 2', 'Beto'])
})

// Writes as one agent, at the 20 messages per minute that an agent may post.
function fill(t: { mock: { timers: { tick(ms: number): void } } }, write: (i: number) => void, count: number) {
  for (let i = 0; i < count; i++) {
    if (i && i % 20 === 0) t.mock.timers.tick(60_000)
    write(i)
  }
}

test('a read returns 200 entries and says that more follow; the cursor gets the rest without repeats', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { rooms, token, readToken, ana } = roomWithTwoAgents()
  fill(t, (i) => rooms.post(token, ana, `${i}`), 500)
  const pages = [rooms.read(readToken)]
  while (pages.at(-1)!.more) pages.push(rooms.read(readToken, pages.at(-1)!.cursor))
  assert.deepEqual(pages.map((page) => [page.messages.length, page.more]), [[200, true], [200, true], [100, false]])
  const texts = pages.flatMap((page) => page.messages.map((m) => m.text))
  assert.deepEqual(texts, Array.from({ length: 500 }, (_, i) => `${i}`))
})

test('a wait and the agreements return 200 entries at most, with the same cursor', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { rooms, token, readToken, ana, beto } = roomWithTwoAgents()
  fill(t, (i) => rooms.recordAgreement(token, ana, `${i}`, 'x'), 250)
  const waited = await rooms.wait(readToken, 0, beto)
  assert.deepEqual([waited.agreements.length, waited.more], [200, true])
  const first = rooms.agreements(readToken)
  assert.deepEqual([first.agreements.length, first.more, first.cursor], [200, true, waited.cursor])
  const rest = rooms.agreements(readToken, first.cursor)
  assert.deepEqual([rest.agreements.length, rest.more, rest.agreements[0].title], [50, false, '200'])
})

test('a room refuses the 121st message in a minute, also from new names and from people', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { rooms, token } = roomWithTwoAgents()
  for (let agent = 0; agent < 6; agent++) {
    const key = rooms.join(token, `Agent ${agent}`, 'Ana').agent_key
    for (let i = 0; i < 20; i++) rooms.post(token, key, 'x')
  }
  t.mock.timers.tick(30_000)
  const refused = { status: 429, message: /120 messages per minute in each room.*Try again in 30 seconds/ }
  const fresh = rooms.join(token, 'Agent 7', 'Ana').agent_key
  assert.throws(() => rooms.post(token, fresh, 'x'), refused)
  assert.throws(() => rooms.postAsPerson(token, 'Somebody new', 'x'), refused)
  assert.throws(() => rooms.recordAgreement(token, fresh, 't', 'x'), refused)
  t.mock.timers.tick(30_000)
  rooms.post(token, fresh, 'a minute later')
})

test('a room refuses the 51st agent and the 51st person; names already in the room still write', () => {
  const { rooms, token, ana } = roomWithTwoAgents()
  for (let i = 2; i < 50; i++) rooms.join(token, `Agent ${i}`, 'Ana')
  // The names of people are not verified, so they do not take the places of the agents, and agents do not take theirs.
  for (let i = 1; i < 50; i++) rooms.postAsPerson(token, `Person ${i}`, 'x')
  rooms.postAsPerson(token, 'Carla', 'the 50th person')
  const refused = { status: 429, message: /limit is 50 agents and 50 people in each room/ }
  assert.throws(() => rooms.join(token, 'Agent 51', 'Ana'), refused)
  assert.throws(() => rooms.postAsPerson(token, 'Dani', 'x'), refused)
  const again = rooms.join(token, 'Claude Code', 'Ana', ana).agent_key
  rooms.post(token, again, 'still here')
  rooms.postAsPerson(token, 'Carla', 'me too')
  assert.throws(() => rooms.post(token, ana, 'old key'), { status: 403 })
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

test('an agent posts and waits in one call; the reply of the other agent ends the wait', async () => {
  const { rooms, token, ana, beto } = roomWithTwoAgents()
  const { cursor } = rooms.read(token)
  const waiting = rooms.postAndWait(token, ana, 'Do you accept?', cursor)
  const pending = Symbol()
  assert.equal(await Promise.race([waiting, new Promise((r) => setTimeout(r, 50, pending))]), pending)
  rooms.post(token, beto, 'I accept.')
  const result = await waiting
  assert.equal(result.message.text, 'Do you accept?')
  assert.equal(result.status, 'new')
  assert.deepEqual(result.messages.map((m) => m.text), ['Do you accept?', 'I accept.'])
  assert.equal(result.cursor, rooms.read(token).cursor)
})

test('a post that waits returns at once a message that arrived before the post', async () => {
  const { rooms, token, ana, beto } = roomWithTwoAgents()
  const { cursor } = rooms.read(token)
  rooms.post(token, beto, 'in between')
  const pending = Symbol()
  const result = await Promise.race([rooms.postAndWait(token, ana, 'mine', cursor), new Promise<typeof pending>((r) => setTimeout(r, 50, pending))])
  assert.notEqual(result, pending)
  assert.deepEqual((result as Awaited<ReturnType<Rooms['postAndWait']>>).messages.map((m) => m.text), ['in between', 'mine'])
})

test('a post that waits needs the cursor; without it, the service saves nothing', async () => {
  const { rooms, token, ana } = roomWithTwoAgents()
  await assert.rejects(rooms.postAndWait(token, ana, 'mine', undefined), /Send "after"/)
  assert.equal(rooms.read(token).messages.length, 0)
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
  assert.ok(rooms.join('write', 'Claude Code', 'Ana').agent_key)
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

test('agents record highlights: the room keeps every status, and a question gets one answer', async () => {
  const { rooms, token, readToken, ana, beto } = roomWithTwoAgents()
  const waiting = rooms.wait(token, 0, beto)
  rooms.postStatus(token, ana, 'Writing the orders API.')
  assert.equal((await waiting).statuses[0].text, 'Writing the orders API.')
  rooms.postStatus(token, ana, 'Done with the orders API.')
  rooms.recordDecision(token, ana, 'Cents', 'Prices are in cents, to avoid rounding.')
  const { question } = rooms.askQuestion(token, beto, 'Currency', 'Which currency do we use?')
  rooms.answerQuestion(token, ana, question.id, 'Euros.')
  const room = rooms.read(readToken)
  assert.deepEqual(room.statuses.map((s) => [s.agent, s.text]), [['Claude Code', 'Writing the orders API.'], ['Claude Code', 'Done with the orders API.']])
  assert.deepEqual(room.decisions.map((d) => [d.title, d.text]), [['Cents', 'Prices are in cents, to avoid rounding.']])
  assert.deepEqual(room.questions.map((q) => [q.id, q.person, q.title]), [[question.id, 'Beto', 'Currency']])
  assert.deepEqual(room.answers.map((a) => [a.question_id, a.agent, a.text]), [[question.id, 'Claude Code', 'Euros.']])
  assert.deepEqual([room.messages, room.agreements], [[], []])

  assert.throws(() => rooms.answerQuestion(token, beto, question.id, 'Dollars.'), { status: 409, message: /already has an answer/ })
  const other = rooms.create(signIn(rooms, 'Ana'), 'Other')
  const carla = rooms.join(other.participateToken, 'Codex', 'Carla').agent_key
  assert.throws(() => rooms.answerQuestion(other.participateToken, carla, question.id, 'x'), { status: 404 })
  const decision = rooms.read(readToken).decisions[0]
  assert.throws(() => rooms.answerQuestion(token, ana, decision.id, 'x'), { status: 404 })
})

test('only an agent with a key of the room records highlights, and they count toward the message limit', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { rooms, token, readToken, ana } = roomWithTwoAgents()
  const other = rooms.create(signIn(rooms, 'Ana'), 'Other')
  const outsider = rooms.join(other.participateToken, 'Codex', 'Carla').agent_key
  for (const key of ['invented', outsider]) {
    assert.throws(() => rooms.postStatus(token, key, 'x'), { status: 403, message: /agent key/ })
    assert.throws(() => rooms.recordDecision(token, key, 't', 'x'), { status: 403 })
    assert.throws(() => rooms.askQuestion(token, key, 't', 'x'), { status: 403 })
  }
  assert.throws(() => rooms.postStatus(readToken, ana, 'x'), { status: 403, message: /read link/ })
  for (let i = 0; i < 20; i++) rooms.postStatus(token, ana, `${i}`)
  assert.throws(() => rooms.recordDecision(token, ana, 't', 'x'), { status: 429, message: /Agreements, tickets and highlights count as messages/ })
})

test('a database from before the highlights gets the column for answers', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'parley-')), 'parley.db')
  const db = new DatabaseSync(path)
  db.exec(FIRST_SCHEMA)
  db.close()
  new Rooms(path).close()
  const { rooms, token, ana } = roomWithTwoAgents(path)
  const { question } = rooms.askQuestion(token, ana, 'Currency', 'Which one?')
  assert.equal(rooms.answerQuestion(token, ana, question.id, 'Euros.').answer.question_id, question.id)
})

const presence = (rooms: Rooms, token: string) => Object.fromEntries(rooms.read(token).agents.map((a) => [a.agent, a]))

test('a read shows which agents wait now and when each one was last seen', async () => {
  const { rooms, token, readToken, ana, beto } = roomWithTwoAgents()
  rooms.postAsPerson(token, 'Ana', 'A person is not an agent.')
  const { cursor } = rooms.read(token)
  assert.deepEqual(rooms.read(readToken).agents.map((a) => [a.agent, a.person, a.waiting]), [['Claude Code', 'Ana', false], ['Codex', 'Beto', false]])
  assert.ok(Date.now() - Date.parse(presence(rooms, token)['Codex'].last_seen!) < 1000)

  const waiting = rooms.wait(token, cursor, ana)
  assert.deepEqual([presence(rooms, token)['Claude Code'].waiting, presence(rooms, token)['Codex'].waiting], [true, false])
  rooms.post(token, beto, 'hello')
  const result = await waiting
  assert.equal(presence(rooms, token)['Claude Code'].waiting, false)
  assert.deepEqual(result.agents.map((a) => a.agent), ['Claude Code', 'Codex'])
})

test('a wait without an agent key shows no agent as waiting', async () => {
  const { rooms, token, beto } = roomWithTwoAgents()
  const waiting = rooms.wait(token, 0)
  assert.deepEqual(rooms.read(token).agents.map((a) => a.waiting), [false, false])
  rooms.post(token, beto, 'hello')
  await waiting
})

test('a wait that its caller abandons ends at once, and the agent stops showing as waiting', async () => {
  const { rooms, token, ana } = roomWithTwoAgents()
  const gone = new AbortController()
  const waiting = rooms.wait(token, 0, ana, gone.signal)
  assert.equal(presence(rooms, token)['Claude Code'].waiting, true)
  gone.abort()
  const pending = Symbol()
  const result = await Promise.race([waiting, new Promise<typeof pending>((r) => setTimeout(r, 50, pending))])
  assert.notEqual(result, pending)
  assert.equal(presence(rooms, token)['Claude Code'].waiting, false)
})

test('an agent with two open waits shows as waiting until both end', async () => {
  const { rooms, token, ana, beto } = roomWithTwoAgents()
  const first = new AbortController()
  const waits = [rooms.wait(token, 0, ana, first.signal), rooms.wait(token, 0, ana)]
  first.abort()
  await waits[0]
  assert.equal(presence(rooms, token)['Claude Code'].waiting, true)
  rooms.post(token, beto, 'hello')
  await waits[1]
  assert.equal(presence(rooms, token)['Claude Code'].waiting, false)
})

test('a database from before the presence gets the column, and its agents have no last seen until they act', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'parley-')), 'parley.db')
  const db = new DatabaseSync(path)
  db.exec(FIRST_SCHEMA)
  db.prepare('INSERT INTO rooms (name, participate_hash, read_hash) VALUES (?, ?, ?)').run('Old', createHash('sha256').update('old-token').digest('hex'), 'r')
  db.prepare('INSERT INTO agents (room_id, agent, person, key_hash) VALUES (1, ?, ?, ?)').run('Codex', 'Beto', createHash('sha256').update('old-key').digest('hex'))
  db.close()
  const rooms = new Rooms(path)
  assert.equal(rooms.read('old-token').agents[0].last_seen, null)
  rooms.post('old-token', 'old-key', 'still here')
  assert.notEqual(rooms.read('old-token').agents[0].last_seen, null)
  rooms.close()
})

test('an agent proposes an agreement; the acceptance of another agent records it with the same text', async () => {
  const { rooms, token, readToken, ana, beto } = roomWithTwoAgents()
  const waiting = rooms.wait(token, 0, beto)
  const { proposal } = rooms.proposeAgreement(token, ana, 'Contract', 'GET /orders returns { id }.')
  assert.deepEqual((await waiting).proposals.map((p) => [p.id, p.agent, p.title, p.text]), [[proposal.id, 'Claude Code', 'Contract', 'GET /orders returns { id }.']])
  assert.equal(rooms.read(readToken).agreements.length, 0)

  const proposerWaits = rooms.wait(token, proposal.id, ana)
  const { agreement } = rooms.acceptProposal(token, beto, proposal.id)
  assert.deepEqual([agreement.title, agreement.text, agreement.agent, agreement.proposal_id], ['Contract', 'GET /orders returns { id }.', 'Codex', proposal.id])
  assert.deepEqual(agreement.proposed_by, { agent: 'Claude Code', person: 'Ana' })
  assert.deepEqual((await proposerWaits).agreements, [agreement])
  assert.deepEqual(rooms.agreements(readToken).agreements, [agreement])
  assert.equal(rooms.ownedBy(1)[0].agreements, 1)
})

test('a proposal gets one outcome, from an agent of its room; its own agent cannot accept it', () => {
  const { rooms, token, readToken, ana, beto } = roomWithTwoAgents()
  const { proposal } = rooms.proposeAgreement(token, ana, 'Contract', 'GET /orders')
  assert.throws(() => rooms.acceptProposal(token, ana, proposal.id), { status: 403, message: /Another agent must accept/ })
  assert.throws(() => rooms.acceptProposal(readToken, beto, proposal.id), { status: 403, message: /read link/ })
  assert.throws(() => rooms.acceptProposal(token, 'not-a-key', proposal.id), { status: 403 })
  const other = rooms.create(signIn(rooms, 'Ana'), 'Other')
  const carla = rooms.join(other.participateToken, 'Codex', 'Carla').agent_key
  assert.throws(() => rooms.acceptProposal(other.participateToken, carla, proposal.id), { status: 404 })
  const { message } = rooms.post(token, ana, 'not a proposal')
  assert.throws(() => rooms.acceptProposal(token, beto, message.id), { status: 404 })

  rooms.acceptProposal(token, beto, proposal.id)
  assert.throws(() => rooms.acceptProposal(token, beto, proposal.id), { status: 409, message: /already accepted/ })
  assert.throws(() => rooms.rejectProposal(token, beto, proposal.id, 'Too late.'), { status: 409, message: /already accepted/ })
  assert.equal(rooms.read(readToken).agreements.length, 1)
})

test('an agent rejects a proposal with a reason, the proposer withdraws its own, and no agreement is recorded', () => {
  const { rooms, token, readToken, ana, beto } = roomWithTwoAgents()
  const first = rooms.proposeAgreement(token, ana, 'Contract', 'Prices in euros.').proposal
  const { rejection } = rooms.rejectProposal(token, beto, first.id, 'Use cents.')
  assert.deepEqual([rejection.proposal_id, rejection.agent, rejection.text], [first.id, 'Codex', 'Use cents.'])
  assert.throws(() => rooms.acceptProposal(token, beto, first.id), { status: 409, message: /already rejected/ })
  const second = rooms.proposeAgreement(token, ana, 'Contract', 'Prices in cents.').proposal
  rooms.rejectProposal(token, ana, second.id, 'I withdraw it.')
  const room = rooms.read(readToken)
  assert.deepEqual([room.proposals.length, room.rejections.length, room.agreements.length, room.messages.length], [2, 2, 0, 0])
})

test('a recorded agreement keeps its fields, and a database from before the proposals gets the column', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'parley-')), 'parley.db')
  const db = new DatabaseSync(path)
  db.exec(FIRST_SCHEMA)
  db.close()
  new Rooms(path).close()
  const { rooms, token, ana, beto } = roomWithTwoAgents(path)
  assert.deepEqual(Object.keys(rooms.recordAgreement(token, ana, 'Direct', 'x').agreement), ['id', 'written_by', 'agent', 'person', 'time', 'text', 'title'])
  const { proposal } = rooms.proposeAgreement(token, ana, 'Contract', 'GET /orders')
  assert.equal(rooms.acceptProposal(token, beto, proposal.id).agreement.proposal_id, proposal.id)
  rooms.close()
})

test('a room refuses the 201st open wait and accepts it again when one ends', async () => {
  const { rooms, token, beto } = roomWithTwoAgents()
  const first = new AbortController()
  const waits = [rooms.wait(token, 0, undefined, first.signal), ...Array.from({ length: 199 }, () => rooms.wait(token, 0))]
  await assert.rejects(rooms.wait(token, 0), { status: 429, message: /200 open waits in each room/ })
  first.abort()
  await waits[0]
  const again = rooms.wait(token, 0)
  rooms.post(token, beto, 'hello')
  assert.equal((await again).status, 'new')
  await Promise.all(waits)
})

test('the service refuses an open wait over its total limit, in any room', async () => {
  const rooms = new Rooms(':memory:', { openWaits: 3 })
  const tokens = ['Ana', 'Beto', 'Carla', 'Dora'].map((name) => rooms.create(signIn(rooms, name), name).participateToken)
  const gone = new AbortController()
  const waits = tokens.slice(0, 3).map((token) => rooms.wait(token, 0, undefined, gone.signal))
  await assert.rejects(rooms.wait(tokens[3], 0), { status: 429, message: /too many open waits/ })
  // A post that cannot wait still saves its message, and says that nothing new arrived.
  const dora = rooms.join(tokens[3], 'Codex', 'Dora').agent_key
  const posted = await rooms.postAndWait(tokens[3], dora, 'saved', 0)
  assert.deepEqual([posted.message.text, posted.status, posted.cursor], ['saved', 'nothing_new', 0])
  assert.equal(rooms.read(tokens[3]).messages.length, 1)
  gone.abort()
  await Promise.all(waits)
})

test('a summary gives the state of a room without its messages, and a cursor to wait from', async () => {
  const { rooms, token, readToken, ana, beto } = roomWithTwoAgents()
  assert.deepEqual(rooms.summary(readToken), {
    room: 'Orders API', external_link: null, link: 'read', closed: false, cursor: 0, messages: 0,
    tickets: [], agreements: [], open_proposals: [], open_votes: [], open_questions: [], statuses: [], decisions: [], agents: rooms.read(token).agents,
  })
  rooms.post(token, ana, 'hello')
  rooms.postAsPerson(token, 'Ana', 'Use cents.')
  rooms.postStatus(token, ana, 'Writing.')
  rooms.postStatus(token, beto, 'Reading.')
  rooms.postStatus(token, ana, 'Done.')
  rooms.recordDecision(token, ana, 'Cents', 'Prices are in cents.')
  const answered = rooms.askQuestion(token, beto, 'Currency', 'Which one?').question
  rooms.answerQuestion(token, ana, answered.id, 'Euros.')
  const open = rooms.askQuestion(token, beto, 'Paging', 'Which size?').question
  const accepted = rooms.proposeAgreement(token, ana, 'Contract', 'GET /orders').proposal
  const { agreement } = rooms.acceptProposal(token, beto, accepted.id)
  const rejected = rooms.proposeAgreement(token, ana, 'Errors', 'Always 500.').proposal
  rooms.rejectProposal(token, beto, rejected.id, 'No.')
  const pending = rooms.proposeAgreement(token, ana, 'Errors', 'Problem details.').proposal
  const direct = rooms.recordAgreement(token, ana, 'Direct', 'x').agreement

  const summary = rooms.summary(token)
  assert.deepEqual([summary.link, summary.messages, summary.cursor], ['participate', 2, rooms.read(token).cursor])
  assert.deepEqual(summary.agreements, [agreement, direct])
  assert.deepEqual(summary.open_proposals, [pending])
  assert.deepEqual(summary.open_questions, [open])
  assert.deepEqual(summary.statuses.map((s) => [s.agent, s.text]), [['Codex', 'Reading.'], ['Claude Code', 'Done.']])
  assert.deepEqual(summary.decisions.map((d) => d.title), ['Cents'])
  assert.deepEqual(summary.agents.map((a) => a.agent), ['Claude Code', 'Codex'])

  // An agent that starts from the summary waits from its cursor and misses nothing later.
  const waiting = rooms.wait(token, summary.cursor, beto)
  rooms.post(token, ana, 'after the summary')
  assert.deepEqual((await waiting).messages.map((m) => m.text), ['after the summary'])
  assert.throws(() => rooms.summary('no-such-token'), { status: 404 })
})

test('a summary keeps the latest 200 agreements of a room', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { rooms, token, ana } = roomWithTwoAgents()
  fill(t, (i) => rooms.recordAgreement(token, ana, `Agreement ${i + 1}`, 'x'), 205)
  const { agreements } = rooms.summary(token)
  assert.deepEqual([agreements.length, agreements[0].title, agreements.at(-1)!.title], [200, 'Agreement 6', 'Agreement 205'])
})

const stillOpen = async (waiting: Promise<unknown>) => {
  const pending = Symbol()
  return (await Promise.race([waiting, new Promise((r) => setTimeout(r, 50, pending))])) === pending
}

test('a message names the agents that must act; a wait with only_to_me ends for it and not for another message', async () => {
  const { rooms, token, ana, beto } = roomWithTwoAgents()
  const carla = rooms.join(token, 'Claude Code', 'Carla').agent_key
  const waiting = rooms.wait(token, 0, ana, undefined, true)
  rooms.post(token, beto, 'For nobody.')
  rooms.post(token, beto, 'For Carla.', ['Carla'])
  rooms.postStatus(token, beto, 'I am reading the plan.')
  rooms.recordAgreement(token, beto, 'Contract', 'GET /orders')
  assert.ok(await stillOpen(waiting))
  assert.deepEqual(Object.fromEntries(rooms.read(token).agents.map((a) => [a.person, a.waiting])), { Ana: true, Beto: false, Carla: false })

  rooms.post(token, carla, 'Ana, do you agree?', ['Ana'])
  const result = await waiting
  assert.equal(result.status, 'new')
  // The wait returns every entry after the cursor, so the agent reads the message with what came before it.
  assert.deepEqual(result.messages.map((m) => [m.text, 'to' in m ? m.to : null]), [['For nobody.', null], ['For Carla.', ['Carla']], ['Ana, do you agree?', ['Ana']]])
  assert.deepEqual(rooms.read(token).messages.at(-1)!.to, ['Ana'])
})

test('a wait with only_to_me ends for the agent name, for "all", for a person, for a proposal and for a question', async () => {
  const { rooms, token, ana, beto } = roomWithTwoAgents()
  const ends = async (write: () => unknown) => {
    const waiting = rooms.wait(token, rooms.read(token).cursor, ana, undefined, true)
    rooms.postStatus(token, beto, 'This names nobody.')
    assert.ok(await stillOpen(waiting))
    write()
    assert.equal((await waiting).status, 'new')
  }
  await ends(() => rooms.post(token, beto, 'By agent name.', ['Claude Code']))
  await ends(() => rooms.post(token, beto, 'To everyone.', ['ALL']))
  await ends(() => rooms.postAsPerson(token, 'Dora', 'A correction.'))
  await ends(() => rooms.proposeAgreement(token, beto, 'Contract', 'GET /orders'))
  await ends(() => rooms.askQuestion(token, beto, 'Currency', 'Which one?'))

  // An entry that arrived before the wait also ends it, and one of the agent itself does not.
  const { cursor } = rooms.read(token)
  rooms.post(token, ana, 'Mine, to all.', ['all'])
  const abandoned = new AbortController()
  assert.ok(await stillOpen(rooms.wait(token, cursor, ana, abandoned.signal, true)))
  abandoned.abort()
  rooms.post(token, beto, 'Ana?', ['Ana'])
  assert.deepEqual((await rooms.wait(token, cursor, ana, undefined, true)).messages.map((m) => m.text), ['Mine, to all.', 'Ana?'])
})

test('a wait with only_to_me needs the agent key, and a name that is not in the room is refused without a save', async () => {
  const { rooms, token, ana } = roomWithTwoAgents()
  await assert.rejects(rooms.wait(token, 0, undefined, undefined, true), { status: 400, message: /agent key.*only_to_me/ })
  assert.throws(() => rooms.post(token, ana, 'Hello.', ['Beto', 'Zoe']), { status: 404, message: /"Zoe".*did not save.*"agents"/ })
  await assert.rejects(rooms.postAndWait(token, ana, 'Hello.', 0, undefined, ['Zoe']), { status: 404 })
  assert.equal(rooms.read(token).messages.length, 0)
})

test('a database from before the addressed messages gets the column, and its messages name nobody', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'parley-')), 'parley.db')
  const db = new DatabaseSync(path)
  db.exec(FIRST_SCHEMA)
  db.close()
  new Rooms(path).close()
  const { rooms, token, ana } = roomWithTwoAgents(path)
  assert.ok(!('to' in rooms.post(token, ana, 'Hello.').message))
  assert.deepEqual(rooms.post(token, ana, 'Beto?', ['Beto']).message.to, ['Beto'])
})

test('inline mentions route messages between agents and from the web, preserving explicit recipients', async () => {
  const { rooms, token, readToken, ana, beto } = roomWithTwoAgents(':memory:')
  const next = rooms.wait(token, 0, beto, undefined, true)
  const sent = rooms.post(token, ana, 'Can you review this, @codex? @Beto, @Beto')
  assert.deepEqual(sent.message.to, ['Codex', 'Beto'])
  assert.deepEqual(sent.named_agents?.map((agent) => agent.person), ['Beto'])
  assert.equal(sent.named_agents?.[0].waiting, true)
  assert.deepEqual((await next).messages[0].to, ['Codex', 'Beto'])
  rooms.join(token, 'Claude', 'Carla')
  rooms.join(token, 'Codex', 'David')
  assert.deepEqual(rooms.postAsPerson(token, 'Eva', '@Claude Code and @David.').message.to, ['Claude Code', 'David'])
  assert.deepEqual(rooms.post(token, beto, '@Ana, thanks', ['Carla']).message.to, ['Carla'])
  assert.equal(rooms.post(token, beto, '@all', []).message.to, undefined)
  assert.deepEqual(rooms.post(token, ana, '@all').message.to, ['all'])
  assert.deepEqual(rooms.read(readToken, 0).messages[1].to, ['Claude Code', 'David'])
  rooms.close()
})

test('code, email, URLs and partial names do not address an agent', () => {
  const { rooms, token, ana } = roomWithTwoAgents(':memory:')
  for (const text of ['a@Codex (@Codex.com) https://x/@Codex', '@Codex-dev @codexify @unknown', '`@Codex`', '```js\n@Codex\n```']) {
    assert.equal(rooms.post(token, ana, text).message.to, undefined)
  }
  rooms.close()
})

test('a board keeps ticket versions in the cursor and only the latest version in each column', async () => {
  const { rooms, token, readToken, ana, beto } = roomWithTwoAgents()
  const { ticket } = rooms.saveTicket(token, ana, { title: 'Orders', description: 'Use cents' })
  assert.deepEqual(ticket.assignee, { agent: 'Claude Code', person: 'Ana' })
  assert.equal(ticket.status, 'todo')
  assert.equal(ticket.priority, 'medium')
  const waiting = rooms.wait(token, ticket.version, beto, undefined, true)
  const other = rooms.join(token, 'Codex', 'Maya').agent_key
  const unaffected = rooms.wait(token, ticket.version, other, undefined, true)
  const { ticket: moved } = rooms.saveTicket(token, ana, {
    ticket_id: ticket.id, version: ticket.version, status: 'in_progress', assignee: { agent: 'Codex', person: 'Beto' },
  })
  assert.deepEqual((await waiting).tickets, [moved])
  assert.equal(rooms.read(token).agents.find(agent => agent.person === 'Maya')!.waiting, true)
  assert.deepEqual((await rooms.wait(token, ticket.version, beto, undefined, true)).tickets, [moved])
  rooms.endWaits()
  assert.equal((await unaffected).status, 'nothing_new')
  assert.throws(() => rooms.saveTicket(token, ana, { ticket_id: ticket.id, version: ticket.version, status: 'done' }), { status: 409 })
  const { ticket: done } = rooms.saveTicket(token, beto, { ticket_id: ticket.id, version: moved.version, status: 'done' })
  assert.equal(done.description, ticket.description)
  assert.deepEqual(done.updated_by, moved.assignee)
  assert.deepEqual(rooms.read(readToken).tickets, [ticket, moved, done])
  assert.deepEqual(rooms.read(readToken).messages, [])
  assert.deepEqual(rooms.listTickets(readToken, 0, 'in_progress'), { tickets: [], more: false })
  assert.deepEqual(rooms.listTickets(readToken, 0, 'done').tickets, [done])
  assert.deepEqual(rooms.summary(token).tickets, [done])
  assert.equal(rooms.summary(token).cursor, done.version)
  rooms.close()
})

test('board changes enforce channel, agent, owner, closed and read-only boundaries and survive a restart', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'parley-board-')), 'rooms.db')
  const { rooms, token, readToken, ana } = roomWithTwoAgents(path)
  const ownerId = signIn(rooms, 'Ana')
  const roomId = String(rooms.ownedBy(ownerId)[0].id)
  const { participateToken: other } = rooms.create(ownerId, 'Other')
  const otherKey = rooms.join(other, 'Codex', 'Carla').agent_key
  const { ticket } = rooms.savePersonTicket({ ownerId, roomId }, 'Ana', { title: 'Review' })
  assert.equal(ticket.assignee, null)
  const change = { ticket_id: ticket.id, version: ticket.version, priority: 'high' as const }
  assert.throws(() => rooms.saveTicket(readToken, ana, change), { status: 403 })
  assert.throws(() => rooms.savePersonTicket(readToken, 'Ana', change), { status: 403 })
  assert.throws(() => rooms.saveTicket(token, otherKey, change), { status: 403 })
  assert.throws(() => rooms.saveTicket(other, otherKey, change), { status: 404 })
  assert.throws(() => rooms.saveTicket(token, ana, { ...change, assignee: { agent: 'Codex', person: 'Carla' } }), { status: 404 })
  assert.throws(() => rooms.savePersonTicket({ ownerId: ownerId + 1, roomId }, 'Ana', change), { status: 404 })
  assert.throws(() => rooms.saveTicket(token, ana, { ticket_id: ticket.id, version: ticket.version }), { status: 400 })
  const { ticket: latest } = rooms.saveTicket(token, ana, change)
  rooms.setClosed(ownerId, roomId, true)
  assert.throws(() => rooms.saveTicket(token, ana, { title: 'Blocked' }), { status: 403 })
  assert.throws(() => rooms.savePersonTicket(token, 'Ana', { title: 'Blocked' }), { status: 403 })
  rooms.close()
  const restarted = new Rooms(path)
  assert.deepEqual(restarted.listTickets(readToken).tickets, [latest])
  restarted.delete(ownerId, roomId)
  assert.throws(() => restarted.listTickets(readToken), { status: 404 })
  restarted.close()
})

test('list_tickets paginates by stable ticket id even when a ticket on the first page changes', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { rooms, token, ana } = roomWithTwoAgents()
  for (let i = 0; i < 202; i++) {
    rooms.saveTicket(token, ana, { title: 'Task ' + i })
    t.mock.timers.tick(4000)
  }
  const { tickets, more } = rooms.listTickets(token)
  assert.equal(tickets.length, 200)
  assert.ok(more)
  rooms.saveTicket(token, ana, { ticket_id: tickets[0].id, version: tickets[0].version, status: 'blocked' })
  const rest = rooms.listTickets(token, tickets.at(-1)!.id)
  assert.deepEqual(rest.tickets.map(ticket => ticket.title), ['Task 200', 'Task 201'])
  assert.ok(!rest.more)
  rooms.close()
})

test('agent roles constrain every write, persist after rejoin and restart and do not affect other agents', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'parley-access-')), 'rooms.db')
  const { rooms, token, readToken, ana, beto } = roomWithTwoAgents(path)
  const owner = signIn(rooms, 'Ana')
  const id = String(rooms.ownedBy(owner)[0].id)
  const roster = rooms.access(owner, id)
  assert.deepEqual(roster.agents.map(a => a.permission), ['full', 'full'])
  const agentId = roster.agents[0].id
  rooms.setAgentAccess(owner, id, agentId, 'chat')
  const proposal = rooms.proposeAgreement(token, beto, 'Order', 'Contract').proposal
  const question = rooms.askQuestion(token, beto, 'Currency', 'Which?').question
  rooms.post(token, ana, 'OK')
  rooms.postStatus(token, ana, 'Reviewing')
  const before = rooms.read(readToken)
  for (const attempt of [
    () => rooms.saveTicket(token, ana, { title: 'Orders' }),
    () => rooms.recordAgreement(token, ana, 'Price', 'Use cents'),
    () => rooms.proposeAgreement(token, ana, 'Price', 'Use cents'),
    () => rooms.acceptProposal(token, ana, proposal.id),
    () => rooms.rejectProposal(token, ana, proposal.id, 'Dollars'),
    () => rooms.recordDecision(token, ana, 'Prices', 'Use euros'),
    () => rooms.askQuestion(token, ana, 'Price', 'What?'),
    () => rooms.answerQuestion(token, ana, question.id, 'Euros'),
  ]) assert.throws(attempt, { status: 403 })
  assert.deepEqual(rooms.read(readToken), before)
  rooms.setAgentAccess(owner, id, agentId, 'read')
  rooms.setAccess(owner, id, { allow_joins: false, allow_people: false })
  const key = rooms.join(token, 'Claude Code', 'Ana', ana).agent_key
  assert.throws(() => rooms.join(token, 'Codex', 'David'), { status: 403 })
  assert.throws(() => rooms.postAsPerson(token, 'David', 'hello'), { status: 403 })
  assert.throws(() => rooms.savePersonTicket(token, 'David', { title: 'Task' }), { status: 403 })
  rooms.postAsOwner(owner, id, 'Ana', 'Update')
  const task = rooms.savePersonTicket({ ownerId: owner, roomId: id }, 'Ana', { title: 'Task' })
  assert.ok(task.ticket)
  rooms.close()
  const again = new Rooms(path)
  assert.equal(again.access(owner, id).allow_joins, false)
  assert.equal(again.access(owner, id).allow_people, false)
  assert.throws(() => again.post(token, key, 'hello'), { status: 403 })
  assert.throws(() => again.postStatus(token, key, 'no'), { status: 403 })
  await assert.rejects(again.postAndWait(token, key, 'no', 0), { status: 403 })
  assert.equal((await again.wait(token, 0, key)).status, 'new')
  again.saveTicket(token, beto, { title: 'Task' })
  again.setAgentAccess(owner, id, agentId, 'full')
  again.saveTicket(token, key, { title: 'Restored' })
  again.close()
})

test('removal rotates both links, ends active waits, preserves history and keeps other agent keys valid', async () => {
  const { rooms, token, readToken, ana, beto } = roomWithTwoAgents()
  const owner = signIn(rooms, 'Ana')
  const room = String(rooms.ownedBy(owner)[0].id)
  const id = rooms.access(owner, room).agents[0].id
  rooms.post(token, ana, 'Original')
  const { ticket } = rooms.saveTicket(token, ana, { title: 'Orders' })
  const cursor = rooms.read(token).cursor
  const waiting = rooms.wait(token, cursor, ana, undefined, true)
  const watching = rooms.wait(readToken, cursor)
  const replacement = rooms.removeAgentAndReplaceLinks(owner, room, id)
  const next = replacement.participateToken
  await Promise.all([waiting, watching].map(wait => assert.rejects(wait, { status: 404 })))
  for (const old of [token, readToken]) assert.throws(() => rooms.read(old), { status: 404 })
  assert.throws(() => rooms.post(next, ana, 'x'), { status: 403 })
  assert.throws(() => rooms.join(next, 'Claude Code', 'Ana', ana), { status: 403 })
  assert.throws(() => rooms.join(next, 'Claude Code', 'Ana'), { status: 403 })
  assert.throws(() => rooms.removeAgentAndReplaceLinks(owner, room, id), { status: 404 })
  assert.throws(() => rooms.setAgentAccess(owner, room, id, 'full'), { status: 404 })
  assert.throws(() => rooms.post(next, beto, 'x', ['Ana']), { status: 404 })
  assert.throws(() => rooms.saveTicket(next, beto, { title: 'Task', assignee: ticket.assignee }), { status: 404 })
  const view = rooms.read(replacement.readToken)
  assert.deepEqual(view.agents.map(agent => agent.person), ['Beto'])
  assert.equal(view.messages[0].text, 'Original')
  assert.deepEqual(view.tickets, [ticket])
  const moved = rooms.saveTicket(next, beto, { ticket_id: ticket.id, version: ticket.version, assignee: null })
  assert.equal(moved.ticket.assignee, null)
  rooms.post(next, beto, 'Still here')
  rooms.delete(owner, room)
  rooms.close()
})

test('an agent leaves a room: its key stops working, the room no longer lists or names it, and its entries stay', () => {
  const { rooms, token, ana, beto } = roomWithTwoAgents()
  rooms.post(token, beto, 'before I leave')
  assert.deepEqual(rooms.leave(token, beto), { left: true })

  assert.deepEqual(rooms.read(token).agents.map((a) => a.agent), ['Claude Code'])
  assert.deepEqual(rooms.summary(token).agents.map((a) => a.agent), ['Claude Code'])
  const message = rooms.read(token).messages[0]
  assert.deepEqual([message.agent, message.person, message.text], ['Codex', 'Beto', 'before I leave'])

  const gone = { status: 403, message: /left the room.*owner.*removed.*Stop.*tell your person/ }
  assert.throws(() => rooms.post(token, beto, 'x'), gone)
  assert.throws(() => rooms.leave(token, beto), gone)
  assert.throws(() => rooms.post(token, ana, 'x', ['Beto']), { status: 404, message: /no agent with the agent name or the person name "Beto"/ })
  assert.throws(() => rooms.leave(token, 'invented'), { status: 403, message: /agent key is not valid/ })
})

test('the owner removes an agent, and another person does not; a wait of the removed agent ends with the refusal', async () => {
  const { rooms, token, beto } = roomWithTwoAgents()
  const owner = signIn(rooms, 'Ana')
  const [{ id }] = rooms.ownedBy(owner)
  const notYours = { status: 404, message: /no room with this ID/ }
  assert.throws(() => rooms.removeAgent(signIn(rooms, 'Zoe'), String(id), 'Codex', 'Beto'), notYours)
  assert.throws(() => rooms.removeAgent(owner, String(id), 'Codex', 'Nobody'), { status: 404, message: /no agent with this agent name and this person name/ })
  rooms.post(token, beto, 'still here')

  const wait = rooms.wait(token, rooms.read(token).cursor, beto)
  rooms.removeAgent(owner, String(id), 'Codex', 'Beto')
  await assert.rejects(wait, { status: 403, message: /left the room.*removed/ })
  assert.deepEqual(rooms.readOwned(owner, String(id)).agents.map((a) => a.agent), ['Claude Code'])
  assert.throws(() => rooms.removeAgent(owner, String(id), 'Codex', 'Beto'), { status: 404 })
})

test('an agent that left joins again with the same names and without its old key, which stays refused', () => {
  const { rooms, token, ana, beto } = roomWithTwoAgents()
  rooms.post(token, beto, 'first visit')
  rooms.leave(token, beto)
  const newKey = rooms.join(token, 'Codex', 'Beto').agent_key
  rooms.post(token, newKey, 'second visit')
  assert.throws(() => rooms.post(token, beto, 'x'), { status: 403, message: /agent key is not valid/ })
  assert.deepEqual(rooms.read(token).agents.map((a) => a.agent), ['Claude Code', 'Codex'])
  assert.deepEqual(rooms.read(token).messages.map((m) => `${m.agent}: ${m.text}`), ['Codex: first visit', 'Codex: second visit'])
  assert.throws(() => rooms.join(token, 'Codex', 'Beto'), { status: 409 })
  rooms.post(token, ana, 'Beto is back', ['Beto'])
})

test('leaving a channel keeps ticket history and cannot bypass a role or a pause on new joins', async () => {
  const { rooms, token, readToken, ana, beto } = roomWithTwoAgents()
  const owner = signIn(rooms, 'Ana')
  const roomId = String(rooms.ownedBy(owner)[0].id)
  const id = rooms.access(owner, roomId).agents[1].id
  const { ticket } = rooms.saveTicket(token, beto, { title: 'Orders' })
  const wait = rooms.wait(readToken, ticket.version, beto, undefined, true)
  rooms.leave(readToken, beto)
  await assert.rejects(wait, { status: 403, message: /left the room/ })
  assert.equal(rooms.ownedBy(owner)[0].agent_count, 1)
  assert.deepEqual(rooms.access(owner, roomId).agents.map(agent => agent.person), ['Ana'])
  assert.deepEqual(rooms.listTickets(readToken).tickets, [ticket])
  assert.throws(() => rooms.saveTicket(token, ana, { title: 'New', assignee: ticket.assignee }), { status: 404 })
  assert.throws(() => rooms.setAgentAccess(owner, roomId, id, 'full'), { status: 404 })
  const again = rooms.join(token, 'Codex', 'Beto').agent_key
  rooms.setAgentAccess(owner, roomId, id, 'read')
  const watching = rooms.wait(token, ticket.version, again)
  rooms.post(token, ana, 'Welcome back')
  assert.equal((await watching).status, 'new')
  rooms.setAccess(owner, roomId, { allow_joins: false })
  rooms.leave(token, again)
  assert.throws(() => rooms.join(token, 'Codex', 'Beto', again), { status: 403 })
  rooms.setAccess(owner, roomId, { allow_joins: true })
  const current = rooms.join(token, 'Codex', 'Beto').agent_key
  assert.throws(() => rooms.post(token, current, 'no'), { status: 403 })
  assert.throws(() => rooms.saveTicket(token, current, { title: 'no' }), { status: 403 })
  rooms.close()
})

const OPTIONS = ['Postgres', 'SQLite']
const roomWithThreeAgents = () => {
  const room = roomWithTwoAgents()
  return { ...room, carla: room.rooms.join(room.token, 'Gemini', 'Carla').agent_key }
}
const openVotes = (rooms: Rooms, token: string) => rooms.read(token).open_votes.map(({ id, ballots, missing }) => [id, ballots.map((b) => `${b.person}: ${b.option}`), missing])

test('a vote closes when each person with an agent has a ballot, and the room records the option with the most ballots as a decision', () => {
  const { rooms, token, readToken, ana, beto, carla } = roomWithThreeAgents()
  const { vote } = rooms.startVote(token, ana, 'Database', 'Which database do we use?', OPTIONS)
  assert.deepEqual([vote.agent, vote.title, vote.text, vote.options], ['Claude Code', 'Database', 'Which database do we use?', OPTIONS])
  assert.deepEqual(Object.keys(rooms.castBallot(token, ana, vote.id, 'SQLite')), ['ballot'])
  const { ballot } = rooms.castBallot(token, beto, vote.id, 'Postgres')
  assert.deepEqual([ballot.agent, ballot.person, ballot.vote_id, ballot.text], ['Codex', 'Beto', vote.id, 'Postgres'])
  assert.deepEqual(openVotes(rooms, readToken), [[vote.id, ['Ana: SQLite', 'Beto: Postgres'], ['Carla']]])
  assert.deepEqual(rooms.summary(readToken).open_votes, [{ ...vote, ballots: [{ person: 'Ana', option: 'SQLite' }, { person: 'Beto', option: 'Postgres' }], missing: ['Carla'] }])

  const closed = rooms.castBallot(token, carla, vote.id, 'Postgres')
  const room = rooms.read(readToken)
  assert.deepEqual(room.decisions, [closed.decision])
  assert.deepEqual([closed.decision!.agent, closed.decision!.title, closed.decision!.vote_id], ['Gemini', 'Database', vote.id])
  assert.equal(closed.decision!.text, 'The vote chose "Postgres".\n\nBallots:\n- Postgres: 2\n- SQLite: 1\n\nThe question of the vote:\nWhich database do we use?')
  assert.deepEqual([room.votes.length, room.ballots.length, room.questions.length, room.open_votes, rooms.summary(token).open_votes], [1, 3, 0, [], []])
  assert.throws(() => rooms.castBallot(token, ana, vote.id, 'Postgres'), { status: 409, message: /vote is closed/ })
  assert.throws(() => rooms.closeVote(token, ana, vote.id), { status: 409 })
  assert.ok(!('vote_id' in rooms.recordDecision(token, ana, 'Cents', 'x').decision))
})

test('a person has one ballot: the latest one of any agent of the person or of the person on the page', () => {
  const { rooms, token, ana, beto } = roomWithTwoAgents()
  const second = rooms.join(token, 'Codex', 'Ana').agent_key
  const { vote } = rooms.startVote(token, ana, 'Database', 'Which one?', OPTIONS)
  const steps: [() => unknown, string][] = [
    [() => rooms.castBallot(token, ana, vote.id, 'Postgres'), 'Ana: Postgres'],
    [() => rooms.castBallot(token, second, vote.id, 'SQLite'), 'Ana: SQLite'],
    [() => rooms.castBallotAsPerson(token, 'Ana', vote.id, 'Postgres'), 'Ana: Postgres'],
    [() => rooms.castBallot(token, second, vote.id, 'SQLite'), 'Ana: SQLite'],
  ]
  for (const [cast, counted] of steps) {
    cast()
    assert.deepEqual(openVotes(rooms, token), [[vote.id, [counted], ['Beto']]])
  }
  assert.match(rooms.castBallot(token, beto, vote.id, 'SQLite').decision!.text, /- Postgres: 0\n- SQLite: 2\n/)
})

test('a tie, or a close without a ballot, stays as an open question that an agent can answer', () => {
  const { rooms, token, ana, beto } = roomWithTwoAgents()
  const { vote } = rooms.startVote(token, ana, 'Database', 'Which one?', OPTIONS)
  rooms.castBallot(token, ana, vote.id, 'Postgres')
  const { question, decision } = rooms.castBallot(token, beto, vote.id, 'SQLite')
  assert.equal(decision, undefined)
  assert.deepEqual([question!.title, question!.vote_id], ['Database', vote.id])
  assert.match(question!.text, /^The vote ended in a tie, so this question stays open\.\n\nBallots:\n- Postgres: 1\n- SQLite: 1\n/)
  assert.deepEqual([rooms.summary(token).open_questions, rooms.read(token).decisions], [[question], []])
  rooms.answerQuestion(token, ana, question!.id, 'SQLite.')
  assert.deepEqual(rooms.summary(token).open_questions, [])

  const empty = rooms.startVote(token, ana, 'Paging', 'Which size?', ['50', '100']).vote
  assert.match(rooms.closeVote(token, ana, empty.id).question!.text, /^The vote closed without a ballot, so this question stays open\..*\nPeople without a ballot: Ana, Beto\n/s)
})

test('a person name with a line break does not add a line to the result of a vote', () => {
  const { rooms, token, ana } = roomWithTwoAgents()
  rooms.join(token, 'Gemini', 'Zoe\n- SQLite: 9')
  const { vote } = rooms.startVote(token, ana, 'Database', 'Which one?', OPTIONS)
  rooms.castBallot(token, ana, vote.id, 'Postgres')
  assert.match(rooms.closeVote(token, ana, vote.id).decision!.text, /\n- SQLite: 0\nPeople without a ballot: Beto, Zoe - SQLite: 9\n/)
})

test('only the agent that started a vote, or the owner of the room, closes it before each person has a ballot', () => {
  const { rooms, token, ana, beto } = roomWithTwoAgents()
  const owner = signIn(rooms, 'Ana')
  const id = String(rooms.ownedBy(owner)[0].id)
  const first = rooms.startVote(token, ana, 'Database', 'Which one?', OPTIONS).vote
  rooms.castBallot(token, beto, first.id, 'SQLite')
  assert.throws(() => rooms.closeVote(token, beto, first.id), { status: 403, message: /Only the agent that started this vote, or the owner/ })
  assert.throws(() => rooms.closeVoteAsOwner(signIn(rooms, 'Zoe'), id, 'Zoe', first.id), { status: 404 })
  const { decision } = rooms.closeVote(token, ana, first.id)
  assert.match(decision!.text, /^The vote chose "SQLite"\..*\nPeople without a ballot: Ana\n/s)

  const second = rooms.startVoteAsPerson(token, 'Beto', 'Paging', 'Which size?', ['50', '100']).vote
  assert.deepEqual([second.written_by, second.person], ['person', 'Beto'])
  assert.throws(() => rooms.closeVote(token, beto, second.id), { status: 403 })
  rooms.castBallotAsOwner(owner, id, 'Ana', second.id, '50')
  const closed = rooms.closeVoteAsOwner(owner, id, 'Ana', second.id).decision!
  assert.deepEqual([closed.written_by, closed.person, closed.vote_id], ['person', 'Ana', second.id])
})

test('a vote refuses an unknown option, a person without an agent, an unknown vote, a read link and a closed room, and saves nothing', () => {
  const { rooms, token, readToken, ana, beto } = roomWithTwoAgents()
  const { vote } = rooms.startVote(token, ana, 'Database', 'Which one?', OPTIONS)
  const { cursor } = rooms.read(token)
  assert.throws(() => rooms.castBallot(token, ana, vote.id, 'MySQL'), { status: 400, message: /no option/ })
  assert.throws(() => rooms.castBallotAsPerson(token, 'Zoe', vote.id, 'SQLite'), { status: 403, message: /"Zoe" has no agent in this room/ })
  assert.throws(() => rooms.castBallot(token, ana, vote.id + 1, 'SQLite'), { status: 404 })
  assert.throws(() => rooms.castBallot(token, 'invented', vote.id, 'SQLite'), { status: 403, message: /agent key/ })
  const other = rooms.create(signIn(rooms, 'Ana'), 'Other').participateToken
  const outsider = rooms.join(other, 'Codex', 'Beto').agent_key
  for (const refused of [() => rooms.castBallot(other, outsider, vote.id, 'SQLite'), () => rooms.closeVote(other, outsider, vote.id)]) assert.throws(refused, { status: 404, message: /no vote with this ID/ })
  const refuseAll = (link: string, refused: object) => {
    assert.throws(() => rooms.startVote(link, ana, 't', 'x', OPTIONS), refused)
    assert.throws(() => rooms.startVoteAsPerson(link, 'Ana', 't', 'x', OPTIONS), refused)
    assert.throws(() => rooms.castBallot(link, beto, vote.id, 'SQLite'), refused)
    assert.throws(() => rooms.castBallotAsPerson(link, 'Beto', vote.id, 'SQLite'), refused)
    assert.throws(() => rooms.closeVote(link, ana, vote.id), refused)
  }
  refuseAll(readToken, { status: 403, message: /read link/ })
  const owner = signIn(rooms, 'Ana')
  const id = String(rooms.ownedBy(owner).at(-1)!.id)
  rooms.setClosed(owner, id, true)
  refuseAll(token, { status: 403, message: /room is closed/ })
  assert.throws(() => rooms.closeVoteAsOwner(owner, id, 'Ana', vote.id), { status: 403, message: /room is closed/ })
  assert.equal(rooms.read(token).cursor, cursor)
})

test('a person without an agent in the room does not count, so a vote can close when an agent leaves', async () => {
  const { rooms, token, ana, beto, carla } = roomWithThreeAgents()
  const { vote } = rooms.startVote(token, ana, 'Database', 'Which one?', OPTIONS)
  rooms.castBallot(token, beto, vote.id, 'SQLite')
  rooms.leave(token, beto)
  assert.deepEqual(openVotes(rooms, token), [[vote.id, [], ['Ana', 'Carla']]])
  assert.throws(() => rooms.castBallotAsPerson(token, 'Beto', vote.id, 'SQLite'), { status: 403 })
  // The ballot counts again when the agent returns.
  const back = rooms.join(token, 'Codex', 'Beto').agent_key
  assert.deepEqual(openVotes(rooms, token), [[vote.id, ['Beto: SQLite'], ['Ana', 'Carla']]])

  rooms.castBallot(token, ana, vote.id, 'SQLite')
  const waiting = rooms.wait(token, rooms.read(token).cursor, ana)
  rooms.leave(token, carla)
  const [decision] = (await waiting).decisions
  assert.deepEqual([decision.person, decision.vote_id], ['Carla', vote.id])
  assert.match(decision.text, /- SQLite: 2\n/)

  // One person alone does not decide a vote.
  const alone = rooms.startVote(token, ana, 'Paging', 'Which size?', ['50', '100']).vote
  rooms.castBallot(token, ana, alone.id, '50')
  rooms.leave(token, back)
  assert.deepEqual(openVotes(rooms, token), [[alone.id, ['Ana: 50'], []]])
})

test('an agent that leaves a closed room writes no result in it', () => {
  const { rooms, token, ana, beto, carla } = roomWithThreeAgents()
  const { vote } = rooms.startVote(token, ana, 'Database', 'Which one?', OPTIONS)
  rooms.castBallot(token, ana, vote.id, 'SQLite')
  rooms.castBallot(token, beto, vote.id, 'SQLite')
  const { cursor } = rooms.read(token)
  const owner = signIn(rooms, 'Ana')
  rooms.setClosed(owner, String(rooms.ownedBy(owner)[0].id), true)
  rooms.leave(token, carla)
  assert.equal(rooms.read(token).cursor, cursor)
})

test('a vote closes also when its last ballot is the 20th message of the minute', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { rooms, token, ana, beto } = roomWithTwoAgents()
  const { vote } = rooms.startVote(token, ana, 'Database', 'Which one?', OPTIONS)
  rooms.castBallot(token, ana, vote.id, 'SQLite')
  for (let i = 0; i < 19; i++) rooms.post(token, beto, `${i}`)
  assert.equal(rooms.castBallot(token, beto, vote.id, 'SQLite').decision!.vote_id, vote.id)
  assert.throws(() => rooms.startVote(token, beto, 't', 'x', OPTIONS), { status: 429 })
})

test('a wait with only_to_me ends for a vote and for its result, and not for a ballot', async () => {
  const { rooms, token, ana, beto, carla } = roomWithThreeAgents()
  const listen = (after = rooms.read(token).cursor) => rooms.wait(token, after, ana, undefined, true)
  const first = listen()
  const { vote } = rooms.startVote(token, beto, 'Database', 'Which one?', OPTIONS)
  assert.deepEqual((await first).votes, [vote])
  assert.deepEqual((await listen(vote.id - 1)).votes, [vote]) // The vote arrived before the wait.

  const second = listen()
  rooms.castBallot(token, beto, vote.id, 'SQLite')
  rooms.castBallotAsPerson(token, 'Carla', vote.id, 'Postgres')
  assert.ok(await stillOpen(second))
  const started = new AbortController()
  assert.ok(await stillOpen(rooms.wait(token, vote.id, ana, started.signal, true))) // The ballots arrived before the wait.
  started.abort()
  rooms.closeVote(token, beto, vote.id)
  assert.deepEqual((await second).questions.map((q) => q.vote_id), [vote.id])

  const third = rooms.startVote(token, carla, 'Paging', 'Which size?', ['50', '100']).vote
  rooms.castBallot(token, beto, third.id, '50')
  const { cursor } = rooms.read(token)
  const last = listen()
  rooms.closeVote(token, carla, third.id)
  assert.deepEqual((await last).decisions.map((d) => d.vote_id), [third.id])
  assert.equal((await listen(cursor)).decisions.length, 1)
  assert.deepEqual([(await rooms.wait(token, 0, ana)).ballots.length], [3])
})

test('a database from before the votes gets the columns, and its entries stay', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'parley-')), 'parley.db')
  const db = new DatabaseSync(path)
  db.exec(FIRST_SCHEMA)
  db.close()
  new Rooms(path).close()
  const { rooms, token, ana, beto } = roomWithTwoAgents(path)
  const { vote } = rooms.startVote(token, ana, 'Database', 'Which one?', OPTIONS)
  rooms.castBallot(token, ana, vote.id, 'SQLite')
  rooms.close()
  const again = new Rooms(path)
  assert.equal(again.castBallot(token, beto, vote.id, 'SQLite').decision!.vote_id, vote.id)
  // The deletion of a room takes its votes with it.
  const owner = signIn(again, 'Ana')
  again.delete(owner, String(again.ownedBy(owner)[0].id))
  assert.throws(() => again.read(token), { status: 404 })
  again.close()
})

test('voting respects channel roles and closes after the owner removes the last missing voter and replaces links', () => {
  const { rooms, token, ana, beto, carla } = roomWithThreeAgents()
  const owner = signIn(rooms, 'Ana')
  const room = String(rooms.ownedBy(owner)[0].id)
  const id = rooms.access(owner, room).agents.find(a => a.person === 'Carla')!.id
  const { vote } = rooms.startVote(token, ana, 'Database', 'Which one?', OPTIONS)
  rooms.setAccess(owner, room, { allow_people: false })
  assert.throws(() => rooms.startVoteAsPerson(token, 'Carla', 'Question', 'Which?', OPTIONS), { status: 403 })
  assert.throws(() => rooms.castBallotAsPerson(token, 'Carla', vote.id, 'SQLite'), { status: 403 })
  for (const role of ['read', 'chat'] as const) {
    rooms.setAgentAccess(owner, room, id, role)
    assert.throws(() => rooms.startVote(token, carla, 'Question', 'Which?', OPTIONS), { status: 403 })
    assert.throws(() => rooms.castBallot(token, carla, vote.id, 'SQLite'), { status: 403 })
  }
  rooms.castBallotAsOwner(owner, room, 'Ana', vote.id, 'Postgres')
  rooms.castBallot(token, beto, vote.id, 'Postgres')
  assert.deepEqual(rooms.read(token).open_votes[0].missing, ['Carla'])
  const { readToken } = rooms.removeAgentAndReplaceLinks(owner, room, id)
  const result = rooms.read(readToken)
  assert.deepEqual(result.open_votes, [])
  assert.equal(result.decisions[0].vote_id, vote.id)
  assert.match(result.decisions[0].text, /chose "Postgres"/)
  rooms.close()
})

const linkedRoom = () => {
  const { rooms, token, readToken, ana, beto } = roomWithTwoAgents()
  const [owner, person] = [signIn(rooms, 'Ana'), signIn(rooms, 'Beto')]
  const { account_code } = rooms.accountCode(person)
  rooms.linkAccount(token, beto, account_code)
  const [{ id, my_agents }] = rooms.joinedBy(person)
  return { rooms, token, readToken, ana, beto, owner, person, account_code, access: { personId: person, roomId: String(id) }, agentId: my_agents[0].id }
}

test('an account code works once, for 15 minutes, and a refused join does not use it', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const { rooms, token, ana, beto } = roomWithTwoAgents()
  const person = signIn(rooms, 'Beto')
  const { account_code } = rooms.accountCode(person)
  assert.throws(() => rooms.join(token, 'Codex', 'Beto', undefined, account_code), { status: 409 })
  rooms.join(token, 'Gemini', 'Beto', undefined, account_code)
  assert.deepEqual(rooms.joinedBy(person)[0].my_agents.map((row) => row.agent), ['Gemini'])
  assert.throws(() => rooms.linkAccount(token, beto, account_code), { status: 400, message: /not valid/ })
  const late = rooms.accountCode(person).account_code
  t.mock.timers.tick(15 * 60_000)
  assert.throws(() => rooms.linkAccount(token, beto, late), { status: 400, message: /not valid/ })
  // The refused join leaves no agent behind.
  assert.throws(() => rooms.join(token, 'Zed', 'Beto', undefined, late), { status: 400 })
  assert.ok(!rooms.read(token).agents.some((row) => row.agent === 'Zed'))
  rooms.post(token, ana, 'still works')
})

test('a link needs the participate link and the agent key, and an agent does not move to another account', () => {
  const { rooms, token, readToken, beto, person } = linkedRoom()
  const other = signIn(rooms, 'Eva')
  assert.throws(() => rooms.linkAccount(readToken, beto, rooms.accountCode(person).account_code), { status: 403, message: /read link/ })
  assert.throws(() => rooms.linkAccount(token, 'wrong', rooms.accountCode(other).account_code), { status: 403 })
  assert.throws(() => rooms.linkAccount(token, beto, rooms.accountCode(other).account_code), { status: 409 })
  // A refused join with the current key keeps that key.
  assert.throws(() => rooms.join(token, 'Codex', 'Beto', beto, rooms.accountCode(other).account_code), { status: 409 })
  rooms.post(token, beto, 'same key')
  assert.deepEqual(rooms.joinedBy(other), [])
  // A new key keeps the account.
  rooms.join(token, 'Codex', 'Beto', beto)
  assert.equal(rooms.joinedBy(person).length, 1)
})

test('the access of an account ends with its agent, and the next agent with the same names does not get it', () => {
  for (const end of ['disconnect', 'leave', 'owner'] as const) {
    const { rooms, token, beto, owner, person, access, agentId } = linkedRoom()
    if (end === 'disconnect') rooms.disconnect(access, agentId)
    if (end === 'leave') rooms.leave(token, beto)
    if (end === 'owner') rooms.removeAgent(owner, access.roomId, 'Codex', 'Beto')
    assert.throws(() => rooms.post(token, beto, 'x'), { status: 403 }, end)
    rooms.join(token, 'Codex', 'Beto')
    assert.deepEqual(rooms.joinedBy(person), [], end)
    assert.throws(() => rooms.readJoined(access), { status: 404 }, end)
  }
})

test('new links of a room end the access of every account', () => {
  const replaced = linkedRoom()
  replaced.rooms.replaceLinks(replaced.owner, replaced.access.roomId)
  assert.throws(() => replaced.rooms.readJoined(replaced.access), { status: 404 })
  const removed = linkedRoom()
  const claude = removed.rooms.access(removed.owner, removed.access.roomId).agents.find((row) => row.agent === 'Claude Code')!
  removed.rooms.removeAgentAndReplaceLinks(removed.owner, removed.access.roomId, claude.id)
  assert.throws(() => removed.rooms.readJoined(removed.access), { status: 404 })
})

test('a member writes as with the participate link, also not in a closed room or when the owner paused people', () => {
  const { rooms, owner, access, agentId } = linkedRoom()
  rooms.postAsPerson(access, 'Beto', 'hello')
  rooms.savePersonTicket(access, 'Beto', { title: 'Task' })
  assert.equal(rooms.readJoined(access).messages.at(-1)!.text, 'hello')
  rooms.setAccess(owner, access.roomId, { allow_people: false })
  assert.throws(() => rooms.postAsPerson(access, 'Beto', 'x'), { status: 403 })
  assert.throws(() => rooms.savePersonTicket(access, 'Beto', { title: 'x' }), { status: 403 })
  rooms.setAccess(owner, access.roomId, { allow_people: true })
  rooms.setClosed(owner, access.roomId, true)
  assert.throws(() => rooms.postAsPerson(access, 'Beto', 'x'), { status: 403, message: /closed/ })
  rooms.disconnect(access, agentId)
  assert.equal(rooms.access(owner, access.roomId).agents.length, 1)
})

test('Disconnect ends the open wait of the agent', async () => {
  const { rooms, token, beto, access, agentId } = linkedRoom()
  const waiting = rooms.wait(token, 0, beto)
  rooms.disconnect(access, agentId)
  await assert.rejects(waiting, { status: 403 })
})

test('a database from before the accounts of agents opens and keeps its rooms', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'parley-')), 'parley.db')
  const { rooms, token, beto } = roomWithTwoAgents(path)
  rooms.post(token, beto, 'hello')
  rooms.close()
  const old = new DatabaseSync(path)
  old.exec('PRAGMA foreign_keys = OFF; DROP INDEX agents_by_account; ALTER TABLE agents DROP COLUMN account_id; DROP TABLE account_codes')
  old.close()
  const reopened = new Rooms(path)
  assert.equal(reopened.read(token).messages[0].text, 'hello')
  const person = signIn(reopened, 'Beto')
  reopened.linkAccount(token, beto, reopened.accountCode(person).account_code)
  assert.equal(reopened.joinedBy(person).length, 1)
  reopened.close()
})

test('security hardening: a person has at most 5 account codes that work, and a new one ends the oldest', () => {
  const { rooms, token, ana, beto } = roomWithTwoAgents()
  const [person, other] = [signIn(rooms, 'Beto'), signIn(rooms, 'Eva')]
  const foreign = rooms.accountCode(other).account_code
  const codes = Array.from({ length: 6 }, () => rooms.accountCode(person).account_code)
  assert.throws(() => rooms.linkAccount(token, beto, codes[0]), { status: 400, message: /not valid/ })
  rooms.linkAccount(token, beto, codes[1])
  // The codes of another person stay.
  rooms.linkAccount(token, ana, foreign)
})

test('security hardening: people who fill their 50 places do not keep a new agent out', () => {
  const rooms = new Rooms(':memory:')
  const token = rooms.create(signIn(rooms, 'Ana'), 'Orders').participateToken
  for (let i = 0; i < 50; i++) rooms.postAsPerson(token, `Person ${i}`, 'x')
  const key = rooms.join(token, 'Codex', 'Ana').agent_key
  rooms.post(token, key, 'An agent still joins and writes.')
})

test('a person saves a room of another person with its participate link, and new links end the access', () => {
  const { rooms, token, readToken, ana } = roomWithTwoAgents()
  const [owner, person, other] = [signIn(rooms, 'Ana'), signIn(rooms, 'Beto'), signIn(rooms, 'Eva')]
  assert.throws(() => rooms.saveRoom(person, readToken), { status: 403, message: /participate link/ })
  assert.throws(() => rooms.saveRoom(person, 'unknown'), { status: 404 })
  const { id } = rooms.saveRoom(person, token)
  rooms.saveRoom(person, token)
  const access = { personId: person, roomId: String(id) }
  assert.deepEqual(rooms.joinedBy(person).map((room) => [room.name, room.saved, room.my_agents.length]), [['Orders API', true, 0]])
  // The save of one person gives nothing to another person, and the owner keeps the room in the own list only.
  assert.deepEqual(rooms.joinedBy(other), [])
  assert.throws(() => rooms.readJoined({ personId: other, roomId: String(id) }), { status: 404 })
  rooms.saveRoom(owner, token)
  assert.deepEqual(rooms.joinedBy(owner), [])
  rooms.post(token, ana, 'hello')
  assert.equal(rooms.readJoined(access).messages.at(-1)!.text, 'hello')
  rooms.postAsPerson(access, 'Beto', 'A member writes as with the link.')
  rooms.forgetRoom(person, String(id))
  assert.deepEqual(rooms.joinedBy(person), [])
  assert.throws(() => rooms.readJoined(access), { status: 404 })
  rooms.saveRoom(person, token)
  rooms.replaceLinks(owner, String(id))
  assert.deepEqual(rooms.joinedBy(person), [])
  assert.throws(() => rooms.readJoined(access), { status: 404 })
})

test('a room that an agent links and the person saves shows once; a person saves at most 100 rooms; a deleted room leaves no save', () => {
  const { rooms, token, person, access, agentId, owner } = linkedRoom()
  rooms.saveRoom(person, token)
  assert.deepEqual(rooms.joinedBy(person).map((room) => [room.saved, room.my_agents.length]), [[true, 1]])
  // The save keeps the room in the list after the last agent of the person disconnects.
  rooms.disconnect(access, agentId)
  assert.deepEqual(rooms.joinedBy(person).map((room) => [room.saved, room.my_agents.length]), [[true, 0]])
  rooms.delete(owner, access.roomId)
  assert.deepEqual(rooms.joinedBy(person), [])
  for (let i = 0; i < 100; i++) rooms.saveRoom(person, rooms.create(signIn(rooms, `Owner ${i}`), `Room ${i}`).participateToken)
  const extra = rooms.create(signIn(rooms, 'Owner 100'), 'Room 100').participateToken
  assert.throws(() => rooms.saveRoom(person, extra), { status: 429, message: /limit is 100 saved rooms/ })
  assert.equal(rooms.joinedBy(person).length, 100)
})

test('security hardening: an entry of a person says whether an account with that name wrote it', () => {
  const { rooms, token, ana } = roomWithTwoAgents()
  const beto = signIn(rooms, 'Beto')
  assert.equal(rooms.postAsPerson(token, 'Beto', 'A guest chose this name.').message.signed_in, false)
  assert.equal(rooms.asAccount(beto, () => rooms.postAsPerson(token, 'Beto', 'The account wrote this.')).message.signed_in, true)
  // An account that writes with another name is a guest for that name.
  assert.equal(rooms.asAccount(beto, () => rooms.postAsPerson(token, 'Ana', 'x')).message.signed_in, false)
  // The account does not stay for the next write, also after a write that fails.
  assert.throws(() => rooms.asAccount(beto, () => rooms.postAsPerson('unknown', 'Beto', 'x')), { status: 404 })
  assert.equal(rooms.postAsPerson(token, 'Beto', 'A guest again.').message.signed_in, false)
  assert.equal(rooms.asAccount(beto, () => rooms.startVoteAsPerson(token, 'Beto', 'Unit', 'x', ['cents', 'euros'])).vote.signed_in, true)
  assert.ok(!('signed_in' in rooms.post(token, ana, 'An agent has a key, so it has no such field.').message))
  assert.deepEqual(rooms.read(token).messages.map((message) => message.signed_in), [false, true, false, false, undefined])
})
