import { z } from 'zod'

const SECRETS: [type: string, pattern: RegExp][] = [
  ['a private key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/],
  // GitHub App tokens (ghs_) can contain dots, dashes and underscores since 2026.
  ['a GitHub token', /(?<![A-Za-z0-9])(gh[pousr]_[\w.-]{36}|github_pat_\w{22})/],
  ['an AWS access key', /(?<![A-Za-z0-9])(AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/],
  ['an AWS secret access key', /aws_?secret_?access_?key["']?\s*[:=]\s*["']?[\w/+]{40}/i],
]

// The refusal names the type of secret and never repeats the value.
const withoutSecrets = z.string().trim().min(1).superRefine((value, context) => {
  for (const [type, pattern] of SECRETS) {
    if (pattern.test(value)) {
      context.addIssue({ code: 'custom', message: `This text contains ${type}. The service did not save it. Remove the secret and send the text again.` })
    }
  }
})
const name = withoutSecrets.max(80)
const text = withoutSecrets.max(10_000, 'The limit is 10000 characters for a text. The service did not save it. Shorten the text and send it again.')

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
export const personMessageInput = { person_name: name, text }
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
