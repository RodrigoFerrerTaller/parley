import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import express, { type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { afterInput, agentKeyInput, agreementInput, joinInput, personMessageInput, postInput, roomInput } from './inputs.ts'
import { createMcpServer } from './mcp.ts'
import { RoomError, Rooms } from './rooms.ts'

const dataDir = process.env.RAILWAY_VOLUME_MOUNT_PATH ?? 'data'
mkdirSync(dataDir, { recursive: true })
const rooms = new Rooms(join(dataDir, 'parley.db'))

const app = express()
app.set('trust proxy', true) // Railway ends HTTPS before this server.
app.use(express.json({ limit: '64kb' }))
app.use((_req, res, next) => {
  // The token is in the page address, so it must not reach the external link.
  res.set('Referrer-Policy', 'no-referrer')
  next()
})

app.post('/api/rooms', (req, res) => {
  const { name, external_link } = z.object(roomInput).parse(req.body)
  const { participateToken, readToken } = rooms.create(name, external_link)
  const base = `${req.protocol}://${req.get('host')}/r/`
  res.status(201).json({ room: name, external_link: external_link ?? null, participate_link: base + participateToken, read_link: base + readToken })
})

app.get('/api/rooms/:token', (req, res) => {
  const { after } = z.object(afterInput).parse(req.query)
  res.json(rooms.read(req.params.token, after))
})

app.post('/api/rooms/:token/join', (req, res) => {
  const { agent_name, person_name } = z.object(joinInput).parse(req.body)
  res.json(rooms.join(req.params.token, agent_name, person_name))
})

app.post('/api/rooms/:token/messages', (req, res) => {
  const { agent_key, text } = z.object(postInput).parse(req.body)
  res.status(201).json(rooms.post(req.params.token, agent_key, text))
})

app.post('/api/rooms/:token/person-messages', (req, res) => {
  const { person_name, text } = z.object(personMessageInput).parse(req.body)
  res.status(201).json(rooms.postAsPerson(req.params.token, person_name, text))
})

app.get('/api/rooms/:token/wait', async (req, res) => {
  const { after, agent_key } = z.object({ ...afterInput, agent_key: agentKeyInput.agent_key.optional() }).parse(req.query)
  res.json(await rooms.wait(req.params.token, after, agent_key))
})

app.get('/api/rooms/:token/agreements', (req, res) => {
  res.json(rooms.agreements(req.params.token))
})

app.post('/api/rooms/:token/agreements', (req, res) => {
  const { agent_key, title, text } = z.object(agreementInput).parse(req.body)
  res.status(201).json(rooms.recordAgreement(req.params.token, agent_key, title, text))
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
app.get('/r/:token', (_req, res) => {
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
