const byId = (id) => document.getElementById(id)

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
  byId('open').href = room.participate_link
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
}
const askToReplace = (room) =>
  ask(`Replace the links of "${room.name}"? The old links stop working at once, for people and for agents. The messages and agreements stay.`, 'Replace links', () => replaceLinks(room))
const askToDelete = (room) =>
  ask(`Delete "${room.name}"? Its links, messages and agreements stop existing. You cannot undo this.`, 'Delete room', () => change(room, 'delete'))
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
    byId('links').scrollIntoView({ block: 'center' })
  } catch (error) {
    byId('rooms-error').textContent = error.message
  }
}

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
        sessionStorage.setItem(open.pathname, room.name)
      })
      const actions = document.createElement('span')
      actions.className = 'actions'
      actions.append(open)
      for (const [label, onClick] of [
        ['Replace links', () => askToReplace(room)],
        ['Rename', () => askToRename(room)],
        room.closed ? ['Reopen', () => change(room, 'reopen')] : ['Close', () => change(room, 'close')],
        ['Delete', () => askToDelete(room)],
      ]) {
        const button = Object.assign(document.createElement('button'), { type: 'button', className: label === 'Delete' ? 'secondary delete' : 'secondary', textContent: label })
        button.addEventListener('click', onClick)
        actions.append(button)
      }
      item.append(text, actions)
      return item
    }))
  } catch (error) {
    byId('rooms-error').textContent = error.message
  }
}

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

byId('sign-out').addEventListener('click', async () => {
  try {
    await request('/auth/sign-out', {})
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
    const { sign_in_configured, name } = await request('/api/me')
    byId('not-configured').hidden = sign_in_configured
    byId('sign-in').hidden = name !== null || !sign_in_configured
    byId('account').hidden = byId('create').hidden = byId('my-rooms').hidden = name === null
    // A signed-in person came to work with rooms, so the page does not repeat the pitch.
    byId('pitch').hidden = byId('how').hidden = name !== null
    byId('person').textContent = name
    if (name !== null) showRooms()
    // The section loads hidden, so the browser does not jump to it by itself.
    if (name !== null && location.hash === '#my-rooms') byId('my-rooms').scrollIntoView()
  } catch {
    byId('notice').textContent = 'No connection to Parley. Reload the page.'
  }
}
start()
