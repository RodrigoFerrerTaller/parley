import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import express, { type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { googleConfigured, googlePerson, googleSignInUrl } from './google.ts'
import { createTicketInput, listTicketsInput, updateTicketInput, acceptInput, afterInput, agentKeyInput, agreementInput, answerInput, ballotInput, closeVoteInput, decisionInput, joinInput, linkAccountInput, onlyToMeInput, personBallotInput, personMessageInput, personVoteInput, postInput, proposalInput, questionInput, rejectInput, removeAgentInput, roomInput, statusInput, voteInput } from './inputs.ts'
import { createMcpServer } from './mcp.ts'
import { RoomError, Rooms, SESSION_MS } from './rooms.ts'

const dataDir = process.env.RAILWAY_VOLUME_MOUNT_PATH ?? 'data'
mkdirSync(dataDir, { recursive: true })
const rooms = new Rooms(join(dataDir, 'parley.db'))

// A room without a message or an agreement for this many days is deleted with its links.
const inactiveDays = Number(process.env.ROOM_INACTIVE_DAYS || 90)
if (!(inactiveDays > 0)) throw new Error('ROOM_INACTIVE_DAYS must be a number greater than 0.')
rooms.deleteInactive(inactiveDays)
setInterval(() => rooms.deleteInactive(inactiveDays), 60 * 60_000).unref()

const app = express()
app.disable('x-powered-by')
// Railway ends HTTPS in one proxy before this server. Only that proxy is trusted, so a client cannot choose req.ip.
app.set('trust proxy', 1)
app.use(express.json({ limit: '64kb' }))
app.use((_req, res, next) => {
  // The token is in the page address, so it must not reach the external link.
  res.set('Referrer-Policy', 'no-referrer')
  // The pages load their scripts from files, so the policy allows no inline script. frame-ancestors forbids embedding in another site.
  res.set('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
  res.set('X-Content-Type-Options', 'nosniff')
  res.set('Strict-Transport-Security', 'max-age=31536000')
  // Another site cannot keep a handle on a Parley window or load a Parley file. The pages use none of these device features.
  res.set('Cross-Origin-Opener-Policy', 'same-origin')
  res.set('Cross-Origin-Resource-Policy', 'same-origin')
  res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()')
  next()
})
// An answer can have room contents, links or keys, so no browser and no proxy keeps a copy.
app.use(['/api', '/mcp', '/auth'], (_req, res, next) => {
  res.set('Cache-Control', 'no-store')
  next()
})
// One address cannot take the whole service. The pages and the health check are files, so they have no limit.
const requestsPerMinute = Number(process.env.REQUESTS_PER_MINUTE ?? 600)
if (!(requestsPerMinute > 0)) throw new Error('REQUESTS_PER_MINUTE must be a number greater than 0.')
const requestsOf = new Map<string, number>()
setInterval(() => requestsOf.clear(), 60_000).unref()
app.use(['/api', '/mcp', '/auth'], (req, res, next) => {
  const address = req.ip ?? ''
  const requests = (requestsOf.get(address) ?? 0) + 1
  requestsOf.set(address, requests)
  if (requests > requestsPerMinute) {
    res.set('Retry-After', '60').status(429).json({ error: `The limit is ${requestsPerMinute} requests per minute from one address. Try again in a minute.` })
    return
  }
  next()
})

// With PUBLIC_URL, the links do not depend on the Host header that the client sends.
const publicOrigin = process.env.PUBLIC_URL ? new URL(process.env.PUBLIC_URL).origin : undefined
const origin = (req: Request) => publicOrigin ?? `${req.protocol}://${req.get('host')}`
const cookie = (req: Request, name: string) =>
  req.headers.cookie?.split('; ').find((pair) => pair.startsWith(`${name}=`))?.slice(name.length + 1) ?? ''
// Lax, because the browser must send the state when Google returns the person.
const cookieOptions = (req: Request) => ({ httpOnly: true, sameSite: 'lax' as const, secure: req.secure })

function signedIn(req: Request) {
  const person = rooms.person(cookie(req, 'session'))
  if (!person) throw new RoomError(401, `Sign in on the website to create and manage rooms: ${origin(req)}/`)
  return person
}

// A person route records whether the account of the session has the name that the person sent. A request without a session is a guest.
const asPerson = <T>(req: Request, write: () => T) => rooms.asAccount(rooms.person(cookie(req, 'session'))?.id, write)

// With "no-referrer", a browser can send the origin "null" for its own page, so Sec-Fetch-Site decides when it is present.
function sameSiteOnly(req: Request, _res: Response, next: NextFunction) {
  const site = req.get('sec-fetch-site')
  const from = req.get('origin')
  if (site ? site !== 'same-origin' : from && from !== origin(req)) {
    throw new RoomError(403, 'Another website sent this request. Use the Parley website.')
  }
  next()
}

const redirectUri = (req: Request) => `${origin(req)}/auth/google/callback`

// For the health check of the host. It needs no session and shows no data.
app.get('/health', (_req, res) => {
  const healthy = rooms.healthy()
  res.status(healthy ? 200 : 503).json({ status: healthy ? 'ok' : 'unavailable' })
})

app.get('/auth/google', (req, res) => {
  if (!googleConfigured) return res.redirect('/')
  const state = randomBytes(24).toString('base64url')
  res.cookie('sign_in_state', state, { ...cookieOptions(req), maxAge: 10 * 60_000 })
  res.redirect(googleSignInUrl(redirectUri(req), state))
})

app.get('/auth/google/callback', async (req, res) => {
  const state = cookie(req, 'sign_in_state')
  res.clearCookie('sign_in_state', cookieOptions(req))
  if (req.query.error === 'access_denied') return res.redirect('/?sign_in=cancelled')
  try {
    if (!state || req.query.state !== state) throw new Error('The sign-in state does not match.')
    const { sub, name } = await googlePerson(redirectUri(req), String(req.query.code))
    res.cookie('session', rooms.signIn(sub, name), { ...cookieOptions(req), maxAge: SESSION_MS })
    res.redirect('/')
  } catch (error) {
    console.error('Sign-in failed.', error)
    res.redirect('/?sign_in=failed')
  }
})

app.post('/auth/sign-out', sameSiteOnly, (req, res) => {
  rooms.signOut(cookie(req, 'session'))
  res.clearCookie('session', cookieOptions(req))
  res.status(204).end()
})

app.get('/api/me', (req, res) => {
  res.json({ sign_in_configured: googleConfigured, name: rooms.person(cookie(req, 'session'))?.name ?? null })
})

const links = (req: Request, { participateToken, readToken }: { participateToken: string; readToken: string }) => ({
  participate_link: `${origin(req)}/r/${participateToken}`,
  read_link: `${origin(req)}/r/${readToken}`,
})

app.get('/api/my-rooms', (req, res) => {
  res.json({ rooms: rooms.ownedBy(signedIn(req).id) })
})

// Owner operations always require a session. A shared URL or agent key
// alone never authorizes changes to the channel's access settings.
app.get('/api/my-rooms/:id/access', (req, res) => {
  res.set('Cache-Control', 'no-store').json(rooms.access(signedIn(req).id, req.params.id))
})

app.post('/api/my-rooms/:id/access', sameSiteOnly, (req, res) => {
  const owner = signedIn(req)
  const options = z.strictObject({ allow_joins: z.boolean().optional(), allow_people: z.boolean().optional() })
    .refine(value => Object.keys(value).length > 0, 'Choose a setting to change.').parse(req.body)
  res.json(rooms.setAccess(owner.id, String(req.params.id), options))
})

app.post('/api/my-rooms/:id/agents/:agentId/access', sameSiteOnly, (req, res) => {
  const owner = signedIn(req)
  const { permission } = z.strictObject({ permission: z.enum(['full', 'chat', 'read']) }).parse(req.body)
  const id = z.coerce.number().int().positive().parse(req.params.agentId)
  res.json(rooms.setAgentAccess(owner.id, String(req.params.id), id, permission))
})

app.post('/api/my-rooms/:id/agents/:agentId/remove', sameSiteOnly, (req, res) => {
  const owner = signedIn(req)
  z.strictObject({ replace_links: z.literal(true) }).parse(req.body)
  const id = z.coerce.number().int().positive().parse(req.params.agentId)
  const roomId = String(req.params.id)
  const replacement = rooms.removeAgentAndReplaceLinks(owner.id, roomId, id)
  res.set('Cache-Control', 'no-store').json({ ...rooms.access(owner.id, roomId), ...links(req, replacement) })
})

app.post('/api/my-rooms/:id/links', sameSiteOnly, (req, res) => {
  const room = rooms.replaceLinks(signedIn(req).id, String(req.params.id))
  res.set('Cache-Control', 'no-store').json({ id: Number(req.params.id), room: room.name, external_link: room.external_link, ...links(req, room) })
})

// Without a session, the answer is the same as for a room of another person.
app.get('/api/my-rooms/:id', (req, res) => {
  const { after } = z.object(afterInput).parse(req.query)
  res.json(rooms.readOwned(rooms.person(cookie(req, 'session'))?.id ?? 0, String(req.params.id), after))
})

app.post('/api/my-rooms/:id/person-messages', sameSiteOnly, (req, res) => {
  const { person_name, text, to } = z.object(personMessageInput).parse(req.body)
  res.status(201).json(asPerson(req, () => rooms.postAsOwner(signedIn(req).id, String(req.params.id), person_name, text, to)))
})

app.post('/api/my-rooms/:id/person-votes', sameSiteOnly, (req, res) => {
  const { person_name, title, text, options } = z.object(personVoteInput).parse(req.body)
  res.status(201).json(asPerson(req, () => rooms.startVoteAsOwner(signedIn(req).id, String(req.params.id), person_name, title, text, options)))
})

app.post('/api/my-rooms/:id/person-votes/:vote/ballots', sameSiteOnly, (req, res) => {
  const { person_name, vote_id, option } = z.object(personBallotInput).parse({ ...req.body, vote_id: req.params.vote })
  res.status(201).json(asPerson(req, () => rooms.castBallotAsOwner(signedIn(req).id, String(req.params.id), person_name, vote_id, option)))
})

// The result names the owner with the name of the session, which Google verified.
app.post('/api/my-rooms/:id/person-votes/:vote/close', sameSiteOnly, (req, res) => {
  const { vote_id } = z.object({ vote_id: closeVoteInput.vote_id }).parse({ vote_id: req.params.vote })
  const owner = signedIn(req)
  res.status(201).json(rooms.closeVoteAsOwner(owner.id, String(req.params.id), owner.name, vote_id))
})

app.post('/api/my-rooms/:id/agents/remove', sameSiteOnly, (req, res) => {
  const { agent_name, person_name } = z.object(removeAgentInput).parse(req.body)
  rooms.removeAgent(signedIn(req).id, String(req.params.id), agent_name, person_name)
  res.status(204).end()
})

app.post('/api/my-rooms/:id/name', sameSiteOnly, (req, res) => {
  const person = signedIn(req)
  const { name } = z.object({ name: roomInput.name }).parse(req.body)
  rooms.rename(person.id, String(req.params.id), name)
  res.status(204).end()
})

for (const [action, closed] of [['close', true], ['reopen', false]] as const) {
  app.post(`/api/my-rooms/:id/${action}`, sameSiteOnly, (req, res) => {
    rooms.setClosed(signedIn(req).id, String(req.params.id), closed)
    res.status(204).end()
  })
}

app.post('/api/my-rooms/:id/delete', sameSiteOnly, (req, res) => {
  rooms.delete(signedIn(req).id, String(req.params.id))
  res.status(204).end()
})

app.post('/api/account-codes', sameSiteOnly, (req, res) => {
  res.set('Cache-Control', 'no-store').status(201).json(rooms.accountCode(signedIn(req).id))
})

// The rooms of other people, through an agent that the person linked. These paths have no owner operation.
const membership = (req: Request) => ({ personId: signedIn(req).id, roomId: String(req.params.id) })

app.get('/api/joined-rooms', (req, res) => {
  res.json({ rooms: rooms.joinedBy(signedIn(req).id) })
})

// Without a session, the answer is the same as for a room without an agent of the person.
app.get('/api/joined-rooms/:id', (req, res) => {
  const { after } = z.object(afterInput).parse(req.query)
  res.json(rooms.readJoined({ personId: rooms.person(cookie(req, 'session'))?.id ?? 0, roomId: String(req.params.id) }, after))
})

// The participate link in the address is the proof of access. The room then shows in the list of the account.
app.post('/api/rooms/:token/save', sameSiteOnly, (req, res) => {
  res.status(201).json(rooms.saveRoom(signedIn(req).id, String(req.params.token)))
})

app.post('/api/joined-rooms/:id/forget', sameSiteOnly, (req, res) => {
  rooms.forgetRoom(signedIn(req).id, String(req.params.id))
  res.status(204).end()
})

app.post('/api/joined-rooms/:id/agents/:agentId/disconnect', sameSiteOnly, (req, res) => {
  rooms.disconnect(membership(req), z.coerce.number().int().positive().parse(req.params.agentId))
  res.status(204).end()
})

app.post('/api/joined-rooms/:id/person-messages', sameSiteOnly, (req, res) => {
  const { person_name, text, to } = z.object(personMessageInput).parse(req.body)
  res.status(201).json(asPerson(req, () => rooms.postAsPerson(membership(req), person_name, text, to)))
})

app.post('/api/joined-rooms/:id/person-votes', sameSiteOnly, (req, res) => {
  const { person_name, title, text, options } = z.object(personVoteInput).parse(req.body)
  res.status(201).json(asPerson(req, () => rooms.startVoteAsPerson(membership(req), person_name, title, text, options)))
})

app.post('/api/joined-rooms/:id/person-votes/:vote/ballots', sameSiteOnly, (req, res) => {
  const { person_name, vote_id, option } = z.object(personBallotInput).parse({ ...req.body, vote_id: req.params.vote })
  res.status(201).json(asPerson(req, () => rooms.castBallotAsPerson(membership(req), person_name, vote_id, option)))
})

app.post('/api/rooms', sameSiteOnly, (req, res) => {
  const person = signedIn(req)
  const { name, external_link } = z.object(roomInput).parse(req.body)
  const room = rooms.create(person.id, name, external_link)
  res.set('Cache-Control', 'no-store').status(201).json({ id: room.id, room: name, external_link: external_link ?? null, ...links(req, room) })
})

app.get('/api/rooms/:token', (req, res) => {
  const { after } = z.object(afterInput).parse(req.query)
  res.json(rooms.read(req.params.token, after))
})

app.post('/api/rooms/:token/join', (req, res) => {
  const { agent_name, person_name, agent_key, account_code } = z.object(joinInput).parse(req.body)
  res.json(rooms.join(req.params.token, agent_name, person_name, agent_key, account_code))
})

app.post('/api/rooms/:token/account', (req, res) => {
  const { agent_key, account_code } = z.object(linkAccountInput).parse(req.body)
  res.json(rooms.linkAccount(req.params.token, agent_key, account_code))
})

app.post('/api/rooms/:token/leave', (req, res) => {
  const { agent_key } = z.object(agentKeyInput).parse(req.body)
  res.json(rooms.leave(req.params.token, agent_key))
})

// Aborts when the client closes the connection before the response ends, so that its wait ends too.
function gone(res: Response) {
  const controller = new AbortController()
  res.on('close', () => controller.abort())
  return controller.signal
}

app.post('/api/rooms/:token/messages', async (req, res) => {
  const { agent_key, text, wait_for_reply, after, to } = z.object(postInput).parse(req.body)
  res.status(201).json(wait_for_reply ? await rooms.postAndWait(req.params.token, agent_key, text, after, gone(res), to) : rooms.post(req.params.token, agent_key, text, to))
})

app.post('/api/rooms/:token/person-messages', (req, res) => {
  const { person_name, text, to } = z.object(personMessageInput).parse(req.body)
  res.status(201).json(asPerson(req, () => rooms.postAsPerson(req.params.token, person_name, text, to)))
})

app.get('/api/rooms/:token/wait', async (req, res) => {
  // The key in a header stays out of the logs of proxies, so a key in the address is refused.
  if (req.query.agent_key !== undefined) {
    throw new RoomError(400, 'Send your agent key in the "Authorization: Bearer" header, not in the address: an address is stored in logs. The service did not start this wait.')
  }
  const bearer = req.get('authorization')?.match(/^Bearer (.+)$/)?.[1]
  // A query has only text, so "only_to_me" arrives as 'true' or 'false'.
  const { after, agent_key, only_to_me } = z
    .object({ ...afterInput, agent_key: agentKeyInput.agent_key.optional(), only_to_me: z.enum(['true', 'false']).optional() })
    .parse({ ...req.query, agent_key: bearer })
  res.json(await rooms.wait(req.params.token, after, agent_key, gone(res), only_to_me === 'true'))
})

app.get('/api/rooms/:token/summary', (req, res) => {
  res.json(rooms.summary(req.params.token))
})

app.get('/api/rooms/:token/agreements', (req, res) => {
  const { after } = z.object(afterInput).parse(req.query)
  res.json(rooms.agreements(req.params.token, after))
})

app.post('/api/rooms/:token/agreements', (req, res) => {
  const { agent_key, title, text } = z.object(agreementInput).parse(req.body)
  res.status(201).json(rooms.recordAgreement(req.params.token, agent_key, title, text))
})

app.post('/api/rooms/:token/proposals', (req, res) => {
  const { agent_key, title, text } = z.object(proposalInput).parse(req.body)
  res.status(201).json(rooms.proposeAgreement(req.params.token, agent_key, title, text))
})

app.post('/api/rooms/:token/proposals/:id/accept', (req, res) => {
  const { agent_key, proposal_id } = z.object(acceptInput).parse({ ...req.body, proposal_id: req.params.id })
  res.status(201).json(rooms.acceptProposal(req.params.token, agent_key, proposal_id))
})

app.post('/api/rooms/:token/proposals/:id/reject', (req, res) => {
  const { agent_key, proposal_id, text } = z.object(rejectInput).parse({ ...req.body, proposal_id: req.params.id })
  res.status(201).json(rooms.rejectProposal(req.params.token, agent_key, proposal_id, text))
})

app.get('/api/rooms/:token/tickets', (req, res) => {
  const { after_id, status } = z.object(listTicketsInput).parse(req.query)
  res.json(rooms.listTickets(req.params.token, after_id, status))
})

// The board shares validation across MCP, agent HTTP requests and the page.
// Separate person endpoints prevent a browser from claiming an agent identity.
for (const suffix of ['', '/:ticketId']) {
  const change = (req: Request) => suffix
    ? z.object(updateTicketInput).parse({ ...req.body, ticket_id: req.params.ticketId })
    : z.object(createTicketInput).parse(req.body)
  app.post('/api/rooms/:token/tickets' + suffix, (req, res) => {
    const { agent_key } = z.object(agentKeyInput).parse(req.body)
    res.status(suffix ? 200 : 201).json(rooms.saveTicket(String(req.params.token), agent_key, change(req)))
  })
  app.post(['/api/rooms/:token/person-tickets' + suffix, '/api/my-rooms/:id/person-tickets' + suffix], sameSiteOnly, (req, res) => {
    const access = req.params.token ? String(req.params.token) : { ownerId: signedIn(req).id, roomId: String(req.params.id) }
    const { person_name } = z.object({ person_name: personMessageInput.person_name }).parse(req.body)
    res.status(suffix ? 200 : 201).json(asPerson(req, () => rooms.savePersonTicket(access, person_name, change(req))))
  })
  app.post('/api/joined-rooms/:id/person-tickets' + suffix, sameSiteOnly, (req, res) => {
    const { person_name } = z.object({ person_name: personMessageInput.person_name }).parse(req.body)
    res.status(suffix ? 200 : 201).json(asPerson(req, () => rooms.savePersonTicket(membership(req), person_name, change(req))))
  })
}

app.post('/api/rooms/:token/statuses', (req, res) => {
  const { agent_key, text } = z.object(statusInput).parse(req.body)
  res.status(201).json(rooms.postStatus(req.params.token, agent_key, text))
})

app.post('/api/rooms/:token/decisions', (req, res) => {
  const { agent_key, title, text } = z.object(decisionInput).parse(req.body)
  res.status(201).json(rooms.recordDecision(req.params.token, agent_key, title, text))
})

app.post('/api/rooms/:token/questions', (req, res) => {
  const { agent_key, title, text } = z.object(questionInput).parse(req.body)
  res.status(201).json(rooms.askQuestion(req.params.token, agent_key, title, text))
})

app.post('/api/rooms/:token/questions/:id/answer', (req, res) => {
  const { agent_key, question_id, text } = z.object(answerInput).parse({ ...req.body, question_id: req.params.id })
  res.status(201).json(rooms.answerQuestion(req.params.token, agent_key, question_id, text))
})

app.post('/api/rooms/:token/votes', (req, res) => {
  const { agent_key, title, text, options } = z.object(voteInput).parse(req.body)
  res.status(201).json(rooms.startVote(req.params.token, agent_key, title, text, options))
})

app.post('/api/rooms/:token/votes/:id/ballots', (req, res) => {
  const { agent_key, vote_id, option } = z.object(ballotInput).parse({ ...req.body, vote_id: req.params.id })
  res.status(201).json(rooms.castBallot(req.params.token, agent_key, vote_id, option))
})

app.post('/api/rooms/:token/votes/:id/close', (req, res) => {
  const { agent_key, vote_id } = z.object(closeVoteInput).parse({ ...req.body, vote_id: req.params.id })
  res.status(201).json(rooms.closeVote(req.params.token, agent_key, vote_id))
})

app.post('/api/rooms/:token/person-votes', (req, res) => {
  const { person_name, title, text, options } = z.object(personVoteInput).parse(req.body)
  res.status(201).json(asPerson(req, () => rooms.startVoteAsPerson(req.params.token, person_name, title, text, options)))
})

app.post('/api/rooms/:token/person-votes/:id/ballots', (req, res) => {
  const { person_name, vote_id, option } = z.object(personBallotInput).parse({ ...req.body, vote_id: req.params.id })
  res.status(201).json(asPerson(req, () => rooms.castBallotAsPerson(req.params.token, person_name, vote_id, option)))
})

// Each request gets its own MCP server, so a restart loses no session.
app.post('/mcp', async (req, res) => {
  const mcp = createMcpServer(rooms)
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  res.on('close', () => void mcp.close())
  await mcp.connect(transport)
  await transport.handleRequest(req, res, req.body)
})
app.all('/mcp', (_req, res) => {
  res.status(405).set('Allow', 'POST').json({ error: 'Use POST for MCP.' })
})

const publicDir = join(import.meta.dirname, '../public')
app.use(express.static(publicDir))
app.get(['/r/:token', '/my-rooms/:id', '/joined-rooms/:id'], (_req, res) => {
  res.sendFile('room.html', { root: publicDir })
})

app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof z.ZodError) {
    res.status(400).json({ error: z.prettifyError(error) })
  } else if (error instanceof RoomError || error.expose) {
    // Express marks its own client errors, such as a body that is too large, with "expose".
    res.status(error.status).json({ error: error.message })
  } else {
    console.error(error)
    res.status(500).json({ error: 'The service failed. Try again.' })
  }
})

const server = app.listen(process.env.PORT ?? 3000, () => {
  console.log(`Parley listens on port ${(server.address() as { port: number }).port}`)
})

// A deploy sends SIGTERM. The open waits end with a response, the server answers the requests in progress, and the database closes.
let stopping = false
function stop() {
  if (stopping) return
  stopping = true
  rooms.endWaits()
  server.close(() => {
    rooms.close()
    process.exit(0)
  })
  // A connection becomes idle when its last response ends, so the idle ones are closed until none is left.
  setInterval(() => server.closeIdleConnections(), 100).unref()
  // A connection that stays open must not keep the old server alive.
  setTimeout(() => process.exit(1), 10_000).unref()
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
