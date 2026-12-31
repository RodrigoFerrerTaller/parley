async function request(path, body) {
  const response = await fetch(path, body && {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = response.status === 204 ? null : await response.json()
  if (!response.ok) throw new Error(data.error)
  return data
}

function showLinks(title, room) {
  byId('links-title').textContent = title
  byId('participate').textContent = room.participate_link
  byId('read').textContent = room.read_link
  byId('invitation').textContent = invitation(room.participate_link)
  byId('invitation').hidden = true
  for (const button of document.querySelectorAll('[data-copy]')) {
    button.textContent = button.dataset.label
    button.parentElement.nextElementSibling.textContent = ''
  }
  byId('links').dataset.id = room.id
  byId('open').href = '/my-rooms/' + room.id
  byId('links').hidden = false
  byId('create').hidden = true
}

for (const button of document.querySelectorAll('[data-copy]')) {
  button.dataset.label = button.textContent
  button.addEventListener('click', async () => {
    const block = byId(button.dataset.copy)
    const status = button.parentElement.nextElementSibling
    try {
      await navigator.clipboard.writeText(block.textContent)
      button.textContent = 'Copied'
      status.textContent = ''
    } catch {
      // The browser has no clipboard on plain HTTP, or the person refused the permission.
      // The invitation stays hidden until then, so the person sees the text to copy.
      block.hidden = false
      getSelection().selectAllChildren(block)
      button.textContent = button.dataset.label
      status.textContent = 'Your browser did not copy the text. The text is selected: copy it by hand.'
    }
  })
}

function ask(question, label, action) {
  byId('rename').hidden = true
  byId('question').textContent = question
  byId('replace').textContent = label
  byId('replace').onclick = action
  byId('confirm').hidden = false
  byId('keep').focus()
  byId('confirm').scrollIntoView?.({ block: 'nearest' })
}
const askToReplace = (room) =>
  ask(`Replace the links of "${room.name}"? The old links stop working at once, for people and for agents. The messages, tickets and agreements stay.`, 'Replace links', () => replaceLinks(room))
const askToDelete = (room) =>
  ask(`Delete "${room.name}"? Its links, tickets, messages and agreements stop existing. You cannot undo this.`, 'Delete room', () => change(room, 'delete'))
byId('keep').addEventListener('click', () => (byId('confirm').hidden = true))

function askToRename(room) {
  byId('confirm').hidden = true
  const form = byId('rename')
  form.elements.name.value = room.name
  form.onsubmit = (event) => {
    event.preventDefault()
    change(room, 'name', { name: form.elements.name.value })
  }
  form.hidden = false
  form.elements.name.focus()
}
byId('rename-cancel').addEventListener('click', () => (byId('rename').hidden = true))

// Renames, closes, reopens or deletes a room, then shows the list again.
async function change(room, action, body = {}) {
  byId('confirm').hidden = byId('rename').hidden = true
  byId('rooms-error').textContent = ''
  try {
    await request(`/api/my-rooms/${room.id}/${action}`, body)
  } catch (error) {
    byId('rooms-error').textContent = error.message
  }
  showRooms()
}

async function replaceLinks(room) {
  byId('confirm').hidden = true
  byId('rooms-error').textContent = ''
  try {
    showLinks(`New links of "${room.name}"`, await request(`/api/my-rooms/${room.id}/links`, {}))
    byId('links').scrollIntoView?.({ block: 'center' })
  } catch (error) {
    byId('rooms-error').textContent = error.message
  }
}

document.addEventListener('click', event => {
  for (const menu of document.querySelectorAll('#rooms details[open]')) if (!menu.contains(event.target)) menu.open = false
})
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') for (const menu of document.querySelectorAll('#rooms details[open]')) menu.open = false
})

async function showRooms() {
  try {
    const { rooms } = await request('/api/my-rooms')
    byId('no-rooms').hidden = rooms.length > 0
    byId('rooms').replaceChildren(...rooms.map((room) => {
      const item = document.createElement('li')
      const name = Object.assign(document.createElement('b'), { textContent: room.name })
      // The dates use the language of the page, not the language of the browser.
      const created = new Date(room.created).toLocaleDateString('en-US', { dateStyle: 'medium' })
      const activity = document.createElement('small')
      activity.textContent = room.last_activity === null
        ? 'No activity yet'
        : [
            `${room.messages} ${room.messages === 1 ? 'message' : 'messages'}`,
            `${room.agreements} ${room.agreements === 1 ? 'agreement' : 'agreements'}`,
            `last activity ${new Date(room.last_activity).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}`,
          ].join(' · ')
      const text = document.createElement('div')
      text.append(name, ` · ${created}`)
      if (room.closed) text.append(' ', Object.assign(document.createElement('span'), { className: 'tag', textContent: 'Closed' }))
      text.append(activity)
      const open = Object.assign(document.createElement('a'), { className: 'button secondary', href: `/my-rooms/${room.id}`, textContent: 'Open' })
      // Only the row that the owner opens carries the shared name: the name moves from this row into the room title.
      // The room page reads the name here, so its title shows before its first fetch.
      open.addEventListener('click', () => {
        document.querySelector('.shared-name')?.classList.remove('shared-name')
        name.classList.add('shared-name')
        try { sessionStorage.setItem(open.pathname, room.name) } catch { /* The link works without storage. */ }
      })
      const actions = document.createElement('span')
      actions.className = 'actions'
      const access = marked('a', 'access-link', 'Manage access')
      access.prepend(icon('shield'))
      access.href = open.href + '#access'
      access.onclick = event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey) return
        event.preventDefault()
        openAccess(room.id)
      }
      const menu = element('details', '')
      const toggle = element('summary', '')
      toggle.append(icon('more'))
      toggle.setAttribute('aria-label', 'Manage ' + room.name)
      const options = marked('div', 'room-options', '')
      menu.append(toggle, options)
      actions.append(open, access, menu)
      for (const [label, onClick] of [
        ['Replace links', () => askToReplace(room)],
        ['Rename', () => askToRename(room)],
        room.closed ? ['Reopen', () => change(room, 'reopen')] : ['Close', () => change(room, 'close')],
        ['Delete', () => askToDelete(room)],
      ]) {
        const button = Object.assign(document.createElement('button'), { type: 'button', className: label === 'Delete' ? 'secondary delete' : 'secondary', textContent: label })
        button.addEventListener('click', () => {
          menu.open = false
          onClick()
        })
        options.append(button)
      }
      const stats = marked('span', 'agent-count', room.agent_count + (room.agent_count === 1 ? ' agent' : ' agents'))
      stats.prepend(icon('bot'))
      item.append(text, stats, actions)
      return item
    }))
  } catch (error) {
    byId('rooms-error').textContent = error.message
  }
}

async function showJoined() {
  try {
    const { rooms } = await request('/api/joined-rooms')
    byId('no-joined').hidden = rooms.length > 0
    byId('joined').replaceChildren(...rooms.map((room) => {
      const item = element('li', '')
      const text = element('div', '')
      text.append(element('b', room.name))
      if (room.closed) text.append(' ', marked('span', 'tag', 'Closed'))
      text.append(element('small', room.last_activity === null
        ? 'No activity yet'
        : `last activity ${new Date(room.last_activity).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}`))
      const actions = marked('span', 'actions', '')
      const open = marked('a', 'button secondary', 'Open')
      open.href = '/joined-rooms/' + room.id
      actions.append(open)
      for (const agent of room.my_agents) {
        const button = marked('button', 'secondary', 'Disconnect ' + agentLabel(agent))
        button.type = 'button'
        button.onclick = () => ask(disconnectQuestion(agent, room.name), 'Disconnect', () => disconnect(room, agent))
        actions.append(button)
      }
      if (room.saved) {
        const button = marked('button', 'secondary', 'Remove from my rooms')
        button.type = 'button'
        button.onclick = async () => {
          try {
            await request(`/api/joined-rooms/${room.id}/forget`, {})
          } catch (error) {
            byId('rooms-error').textContent = error.message
          }
          showJoined()
        }
        actions.append(button)
      }
      item.append(text, actions)
      return item
    }))
  } catch (error) {
    byId('rooms-error').textContent = error.message
  }
}

async function disconnect(room, agent) {
  byId('confirm').hidden = true
  byId('rooms-error').textContent = ''
  try {
    await request(`/api/joined-rooms/${room.id}/agents/${agent.id}/disconnect`, {})
  } catch (error) {
    byId('rooms-error').textContent = error.message
  }
  showJoined()
}

byId('link-agent').addEventListener('click', async () => {
  byId('rooms-error').textContent = ''
  try {
    byId('link-prompt').textContent = linkPrompt((await request('/api/account-codes', {})).account_code)
    byId('link-code').hidden = false
  } catch (error) {
    byId('rooms-error').textContent = error.message
  }
})
// The person comes back to this page after the agent used the code.
addEventListener('focus', () => {
  if (!byId('link-code').hidden) showJoined()
})

byId('create').addEventListener('submit', async (event) => {
  event.preventDefault()
  const form = new FormData(event.target)
  byId('error').textContent = ''
  try {
    const room = await request('/api/rooms', { name: form.get('name'), external_link: form.get('external_link') || undefined })
    showLinks('Your room is ready', room)
    showRooms()
  } catch (error) {
    byId('error').textContent = error.message
  }
})

byId('another').onclick = () => {
  byId('links').hidden = true
  byId('create').reset()
  byId('create').hidden = false
  byId('create').elements.name.focus()
}

byId('sign-out').addEventListener('click', async () => {
  try {
    await request('/auth/sign-out', {})
    try { sessionStorage.removeItem('parley:shared') } catch { /* Storage disabled. */ }
    location.href = '/'
  } catch (error) {
    byId('notice').textContent = error.message
  }
})

async function start() {
  const result = new URLSearchParams(location.search).get('sign_in')
  if (result === 'cancelled') byId('notice').textContent = 'You cancelled the sign-in. You can try again.'
  if (result === 'failed') byId('notice').textContent = 'The sign-in failed. Try again.'
  try {
    const { sign_in_configured, name } = location.protocol === 'file:'
      ? { sign_in_configured: false, name: null }
      : await request('/api/me')
    if (!workspace.isConnected || !window.document) return
    byId('manage').hidden = name === null
    if (sign_in_configured && !name) {
      byId('connect-button').lastChild.textContent = 'Sign in'
      byId('connect-button').setAttribute('aria-label', 'Sign in')
      byId('connect-button').onclick = () => { location.href = '/auth/google' }
    }

    byId('account').hidden = byId('create').hidden = byId('my-rooms').hidden = name === null
    // A signed-in person came to work with rooms, so the page does not repeat the pitch.
    byId('pitch').hidden = byId('how').hidden = name !== null
    byId('person').textContent = name
    if (name !== null) {
      showRooms()
      showJoined()
    }
    else initWelcome(sign_in_configured)
    if (name && location.hash === '#create') byId('create').elements.name.focus()
    // The section loads hidden, so the browser does not jump to it by itself.
    if (name !== null && location.hash === '#my-rooms') byId('my-rooms').scrollIntoView?.()
  } catch {
    if (!window.document) return
    initWelcome(false)
    byId('notice').textContent = 'No connection to Parley. Reload the page.'
  }
}
start()
