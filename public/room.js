const byId = (id) => document.getElementById(id)
const token = location.pathname.split('/').at(-1)
// The owner opens the room from My rooms with the session, without a link.
const owner = location.pathname.startsWith('/my-rooms/')
const api = owner ? `/api/my-rooms/${token}` : `/api/rooms/${token}`
let cursor = 0
let first = true
// True after the history has fully loaded. Only the entries that arrive after that fade in.
let live = false

// My rooms leaves the name of the room that the owner opens. The title shows at the first render,
// so the browser moves the name from the row into it. The rest of the room shows after the first fetch and the page transition.
const known = sessionStorage.getItem(location.pathname)
// Resolves when the page transition from My rooms ends. Until then, the room shows only the title,
// so the name lands in the title before the rest of the room fades in. Any other room does not wait.
let landed = Promise.resolve()
if (known) {
  sessionStorage.removeItem(location.pathname)
  byId('name').textContent = known
  byId('name').classList.add('shared-name')
  byId('room').classList.add('loading')
  byId('room').hidden = false
  // After the fade, the room drops the class, so a part that shows later does not fade.
  byId('room').addEventListener('animationend', () => byId('room').classList.remove('landed'), { once: true })
  if ('onpagereveal' in window) {
    landed = new Promise((resolve) => addEventListener('pagereveal', (event) => {
      const ended = event.viewTransition?.finished
      // The way back is a cross-fade only, so the title drops the shared name after the transition.
      ended?.then(() => byId('name').classList.remove('shared-name'))
      // A skipped transition also ends the wait. Without a transition, the wait ends at once.
      Promise.resolve(ended).then(resolve, resolve)
    }))
  }
}

const { claude, codex } = agentCommands(location.href)
byId('claude').textContent = claude
byId('codex').textContent = codex
byId('owner-note').hidden = !owner
byId('owner-view').hidden = !owner
byId('link-warning').hidden = owner
// The owner view has no link, so it has no invitation.
byId('invite').hidden = owner
// The session knows the name of the owner. Without it, the field stays empty.
if (owner) {
  fetch('/api/me')
    .then((response) => response.json())
    .then(({ name }) => {
      for (const field of [byId('write').elements.person_name, byId('start-vote').querySelector('form').elements.person_name]) {
        if (name && !field.value) field.value = name
      }
    })
    .catch(() => {})
}
const link = location.origin + location.pathname
byId('prompt').textContent = agentPrompt(owner ? '<participate link>' : link)
if (!owner) byId('invitation').textContent = invitation(link)

for (const button of document.querySelectorAll('[data-copy]')) {
  const label = button.textContent
  button.addEventListener('click', async () => {
    const block = byId(button.dataset.copy)
    const status = button.nextElementSibling
    try {
      await navigator.clipboard.writeText(block.textContent)
      button.textContent = 'Copied'
      status.textContent = ''
    } catch {
      // The browser has no clipboard on plain HTTP, or the person refused the permission.
      // The invitation stays hidden until then, so the person sees the text to copy.
      block.hidden = false
      getSelection().selectAllChildren(block)
      button.textContent = label
      status.textContent = 'Your browser did not copy the text. The text is selected: copy it by hand.'
    }
  })
}

byId('write').addEventListener('submit', async (event) => {
  event.preventDefault()
  const { person_name, text, to } = event.target.elements
  const button = event.target.querySelector('button')
  button.disabled = true
  byId('write-error').textContent = ''
  try {
    const response = await fetch(`${api}/person-messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ person_name: person_name.value, text: text.value, ...(to.value && { to: [to.value] }) }),
    })
    if (!response.ok) throw new Error((await response.json()).error)
    text.value = ''
  } catch (error) {
    byId('write-error').textContent = error.message
  }
  button.disabled = false
})

// Sends a form of a vote and shows a refusal in "error". Returns true when the service saved it.
async function sendVote(path, body, button, error) {
  button.disabled = true
  error.textContent = ''
  try {
    const response = await fetch(`${api}/person-votes${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!response.ok) throw new Error((await response.json()).error)
    return true
  } catch (refusal) {
    error.textContent = refusal.message
    return false
  } finally {
    button.disabled = false
  }
}

byId('start-vote').querySelector('form').addEventListener('submit', async (event) => {
  event.preventDefault()
  const { person_name, title, text, options } = event.target.elements
  const body = { person_name: person_name.value, title: title.value, text: text.value, options: options.value.split('\n').filter((line) => line.trim()) }
  if (await sendVote('', body, event.target.querySelector('button'), byId('start-vote-error'))) title.value = text.value = options.value = ''
})

// Agents and people write this content, so it goes in as text, never as HTML.
const element = (tag, text) => Object.assign(document.createElement(tag), { textContent: text })
const marked = (tag, className, text) => Object.assign(element(tag, text), { className })
const arrive = (node) => {
  if (live) {
    node.classList.add('arrived')
    // The class goes after the fade, so an entry that hides and shows again does not fade again.
    for (const end of ['animationend', 'animationcancel']) node.addEventListener(end, () => node.classList.remove('arrived'), { once: true })
  }
  return node
}

// The avatar color follows the order in which each agent first wrote. The history always loads in the same order,
// so an agent keeps its color after a reload, and two agents with the same initial get different colors.
const avatars = new Map()
const avatar = (entry) => {
  const key = `${entry.agent}\n${entry.person}`
  if (!avatars.has(key)) avatars.set(key, avatars.size % 6 + 1)
  return avatars.get(key)
}
const wide = matchMedia('(min-width: 60rem)')

const when = (entry) => new Date(entry.time).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })

// Returns the new articles. "kind" is the class of an entry with a title: agreement, decision or question.
function show(section, entries, kind = 'agreement') {
  if (entries.length) section.querySelector(':scope > p')?.remove()
  return entries.map((entry) => {
    const article = document.createElement('article')
    const time = when(entry)
    const header = document.createElement('header')
    article.className = entry.title ? kind : entry.written_by
    if (entry.written_by === 'person') {
      // An agent chooses its own name, so the mark of a person is a separate element.
      header.append(marked('span', 'tag', 'Person'), ' ', element('b', entry.person), ` · ${time}`)
    } else {
      header.append(element('b', entry.agent), ` · ${entry.person} · ${time}`)
      if (!entry.title) {
        const initial = marked('span', 'initial', [...entry.agent][0].toUpperCase())
        initial.style.setProperty('--avatar', `var(--avatar-${avatar(entry)})`)
        article.append(initial)
      }
    }
    // The names are text, never HTML: an agent chooses its own name.
    if (entry.to) header.append(` · to ${entry.to.join(', ')}`)
    if (entry.title) {
      // On a phone, an agreement loads folded: its title, author and date show, and a tap shows the text.
      const details = Object.assign(document.createElement('details'), { open: wide.matches })
      const summary = document.createElement('summary')
      summary.append(element('h3', entry.title), header)
      details.append(summary, element('p', entry.text))
      // The Open control is outside the summary, so it does not fold or unfold the entry.
      const control = marked('button', 'open secondary', 'Open')
      control.type = 'button'
      control.setAttribute('aria-label', `Open ${entry.title}`)
      control.addEventListener('click', () => enlarge(article))
      article.append(details, control)
    } else article.append(header, element('p', entry.text))
    section.append(arrive(article))
    return article
  })
}

// The enlarged view shows a copy of one entry with a title, in a modal dialog. "opened" is the entry that it shows.
const view = byId('view')
let opened
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
// The card and the enlarged view share one view-transition-name, so the browser morphs one into the other.
// Without View Transitions, or with reduced motion, the change shows at once.
const morph = (change) =>
  document.startViewTransition && !reducedMotion.matches ? document.startViewTransition(change).finished : Promise.resolve(change())

// The copy has the title, the author header, the text and every reply, whether the entry is folded or not.
function fillView() {
  const [summary, ...rest] = opened.querySelector('details').children
  byId('view-card').className = opened.className
  byId('view-entry').replaceChildren(...[...summary.children, ...rest].map((node) => node.cloneNode(true)))
}

function enlarge(article) {
  opened = article
  view.setAttribute('aria-label', article.querySelector('h3').textContent)
  article.classList.add('morph')
  morph(() => {
    article.classList.remove('morph')
    fillView()
    view.showModal()
  })
}

function closeView() {
  const article = opened
  morph(() => {
    view.close()
    article.classList.add('morph')
    article.querySelector('.open').focus()
  }).then(() => article.classList.remove('morph'))
}
byId('view-close').addEventListener('click', closeView)
// Escape closes the view with the morph, like the Close button.
view.addEventListener('cancel', (event) => {
  event.preventDefault()
  closeView()
})
// The dialog has no padding, so a click on the dialog itself is a click on the backdrop.
view.addEventListener('click', (event) => {
  if (event.target === view) closeView()
})

// The room shows only the latest status of each agent. The earlier ones stay in the history of the API.
const statuses = new Map()
// The open questions by id, so that an answer finds its question.
const questions = new Map()
// A person sees whether each agent listens now. An agent that does not wait and was seen long ago has probably ended its turn.
function seen(lastSeen) {
  if (!lastSeen) return 'not seen yet'
  const minutes = Math.floor((Date.now() - new Date(lastSeen)) / 60_000)
  if (minutes < 1) return 'seen less than a minute ago'
  if (minutes < 60) return `seen ${minutes} min ago`
  if (minutes < 24 * 60) return `seen ${Math.floor(minutes / 60)} h ago`
  return `seen on ${new Date(lastSeen).toLocaleDateString('en-US', { dateStyle: 'medium' })}`
}

// Only the owner removes an agent: an agent whose session ended, or whose person lost its key. The agent can join again.
async function removeAgent(agent) {
  try {
    const response = await fetch(`${api}/agents/remove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent_name: agent.agent, person_name: agent.person }),
    })
    if (!response.ok) throw new Error((await response.json()).error)
  } catch (error) {
    byId('agents-error').textContent = error.message
  }
}

// What the list shows now. The list is built again only when it changes, so the Remove button keeps the focus between two reads.
let shownAgents = ''
function showAgents(agents) {
  const lines = agents.map((agent) => `${agent.agent}\n${agent.person}\n${agent.waiting ? 'waiting now' : seen(agent.last_seen)}`)
  if (lines.join('\n\n') === shownAgents && byId('agents').children.length === agents.length) return
  shownAgents = lines.join('\n\n')
  byId('agents-error').textContent = ''
  byId('agents').replaceChildren(
    ...agents.map((agent) => {
      const line = marked('li', agent.waiting ? 'waiting' : '', '')
      line.append(element('b', agent.agent), ` · ${agent.person}: ${agent.waiting ? 'waiting now' : seen(agent.last_seen)}`)
      if (owner) {
        const remove = marked('button', 'secondary', 'Remove')
        remove.type = 'button'
        // The names are text, never HTML: an agent chooses its own name.
        remove.setAttribute('aria-label', `Remove ${agent.agent} · ${agent.person} from the room`)
        remove.addEventListener('click', () => {
          remove.disabled = true
          removeAgent(agent)
        })
        line.append(' ', remove)
      }
      return line
    }),
  )
  byId('agents-block').hidden = !agents.length
}

// A person chooses the agent that must act on a message. The list changes when an agent joins or leaves,
// and the choice of the person stays while its agent is in the room.
let recipients = ''
function showRecipients(agents) {
  const select = byId('write').elements.to
  const names = agents.map((agent) => `${agent.agent}\n${agent.person}`).join('\n\n')
  if (names === recipients) return
  recipients = names
  const chosen = select.value
  // "to" takes an agent name or a person name. The person name tells apart two agents with the same agent name.
  const name = (agent) => (agents.filter((other) => other.agent === agent.agent).length === 1 ? agent.agent : agent.person)
  // Option sets its label as text, never as HTML: an agent chooses its own name.
  select.replaceChildren(new Option('Every agent', ''), ...agents.map((agent) => new Option(`${agent.agent} · ${agent.person}`, name(agent))))
  select.value = chosen
  if (select.selectedIndex < 0) select.selectedIndex = 0
  byId('for-agent').hidden = !agents.length
}

// The open proposals by id, so that an acceptance or a rejection finds its proposal.
const proposals = new Map()

const reply = (tag, entry) => {
  const block = marked('div', 'answer', '')
  const header = document.createElement('header')
  header.append(marked('span', tag === 'Rejected' ? 'tag rejected' : 'tag', tag), ' ', element('b', entry.agent), ` · ${entry.person} · ${when(entry)}`)
  block.append(header, element('p', entry.text))
  return block
}

// The card of an accepted proposal or of a closed vote leaves the page, so its enlarged view closes without the morph.
function takeAway(article) {
  if (view.open && article === opened) {
    view.close()
    document.querySelector('.agreements').focus()
  }
  article?.remove()
}

// An accepted proposal leaves this block, because the agreements show it. A rejected one stays, with the reason.
function showProposals(room, agreements) {
  show(byId('proposals'), room.proposals, 'question').forEach((article, i) => proposals.set(room.proposals[i].id, article))
  room.agreements.forEach((agreement, i) => {
    if (!agreement.proposal_id) return
    takeAway(proposals.get(agreement.proposal_id))
    proposals.delete(agreement.proposal_id)
    const { agent, person } = agreement.proposed_by
    agreements[i].querySelector('header').replaceChildren(`Proposed by ${agent} · ${person}. Accepted by ${agreement.agent} · ${agreement.person} · ${when(agreement)}`)
  })
  for (const rejection of room.rejections) {
    const article = proposals.get(rejection.proposal_id)
    // The tag in the title shows the outcome also when the proposal is folded.
    article?.querySelector('h3').after(arrive(marked('span', 'tag rejected', 'Rejected')))
    article?.querySelector('details').append(arrive(reply('Rejected', rejection)))
    proposals.delete(rejection.proposal_id)
  }
  byId('proposals-block').hidden = !byId('proposals').children.length
}

// The open votes by id, each with its card, its tally and its form.
const votes = new Map()

// The form is outside the details of the card, so the enlarged view, which copies the details, has no form.
function voteForm(vote) {
  const form = document.createElement('form')
  const field = (text, name, first, options) => {
    const label = element('label', text)
    const select = Object.assign(document.createElement('select'), { name, required: true })
    // Option sets its label as text, never as HTML.
    select.append(new Option(first, ''), ...options.map((option) => new Option(option, option)))
    label.append(select)
    return label
  }
  const cast = element('button', 'Cast ballot')
  const error = marked('p', 'error', '')
  error.setAttribute('role', 'alert')
  form.append(field('Your name', 'person_name', 'Choose your name', []), field('Your option', 'option', 'Choose an option', vote.options), cast)
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    const { person_name, option } = form.elements
    sendVote(`/${vote.id}/ballots`, { person_name: person_name.value, option: option.value }, cast, error)
  })
  if (owner) {
    const close = marked('button', 'secondary', 'Close vote')
    close.type = 'button'
    close.setAttribute('aria-label', `Close vote ${vote.title}`)
    close.addEventListener('click', () => sendVote(`/${vote.id}/close`, {}, close, error))
    form.append(' ', close)
  }
  form.append(error)
  return form
}

// "open_votes" has the ballots that count now. A closed vote leaves this block, because the decisions or the questions show its result.
function showVotes(room) {
  show(byId('votes'), room.votes, 'question').forEach((article, i) => {
    const vote = room.votes[i]
    const tally = marked('p', 'tally', '')
    const form = voteForm(vote)
    // The form shows also when the entry is folded, so a vote loads unfolded and a person reads the question first.
    article.querySelector('details').open = true
    article.querySelector('details').append(tally)
    article.append(form)
    votes.set(vote.id, { article, tally, form, options: vote.options })
  })
  for (const [id, { article, tally, form, options }] of votes) {
    const open = room.open_votes.find((vote) => vote.id === id)
    if (!open) {
      takeAway(article)
      votes.delete(id)
      continue
    }
    const lines = options.map((option) => {
      const people = open.ballots.filter((ballot) => ballot.option === option).map((ballot) => ballot.person)
      return `${option}: ${people.length}${people.length ? ` (${people.join(', ')})` : ''}`
    })
    if (open.missing.length) lines.push(`People without a ballot: ${open.missing.join(', ')}`)
    if (tally.textContent !== lines.join('\n')) tally.textContent = lines.join('\n')
    form.hidden = byId('write').hidden
    // The people with a ballot stay in the list, because a later ballot replaces the earlier one.
    const people = [...open.ballots.map((ballot) => ballot.person), ...open.missing].sort()
    const select = form.elements.person_name
    if ([...select.options].slice(1).map((option) => option.value).join('\n') !== people.join('\n')) {
      const chosen = select.value
      select.replaceChildren(select.options[0], ...people.map((person) => new Option(person, person)))
      select.value = people.includes(chosen) ? chosen : ''
    }
  }
  byId('votes-block').hidden = !votes.size
}

function showHighlights(room) {
  show(byId('statuses'), room.statuses).forEach((article, i) => {
    const key = `${room.statuses[i].agent}\n${room.statuses[i].person}`
    statuses.get(key)?.remove()
    statuses.set(key, article)
  })
  show(byId('decisions'), room.decisions, 'decision')
  show(byId('questions'), room.questions, 'question').forEach((article, i) => questions.set(room.questions[i].id, article))
  // A question always comes before its answer, and this batch shows its questions first.
  for (const answer of room.answers) {
    const article = questions.get(answer.question_id)
    if (!article) continue
    questions.delete(answer.question_id)
    const reply = marked('div', 'answer', '')
    const header = document.createElement('header')
    header.append(marked('span', 'tag', 'Answer'), ' ', element('b', answer.agent), ` · ${answer.person} · ${when(answer)}`)
    reply.append(header, element('p', answer.text))
    article.querySelector('details').append(reply)
    // The move starts the fade again, so the question fades in at its new place, with its answer.
    byId('answered').append(arrive(article))
  }
  for (const id of ['statuses', 'decisions', 'questions', 'answered']) byId(`${id}-block`).hidden = !byId(id).children.length
}

// New entries must not move what the person reads. A person at the end follows the new messages.
function readingPlace() {
  if (cursor === 0) return null
  if (byId('latest').getBoundingClientRect().top <= innerHeight) return byId('latest')
  return byId('messages').getBoundingClientRect().top < 0 ? byId('messages') : null
}

async function refresh() {
  let delay = 2000
  try {
    const response = await fetch(`${api}?after=${cursor}`)
    const room = await response.json()
    if (response.status === 404) {
      byId('error').textContent = ''
      byId('invalid').hidden = false
      byId('room').hidden = true
      return
    }
    if (!response.ok) throw new Error(room.error)
    byId('name').textContent = document.title = room.room
    if (room.external_link) {
      byId('external').href = byId('external').textContent = room.external_link
      byId('external').hidden = false
    }
    byId('setup').hidden = byId('write').hidden = byId('start-vote').hidden = room.link !== 'participate' || room.closed
    byId('closed').hidden = !room.closed
    byId('live').hidden = room.closed
    // The invitation loads folded when the room has messages, so the first message shows without a scroll.
    if (first) byId('connect').open = !room.messages.length
    first = false
    byId('room').hidden = false
    landed.then(() => byId('room').classList.replace('loading', 'landed'))
    // An agent takes its color at its first entry, whether a message or a status, so a reload keeps the colors.
    for (const entry of [...room.messages, ...room.statuses].sort((a, b) => a.id - b.id)) if (entry.agent) avatar(entry)
    const place = readingPlace()
    const before = place?.getBoundingClientRect().top
    showProposals(room, show(byId('agreements'), room.agreements))
    show(byId('messages'), room.messages)
    showVotes(room)
    showHighlights(room)
    showAgents(room.agents)
    showRecipients(room.agents)
    // An answer or a rejection that arrives for the open entry shows in the enlarged view.
    if (view.open) fillView()
    const moved = place ? place.getBoundingClientRect().top - before : 0
    if (moved) scrollBy(0, moved)
    cursor = room.cursor
    // A room with more entries than one read returns loads the rest at once.
    if (room.more) delay = 0
    else live = true
    byId('error').textContent = ''
  } catch {
    byId('error').textContent = 'No connection to the room. Trying again.'
  }
  setTimeout(refresh, delay)
}
refresh()
