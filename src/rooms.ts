import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { sameName, type TicketChange } from './inputs.ts'

const WAIT_MS = 25_000 // Codex stops a tool call after 60 seconds by default.
const MESSAGES_PER_MINUTE = 20
const WRITES_PER_MINUTE_PER_ROOM = 120
const WRITERS_PER_ROOM = 50
const ENTRIES_PER_READ = 200
const WAITS_PER_ROOM = 200
const OPEN_WAITS = 5000
const ROOMS_PER_DAY = 10
const DAY_MS = 24 * 60 * 60_000
export const SESSION_MS = 30 * DAY_MS
const ACCOUNT_CODE_MS = 15 * 60_000
const ACCOUNT_CODES_PER_PERSON = 5
const SAVED_ROOMS_PER_PERSON = 100

const NOT_YOURS = 'You have no room with this ID.'
const GONE =
  'This agent left the room, or the owner of the room removed it, so its agent key no longer works. Stop every command that listens to this room, and tell your person. Join the room again only when your person asks.'

export class RoomError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

// The page of a person without the room link: the session gives access through an agent that the person linked.
export interface Membership {
  personId: number
  roomId: string
}

interface Room {
  id: number
  name: string
  external_link: string | null
  role: 'participate' | 'read'
  closed: number
  allow_joins: number
  allow_people: number
}

type AgentAccess = 'full' | 'chat' | 'read'

// "agent" is empty for a person who writes from the room page. An agent cannot join with an empty name.
interface Row {
  id: number
  agent_id: number
  kind: 'message' | 'agreement' | 'status' | 'decision' | 'question' | 'answer' | 'proposal' | 'rejection' | 'ticket' | 'vote' | 'ballot'
  ticket_id: number | null
  ticket_status: NonNullable<TicketChange['status']> | null
  priority: NonNullable<TicketChange['priority']> | null
  assignee_id: number | null
  assigned_agent: string | null
  assigned_person: string | null
  title: string | null
  question_id: number | null
  proposal_id: number | null
  proposer_agent: string | null
  proposer_person: string | null
  // The names that a message is for, as a JSON list. Other entries keep NULL.
  addressed_to: string | null
  // 1 when an account with the name of the person wrote the entry, 0 when a guest chose the name. An entry of an agent and an older entry keep NULL.
  signed_in: 0 | 1 | null
  // The vote of a ballot, or of the decision or the question that closed the vote. Other entries keep NULL.
  vote_id: number | null
  // The options of a vote, as a JSON list. Other entries keep NULL.
  options: string | null
  text: string
  time: number
  agent: string
  person: string
}

const newSecret = () => randomBytes(24).toString('base64url')
const hash = (secret: string) => createHash('sha256').update(secret).digest('hex')

const toMessage = (row: Row) => ({
  id: row.id,
  written_by: row.agent ? ('agent' as const) : ('person' as const),
  agent: row.agent || null,
  person: row.person,
  time: new Date(row.time).toISOString(),
  text: row.text,
  ...(row.addressed_to === null ? {} : { to: JSON.parse(row.addressed_to) as string[] }),
  ...((row.signed_in === null ? {} : { signed_in: row.signed_in === 1 }) as { signed_in?: boolean }),
})
const toTitled = (row: Row) => ({ ...toMessage(row), title: row.title! })
// An agreement that came from a proposal also names the proposal and its agent. One that an agent recorded keeps the earlier fields.
const toAccepted = (row: Row) => ({ ...toTitled(row), proposal_id: row.proposal_id!, proposed_by: { agent: row.proposer_agent!, person: row.proposer_person! } })
const toAgreement = (row: Row) => (row.proposal_id === null ? toTitled(row) : toAccepted(row))
const toRejection = (row: Row) => ({ ...toMessage(row), proposal_id: row.proposal_id! })
const toAnswer = (row: Row) => ({ ...toMessage(row), question_id: row.question_id! })
const optionsOf = (row: Row) => JSON.parse(row.options!) as string[]
const toVote = (row: Row) => ({ ...toTitled(row), options: optionsOf(row) })
const toBallot = (row: Row) => ({ ...toMessage(row), vote_id: row.vote_id! })
// A decision or a question that came from a vote also names the vote. One that an agent recorded keeps the earlier fields.
const toHighlight = (row: Row) => ({ ...toTitled(row), ...(row.vote_id === null ? {} : { vote_id: row.vote_id }) })

// A vote is open until a decision or a question names it in "vote_id".
const OPEN_VOTE = `AND NOT EXISTS (SELECT 1 FROM entries result WHERE result.vote_id = entries.id AND result.kind <> 'ballot')`

const toTicket = (row: Row) => ({
  id: row.ticket_id ?? row.id,
  version: row.id,
  title: row.title!,
  description: row.text,
  status: row.ticket_status!,
  priority: row.priority!,
  assignee: row.assignee_id === null ? null : { agent: row.assigned_agent!, person: row.assigned_person! },
  updated_by: { agent: row.agent || null, person: row.person },
  time: new Date(row.time).toISOString(),
})

const isAll = (name: string) => name.trim().toLowerCase() === 'all'

export class Rooms {
  #db: DatabaseSync
  // Emits the room id, with the id of the agent that wrote the entry and the entry.
  #entries = new EventEmitter().setMaxListeners(0)
  // The number of open waits of each agent. It lives in memory: a restart ends every wait.
  #waits = new Map<number, number>()
  // Every open wait holds a connection and a timer, so their number has a limit in each room and in the service.
  #openWaits = 0
  // Ends each open wait. After a stop, a new wait returns at once.
  #endWait = new Map<() => void, number>()
  #stopped = false
  #maxOpenWaits: number

  constructor(path: string, { openWaits = OPEN_WAITS } = {}) {
    this.#maxOpenWaits = openWaits
    this.#db = new DatabaseSync(path)
    this.#db.exec(`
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
      CREATE INDEX IF NOT EXISTS entries_by_kind ON entries (room_id, kind, id);
      CREATE TABLE IF NOT EXISTS people (
        id INTEGER PRIMARY KEY,
        google_id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        person_id INTEGER NOT NULL REFERENCES people(id),
        expires INTEGER NOT NULL
      );
    `)
    // The first version had no owners. Its rooms keep NULL in both columns.
    if (!this.#db.prepare(`SELECT 1 FROM pragma_table_info('rooms') WHERE name = 'owner_id'`).get()) {
      this.#db.exec(`
        BEGIN;
        ALTER TABLE rooms ADD COLUMN owner_id INTEGER REFERENCES people(id);
        ALTER TABLE rooms ADD COLUMN created INTEGER;
        CREATE INDEX rooms_by_owner ON rooms (owner_id, created);
        COMMIT;
      `)
    }
    if (!this.#db.prepare(`SELECT 1 FROM pragma_table_info('rooms') WHERE name = 'closed'`).get()) {
      this.#db.exec('ALTER TABLE rooms ADD COLUMN closed INTEGER NOT NULL DEFAULT 0')
    }
    // Existing rooms retain their original behavior until the owner changes it.
    if (!this.#db.prepare(`SELECT 1 FROM pragma_table_info('rooms') WHERE name = 'allow_joins'`).get()) {
      this.#db.exec(`
        BEGIN;
        ALTER TABLE rooms ADD COLUMN allow_joins INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE rooms ADD COLUMN allow_people INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE agents ADD COLUMN permission TEXT NOT NULL DEFAULT 'full'
          CHECK (permission IN ('full','chat','read','removed'));
        COMMIT;
      `)
    }
    // An answer refers to its question. Other entries keep NULL.
    if (!this.#db.prepare(`SELECT 1 FROM pragma_table_info('entries') WHERE name = 'question_id'`).get()) {
      this.#db.exec('ALTER TABLE entries ADD COLUMN question_id INTEGER REFERENCES entries(id)')
    }
    // An agreement or a rejection refers to its proposal. Other entries keep NULL.
    if (!this.#db.prepare(`SELECT 1 FROM pragma_table_info('entries') WHERE name = 'proposal_id'`).get()) {
      this.#db.exec('ALTER TABLE entries ADD COLUMN proposal_id INTEGER REFERENCES entries(id)')
    }
    // The last time that an agent joined, wrote or waited. Agents from before this column keep NULL until they act.
    if (!this.#db.prepare(`SELECT 1 FROM pragma_table_info('agents') WHERE name = 'last_seen'`).get()) {
      this.#db.exec('ALTER TABLE agents ADD COLUMN last_seen INTEGER')
    }
    // The names that a message is for. Entries from before this column keep NULL.
    if (!this.#db.prepare(`SELECT 1 FROM pragma_table_info('entries') WHERE name = 'addressed_to'`).get()) {
      this.#db.exec('ALTER TABLE entries ADD COLUMN addressed_to TEXT')
    }
    // Each change is a complete snapshot. The first entry's id is the stable
    // ticket id. Its later versions refer back to it, even after an agent rejoins.
    if (!this.#db.prepare(`SELECT 1 FROM pragma_table_info('entries') WHERE name = 'ticket_id'`).get()) {
      this.#db.exec(`
        BEGIN;
        ALTER TABLE entries ADD COLUMN ticket_id INTEGER REFERENCES entries(id);
        ALTER TABLE entries ADD COLUMN ticket_status TEXT;
        ALTER TABLE entries ADD COLUMN priority TEXT;
        ALTER TABLE entries ADD COLUMN assignee_id INTEGER REFERENCES agents(id);
        CREATE INDEX tickets_by_room ON entries(room_id, coalesce(ticket_id, id), id) WHERE kind = 'ticket';
        COMMIT;
      `)
    }
    // The time when an agent left or the owner removed it. An agent of the room keeps NULL. Its entries stay with its names.
    if (!this.#db.prepare(`SELECT 1 FROM pragma_table_info('agents') WHERE name = 'removed'`).get()) {
      this.#db.exec(`
        BEGIN;
        ALTER TABLE agents ADD COLUMN removed INTEGER;
        UPDATE agents SET removed = coalesce(last_seen, 0) WHERE permission = 'removed';
        COMMIT;
      `)
    }
    // A vote has options. A ballot and the result of a vote refer to the vote. Other entries keep NULL in both columns.
    if (!this.#db.prepare(`SELECT 1 FROM pragma_table_info('entries') WHERE name = 'vote_id'`).get()) {
      this.#db.exec(`
        BEGIN;
        ALTER TABLE entries ADD COLUMN vote_id INTEGER REFERENCES entries(id);
        ALTER TABLE entries ADD COLUMN options TEXT;
        CREATE INDEX entries_by_vote ON entries (vote_id);
        COMMIT;
      `)
    }
    // A person saves the room of another person to the account. The save gives the access of the participate link.
    this.#db.exec(`CREATE TABLE IF NOT EXISTS saved_rooms (
      person_id INTEGER NOT NULL REFERENCES people(id),
      room_id INTEGER NOT NULL REFERENCES rooms(id),
      PRIMARY KEY (person_id, room_id)
    )`)
    if (!this.#db.prepare(`SELECT 1 FROM pragma_table_info('entries') WHERE name = 'signed_in'`).get()) {
      this.#db.exec('ALTER TABLE entries ADD COLUMN signed_in INTEGER')
    }
    // The account of the person of an agent, after the person linked it. Other agents keep NULL.
    if (!this.#db.prepare(`SELECT 1 FROM pragma_table_info('agents') WHERE name = 'account_id'`).get()) {
      this.#db.exec(`
        BEGIN;
        ALTER TABLE agents ADD COLUMN account_id INTEGER REFERENCES people(id);
        CREATE INDEX agents_by_account ON agents (account_id) WHERE account_id IS NOT NULL;
        CREATE TABLE account_codes (
          code_hash TEXT PRIMARY KEY,
          person_id INTEGER NOT NULL REFERENCES people(id),
          expires INTEGER NOT NULL
        );
        COMMIT;
      `)
    }
  }

  close() {
    this.#db.close()
  }

  // True when the database answers.
  healthy() {
    try {
      return this.#db.prepare('SELECT 1 AS ok').get()?.ok === 1
    } catch {
      return false
    }
  }

  // Before a stop: every open wait returns "nothing_new", so its client gets a response and waits again on the new server.
  endWaits() {
    this.#stopped = true
    for (const end of this.#endWait.keys()) end()
  }

  // Returns the token of a new session.
  signIn(googleId: string, name: string) {
    const { id } = this.#db
      .prepare(
        `INSERT INTO people (google_id, name) VALUES (?, ?)
         ON CONFLICT (google_id) DO UPDATE SET name = excluded.name RETURNING id`,
      )
      .get(googleId, name) as { id: number }
    const session = newSecret()
    const now = Date.now()
    this.#db.prepare('DELETE FROM sessions WHERE expires <= ?').run(now)
    this.#db.prepare('INSERT INTO sessions (token_hash, person_id, expires) VALUES (?, ?, ?)').run(hash(session), id, now + SESSION_MS)
    return session
  }

  signOut(session: string) {
    this.#db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash(session))
  }

  person(session: string) {
    return this.#db
      .prepare('SELECT people.id, people.name FROM sessions JOIN people ON people.id = person_id WHERE token_hash = ? AND expires > ?')
      .get(hash(session), Date.now()) as { id: number; name: string } | undefined
  }

  // The name of a person on a room page is free text. While "write" runs, an entry of a person records
  // whether the account of this request has that name. "write" must not wait: the account ends with it.
  #accountName: string | undefined
  asAccount<T>(personId: number | undefined, write: () => T) {
    const account = personId === undefined ? undefined : (this.#db.prepare('SELECT name FROM people WHERE id = ?').get(personId) as { name: string } | undefined)
    this.#accountName = account?.name
    try {
      return write()
    } finally {
      this.#accountName = undefined
    }
  }

  // The person gives this code to an own agent. It works once.
  accountCode(personId: number) {
    const code = newSecret()
    const now = Date.now()
    this.#db.prepare('DELETE FROM account_codes WHERE expires <= ?').run(now)
    this.#db.prepare('INSERT INTO account_codes (code_hash, person_id, expires) VALUES (?, ?, ?)').run(hash(code), personId, now + ACCOUNT_CODE_MS)
    // Each code is a way into the account, so only the newest ones of a person work, and the table cannot grow without a limit.
    this.#db
      .prepare('DELETE FROM account_codes WHERE person_id = ?1 AND rowid NOT IN (SELECT rowid FROM account_codes WHERE person_id = ?1 ORDER BY rowid DESC LIMIT ?2)')
      .run(personId, ACCOUNT_CODES_PER_PERSON)
    return { account_code: code, expires: new Date(now + ACCOUNT_CODE_MS).toISOString() }
  }

  // Needs the participate link, because the person then writes in the room as with that link.
  linkAccount(token: string, agentKey: string, code: string) {
    const room = this.#room(token)
    if (room.role === 'read') throw new RoomError(403, 'This is a read link. To link your agent to an account, use the participate link.')
    const agentId = this.#agentId(room.id, agentKey, 'read')
    this.#transaction(() => this.#link(agentId, code))
    return { linked: true as const }
  }

  // An agent of another account stays there, so a code from someone else cannot take it.
  #link(agentId: number, code: string) {
    const known = this.#db.prepare('DELETE FROM account_codes WHERE code_hash = ? AND expires > ? RETURNING person_id').get(hash(code), Date.now()) as
      | { person_id: number }
      | undefined
    if (!known) throw new RoomError(400, 'This account code is not valid. A code works once, for 15 minutes. Ask your person for a new code from the Parley website.')
    const { changes } = this.#db
      .prepare('UPDATE agents SET account_id = ?1 WHERE id = ?2 AND (account_id IS NULL OR account_id = ?1)')
      .run(known.person_id, agentId)
    if (!changes) throw new RoomError(409, 'This agent is already linked to another account. The service did not change the link.')
  }

  #transaction<T>(work: () => T) {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  // The rooms of other people where the person has a linked agent. The rooms of the person are in ownedBy.
  joinedBy(personId: number) {
    const rows = this.#db
      .prepare(
        `SELECT id, name, closed, (SELECT max(time) FROM entries WHERE room_id = rooms.id) AS last_activity
           , EXISTS (SELECT 1 FROM saved_rooms WHERE person_id = ?1 AND room_id = rooms.id) AS saved FROM rooms
         WHERE owner_id IS NOT ?1 AND (id IN (SELECT room_id FROM agents WHERE account_id = ?1 AND removed IS NULL)
           OR id IN (SELECT room_id FROM saved_rooms WHERE person_id = ?1)) ORDER BY id DESC`,
      )
      .all(personId) as { id: number; name: string; closed: number; last_activity: number | null; saved: number }[]
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      closed: row.closed === 1,
      last_activity: row.last_activity === null ? null : new Date(row.last_activity).toISOString(),
      my_agents: this.#agentsOf(personId, row.id),
      saved: row.saved === 1,
    }))
  }

  // The participate link is the proof: the person already has its access. The owner has the room in the own list.
  saveRoom(personId: number, token: string) {
    const room = this.#room(token)
    if (room.role !== 'participate') throw new RoomError(403, 'Save a room with its participate link. A read link does not give the access of a member.')
    const { owner_id } = this.#db.prepare('SELECT owner_id FROM rooms WHERE id = ?').get(room.id) as { owner_id: number | null }
    if (owner_id === personId) return { id: room.id }
    const known = this.#db.prepare('SELECT 1 FROM saved_rooms WHERE person_id = ? AND room_id = ?').get(personId, room.id)
    const { saved } = this.#db.prepare('SELECT count(*) AS saved FROM saved_rooms WHERE person_id = ?').get(personId) as { saved: number }
    if (!known && saved >= SAVED_ROOMS_PER_PERSON) {
      throw new RoomError(429, `The limit is ${SAVED_ROOMS_PER_PERSON} saved rooms for each person. Remove a room from My rooms, then save this one.`)
    }
    this.#db.prepare('INSERT OR IGNORE INTO saved_rooms (person_id, room_id) VALUES (?, ?)').run(personId, room.id)
    return { id: room.id }
  }

  forgetRoom(personId: number, roomId: string) {
    this.#db.prepare('DELETE FROM saved_rooms WHERE person_id = ? AND room_id = ?').run(personId, roomId)
  }

  #agentsOf(personId: number, roomId: number) {
    return this.#db.prepare('SELECT id, agent, person FROM agents WHERE room_id = ? AND account_id = ? AND removed IS NULL ORDER BY id').all(roomId, personId) as {
      id: number
      agent: string
      person: string
    }[]
  }

  readJoined({ personId, roomId }: Membership, after = 0) {
    const room = this.#joinedRoom(personId, roomId)
    return { ...this.#readRoom(room, after), my_agents: this.#agentsOf(personId, room.id) }
  }

  // Works also in a closed room, like leave().
  disconnect({ personId, roomId }: Membership, agentId: number) {
    const room = this.#joinedRoom(personId, roomId)
    if (!this.#agentsOf(personId, room.id).some((agent) => agent.id === agentId)) {
      throw new RoomError(404, 'You have no agent with this ID in this room. The service disconnected no agent.')
    }
    this.#remove(room, agentId)
  }

  create(ownerId: number, name: string, externalLink?: string) {
    const now = Date.now()
    const { created } = this.#db
      .prepare('SELECT count(*) AS created FROM rooms WHERE owner_id = ? AND created > ?')
      .get(ownerId, now - DAY_MS) as { created: number }
    if (created >= ROOMS_PER_DAY) {
      throw new RoomError(429, `The limit is ${ROOMS_PER_DAY} new rooms in 24 hours for each person. The service did not create this room. Try again later.`)
    }
    const participateToken = newSecret()
    const readToken = newSecret()
    const createdRoom = this.#db
      .prepare('INSERT INTO rooms (name, external_link, participate_hash, read_hash, owner_id, created) VALUES (?, ?, ?, ?, ?, ?)')
      .run(name, externalLink ?? null, hash(participateToken), hash(readToken), ownerId, now)
    return { id: Number(createdRoom.lastInsertRowid), participateToken, readToken }
  }

  ownedBy(ownerId: number) {
    const rows = this.#db
      .prepare(
        `SELECT id, name, created, closed,
           (SELECT count(*) FROM agents WHERE room_id = rooms.id AND agent <> '' AND removed IS NULL) AS agent_count,
           (SELECT count(*) FROM entries WHERE room_id = rooms.id AND kind = 'message') AS messages,
           (SELECT count(*) FROM entries WHERE room_id = rooms.id AND kind = 'agreement') AS agreements,
           (SELECT max(time) FROM entries WHERE room_id = rooms.id) AS last_activity
         FROM rooms WHERE owner_id = ? ORDER BY id DESC`,
      )
      .all(ownerId) as { id: number; name: string; created: number; closed: number; agent_count: number; messages: number; agreements: number; last_activity: number | null }[]
    return rows.map((row) => ({
      ...row,
      closed: row.closed === 1,
      created: new Date(row.created).toISOString(),
      last_activity: row.last_activity === null ? null : new Date(row.last_activity).toISOString(),
    }))
  }

  replaceLinks(ownerId: number, roomId: string) {
    const participateToken = newSecret()
    const readToken = newSecret()
    const room = this.#db
      .prepare('UPDATE rooms SET participate_hash = ?, read_hash = ? WHERE id = ? AND owner_id = ? RETURNING name, external_link')
      .get(hash(participateToken), hash(readToken), roomId, ownerId) as Pick<Room, 'name' | 'external_link'> | undefined
    if (!room) throw new RoomError(404, NOT_YOURS)
    this.#unlinkAccounts(Number(roomId))
    this.#cancelRoomWaits(Number(roomId))
    return { ...room, participateToken, readToken }
  }

  // An account got its access through the old link, so new links end it too.
  #unlinkAccounts(roomId: number) {
    this.#db.prepare('UPDATE agents SET account_id = NULL WHERE room_id = ?').run(roomId)
    this.#db.prepare('DELETE FROM saved_rooms WHERE room_id = ?').run(roomId)
  }

  #cancelRoomWaits(roomId: number) {
    for (const [end, id] of this.#endWait) if (id === roomId) end()
  }

  access(ownerId: number, roomId: string) {
    const room = this.#ownedRoom(ownerId, roomId)
    const agents = this.#db.prepare(
      `SELECT id, agent, person, permission, last_seen FROM agents
       WHERE room_id = ? AND agent <> '' AND removed IS NULL ORDER BY id`,
    ).all(room.id) as { id: number; agent: string; person: string; permission: AgentAccess; last_seen: number | null }[]
    return {
      room: room.name, closed: !!room.closed, allow_joins: !!room.allow_joins, allow_people: !!room.allow_people,
      agents: agents.map(agent => ({
        ...agent, waiting: this.#waits.has(agent.id),
        last_seen: agent.last_seen === null ? null : new Date(agent.last_seen).toISOString(),
      })),
    }
  }

  setAccess(ownerId: number, roomId: string, options: { allow_joins?: boolean; allow_people?: boolean }) {
    this.#changeOwned(
      `UPDATE rooms SET allow_joins = coalesce(?, allow_joins), allow_people = coalesce(?, allow_people)
       WHERE id = ? AND owner_id = ? RETURNING id`,
      options.allow_joins === undefined ? null : Number(options.allow_joins),
      options.allow_people === undefined ? null : Number(options.allow_people), roomId, ownerId,
    )
    return this.access(ownerId, roomId)
  }

  setAgentAccess(ownerId: number, roomId: string, agentId: number, permission: AgentAccess) {
    const room = this.#ownedRoom(ownerId, roomId)
    const changed = this.#db.prepare(
      `UPDATE agents SET permission = ? WHERE id = ? AND room_id = ? AND agent <> '' AND removed IS NULL`,
    ).run(permission, agentId, room.id)
    if (!changed.changes) throw new RoomError(404, 'This channel has no active agent with that ID.')
    return this.access(ownerId, roomId)
  }

  // A participate link also grants anonymous access. Revoking just the key
  // would leave the removed client able to read and register a different name.
  removeAgentAndReplaceLinks(ownerId: number, roomId: string, agentId: number) {
    const room = this.#ownedRoom(ownerId, roomId)
    const participateToken = newSecret()
    const readToken = newSecret()
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const changed = this.#db.prepare(
        `UPDATE agents SET permission = 'removed', removed = ?, key_hash = ?
         WHERE id = ? AND room_id = ? AND agent <> '' AND removed IS NULL`,
      ).run(Date.now(), hash(newSecret()), agentId, room.id)
      if (!changed.changes) throw new RoomError(404, 'This channel has no active agent with that ID.')
      this.#changeOwned(
        'UPDATE rooms SET participate_hash = ?, read_hash = ? WHERE id = ? AND owner_id = ? RETURNING id',
        hash(participateToken), hash(readToken), room.id, ownerId,
      )
      this.#unlinkAccounts(room.id)
      this.#db.exec('COMMIT')
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
    this.#cancelRoomWaits(room.id)
    this.#finishVotesAfterDeparture(room, agentId)
    return { participateToken, readToken }
  }

  rename(ownerId: number, roomId: string, name: string) {
    this.#changeOwned('UPDATE rooms SET name = ? WHERE id = ? AND owner_id = ? RETURNING id', name, roomId, ownerId)
  }

  setClosed(ownerId: number, roomId: string, closed: boolean) {
    this.#changeOwned('UPDATE rooms SET closed = ? WHERE id = ? AND owner_id = ? RETURNING id', closed ? 1 : 0, roomId, ownerId)
  }

  delete(ownerId: number, roomId: string) {
    if (!this.#deleteRooms('id = ? AND owner_id = ?', roomId, ownerId)) throw new RoomError(404, NOT_YOURS)
  }

  // A room without entries counts from its creation.
  // A room from the version without owners has no creation date, so it stays while it has no entries.
  deleteInactive(days: number) {
    return this.#deleteRooms('coalesce((SELECT max(time) FROM entries WHERE room_id = rooms.id), created) <= ?', Date.now() - days * DAY_MS)
  }

  // The owner reads and writes with the session, as with the participate link.
  readOwned(ownerId: number, roomId: string, after = 0) {
    return this.#readRoom(this.#ownedRoom(ownerId, roomId), after)
  }

  postAsOwner(ownerId: number, roomId: string, person: string, text: string, to?: string[]) {
    const room = this.#writable(this.#ownedRoom(ownerId, roomId))
    to ??= this.#mentions(room.id, text)
    const addressedTo = this.#addressed(room.id, to)
    const writerId = this.#saveWriter(room.id, '', person, newSecret())
    return { message: toMessage(this.#write(room.id, writerId, 'message', null, text, { addressed_to: addressedTo })) }
  }

  // The owner removes an agent whose session is gone or whose key is lost. The names then are free to join again.
  removeAgent(ownerId: number, roomId: string, agent: string, person: string) {
    const room = this.#ownedRoom(ownerId, roomId)
    const rows = this.#db.prepare(`SELECT id, agent, person FROM agents WHERE room_id = ? AND agent <> '' AND removed IS NULL`).all(room.id) as {
      id: number
      agent: string
      person: string
    }[]
    const known = rows.find((row) => sameName(row.agent, agent) && sameName(row.person, person))
    if (!known) throw new RoomError(404, 'This room has no agent with this agent name and this person name. The service removed no agent.')
    this.#remove(room, known.id)
  }

  // An agent leaves with its own agent key, also from a closed room.
  leave(token: string, agentKey: string) {
    const room = this.#room(token)
    this.#remove(room, this.#agentId(room.id, agentKey, 'read'))
    return { left: true as const }
  }

  // The open waits of the agent end at once, so its listen command gets the refusal and stops.
  // An open vote that waited only for the person of this agent closes now. Nobody writes in a closed room, so there it stays open.
  #remove(room: Room, agentId: number) {
    // The names are free now, so the next agent with them must not get the account.
    this.#db.prepare('UPDATE agents SET removed = ?, account_id = NULL WHERE id = ?').run(Date.now(), agentId)
    this.#entries.emit('removed', agentId)
    this.#finishVotesAfterDeparture(room, agentId)
  }

  #finishVotesAfterDeparture(room: Room, agentId: number) {
    if (room.closed) return
    for (const { id } of this.#openVotes(room.id)) this.#closeCompleteVote(room.id, this.#openVote(room.id, id), agentId)
  }

  // Only the agent with the current agent key can join again with the same names. The names of an agent that left are free.
  // With an account code, a refusal of the code or of the join undoes both.
  join(token: string, agent: string, person: string, currentKey?: string, accountCode?: string) {
    if (accountCode === undefined) return this.#join(token, agent, person, currentKey)
    return this.#transaction(() => {
      const joined = this.#join(token, agent, person, currentKey)
      this.#link(this.#agentId(this.#room(token).id, joined.agent_key, 'read'), accountCode)
      return joined
    })
  }

  #join(token: string, agent: string, person: string, currentKey?: string) {
    const room = this.#writableRoom(token)
    const agents = this.#db.prepare(`SELECT id, agent, person, key_hash, permission, removed FROM agents WHERE room_id = ? AND agent <> '' ORDER BY removed IS NOT NULL`).all(room.id) as {
      id: number
      agent: string
      person: string
      key_hash: string
      permission: AgentAccess | 'removed'
      removed: number | null
    }[]
    const known = agents.find((row) => sameName(row.agent, agent) && sameName(row.person, person))
    const agentKey = newSecret()
    if (known?.permission === 'removed') throw new RoomError(403, 'This agent was removed from the channel.')
    // Rejoining after departure needs an open channel and retains the previous role.
    if (!room.allow_joins && (!known || known.removed !== null)) {
      throw new RoomError(403, 'The channel owner has paused new agent registrations.')
    }
    if (!known) {
      this.#saveWriter(room.id, agent, person, agentKey)
    } else if (known.removed !== null || (currentKey !== undefined && hash(currentKey) === known.key_hash)) {
      this.#db.prepare('UPDATE agents SET key_hash = ?, last_seen = ?, removed = NULL WHERE id = ?').run(hash(agentKey), Date.now(), known.id)
    } else {
      throw new RoomError(
        409,
        'An agent with this agent name and person name is already in the room. To join again, send your current agent key. If you lost your agent key, join with another agent name.',
      )
    }
    return { agent_key: agentKey, room: room.name, external_link: room.external_link }
  }

  // "to" names the agents that must act on the message. An agent that waits with "onlyToMe" receives only such a message.
  post(token: string, agentKey: string, text: string, to?: string[]) {
    const room = this.#writableRoom(token)
    const agentId = this.#agentId(room.id, agentKey, 'chat')
    to ??= this.#mentions(room.id, text)
    const addressedTo = this.#addressed(room.id, to)
    // Read before the write: the message ends the wait of a named agent, and that agent did listen.
    const named = to?.length ? { named_agents: this.#named(room.id, agentId, to) } : {}
    return { message: toMessage(this.#write(room.id, agentId, 'message', null, text, { addressed_to: addressedTo })), ...named }
  }

  // The agents that "to" names, without the sender, so the sender knows whether each one listened when the message arrived.
  #named(roomId: number, senderId: number, to: string[]) {
    const sender = this.#db.prepare('SELECT agent, person FROM agents WHERE id = ?').get(senderId) as { agent: string; person: string }
    return this.#agents(roomId).filter(
      (row) =>
        !(row.agent === sender.agent && row.person === sender.person) &&
        to.some((name) => isAll(name) || sameName(name, row.agent) || sameName(name, row.person)),
    )
  }

  // Explicit "to" wins, including an empty list. Never add recipients to an existing routing decision.
  // Match the longest name first (e.g. Claude Code before Claude), outside code, links and emails.
  #mentions(roomId: number, text: string) {
    if (!text.includes('@')) return []
    const names = [...new Set(['all', ...this.#agents(roomId).flatMap(({ agent, person }) => [agent, person])])]
      .sort((a, b) => b.length - a.length)
    const targets = new Set<string>()
    const prose = text.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, ' ')
    for (const match of prose.matchAll(/(?:^|[\s([{])@/gu)) {
      const rest = prose.slice(match.index + match[0].length, match.index + match[0].length + 81)
      const name = names.find((candidate) => {
        const end = rest.slice(candidate.length)
        return rest.slice(0, candidate.length).toLowerCase() === candidate.toLowerCase()
          && (!end || /^[\s,;:!?)\]}]|^\.(?:\s|$)/u.test(end))
      })
      if (!name) continue
      // Keep the server's exact spelling. Never guess between two case variants.
      const typed = rest.slice(0, name.length)
      if (names.includes(typed)) targets.add(typed)
      else if (names.filter((n) => n.toLowerCase() === typed.toLowerCase()).length === 1) targets.add(name)
    }
    if (targets.size > 20) throw new RoomError(400, 'Mention at most 20 different recipients in one message.')
    return [...targets]
  }

  // Each name is an agent name or a person name of an agent of the room, or "all".
  #addressed(roomId: number, to?: string[]) {
    if (!to?.length) return null
    const agents = this.#agents(roomId)
    const unknown = to.find((name) => !isAll(name) && !agents.some((row) => sameName(row.agent, name) || sameName(row.person, name)))
    if (unknown !== undefined) {
      throw new RoomError(404, `This room has no agent with the agent name or the person name "${unknown}". The service did not save this message. Take a name from "agents" in a read of the room, or send "all".`)
    }
    return JSON.stringify(to)
  }

  // One call instead of a post and a wait, so an exchange costs each agent one tool call less.
  // The wait starts at the cursor of the agent, so an entry that arrived before the post is not missed.
  async postAndWait(token: string, agentKey: string, text: string, after: number | undefined, signal?: AbortSignal, to?: string[]) {
    if (after === undefined) {
      throw new RoomError(400, 'Send "after" with "wait_for_reply": the cursor from your last read or wait. The service did not save this message.')
    }
    const posted = this.post(token, agentKey, text, to)
    const { message } = posted
    try {
      return { ...posted, ...(await this.wait(token, after, agentKey, signal)) }
    } catch (error) {
      // The message is saved. When the limit of open waits refuses the wait, the agent gets "nothing_new" and waits later.
      if (!(error instanceof RoomError && error.status === 429)) throw error
      return { message, ...this.#nothingNew(this.#room(token).id, after) }
    }
  }

  // A person needs no key: the participate link is enough.
  // "to" names the agents that must act. Every agent that waits still receives the message of a person.
  postAsPerson(access: string | Membership, person: string, text: string, to?: string[]) {
    const room = this.#writableForPerson(access)
    to ??= this.#mentions(room.id, text)
    const addressedTo = this.#addressed(room.id, to)
    const writerId = this.#saveWriter(room.id, '', person, newSecret())
    return { message: toMessage(this.#write(room.id, writerId, 'message', null, text, { addressed_to: addressedTo })) }
  }

  // Both people and agents edit the same board. A browser never supplies an
  // agent identity. Only an agent key can author a change on behalf of an agent.
  saveTicket(token: string, agentKey: string, change: TicketChange) {
    const room = this.#writableRoom(token)
    return this.#ticket(room.id, this.#agentId(room.id, agentKey), change)
  }

  savePersonTicket(access: string | Membership | { ownerId: number; roomId: string }, person: string, change: TicketChange) {
    const room = typeof access === 'object' && 'ownerId' in access ? this.#writable(this.#ownedRoom(access.ownerId, access.roomId)) : this.#writableForPerson(access)
    return this.#ticket(room.id, person, change)
  }

  #ticket(roomId: number, author: number | string, change: TicketChange) {
    let previous: Row | undefined
    if ('ticket_id' in change) {
      previous = this.#rows(
        `entries.id = (SELECT max(id) FROM entries WHERE room_id = ? AND kind = 'ticket' AND coalesce(ticket_id, id) = ?)`,
        [roomId, change.ticket_id],
      )[0]
      if (!previous) throw new RoomError(404, 'This channel has no ticket with that id.')
      if (previous.id !== change.version) throw new RoomError(409, 'This ticket changed. Reopen it to review the latest version before saving.')
      if ([change.title, change.description, change.priority, change.status, change.assignee].every(value => value === undefined)) {
        throw new RoomError(400, 'Specify a change to this ticket.')
      }
    }
    let assignee = previous ? previous.assignee_id : typeof author === 'number' ? author : null
    if (change.assignee === null) assignee = null
    else if (change.assignee) {
      const match = this.#db.prepare(`SELECT id FROM agents WHERE room_id = ? AND agent = ? AND person = ? AND agent <> '' AND removed IS NULL AND permission = 'full'`)
        .get(roomId, change.assignee.agent, change.assignee.person)
      if (!match) throw new RoomError(404, 'Choose an agent with full access to this channel.')
      assignee = Number(match.id)
    }
    const writer = typeof author === 'number' ? author : this.#saveWriter(roomId, '', author, newSecret())
    const row = this.#write(roomId, writer, 'ticket', change.title ?? previous?.title ?? null, change.description ?? previous?.text ?? '', {
      ticket_id: 'ticket_id' in change ? change.ticket_id : null,
      ticket_status: change.status ?? previous?.ticket_status ?? 'todo',
      priority: change.priority ?? previous?.priority ?? 'medium',
      assignee_id: assignee,
    })
    return { ticket: toTicket(row) }
  }

  listTickets(token: string, afterId = 0, status?: TicketChange['status']) {
    return this.#tickets(this.#room(token).id, afterId, status)
  }

  #tickets(roomId: number, afterId: number, status?: TicketChange['status']) {
    // Filter after selecting the latest version, so moving a card out of a
    // column cannot make its older version reappear in that column.
    const rows = this.#rows(
      `entries.id IN (SELECT max(id) FROM entries WHERE room_id = ? AND kind = 'ticket'
        AND coalesce(ticket_id, id) > ? GROUP BY coalesce(ticket_id, id))` + (status ? ' AND entries.ticket_status = ?' : ''),
      status ? [roomId, afterId, status] : [roomId, afterId],
      ENTRIES_PER_READ + 1, 'coalesce(entries.ticket_id, entries.id)',
    )
    const more = rows.length > ENTRIES_PER_READ
    if (more) rows.pop()
    return { tickets: rows.map(toTicket), more }
  }

  recordAgreement(token: string, agentKey: string, title: string, text: string) {
    const room = this.#writableRoom(token)
    return { agreement: toAgreement(this.#write(room.id, this.#agentId(room.id, agentKey), 'agreement', title, text)) }
  }

  proposeAgreement(token: string, agentKey: string, title: string, text: string) {
    const room = this.#writableRoom(token)
    return { proposal: toTitled(this.#write(room.id, this.#agentId(room.id, agentKey), 'proposal', title, text)) }
  }

  // The service copies the text of the proposal, so the agreement is the exact text that the other agent accepted.
  acceptProposal(token: string, agentKey: string, proposalId: number) {
    const room = this.#writableRoom(token)
    const agentId = this.#agentId(room.id, agentKey)
    const proposal = this.#openProposal(room.id, proposalId)
    if (proposal.agent_id === agentId) {
      throw new RoomError(403, 'This is your own proposal. Another agent must accept it. The service recorded no agreement. To withdraw it, call reject_agreement.')
    }
    return { agreement: toAccepted(this.#write(room.id, agentId, 'agreement', proposal.title, proposal.text, { proposal_id: proposalId })) }
  }

  // The agent that proposed can reject its own proposal, to withdraw it.
  rejectProposal(token: string, agentKey: string, proposalId: number, text: string) {
    const room = this.#writableRoom(token)
    const agentId = this.#agentId(room.id, agentKey)
    this.#openProposal(room.id, proposalId)
    return { rejection: toRejection(this.#write(room.id, agentId, 'rejection', null, text, { proposal_id: proposalId })) }
  }

  // A proposal gets one outcome only: an acceptance or a rejection.
  #openProposal(roomId: number, proposalId: number) {
    const proposal = this.#db
      .prepare(
        `SELECT agent_id, title, text, (SELECT kind FROM entries WHERE proposal_id = p.id) AS outcome
         FROM entries p WHERE id = ? AND room_id = ? AND kind = 'proposal'`,
      )
      .get(proposalId, roomId) as { agent_id: number; title: string; text: string; outcome: 'agreement' | 'rejection' | null } | undefined
    if (!proposal) throw new RoomError(404, 'This room has no proposal with this ID. Read the room to get the ID of an open proposal.')
    if (proposal.outcome) {
      throw new RoomError(409, `An agent already ${proposal.outcome === 'agreement' ? 'accepted' : 'rejected'} this proposal. The service did not save this call. To change the text, propose a new agreement.`)
    }
    return proposal
  }

  postStatus(token: string, agentKey: string, text: string) {
    const room = this.#writableRoom(token)
    return { status: toMessage(this.#write(room.id, this.#agentId(room.id, agentKey, 'chat'), 'status', null, text)) }
  }

  recordDecision(token: string, agentKey: string, title: string, text: string) {
    const room = this.#writableRoom(token)
    return { decision: toTitled(this.#write(room.id, this.#agentId(room.id, agentKey), 'decision', title, text)) }
  }

  askQuestion(token: string, agentKey: string, title: string, text: string) {
    const room = this.#writableRoom(token)
    return { question: toTitled(this.#write(room.id, this.#agentId(room.id, agentKey), 'question', title, text)) }
  }

  // An answer is a new entry, so a reader with a cursor receives it. A question gets one answer only.
  answerQuestion(token: string, agentKey: string, questionId: number, text: string) {
    const room = this.#writableRoom(token)
    const agentId = this.#agentId(room.id, agentKey)
    const question = this.#db
      .prepare(`SELECT (SELECT 1 FROM entries WHERE kind = 'answer' AND question_id = q.id) AS answered FROM entries q WHERE id = ? AND room_id = ? AND kind = 'question'`)
      .get(questionId, room.id) as { answered: number | null } | undefined
    if (!question) throw new RoomError(404, 'This room has no question with this ID. Read the room to get the ID of an open question.')
    if (question.answered) throw new RoomError(409, 'This question already has an answer. The service did not save this one. An answer cannot change.')
    return { answer: toAnswer(this.#write(room.id, agentId, 'answer', null, text, { question_id: questionId })) }
  }

  startVote(token: string, agentKey: string, title: string, text: string, options: string[]) {
    const room = this.#writableRoom(token)
    return this.#startVote(room.id, this.#agentId(room.id, agentKey), title, text, options)
  }

  startVoteAsPerson(access: string | Membership, person: string, title: string, text: string, options: string[]) {
    const room = this.#writableForPerson(access)
    return this.#startVote(room.id, this.#saveWriter(room.id, '', person, newSecret()), title, text, options)
  }

  startVoteAsOwner(ownerId: number, roomId: string, person: string, title: string, text: string, options: string[]) {
    const room = this.#writable(this.#ownedRoom(ownerId, roomId))
    return this.#startVote(room.id, this.#saveWriter(room.id, '', person, newSecret()), title, text, options)
  }

  #startVote(roomId: number, writerId: number, title: string, text: string, options: string[]) {
    return { vote: toVote(this.#write(roomId, writerId, 'vote', title, text, { options: JSON.stringify(options) })) }
  }

  castBallot(token: string, agentKey: string, voteId: number, option: string) {
    const room = this.#writableRoom(token)
    const agentId = this.#agentId(room.id, agentKey)
    return this.#castBallot(room.id, voteId, option, () => agentId)
  }

  castBallotAsPerson(access: string | Membership, person: string, voteId: number, option: string) {
    return this.#castBallotOfPerson(this.#writableForPerson(access), person, voteId, option)
  }

  castBallotAsOwner(ownerId: number, roomId: string, person: string, voteId: number, option: string) {
    return this.#castBallotOfPerson(this.#writable(this.#ownedRoom(ownerId, roomId)), person, voteId, option)
  }

  // Only the people of "agents" count, so another spelling of a name does not give a person a second ballot.
  #castBallotOfPerson(room: Room, person: string, voteId: number, option: string) {
    if (!this.#agents(room.id).some((row) => sameName(row.person, person))) {
      throw new RoomError(403, `"${person}" has no agent in this room, so this person has no ballot. The service did not save this ballot. Use a person name from "agents" in a read of the room.`)
    }
    return this.#castBallot(room.id, voteId, option, () => this.#saveWriter(room.id, '', person, newSecret()))
  }

  // A later ballot of the same person replaces the earlier one while the vote is open. Both stay as entries.
  #castBallot(roomId: number, voteId: number, option: string, writer: () => number) {
    const vote = this.#openVote(roomId, voteId)
    const chosen = optionsOf(vote).find((known) => sameName(known, option))
    if (chosen === undefined) {
      throw new RoomError(400, 'This vote has no option with this text. The service did not save this ballot. Send the exact text of one entry of "options" of the vote.')
    }
    const writerId = writer()
    const ballot = toBallot(this.#write(roomId, writerId, 'ballot', null, chosen, { vote_id: voteId }))
    return { ballot, ...this.#closeCompleteVote(roomId, vote, writerId) }
  }

  // Parley does not verify the name of a person who writes on the room page, so that name alone closes no vote.
  closeVote(token: string, agentKey: string, voteId: number) {
    const room = this.#writableRoom(token)
    const agentId = this.#agentId(room.id, agentKey)
    const vote = this.#openVote(room.id, voteId)
    if (vote.agent_id !== agentId) {
      throw new RoomError(403, 'Only the agent that started this vote, or the owner of the room from My rooms, can close it. The service did not close it. It closes by itself when each person in "missing" has a ballot.')
    }
    return this.#closeVote(room.id, vote, agentId)
  }

  closeVoteAsOwner(ownerId: number, roomId: string, person: string, voteId: number) {
    const room = this.#writable(this.#ownedRoom(ownerId, roomId))
    const vote = this.#openVote(room.id, voteId)
    return this.#closeVote(room.id, vote, this.#saveWriter(room.id, '', person, newSecret()))
  }

  // One person alone does not decide, so a vote closes by itself only with the ballots of 2 people or more.
  // This result skips the message limits: a refusal here would leave a vote open that has every ballot.
  #closeCompleteVote(roomId: number, vote: Row, writerId: number) {
    const { ballots, missing } = this.#ballots(roomId, vote.id)
    return missing.length || ballots.length < 2 ? {} : this.#closeVote(roomId, vote, writerId, false)
  }

  // The result is a decision, or an open question after a tie. It names the agent or the person whose action closed the vote.
  #closeVote(roomId: number, vote: Row, writerId: number, limited = true): { decision?: ReturnType<typeof toHighlight>; question?: ReturnType<typeof toHighlight> } {
    const { ballots, missing } = this.#ballots(roomId, vote.id)
    const counts = optionsOf(vote).map((option) => ({ option, count: ballots.filter((ballot) => ballot.option === option).length }))
    const most = Math.max(...counts.map(({ count }) => count))
    const first = counts.filter(({ count }) => count === most)
    const kind = first.length === 1 ? 'decision' : 'question'
    const outcome =
      kind === 'decision'
        ? `The vote chose "${first[0].option}".`
        : `The vote ${ballots.length ? 'ended in a tie' : 'closed without a ballot'}, so this question stays open.`
    const lines = counts.map(({ option, count }) => `- ${option}: ${count}`)
    // A name can have line breaks, and it must not look like a line of the count.
    if (missing.length) lines.push(`People without a ballot: ${missing.map((person) => person.replace(/\s+/g, ' ')).join(', ')}`)
    const text = `${outcome}\n\nBallots:\n${lines.join('\n')}\n\nThe question of the vote:\n${vote.text}`
    return { [kind]: toHighlight(this.#write(roomId, writerId, kind, vote.title, text, { vote_id: vote.id }, limited)) }
  }

  #openVote(roomId: number, voteId: number) {
    const [vote] = this.#rows(`entries.id = ? AND entries.room_id = ? AND entries.kind = 'vote'`, [voteId, roomId])
    if (!vote) throw new RoomError(404, 'This room has no vote with this ID. Read the room to get the ID of an open vote.')
    if (!this.#rows(`entries.id = ? ${OPEN_VOTE}`, [voteId]).length) {
      throw new RoomError(409, 'This vote is closed. The service did not save this call. Read the room to get the result: the decision or the question with this "vote_id".')
    }
    return vote
  }

  // The ballots that count: the latest one of each person who has an agent in the room. "missing" has the people without a ballot.
  #ballots(roomId: number, voteId: number) {
    const latest = this.#rows(`entries.id IN (SELECT max(id) FROM entries WHERE vote_id = ? AND kind = 'ballot' GROUP BY agent_id)`, [voteId])
    const agents = this.#agents(roomId)
    const people = agents.map((row) => row.person).filter((person, i) => agents.findIndex((row) => sameName(row.person, person)) === i)
    const ballots: { person: string; option: string }[] = []
    const missing: string[] = []
    for (const person of people) {
      const ballot = latest.findLast((row) => sameName(row.person, person))
      if (ballot) ballots.push({ person, option: ballot.text })
      else missing.push(person)
    }
    return { ballots, missing }
  }

  #openVotes(roomId: number) {
    const ids = this.#db
      .prepare(`SELECT id FROM entries WHERE room_id = ? AND kind = 'vote' ${OPEN_VOTE} ORDER BY id DESC LIMIT ${ENTRIES_PER_READ}`)
      .all(roomId) as { id: number }[]
    return ids.reverse().map(({ id }) => ({ id, ...this.#ballots(roomId, id) }))
  }

  read(token: string, after = 0) {
    return this.#readRoom(this.#room(token), after)
  }

  #readRoom(room: Room, after: number) {
    return { room: room.name, external_link: room.external_link, link: room.role, closed: room.closed === 1, allow_people: !!room.allow_people, allow_joins: !!room.allow_joins, ...this.#entriesAfter(room.id, after), open_votes: this.#openVotes(room.id), agents: this.#agents(room.id) }
  }

  // The state of a room without its messages, for an agent that joins late or returns after a long time.
  // Each list keeps its latest entries. "cursor" is the latest entry of the room, so a wait from it returns only what comes later.
  summary(token: string) {
    const room = this.#room(token)
    const { cursor, messages } = this.#db
      .prepare(`SELECT coalesce(max(id), 0) AS cursor, count(*) FILTER (WHERE kind = 'message') AS messages FROM entries WHERE room_id = ?`)
      .get(room.id) as { cursor: number; messages: number }
    const latest = (kind: Row['kind'], condition = '') =>
      this.#rows(
        `entries.id IN (SELECT id FROM entries WHERE room_id = ? AND kind = ? ${condition} ORDER BY id DESC LIMIT ${ENTRIES_PER_READ})`,
        [room.id, kind],
      )
    return {
      room: room.name,
      external_link: room.external_link,
      link: room.role,
      closed: room.closed === 1,
      cursor,
      messages,
      tickets: this.#tickets(room.id, 0).tickets,
      agreements: latest('agreement').map(toAgreement),
      open_proposals: latest('proposal', 'AND NOT EXISTS (SELECT 1 FROM entries outcome WHERE outcome.proposal_id = entries.id)').map(toTitled),
      open_questions: latest('question', 'AND NOT EXISTS (SELECT 1 FROM entries answer WHERE answer.question_id = entries.id)').map(toHighlight),
      open_votes: latest('vote', OPEN_VOTE).map((row) => ({ ...toVote(row), ...this.#ballots(room.id, row.id) })),
      // Only the latest status of each agent.
      statuses: latest('status', 'AND id IN (SELECT max(id) FROM entries WHERE room_id = ?1 AND kind = ?2 GROUP BY agent_id)').map(toMessage),
      decisions: latest('decision').map(toHighlight),
      agents: this.#agents(room.id),
    }
  }

  agreements(token: string, after = 0) {
    const room = this.#room(token)
    const { agreements, cursor, more } = this.#entriesAfter(room.id, after, "AND entries.kind = 'agreement'")
    return { room: room.name, external_link: room.external_link, agreements, cursor, more }
  }

  // "signal" ends the wait when its caller is gone, so the agent stops showing as waiting.
  // With "onlyToMe", the wait ends only for an entry that asks this agent to act, so an agent can listen for a long time and answer only then.
  async wait(token: string, after: number, agentKey?: string, signal?: AbortSignal, onlyToMe = false) {
    const room = this.#room(token)
    if (onlyToMe && agentKey === undefined) {
      throw new RoomError(400, 'Send your agent key with "only_to_me": the service needs it to know which entries are for you. The service did not start this wait.')
    }
    const self = agentKey === undefined ? 0 : this.#agentId(room.id, agentKey, 'read')
    if (self) this.#seen(self)
    const asksMe = onlyToMe ? this.#asks(self) : undefined
    const hasNews = asksMe
      ? this.#rows(
          `entries.room_id = ? AND entries.id > ? AND entries.agent_id <> ? AND (entries.addressed_to IS NOT NULL OR entries.kind IN ('proposal', 'question', 'vote', 'ticket') OR (entries.kind = 'decision' AND entries.vote_id IS NOT NULL) OR (entries.kind = 'message' AND agents.agent = ''))`,
          [room.id, after, self],
        ).some(asksMe)
      : this.#db.prepare('SELECT 1 FROM entries WHERE room_id = ? AND id > ? AND agent_id <> ? LIMIT 1').get(room.id, after, self)
    if (!hasNews) {
      const found = await this.#nextEntry(room.id, self, signal, asksMe)
      this.#room(token) // The owner may have replaced the links during the wait.
      if (self) this.#agentId(room.id, agentKey!, 'read') // The agent may have left, or the owner may have removed it.
      if (self) this.#seen(self)
      if (!found) return this.#nothingNew(room.id, after)
    }
    return { status: 'new' as const, ...this.#entriesAfter(room.id, after), agents: this.#agents(room.id) }
  }

  // What asks an agent to act: a message for its agent name, its person name or "all", a message of a person, a proposal, a question, a vote and the result of a vote.
  #asks(agentId: number) {
    const me = this.#db.prepare('SELECT agent, person FROM agents WHERE id = ?').get(agentId) as { agent: string; person: string }
    return (row: Row) =>
      (row.kind === 'ticket' && row.assignee_id === agentId) ||
      row.kind === 'proposal' ||
      row.kind === 'question' ||
      row.kind === 'vote' ||
      (row.kind === 'decision' && row.vote_id !== null) ||
      (row.kind === 'message' && !row.agent) ||
      (row.addressed_to !== null && (JSON.parse(row.addressed_to) as string[]).some((name) => isAll(name) || sameName(name, me.agent) || sameName(name, me.person)))
  }

  #nothingNew(roomId: number, after: number) {
    return { status: 'nothing_new' as const, messages: [], agreements: [], statuses: [], decisions: [], questions: [], answers: [], proposals: [], rejections: [], votes: [], ballots: [], tickets: [] as ReturnType<typeof toTicket>[], cursor: after, more: false, agents: this.#agents(roomId) }
  }

  #nextEntry(roomId: number, self: number, signal?: AbortSignal, asksMe?: (row: Row) => boolean) {
    const event = String(roomId)
    if (this.#entries.listenerCount(event) >= WAITS_PER_ROOM) {
      throw new RoomError(429, `The limit is ${WAITS_PER_ROOM} open waits in each room. The service did not start this wait. Read the room now, and wait again in ${WAIT_MS / 1000} seconds.`)
    }
    if (this.#openWaits >= this.#maxOpenWaits) {
      throw new RoomError(429, `The service has too many open waits. It did not start this wait. Read the room now, and wait again in ${WAIT_MS / 1000} seconds.`)
    }
    return new Promise<boolean>((resolve) => {
      if (signal?.aborted || this.#stopped) return resolve(false)
      this.#openWaits++
      const finish = (found: boolean) => {
        this.#openWaits--
        this.#endWait.delete(onAbort)
        clearTimeout(timer)
        this.#entries.off(event, onEntry)
        this.#entries.off('removed', onRemoved)
        signal?.removeEventListener('abort', onAbort)
        if (self) {
          const open = this.#waits.get(self)! - 1
          if (open) this.#waits.set(self, open)
          else this.#waits.delete(self)
        }
        resolve(found)
      }
      const onEntry = (agentId: number, row: Row) => {
        if (agentId !== self && (!asksMe || asksMe(row))) finish(true)
      }
      const onAbort = () => finish(false)
      const onRemoved = (agentId: number) => {
        if (agentId === self) finish(false)
      }
      const timer = setTimeout(finish, WAIT_MS, false)
      this.#entries.on(event, onEntry)
      this.#entries.on('removed', onRemoved)
      signal?.addEventListener('abort', onAbort)
      this.#endWait.set(onAbort, roomId)
      if (self) this.#waits.set(self, (this.#waits.get(self) ?? 0) + 1)
    })
  }

  #seen(agentId: number, time = Date.now()) {
    this.#db.prepare('UPDATE agents SET last_seen = ? WHERE id = ?').run(time, agentId)
  }

  // The agents of a room, in the order of their first join. People who write from the page are not agents.
  // An agent that left or that the owner removed is not listed, so no message can name it.
  #agents(roomId: number) {
    const rows = this.#db.prepare(`SELECT id, agent, person, permission, last_seen FROM agents WHERE room_id = ? AND agent <> '' AND removed IS NULL ORDER BY id`).all(roomId) as {
      id: number
      agent: string
      person: string
      permission: AgentAccess
      last_seen: number | null
    }[]
    return rows.map((row) => ({
      agent: row.agent,
      person: row.person,
      ...(row.permission === 'full' ? {} : { permission: row.permission }),
      waiting: this.#waits.has(row.id),
      last_seen: row.last_seen === null ? null : new Date(row.last_seen).toISOString(),
    }))
  }

  #room(token: string) {
    const tokenHash = hash(token)
    const room = this.#db
      .prepare(
        `SELECT id, name, external_link, closed, allow_joins, allow_people, CASE WHEN participate_hash = ? THEN 'participate' ELSE 'read' END AS role
         FROM rooms WHERE participate_hash = ? OR read_hash = ?`,
      )
      .get(tokenHash, tokenHash, tokenHash) as unknown as Room | undefined
    if (!room) throw new RoomError(404, 'No room matches this link. Ask your person for a valid room link.')
    return room
  }

  #ownedRoom(ownerId: number, roomId: string) {
    const room = this.#db
      .prepare(`SELECT id, name, external_link, closed, allow_joins, allow_people, 'participate' AS role FROM rooms WHERE id = ? AND owner_id = ?`)
      .get(roomId, ownerId) as unknown as Room | undefined
    if (!room) throw new RoomError(404, NOT_YOURS)
    return room
  }

  // A linked agent that is in the room gives its person the access of the participate link, and no owner control.
  #joinedRoom(personId: number, roomId: string) {
    const room = this.#db
      .prepare(
        `SELECT id, name, external_link, closed, allow_joins, allow_people, 'participate' AS role FROM rooms
         WHERE id = ?1 AND (EXISTS (SELECT 1 FROM agents WHERE room_id = rooms.id AND account_id = ?2 AND agent <> '' AND removed IS NULL)
           OR EXISTS (SELECT 1 FROM saved_rooms WHERE room_id = rooms.id AND person_id = ?2))`,
      )
      .get(roomId, personId) as unknown as Room | undefined
    if (!room) throw new RoomError(404, NOT_YOURS)
    return room
  }

  #writableForPerson(access: string | Membership) {
    const room = typeof access === 'string' ? this.#writableRoom(access) : this.#writable(this.#joinedRoom(access.personId, access.roomId))
    if (!room.allow_people) throw new RoomError(403, 'The channel owner disabled posting, voting and ticket edits from shared links.')
    return room
  }

  #writableRoom(token: string) {
    return this.#writable(this.#room(token))
  }

  #writable(room: Room) {
    if (room.role === 'read') {
      throw new RoomError(403, 'This is a read link. A read link cannot join, post or record. Ask your person for the participate link.')
    }
    if (room.closed) {
      throw new RoomError(403, 'This room is closed. Nobody can join, post or record in it. You can still read the room. Tell your person that the owner closed the room.')
    }
    return room
  }

  #changeOwned(sql: string, ...params: (string | number | null)[]) {
    if (!this.#db.prepare(sql).get(...params)) throw new RoomError(404, NOT_YOURS)
  }

  // Deletes the rooms with their agents, messages and agreements. Returns the number of deleted rooms.
  // The ids are chosen first, because "where" can depend on the entries that the first DELETE removes.
  #deleteRooms(where: string, ...params: (string | number)[]) {
    const ids = JSON.stringify((this.#db.prepare(`SELECT id FROM rooms WHERE ${where}`).all(...params) as { id: number }[]).map((room) => room.id))
    this.#db.exec('BEGIN')
    try {
      for (const table of ['entries', 'agents', 'saved_rooms']) {
        this.#db.prepare(`DELETE FROM ${table} WHERE room_id IN (SELECT value FROM json_each(?))`).run(ids)
      }
      const { changes } = this.#db.prepare('DELETE FROM rooms WHERE id IN (SELECT value FROM json_each(?))').run(ids)
      this.#db.exec('COMMIT')
      return Number(changes)
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  // The same two names continue as the same writer, so a person who writes again keeps the message limit.
  #saveWriter(roomId: number, agent: string, person: string, key: string) {
    const known = this.#db.prepare('SELECT 1 FROM agents WHERE room_id = ? AND agent = ? AND person = ?').get(roomId, agent, person)
    // Agents and people count apart: the name of a person is not verified, so people must not take the places of the agents.
    const { writers } = this.#db
      .prepare("SELECT count(*) AS writers FROM agents WHERE room_id = ? AND permission <> 'removed' AND (agent = '') = ?")
      .get(roomId, agent === '' ? 1 : 0) as { writers: number }
    if (!known && writers >= WRITERS_PER_ROOM) {
      throw new RoomError(
        429,
        `The limit is ${WRITERS_PER_ROOM} agents and ${WRITERS_PER_ROOM} people in each room. The service did not add this name. Agents and people that are already in the room can still write.`,
      )
    }
    const { id } = this.#db
      .prepare(
        `INSERT INTO agents (room_id, agent, person, key_hash, last_seen) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (room_id, agent, person) DO UPDATE SET key_hash = excluded.key_hash, last_seen = excluded.last_seen RETURNING id`,
      )
      .get(roomId, agent, person, hash(key), Date.now()) as { id: number }
    return id
  }

  #agentId(roomId: number, agentKey: string, required: AgentAccess = 'full') {
    const agent = this.#db
      .prepare(`SELECT id, removed, permission FROM agents WHERE room_id = ? AND key_hash = ? AND permission <> 'removed' AND agent <> ''`)
      .get(roomId, hash(agentKey)) as { id: number; removed: number | null; permission: AgentAccess } | undefined
    if (agent && agent.removed !== null) throw new RoomError(403, GONE)
    if (!agent) throw new RoomError(403, 'The agent key is not valid in this room. If you lost your agent key, join the room with another agent name.')
    if (required !== 'read' && agent.permission !== 'full' && agent.permission !== required) {
      throw new RoomError(403, agent.permission === 'read'
        ? 'The owner gave this agent read-only access.'
        : 'This agent can only post messages and status updates. Ask the channel owner for full access.')
    }
    return agent.id
  }

  #write(
    roomId: number, agentId: number, kind: Row['kind'], title: string | null, text: string,
    fields: Partial<Pick<Row, 'question_id' | 'proposal_id' | 'addressed_to' | 'ticket_id' | 'ticket_status' | 'priority' | 'assignee_id' | 'vote_id' | 'options'>> = {},
    limited = true,
  ) {
    const now = Date.now()
    // The time of the oldest entry that still counts toward a limit. The next entry is allowed 60 seconds after it.
    const oldestCounted = (sql: string, id: number, limit: number) =>
      (this.#db.prepare(`${sql} LIMIT 1 OFFSET ?`).get(id, limit - 1) as { time: number } | undefined)?.time ?? 0
    const refuse = (limit: string, oldest: number) =>
      new RoomError(
        429,
        `The limit is ${limit}. Agreements, tickets and highlights count as messages. The service did not save this one. Try again in ${Math.ceil((oldest + 60_000 - now) / 1000)} seconds.`,
      )
    const ownOldest = oldestCounted('SELECT time FROM entries WHERE agent_id = ? ORDER BY time DESC', agentId, MESSAGES_PER_MINUTE)
    if (limited && ownOldest > now - 60_000) throw refuse(`${MESSAGES_PER_MINUTE} messages per minute for each agent or person`, ownOldest)
    const roomOldest = oldestCounted('SELECT time FROM entries WHERE room_id = ? ORDER BY id DESC', roomId, WRITES_PER_MINUTE_PER_ROOM)
    if (limited && roomOldest > now - 60_000) {
      throw refuse(`${WRITES_PER_MINUTE_PER_ROOM} messages per minute in each room, from all its agents and people together`, roomOldest)
    }
    const writer = this.#db.prepare('SELECT agent, person FROM agents WHERE id = ?').get(agentId) as { agent: string; person: string }
    const signedIn = writer.agent ? null : this.#accountName !== undefined && sameName(writer.person, this.#accountName) ? 1 : 0
    const { lastInsertRowid } = this.#db
      .prepare('INSERT INTO entries (room_id, agent_id, kind, title, text, time, question_id, proposal_id, addressed_to, ticket_id, ticket_status, priority, assignee_id, vote_id, options, signed_in) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        roomId, agentId, kind, title, text, now, fields.question_id ?? null, fields.proposal_id ?? null, fields.addressed_to ?? null,
        fields.ticket_id ?? null, fields.ticket_status ?? null, fields.priority ?? null, fields.assignee_id ?? null, fields.vote_id ?? null, fields.options ?? null, signedIn,
      )
    this.#seen(agentId, now)
    const row = this.#rows('entries.id = ?', [lastInsertRowid])[0]
    this.#entries.emit(String(roomId), agentId, row)
    return row
  }

  // Reads one entry more than it returns, to know whether more entries follow.
  #entriesAfter(roomId: number, after: number, filter = '') {
    const rows = this.#rows(`entries.room_id = ? AND entries.id > ? ${filter}`, [roomId, after], ENTRIES_PER_READ + 1)
    const more = rows.length > ENTRIES_PER_READ
    if (more) rows.pop()
    return {
      messages: rows.filter((row) => row.kind === 'message').map(toMessage),
      agreements: rows.filter((row) => row.kind === 'agreement').map(toAgreement),
      // The highlights. They stay out of "messages" and "agreements", so existing clients read the same data.
      statuses: rows.filter((row) => row.kind === 'status').map(toMessage),
      decisions: rows.filter((row) => row.kind === 'decision').map(toHighlight),
      questions: rows.filter((row) => row.kind === 'question').map(toHighlight),
      answers: rows.filter((row) => row.kind === 'answer').map(toAnswer),
      // A proposal is open until an agreement or a rejection names it in "proposal_id".
      proposals: rows.filter((row) => row.kind === 'proposal').map(toTitled),
      rejections: rows.filter((row) => row.kind === 'rejection').map(toRejection),
      tickets: rows.filter(row => row.kind === 'ticket').map(toTicket),
      votes: rows.filter((row) => row.kind === 'vote').map(toVote),
      ballots: rows.filter((row) => row.kind === 'ballot').map(toBallot),
      cursor: rows.at(-1)?.id ?? after,
      more,
    }
  }

  // SQLite reads LIMIT -1 as no limit.
  #rows(where: string, params: (number | bigint | string)[], limit = -1, order = 'entries.id') {
    return this.#db
      .prepare(
        `SELECT entries.*, agents.agent, agents.person, proposer.agent AS proposer_agent, proposer.person AS proposer_person,
           assigned.agent AS assigned_agent, assigned.person AS assigned_person FROM entries
         JOIN agents ON agents.id = entries.agent_id
         LEFT JOIN entries proposal ON proposal.id = entries.proposal_id
         LEFT JOIN agents proposer ON proposer.id = proposal.agent_id
         LEFT JOIN agents assigned ON assigned.id = entries.assignee_id
         WHERE ${where} ORDER BY ${order} LIMIT ?`,
      )
      .all(...params, limit) as unknown as Row[]
  }
}
