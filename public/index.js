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
  for (const button of document.querySelectorAll('[data-copy]')) {
    button.textContent = 'Copy'
    button.parentElement.nextElementSibling.textContent = ''
  }
  byId('open').href = room.participate_link
  byId('links').hidden = false
  byId('create').hidden = true
}

for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', async () => {
    const link = byId(button.dataset.copy)
    const status = button.parentElement.nextElementSibling
    try {
      await navigator.clipboard.writeText(link.textContent)
      button.textContent = 'Copied'
      status.textContent = ''
    } catch {
      // The browser has no clipboard on plain HTTP, or the person refused the permission.
      getSelection().selectAllChildren(link)
      button.textContent = 'Copy'
      status.textContent = 'Your browser did not copy the link. The link is selected: copy it by hand.'
    }
  })
}

function askToReplace(room) {
  byId('question').textContent = `Replace the links of "${room.name}"? The old links stop working at once, for people and for agents. The messages and agreements stay.`
  byId('replace').onclick = () => replaceLinks(room)
  byId('confirm').hidden = false
  byId('keep').focus()
}
byId('keep').addEventListener('click', () => (byId('confirm').hidden = true))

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
      text.append(name, ` · ${created}`, activity)
      const button = Object.assign(document.createElement('button'), { type: 'button', className: 'secondary', textContent: 'Replace links' })
      button.addEventListener('click', () => askToReplace(room))
      item.append(text, button)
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
    byId('person').textContent = name
    if (name !== null) showRooms()
  } catch {
    byId('notice').textContent = 'No connection to Parley. Reload the page.'
  }
}
start()
