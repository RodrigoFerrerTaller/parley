// Bookmarks contain entry IDs only. Shared links are opt-in and scoped to the current tab.
const savedIds = new Set()
try {
  for (const id of JSON.parse(localStorage.getItem('parley:saved') || '[]')) savedIds.add(id)
} catch { /* Private browsing can disable storage. */ }

let agents = []
const people = new Set()
let previousRoster
let filterMode = ''
let filterPerson = ''
let lastDate
const timeline = document.getElementById('timeline')
const nearEnd = () => timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 64
function scrollEnd() {
  timeline.scrollTop = timeline.scrollHeight
  byId('jump').hidden = true
}

function action(label, symbol, onClick) {
  const button = marked('button', 'icon', '')
  button.type = 'button'
  button.title = label
  button.setAttribute('aria-label', label)
  button.append(icon(symbol))
  button.onclick = onClick
  return button
}

function robot(agent, showInitial = true) {
  const tile = marked('span', `initial avatar-${avatar(agent)}`, showInitial ? [...agent.agent][0].toUpperCase() : '')
  tile.setAttribute('aria-hidden', 'true')
  return tile
}

function face(name) {
  const person = marked('span', 'face', name.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase())
  if (demo && ['Ana', 'Beto', 'Maya', 'Alex'].includes(name)) person.classList.add('portrait', name)
  person.setAttribute('aria-hidden', 'true')
  return person
}

function updateIdentity() {
  const name = byId('write').elements.person_name.value.trim()
  byId('my-name').textContent = name || 'Guest'
  byId('my-face').replaceChildren(face(name || 'Guest'))
}

function channelLink(name, href, active) {
  const link = marked('a', 'nav-item', '')
  link.append(icon('hash'), element('span', name))
  link.href = href
  if (active) {
    link.setAttribute('aria-current', 'page')
    link.onclick = (event) => {
      event.preventDefault()
      setFilter('')
    }
  }
  byId('channels').append(link)
  return link
}

function roomLink(value) {
  try {
    const url = new URL(value)
    if (url.username || url.password || !/^https?:$/.test(url.protocol) || !/^\/r\/[\w-]+$/.test(url.pathname)) return null
    if (location.protocol !== 'file:' && url.origin !== location.origin) return null
    return new URL(url.origin + url.pathname)
  } catch {
    return null
  }
}

function sharedChannels() {
  const key = 'parley:shared'
  const links = new Map()
  const dialog = byId('add-dialog')
  const join = byId('add-link')
  const error = join.querySelector('.error')
  try {
    for (const [path, name] of JSON.parse(sessionStorage.getItem(key) || '[]')) {
      if (!/^\/r\/[\w-]+$/.test(path) || typeof name !== 'string') continue
      links.set(path, name)
      if (path !== location.pathname) channelLink(name, path, false).classList.add('shared')
    }
  } catch { /* Browsing without storage still supports opening room links. */ }

  byId('add-channel').onclick = event => {
    event.preventDefault()
    byId('forget').hidden = !links.size
    join.reset()
    error.textContent = ''
    dialog.hidden = false
    dialog.showModal()
  }
  dialog.onclose = () => {
    dialog.hidden = true
    join.reset()
  }
  byId('forget').onclick = () => {
    sessionStorage.removeItem(key)
    links.clear()
    for (const link of byId('channels').querySelectorAll('.shared')) link.remove()
    dialog.close()
  }
  join.onsubmit = async event => {
    event.preventDefault()
    const url = roomLink(join.elements.link.value)
    if (!url) {
      error.textContent = 'Use a room link from this Parley service.'
      return
    }
    if (join.elements.remember.checked) {
      try {
        const response = await fetch('/api/rooms/' + url.pathname.slice(3) + '/summary')
        if (!dialog.open) return
        if (!response.ok) throw new Error('Check the room link and try again.')
        const data = await response.json()
        if (!owner && !member) links.set(location.pathname, byId('name').textContent)
        links.set(url.pathname, data.room)
        sessionStorage.setItem(key, JSON.stringify([...links]))
      } catch {
        error.textContent = 'Could not save this link. Check it or open without remembering.'
        return
      }
    }
    location.href = url.href
  }
}

// The name of the account, or undefined for a guest.
let signedInName

async function loadChannels(name) {
  channelLink(name, location.pathname, true)
  sharedChannels()
  try {
    const me = await (await fetch('/api/me')).json()
    if (!me.name) return
    signedInName = me.name
    // Only prefill a view that needs the session. A shared link should never disclose the account name.
    if ((owner || member) && !form.elements.person_name.value) {
      form.elements.person_name.value = me.name
      updateIdentity()
    }
    const voter = byId('start-vote').querySelector('form').elements.person_name
    if ((owner || member) && !voter.value) voter.value = me.name
    const response = await fetch('/api/my-rooms')
    if (!response.ok) return
    const { rooms } = await response.json()
    for (const room of rooms) {
      if (owner && String(room.id) === token) continue
      const link = channelLink(room.name, '/my-rooms/' + room.id, false)
      if (room.closed) link.append(element('small', 'Closed'))
    }
    const joined = await fetch('/api/joined-rooms')
    if (!joined.ok) return
    for (const room of (await joined.json()).rooms) {
      if (member && String(room.id) === token) continue
      const link = channelLink(room.name, '/joined-rooms/' + room.id, false)
      if (room.closed) link.append(element('small', 'Closed'))
    }
  } catch { /* A shared channel remains usable without account access. */ }
}

// Show a person's name when the agent name alone would address multiple agents.
function target(agent) {
  return agents.some(other => other !== agent && other.agent === agent.agent) ? agent.person : agent.agent
}

function showRoster(list, messages) {
  const oldSize = people.size
  for (const agent of list) people.add(agent.person)
  for (const message of messages) people.add(message.person)
  if (people.size !== oldSize || !previousRoster) {
    const members = [...people]
    byId('people-block').hidden = !members.length
    byId('members').hidden = !members.length
    byId('members').replaceChildren(...members.slice(0, 3).map(face), element('span', members.length))
    for (const id of ['people', 'member-list']) {
      byId(id).replaceChildren(...members.map(name => {
        const row = marked('button', 'open nav-item', '')
        row.append(face(name), element('span', name))
        row.onclick = () => {
          if (byId('directory').open) byId('directory').close()
          setFilter('person', name)
        }
        return row
      }))
    }
  }
  const statuses = list.map(agent => agent.waiting ? 'waiting now' : seen(agent.last_seen))
  const snapshot = JSON.stringify([list.map(agent => [agent.agent, agent.person, agent.permission]), statuses, byId('write').hidden, myAgents])
  if (previousRoster === snapshot) return
  previousRoster = snapshot
  agents = list
  byId('agents').replaceChildren(...agents.map((agent, i) => {
    const line = marked('li', agent.waiting ? 'waiting' : '', '')
    const info = element('div', '')
    info.append(element('b', agent.agent), marked('span', 'sr-only', ' · '), element('small', agent.person + ': ' + statuses[i]))
    if (agent.permission && agent.permission !== 'full') info.append(element('small', agent.permission === 'read' ? 'Read only' : 'Chat only'))
    line.append(robot(agent, false), info)
    if (!byId('write').hidden) {
      const mention = action('Mention ' + target(agent), 'at', () => {
        showBoard(false)
        insertMention(target(agent))
      })
      line.append(mention)
    }
    if (owner) {
      const remove = action('Remove ' + agentLabel(agent) + ' from the room', 'remove', () => openAccess(token, agent))
      remove.classList.add('remove-agent')
      line.append(remove)
    }
    const mine = myAgents.find(own => own.agent === agent.agent && own.person === agent.person)
    if (mine) {
      const disconnect = action('Disconnect ' + agentLabel(agent), 'remove', () => askToDisconnect(mine))
      disconnect.classList.add('remove-agent')
      line.append(disconnect)
    }
    return line
  }))
  byId('agents-block').hidden = !agents.length
  const select = byId('write').elements.to
  const chosen = select.value
  select.replaceChildren(new Option('Every agent', ''), ...agents.map(agent => new Option(`${agent.agent} · ${agent.person}`, target(agent))))
  select.value = chosen
  if (select.selectedIndex < 0) select.selectedIndex = 0
  byId('for-agent').hidden = !agents.length
  if (!byId('suggestions').hidden) suggest()
}

// Format a small subset of Markdown. User and agent content only ever becomes text nodes.
function messageText(article, entry) {
  const parts = entry.text.split(/```(?:[\w-]*\n)?([\s\S]*?)```/g)
  parts.forEach((part, index) => {
    if (index % 2) {
      const block = element('pre', '')
      const source = part.trimEnd()
      const toolbar = marked('span', 'code-head', '')
      toolbar.append(icon('code'), element('span', source.startsWith('{') ? 'JSON' : 'Code'))
      const copy = action('Copy code', 'copy', async () => {
        try {
          await navigator.clipboard.writeText(source)
          copy.replaceChildren(icon('check'))
          setTimeout(() => copy.replaceChildren(icon('copy')), 1600)
        } catch {
          getSelection().selectAllChildren(code)
          copy.title = 'Text selected. Copy it with your keyboard.'
        }
      })
      toolbar.append(copy)
      const code = element('code', '')
      for (const item of source.split(/("(?:\\.|[^"\\\n])*"|\b\d+(?:\.\d+)?\b)/g)) {
        if (item.startsWith('"')) code.append(marked('span', 'string', item))
        else if (/^\d/.test(item)) code.append(marked('span', 'number', item))
        else code.append(item)
      }
      block.append(toolbar, code)
      article.append(block)
      return
    }
    if (!part.trim()) return
    const paragraph = element('p', '')
    const recipients = [...(entry.to || [])].sort((a, b) => b.length - a.length)
    for (const segment of part.trim().split(/(`[^`\n]+`)/g)) {
      if (segment.startsWith('`') && segment.endsWith('`')) {
        paragraph.append(element('code', segment.slice(1, -1)))
        continue
      }
      let start = 0
      for (const match of segment.matchAll(/(?:^|[\s([{])@/gu)) {
        const pos = match.index + match[0].length
        const name = recipients.find(n => segment.slice(pos, pos + n.length).toLowerCase() === n.toLowerCase() && !/^[\w-]/u.test(segment.slice(pos + n.length)))
        if (!name) continue
        paragraph.append(segment.slice(start, pos - 1), marked('span', 'mention', segment.slice(pos - 1, pos + name.length)))
        start = pos + name.length
      }
      paragraph.append(segment.slice(start))
    }
    article.append(paragraph)
  })
}

function renderMessage(article, entry) {
  const day = new Date(entry.time)
  if (lastDate !== day.toDateString()) {
    lastDate = day.toDateString()
    const label = lastDate === new Date().toDateString() ? 'Today' : day.toLocaleDateString('en-US', { dateStyle: 'long' })
    byId('messages').append(marked('div', 'date', label))
  }
  article.dataset.person = entry.person
  article.dataset.addressed = String(!!entry.to?.length)
  article.querySelector('time').title = when(entry)
  messageText(article, entry)
  if (entry.to?.length) {
    // Explicit MCP recipients can be absent from the prose. Show them as @names too.
    const inline = [...article.querySelectorAll('.mention')].map(node => node.textContent.slice(1).toLowerCase())
    const addressed = marked('span', 'addressed', '')
    addressed.append(marked('span', 'sr-only', ' · to '))
    entry.to.forEach((name, i) => {
      if (i) addressed.append(marked('span', 'sr-only', ', '))
      addressed.append(marked('span', inline.includes(name.toLowerCase()) ? 'sr-only' : 'recipient', name))
    })
    article.querySelector('header').append(addressed)
  }
  const id = demo ? 'demo-' + entry.id : entry.id
  const save = action('Save message', 'bookmark', () => {
    if (savedIds.has(id)) savedIds.delete(id)
    else savedIds.add(id)
    if (!demo) {
      try { localStorage.setItem('parley:saved', JSON.stringify([...savedIds])) } catch { /* In memory only. */ }
    }
    update()
    if (filterMode === 'saved') applyFilter()
  })
  function update() {
    save.title = savedIds.has(id) ? 'Remove from saved' : 'Save message'
    save.setAttribute('aria-label', save.title)
    save.setAttribute('aria-pressed', String(savedIds.has(id)))
  }
  update()
  save.classList.add('save')
  article.append(save)
}

function applyFilter() {
  const query = byId('filters').querySelector('input').value.trim().toLowerCase()
  let count = 0
  let date
  for (const node of byId('messages').children) {
    if (node.classList.contains('date')) {
      date = node
      date.hidden = !!filterMode
    } else if (node.tagName === 'ARTICLE') {
      node.hidden = (filterMode === 'search' && !node.textContent.toLowerCase().includes(query))
        || (filterMode === 'person' && node.dataset.person !== filterPerson)
        || (filterMode === 'mentions' && node.dataset.addressed !== 'true')
        || (filterMode === 'saved' && node.querySelector('.save').getAttribute('aria-pressed') !== 'true')
      if (!node.hidden) {
        count++
        if (date) date.hidden = false
      }
    } else node.hidden = !!filterMode
  }
  byId('results').textContent = count + (count === 1 ? ' message' : ' messages')
  byId('no-results').hidden = count > 0 || !filterMode
  byId('no-results').textContent = filterMode === 'saved' ? 'Use the bookmark on a message to save it here.' : 'No matching messages in this channel.'
}

function setFilter(mode, person = '') {
  if (mode) showBoard(false)
  filterMode = mode
  filterPerson = person
  closeDrawers()
  byId('filters').hidden = !mode
  const input = byId('filters').querySelector('input')
  input.hidden = mode !== 'search'
  input.value = ''
  byId('filters').querySelector('strong').textContent = { mentions: 'All mentions', saved: 'Saved messages', person }[mode] || ''
  for (const id of ['saved', 'mentions']) byId(id).setAttribute('aria-pressed', String(mode === id))
  applyFilter()
  if (!input.hidden) input.focus()
  byId('jump').hidden = true
  if (mode) timeline.scrollTop = 0
  else scrollEnd()
}

const form = document.getElementById('write')
const message = form.elements.text
const suggestions = document.getElementById('suggestions')
let selected = 0
let mentionStart
function insert(value, from = message.selectionStart, to = message.selectionEnd) {
  message.setRangeText(value, from, to, 'end')
  message.focus()
  message.dispatchEvent(new Event('input'))
}

function insertMention(name, from = message.selectionStart) {
  const prefix = from && !/\s/.test(message.value[from - 1]) ? ' ' : ''
  insert(prefix + '@' + name + ' ', from)
  form.elements.to.value = ''
  suggestions.hidden = true
}

function highlightSuggestion() {
  for (const [i, option] of [...suggestions.children].entries()) {
    option.setAttribute('aria-selected', String(i === selected))
    if (i === selected) {
      message.setAttribute('aria-activedescendant', option.id)
      option.scrollIntoView?.({ block: 'nearest' })
    }
  }
}

function suggest() {
  suggestions.hidden = true
  message.removeAttribute('aria-activedescendant')
  const before = message.value.slice(0, message.selectionStart)
  const match = before.match(/(?:^|[\s([{])@([^@\n]{0,80})$/)
  if (!match) return
  const query = match[1].toLowerCase()
  if (query.endsWith(' ') && agents.some(agent => target(agent).toLowerCase() === query.trimEnd())) return
  mentionStart = before.length - match[1].length - 1
  const options = []
  for (const agent of agents) {
    if (!agent.agent.toLowerCase().includes(query) && !agent.person.toLowerCase().includes(query)) continue
    const row = element('button', '')
    row.append(robot(agent, false), element('b', '@' + target(agent)), element('small', target(agent) === agent.agent ? agent.person : agent.agent))
    row.onclick = () => insertMention(target(agent), mentionStart)
    options.push(row)
  }
  if (agents.length && 'all'.startsWith(query)) {
    const row = element('button', '')
    row.append(icon('at'), element('b', '@all'), element('small', 'All agents in this channel'))
    row.onclick = () => insertMention('all', mentionStart)
    options.push(row)
  }
  options.forEach((row, i) => {
    row.id = 'option-' + i
    row.type = 'button'
    row.setAttribute('role', 'option')
    row.onmousedown = event => event.preventDefault()
  })
  suggestions.replaceChildren(...options)
  suggestions.hidden = !options.length
  selected = 0
  highlightSuggestion()
}

function initComposer() {
  form.elements.person_name.oninput = updateIdentity
  updateIdentity()
  byId('mention').onclick = () => {
    if (!agents.length) {
      byId('connect-button').click()
      return
    }
    if (!suggestions.hidden) suggestions.hidden = true
    else insert((message.selectionStart && !/\s/.test(message.value[message.selectionStart - 1]) ? ' ' : '') + '@')
  }
  byId('code').onclick = () => {
    const start = message.selectionStart
    const selection = message.value.slice(start, message.selectionEnd)
    const fence = selection.includes('\n') ? '```\n' : '`'
    insert(fence + selection + [...fence].reverse().join(''))
    if (!selection) message.setSelectionRange(start + 1, start + 1)
  }
  const emojis = byId('emojis')
  for (const emoji of ['👍', '🙌', '❤️', '🔥', '👀', '🚀', '✅', '💡', '🎉', '🤔', '👏', '🙏']) {
    const choice = element('button', emoji)
    choice.type = 'button'
    choice.onclick = () => {
      insert(emoji)
      emojis.hidden = true
    }
    emojis.append(choice)
  }
  byId('emoji').onclick = () => { emojis.hidden = !emojis.hidden }
  document.addEventListener('click', event => {
    if (!event.target.closest('#emoji, #emojis')) emojis.hidden = true
    if (!event.target.closest('#mention, #suggestions, textarea')) suggestions.hidden = true
  })
  message.oninput = () => {
    message.style.height = 'auto'
    message.style.height = message.scrollHeight + 'px'
    suggest()
  }
  message.onclick = suggest
  message.onkeydown = event => {
    if (event.isComposing) return
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) suggestions.hidden = true
    if (!suggestions.hidden) {
      const count = suggestions.children.length
      if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
        event.preventDefault()
        selected = (selected + (event.key === 'ArrowDown' ? 1 : -1) + count) % count
        highlightSuggestion()
        return
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
        event.preventDefault()
        suggestions.children[selected].click()
        return
      }
      if (event.key === 'Escape') {
        event.stopPropagation()
        suggestions.hidden = true
        return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      form.requestSubmit()
    }
  }
  form.onsubmit = async event => {
    event.preventDefault()
    const button = form.querySelector('.send')
    if (button.disabled || form.hidden || !message.value.trim()) return
    const { person_name, text, to } = form.elements
    const body = { person_name: person_name.value.trim(), text: text.value.trim(), ...(to.value && { to: [to.value] }) }
    button.disabled = true
    byId('write-error').textContent = ''
    try {
      if (!body.person_name) throw new Error('Enter your name to send a message.')
      if (demo) postDemo(body)
      else {
        const response = await fetch(`${api}/person-messages`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        })
        if (!response.ok) throw new Error((await response.json()).error)
        refresh()
      }
      if (text.value.trim() === body.text) {
        text.value = ''
        text.style.height = ''
      }
      suggestions.hidden = true
      setFilter('')
      text.focus()
    } catch (error) {
      byId('write-error').textContent = error.message
    } finally {
      button.disabled = false
    }
  }
}

function closeDrawers() {
  workspace.classList.remove('menu-open', 'details-open')
}

function initChat() {
  initBoard()
  initAccess()
  initComposer()
  for (const button of document.querySelectorAll('[data-fold]')) {
    button.onclick = () => {
      const list = byId(button.dataset.fold)
      list.hidden = !list.hidden
      button.setAttribute('aria-expanded', String(!list.hidden))
    }
  }
  byId('jump').onclick = event => {
    event.preventDefault()
    scrollEnd()
  }
  timeline.onscroll = () => { if (nearEnd()) byId('jump').hidden = true }
  byId('filters').querySelector('input').oninput = applyFilter
  byId('clear').onclick = () => setFilter('')
  for (const id of ['mentions', 'saved', 'search']) byId(id).onclick = () => setFilter(filterMode === id ? '' : id)
  byId('members').onclick = () => byId('directory').showModal()
  byId('directory').querySelector('button').onclick = () => byId('directory').close()
  byId('menu').onclick = () => workspace.classList.add('menu-open')
  byId('close-menu').onclick = workspace.querySelector('.scrim').onclick = closeDrawers
  byId('details').onclick = () => {
    // The stylesheet decides when details are a drawer, including on the board.
    const drawer = getComputedStyle(byId('inspector')).position === 'fixed'
    workspace.classList.toggle(drawer ? 'details-open' : 'details-closed')
  }
  byId('close-details').onclick = byId('details').onclick
  byId('connect-button').onclick = () => {
    if (!demo) addAccountCode()
    byId(demo ? 'join' : 'setup-dialog').showModal()
  }
  byId('setup-action').onclick = () => {
    byId('connect').open = true
    if (!demo) addAccountCode()
    byId('setup-dialog').showModal()
  }
  document.addEventListener('keydown', event => {
    if (workspace.hidden || document.querySelector('dialog[open]')) return
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault()
      setFilter('search')
    }
    if (event.key === 'Escape') {
      byId('emojis').hidden = suggestions.hidden = true
      closeDrawers()
      if (filterMode) setFilter('')
    }
  })
}
