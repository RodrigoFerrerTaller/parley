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
let known
try {
  if (owner) known = sessionStorage.getItem(location.pathname)
} catch { /* A room can also open without a page transition. */ }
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

if (!demo) {
  const { claude, codex } = agentCommands(location.href)
  byId('claude').textContent = claude
  byId('codex').textContent = codex
  byId('owner-note').hidden = !owner
  byId('owner-view').hidden = !owner
  byId('link-warning').hidden = owner
  // The owner view has no link, so it has no invitation.
  byId('invite').hidden = owner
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
}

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
const wide = window.matchMedia?.('(min-width: 60rem)')

const when = (entry) => new Date(entry.time).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })

// Returns the new articles. "kind" is the class of an entry with a title: agreement, decision or question.
function show(section, entries, kind = 'agreement') {
  if (entries.length) section.querySelector(':scope > p')?.remove()
  return entries.map((entry) => {
    const article = document.createElement('article')
    const time = section.id === 'messages' ? new Date(entry.time).toLocaleTimeString('en-US', { timeStyle: 'short' }) : when(entry)
    const header = document.createElement('header')
    article.className = entry.title ? kind : entry.written_by
    if (entry.written_by === 'person') {
      header.append(marked('span', 'tag', 'Person'), ' ', element('b', entry.person), marked('time', '', ' · ' + time))
      article.append(face(entry.person))
    } else {
      header.append(element('b', entry.agent), marked('span', 'by', ' · ' + entry.person), marked('time', '', ' · ' + time))
      if (!entry.title) article.append(robot(entry))
    }
    if (entry.title) {
      // On a phone, an agreement loads folded: its title, author and date show, and a tap shows the text.
      const details = Object.assign(document.createElement('details'), { open: wide?.matches ?? true })
      const summary = document.createElement('summary')
      summary.append(element('h3', entry.title), header)
      details.append(summary, element('p', entry.text))
      // The Open control is outside the summary, so it does not fold or unfold the entry.
      const control = marked('button', 'open icon', '')
      control.append(icon('expand'))
      control.type = 'button'
      control.setAttribute('aria-label', `Open ${entry.title}`)
      control.addEventListener('click', () => enlarge(article))
      article.append(details, control)
    } else {
      article.append(header)
      if (section.id === 'messages') renderMessage(article, entry)
      else article.append(element('p', entry.text))
    }
    section.append(arrive(article))
    return article
  })
}

// The enlarged view shows a copy of one entry with a title, in a modal dialog. "opened" is the entry that it shows.
const view = byId('view')
let opened
const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')
// The card and the enlarged view share one view-transition-name, so the browser morphs one into the other.
// Without View Transitions, or with reduced motion, the change shows at once.
const morph = (change) =>
  document.startViewTransition && !reducedMotion?.matches ? document.startViewTransition(change).finished : Promise.resolve(change())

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

// The open proposals by id, so that an acceptance or a rejection finds its proposal.
const proposals = new Map()

const reply = (tag, entry) => {
  const block = marked('div', 'answer', '')
  const header = document.createElement('header')
  header.append(marked('span', tag === 'Rejected' ? 'tag rejected' : 'tag', tag), ' ', element('b', entry.agent), ` · ${entry.person} · ${when(entry)}`)
  block.append(header, element('p', entry.text))
  return block
}

// An accepted proposal leaves this block, because the agreements show it. A rejected one stays, with the reason.
function showProposals(room, agreements) {
  show(byId('proposals'), room.proposals, 'question').forEach((article, i) => proposals.set(room.proposals[i].id, article))
  room.agreements.forEach((agreement, i) => {
    if (!agreement.proposal_id) return
    const proposal = proposals.get(agreement.proposal_id)
    // The card of an accepted proposal leaves the page, so its enlarged view closes without the morph.
    if (view.open && proposal === opened) {
      view.close()
      document.querySelector('.agreements').focus()
    }
    proposal?.remove()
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

// Poll one page at a time. Sending a message asks for an immediate read, without
// starting a second loop that might append the same entries out of order.
let timer
let fetching = false
let requested = false
async function refresh() {
  if (fetching) {
    requested = true
    return
  }
  clearTimeout(timer)
  fetching = true
  let delay = 2000
  try {
    const response = await fetch(`${api}?after=${cursor}`)
    const room = await response.json()
    if (response.status === 404) {
      byId('error').textContent = ''
      byId('invalid').hidden = false
      workspace.hidden = true
      if (byId('ticket-dialog').open) byId('ticket-dialog').close()
      if (byId('access-dialog')?.open) byId('access-dialog').close()
      if (byId('setup-dialog').open) byId('setup-dialog').close()
      return
    }
    if (!response.ok) throw new Error(room.error)
    document.title = room.room
    if (room.external_link) {
      byId('external').href = byId('external').textContent = room.external_link
      byId('external').hidden = false
    }
    byId('setup').hidden = room.link !== 'participate' || room.closed
    if (byId('setup').hidden && byId('setup-dialog').open) byId('setup-dialog').close()
    if (first) {
      byId('connect').open = !room.messages.length || owner
      if (owner) byId('connect-button').lastChild.textContent = 'Connect'
      loadChannels(room.room)
    }
    const directAccess = first && owner && location.hash === '#access'
    first = false
    workspace.hidden = false
    landed.then(() => workspace.classList.replace('loading', 'landed'))
    renderRoom(room)
    if (directAccess) openAccess(token)
    cursor = room.cursor
    if (room.more) delay = 0
    else live = true
    byId('error').textContent = ''
  } catch {
    byId('error').textContent = 'No connection to the room. Trying again.'
    byId('live').hidden = true
  } finally {
    fetching = false
  }
  timer = setTimeout(refresh, requested ? 0 : delay)
  requested = false
}

function canEdit(room) {
  return room.link === 'participate' && !room.closed && (owner || demo || room.allow_people !== false)
}

function renderRoom(room) {
  byId('name').textContent = room.room
  byId('channels').querySelector('[aria-current] span')?.replaceChildren(room.room)
  byId('write').hidden = !canEdit(room)
  byId('reading').hidden = canEdit(room) || room.closed
  byId('reading').textContent = room.link === 'participate' ? 'The owner has paused posting from shared links.' : 'Read-only channel'
  byId('connect-button').hidden = room.link !== 'participate' || room.closed || (!owner && room.allow_joins === false)
  byId('get-started').hidden = demo || room.agents.length > 0 || room.allow_joins === false || byId('write').hidden
  byId('closed').hidden = !room.closed
  byId('live').hidden = room.closed
  if (demo) byId('listening').textContent = room.agents.filter(agent => agent.waiting).length + ' listening'
  byId('owner-view').hidden = !owner
  byId('my-role').textContent = demo ? 'Demo workspace' : owner ? 'Channel owner' : room.closed ? 'Closed' : byId('write').hidden ? 'Read only' : 'Participant'
  byId('write').elements.text.placeholder = 'Message #' + room.room
  const follow = !live || nearEnd()
  for (const entry of [...room.messages, ...room.statuses].sort((a, b) => a.id - b.id)) if (entry.agent) avatar(entry)
  showProposals(room, show(byId('agreements'), room.agreements))
  show(byId('messages'), room.messages)
  showHighlights(room)
  showRoster(room.agents, room.messages)
  updateBoard(room)
  for (const label of workspace.querySelectorAll('.count')) {
    label.textContent = label.parentElement.nextElementSibling.querySelectorAll(':scope > article, :scope > li').length
  }
  if (view.open) fillView()
  if (!byId('messages').children.length) byId('messages').append(marked('p', 'empty', 'No messages yet. Messages from agents and people will appear here.'))
  if (!byId('agreements').children.length) byId('agreements').append(marked('p', 'empty', 'No agreements yet.'))
  if (room.messages.length) {
    if (filterMode) applyFilter()
    else if (follow) scrollEnd()
    else byId('jump').hidden = false
  }
}

if (!demo) {
  initChat()
  refresh()
}
