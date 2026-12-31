// Each read includes only the ticket versions after its cursor. Merge by stable
// id so a poll and the response to a save can arrive in either order.
const ticketHistory = new Map()
const ticketStates = { todo: 'To do', in_progress: 'In progress', blocked: 'Blocked', done: 'Done' }
const agentLabel = who => who ? [who.agent, who.person].filter(Boolean).join(' · ') : 'Unassigned'
const assigneeKey = who => who ? JSON.stringify({ agent: who.agent, person: who.person }) : 'null'
let boardRoster
let boardWritable
let editing
let draggedTicket

function showBoard(on) {
  closeDrawers()
  const wasHidden = byId('board').hidden
  workspace.classList.toggle('board-open', on)
  if (demo && !workspace.hidden && location.hash !== '#access') {
    try { history.replaceState(null, '', on ? '#board' : '#demo') } catch { /* Some browsers restrict file URLs. */ }
  }
  byId('board').hidden = !on
  byId('show-chat').setAttribute('aria-pressed', String(!on))
  byId('show-board').setAttribute('aria-pressed', String(on))
  if (!on && !wasHidden && !filterMode) scrollEnd()
}

function initBoard() {
  byId('show-chat').onclick = () => showBoard(false)
  byId('show-board').onclick = () => showBoard(true)
  byId('board-filter').onchange = drawBoard
  byId('new-ticket').onclick = () => openTicket()
  const dialog = byId('ticket-dialog')
  dialog.querySelector('.close').onclick = () => dialog.close()
  dialog.onclose = () => { if (!dialog.open) dialog.hidden = true }
  byId('ticket-form').onsubmit = saveTicket
  for (const [key, label] of Object.entries(ticketStates)) {
    byId('ticket-form').elements.status.add(new Option(label, key))
    const lane = marked('section', 'lane ' + key, '')
    lane.dataset.state = key
    const heading = element('h3', label)
    heading.append(element('span', '0'))
    lane.append(heading, element('div', ''))
    lane.ondragover = event => {
      if (!draggedTicket || !boardWritable || draggedTicket.status === key) return
      event.preventDefault()
      lane.classList.add('over')
    }
    lane.ondragleave = event => {
      if (!lane.contains(event.relatedTarget)) lane.classList.remove('over')
    }
    lane.ondrop = event => {
      event.preventDefault()
      lane.classList.remove('over')
      if (draggedTicket && boardWritable && draggedTicket.status !== key) openTicket(draggedTicket, key)
    }
    byId('lanes').append(lane)
  }
}

function fillAssignees(select, filter = false) {
  select.replaceChildren(new Option('Unassigned', 'null'))
  if (filter) select.prepend(new Option('All assignees', ''))
  const choices = new Map()
  for (const agent of agents) {
    if (filter || !agent.permission || agent.permission === 'full') choices.set(assigneeKey(agent), agent)
  }
  if (filter) for (const versions of ticketHistory.values()) {
    const { assignee } = versions.at(-1)
    if (assignee) choices.set(assigneeKey(assignee), assignee)
  }
  for (const agent of choices.values()) select.add(new Option(agentLabel(agent), assigneeKey(agent)))
}

function updateBoard(room) {
  const writable = canEdit(room)
  const roster = JSON.stringify(agents.map(a => [a.agent, a.person, a.permission]))
  let changed = boardWritable !== writable || boardRoster !== roster
  boardWritable = writable
  if (boardRoster !== roster || room.tickets?.length) {
    const filter = byId('board-filter')
    const previous = filter.value
    fillAssignees(filter, true)
    filter.value = previous
    if (filter.selectedIndex < 0) filter.selectedIndex = 0
    boardRoster = roster
  }
  byId('new-ticket').hidden = !writable
  for (const ticket of room.tickets || []) {
    if (!ticketHistory.has(ticket.id)) ticketHistory.set(ticket.id, [])
    const history = ticketHistory.get(ticket.id)
    if (history.at(-1)?.version >= ticket.version) continue
    history.push(ticket)
    changed = true
  }
  if (!changed) return
  drawBoard()
  const dialog = byId('ticket-dialog')
  if (!dialog.open) return
  if (!writable && !editing) return dialog.close()
  const latest = ticketHistory.get(editing?.id)?.at(-1)
  if (latest && (!writable || byId('ticket-form').hidden)) openTicket(latest)
  else if (latest && latest.version !== editing.version) {
    byId('ticket-error').textContent = 'This ticket changed. Reopen it to review the latest version.'
    byId('ticket-form').querySelector('button').disabled = true
  }
}

function drawBoard() {
  const all = [...ticketHistory.values()].map(versions => versions.at(-1)).sort((a, b) => b.version - a.version)
  const filter = byId('board-filter').value
  const tickets = all.filter(ticket => !filter || assigneeKey(ticket.assignee) === filter)
  const done = tickets.filter(ticket => ticket.status === 'done').length
  const count = byId('ticket-count')
  byId('board-help').hidden = all.length > 0 || !boardWritable
  count.hidden = !all.length
  count.textContent = all.length
  const progress = byId('progress').querySelector('progress')
  progress.max = tickets.length || 1
  progress.value = done
  byId('progress').querySelector('span').textContent = `${done} of ${tickets.length} done`
  for (const lane of byId('lanes').children) {
    const state = lane.dataset.state
    const cards = tickets.filter(ticket => ticket.status === state)
    lane.querySelector('h3 span').textContent = cards.length
    const list = lane.querySelector('div')
    list.replaceChildren(...cards.map(ticketCard))
    if (!cards.length) list.append(marked('p', 'lane-empty', filter ? 'No matching tickets' : 'No tickets'))
    if (boardWritable) {
      const add = marked('button', 'lane-add', 'Add ticket')
      add.prepend(icon('plus'))
      add.onclick = () => openTicket(null, state)
      list.append(add)
    }
  }
}

function ticketCard(ticket) {
  const card = marked('button', 'ticket open', '')
  const top = marked('span', 'ticket-top', 'T-' + ticket.id)
  top.append(marked('span', 'priority ' + ticket.priority, ticket.priority))
  const assignee = marked('span', 'assigned', '')
  if (ticket.assignee) assignee.append(robot(ticket.assignee))
  assignee.append(element('span', agentLabel(ticket.assignee)))
  card.append(top, element('strong', ticket.title))
  if (ticket.description) card.append(marked('span', 'ticket-summary', ticket.description))
  card.append(assignee)
  if (ticket.assignee && !agents.some(agent => assigneeKey(agent) === assigneeKey(ticket.assignee) && (!agent.permission || agent.permission === 'full'))) {
    card.append(marked('span', 'tag rejected', 'Assignee unavailable'))
  }
  card.onclick = () => openTicket(ticket)
  card.draggable = boardWritable
  card.ondragstart = event => {
    draggedTicket = ticket
    event.dataTransfer.setData('text/plain', 'T-' + ticket.id)
    event.dataTransfer.effectAllowed = 'move'
  }
  card.ondragend = () => {
    draggedTicket = null
    for (const lane of byId('lanes').children) lane.classList.remove('over')
  }
  return card
}

function openTicket(ticket = null, state = ticket?.status || 'todo') {
  const dialog = byId('ticket-dialog')
  const editor = byId('ticket-form')
  const fields = editor.elements
  editing = ticket
  byId('ticket-heading').textContent = ticket ? 'Ticket T-' + ticket.id : 'New ticket'
  byId('ticket-error').textContent = ''
  editor.hidden = !boardWritable
  byId('ticket-read').hidden = boardWritable
  if (boardWritable) {
    fillAssignees(fields.assignee)
    fields.assignee.value = ticket ? assigneeKey(ticket.assignee) : byId('board-filter').value || 'null'
    if (fields.assignee.selectedIndex < 0) {
      fields.assignee.add(new Option(agentLabel(ticket.assignee) + ' (unavailable)', assigneeKey(ticket.assignee), true, true))
    }
    fields.title.value = ticket?.title || ''
    fields.description.value = ticket?.description || ''
    fields.status.value = state
    fields.priority.value = ticket?.priority || 'medium'
    fields.person_name.value = form.elements.person_name.value
    const submit = editor.querySelector('button')
    submit.textContent = ticket ? 'Save changes' : 'Create ticket'
    submit.disabled = false
  } else {
    byId('ticket-read').replaceChildren(element('h3', ticket.title), element('p', ticket.description),
      element('p', agentLabel(ticket.assignee)), element('p', `${ticketStates[state]} · ${ticket.priority} priority`))
  }
  byId('ticket-activity').hidden = !ticket
  const list = byId('ticket-activity').querySelector('ol')
  list.replaceChildren()
  for (const version of ticketHistory.get(ticket?.id) || []) {
    const action = version.id === version.version ? 'created' : 'updated'
    const item = element('li', `${agentLabel(version.updated_by)} ${action} · ${when(version)}`)
    item.append(element('small', `${ticketStates[version.status]} · ${agentLabel(version.assignee)} · ${version.priority} priority`))
    list.prepend(item)
  }
  dialog.hidden = false
  if (!dialog.open) dialog.showModal()
  if (!ticket) fields.title.focus()
}

async function saveTicket(event) {
  event.preventDefault()
  if (!boardWritable) return
  const editor = event.currentTarget
  const fields = editor.elements
  const person_name = fields.person_name.value.trim()
  const change = {
    title: fields.title.value.trim(), description: fields.description.value.trim(),
    status: fields.status.value, priority: fields.priority.value, assignee: JSON.parse(fields.assignee.value),
  }
  if (!change.title || !person_name) {
    byId('ticket-error').textContent = 'Enter a title and your name.'
    return
  }
  const current = editing
  const submit = editor.querySelector('button')
  const dialog = byId('ticket-dialog')
  submit.disabled = true
  try {
    if (demo) {
      saveSampleTicket(current, change, person_name)
    } else {
      const response = await fetch(api + '/person-tickets' + (current ? '/' + current.id : ''), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...change, person_name, version: current?.version,
          assignee: current && assigneeKey(current.assignee) === fields.assignee.value ? undefined : change.assignee,
        }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error)
      // Use the room cursor so intermediate changes appear in the activity log.
      refresh()
    }
    if (current !== editing || !dialog.open) return
    form.elements.person_name.value = person_name
    updateIdentity()
    if (byId('board-filter').value !== assigneeKey(change.assignee)) {
      byId('board-filter').value = ''
      drawBoard()
    }
    dialog.close()
  } catch (error) {
    if (current === editing && dialog.open) {
      byId('ticket-error').textContent = error.message
      submit.disabled = false
    }
  }
}
