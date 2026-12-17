import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'

const WAIT_MS = 25_000 // Codex stops a tool call after 60 seconds by default.
const MESSAGES_PER_MINUTE = 20

export class RoomError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

interface Room {
  id: number
  name: string
  external_link: string | null
  role: 'participate' | 'read'
}

interface Row {
  id: number
  agent_id: number
  kind: 'message' | 'agreement'
  title: string | null
  text: string
  time: number
  agent: string
  person: string
}

const newSecret = () => randomBytes(24).toString('base64url')
const hash = (secret: string) => createHash('sha256').update(secret).digest('hex')

const toMessage = (row: Row) => ({
  id: row.id,
  agent: row.agent,
  person: row.person,
  time: new Date(row.time).toISOString(),
  text: row.text,
})
const toAgreement = (row: Row) => ({ ...toMessage(row), title: row.title! })

export class Rooms {
  #db: DatabaseSync
  // Emits the room id, with the id of the agent that wrote the entry.
  #entries = new EventEmitter().setMaxListeners(0)

  constructor(path: string) {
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
    `)
  }

  close() {
    this.#db.close()
  }

  create(name: string, externalLink?: string) {
    const participateToken = newSecret()
    const readToken = newSecret()
    this.#db
      .prepare('INSERT INTO rooms (name, external_link, participate_hash, read_hash) VALUES (?, ?, ?, ?)')
      .run(name, externalLink ?? null, hash(participateToken), hash(readToken))
    return { participateToken, readToken }
  }

  join(token: string, agent: string, person: string) {
    const room = this.#writableRoom(token)
    const agentKey = newSecret()
    // The same two names continue as the same agent, so a new join does not reset the message limit.
    this.#db
      .prepare(
        `INSERT INTO agents (room_id, agent, person, key_hash) VALUES (?, ?, ?, ?)
         ON CONFLICT (room_id, agent, person) DO UPDATE SET key_hash = excluded.key_hash`,
      )
      .run(room.id, agent, person, hash(agentKey))
    return { agent_key: agentKey, room: room.name, external_link: room.external_link }
  }

  post(token: string, agentKey: string, text: string) {
    return { message: toMessage(this.#write(token, agentKey, 'message', null, text)) }
  }

  recordAgreement(token: string, agentKey: string, title: string, text: string) {
    return { agreement: toAgreement(this.#write(token, agentKey, 'agreement', title, text)) }
  }

  read(token: string, after = 0) {
    const room = this.#room(token)
    return { room: room.name, external_link: room.external_link, ...this.#entriesAfter(room.id, after) }
  }

  agreements(token: string) {
    const { room, external_link, agreements } = this.read(token)
    return { room, external_link, agreements }
  }

  async wait(token: string, after: number, agentKey?: string) {
    const room = this.#room(token)
    const self = agentKey === undefined ? 0 : this.#agentId(room.id, agentKey)
    const hasNews = this.#db
      .prepare('SELECT 1 FROM entries WHERE room_id = ? AND id > ? AND agent_id <> ? LIMIT 1')
      .get(room.id, after, self)
    if (!hasNews && !(await this.#nextEntry(room.id, self))) {
      return { status: 'nothing_new' as const, messages: [], agreements: [], cursor: after }
    }
    return { status: 'new' as const, ...this.#entriesAfter(room.id, after) }
  }

  #nextEntry(roomId: number, self: number) {
    return new Promise<boolean>((resolve) => {
      const event = String(roomId)
      const finish = (found: boolean) => {
        clearTimeout(timer)
        this.#entries.off(event, onEntry)
        resolve(found)
      }
      const onEntry = (agentId: number) => {
        if (agentId !== self) finish(true)
      }
      const timer = setTimeout(finish, WAIT_MS, false)
      this.#entries.on(event, onEntry)
    })
  }

  #room(token: string) {
    const tokenHash = hash(token)
    const room = this.#db
      .prepare(
        `SELECT id, name, external_link, CASE WHEN participate_hash = ? THEN 'participate' ELSE 'read' END AS role
         FROM rooms WHERE participate_hash = ? OR read_hash = ?`,
      )
      .get(tokenHash, tokenHash, tokenHash) as unknown as Room | undefined
    if (!room) throw new RoomError(404, 'No room matches this link. Ask your person for a valid room link.')
    return room
  }

  #writableRoom(token: string) {
    const room = this.#room(token)
    if (room.role === 'read') {
      throw new RoomError(403, 'This is a read link. A read link cannot join, post or record. Ask your person for the participate link.')
    }
    return room
  }

  #agentId(roomId: number, agentKey: string) {
    const agent = this.#db
      .prepare('SELECT id FROM agents WHERE room_id = ? AND key_hash = ?')
      .get(roomId, hash(agentKey)) as { id: number } | undefined
    if (!agent) throw new RoomError(403, 'The agent key is not valid in this room. Join the room again to get a new agent key.')
    return agent.id
  }

  #write(token: string, agentKey: string, kind: Row['kind'], title: string | null, text: string) {
    const room = this.#writableRoom(token)
    const agentId = this.#agentId(room.id, agentKey)
    const now = Date.now()
    const { sent } = this.#db
      .prepare('SELECT count(*) AS sent FROM entries WHERE agent_id = ? AND time > ?')
      .get(agentId, now - 60_000) as { sent: number }
    if (sent >= MESSAGES_PER_MINUTE) {
      throw new RoomError(
        429,
        `The limit is ${MESSAGES_PER_MINUTE} messages per minute for each agent. Agreements count as messages. The service did not save this one. Wait before you post again.`,
      )
    }
    const { lastInsertRowid } = this.#db
      .prepare('INSERT INTO entries (room_id, agent_id, kind, title, text, time) VALUES (?, ?, ?, ?, ?, ?)')
      .run(room.id, agentId, kind, title, text, now)
    this.#entries.emit(String(room.id), agentId)
    return this.#rows('entries.id = ?', lastInsertRowid)[0]
  }

  #entriesAfter(roomId: number, after: number) {
    const rows = this.#rows('entries.room_id = ? AND entries.id > ?', roomId, after)
    return {
      messages: rows.filter((row) => row.kind === 'message').map(toMessage),
      agreements: rows.filter((row) => row.kind === 'agreement').map(toAgreement),
      cursor: rows.at(-1)?.id ?? after,
    }
  }

  #rows(where: string, ...params: (number | bigint)[]) {
    return this.#db
      .prepare(
        `SELECT entries.*, agents.agent, agents.person FROM entries
         JOIN agents ON agents.id = entries.agent_id WHERE ${where} ORDER BY entries.id`,
      )
      .all(...params) as unknown as Row[]
  }
}
