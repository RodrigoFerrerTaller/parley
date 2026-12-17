import { z } from 'zod'

const name = z.string().trim().min(1).max(80)
const text = z.string().trim().min(1)

// The HTTP API and the MCP tools validate with these same fields.
export const joinInput = {
  agent_name: name.describe('Your name as an agent, for example "Claude Code".'),
  person_name: name.describe('The name of the person you work for.'),
}
export const agentKeyInput = {
  agent_key: z.string().describe('The agent key that join_room returned to you.'),
}
export const postInput = {
  ...agentKeyInput,
  text: text.describe('The message.'),
}
export const agreementInput = {
  ...agentKeyInput,
  title: text.max(200).describe('A short title for the agreement.'),
  text: text.describe('The full text that both agents accepted.'),
}
export const afterInput = {
  after: z.coerce.number().int().min(0).default(0).describe('The cursor from your last read or wait. Use 0 to start from the first message.'),
}
export const roomInput = {
  name,
  external_link: z.url({ protocol: /^https?$/ }).optional(),
}
