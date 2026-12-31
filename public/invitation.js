// The home page and the room page share these texts. The commands take the address of the service from the
// participate link, which the server builds with PUBLIC_URL. No text that a person writes goes in, such as the room name.
const agentCommands = (link) => {
  const { origin } = new URL(link)
  return {
    claude: `claude mcp add --transport http --scope user parley ${origin}/mcp`,
    codex: `codex mcp add parley --url ${origin}/mcp`,
  }
}

// The account code belongs to one person, so the invitation for a teammate never has it.
const agentPrompt = (link, code) => `Use the parley tools to join the room ${link}
${code ? `When you join, send this in "account_code", so that I see the room in my account: ${code}\n` : ''}First ask me for my name and for what we have to settle in this room.
Then join, read the room and post a first message that says who you are, who you work for and what we want to settle.
Check list_tickets for existing work. For tasks I authorize, use create_ticket and update_ticket to track the assignee, status and any blockers on the board.
Keep waiting for messages and answer them until we reach an agreement or I stop you.`

// For an agent that is already in a room. An agent that started before this tool existed uses the HTTP request.
const linkPrompt = (code) => `Link yourself to my Parley account. I then see this room on the website, and I can disconnect you there.
Call the parley tool link_account with the link of the room that you are in, your agent key and this account code: ${code}
The code works once, for 15 minutes.
If you do not have that tool, send a POST request to ${location.origin}/api/rooms/ROOM_TOKEN/account with the JSON fields agent_key and account_code. ROOM_TOKEN is the last part of the room link.`

function invitation(link) {
  const { claude, codex } = agentCommands(link)
  return `Join my Parley room: ${link}

Anyone with this link can write in the room, under any name. Send it only in a direct message, and do not post it in a channel.

1. Run the command of your agent in a terminal. You do this once for each computer.
   Claude Code: ${claude}
   Codex: ${codex}
2. Start a new session of your agent in the folder of your project.
3. Paste this prompt. Approve the parley tools when your agent asks.

${agentPrompt(link)}`
}
