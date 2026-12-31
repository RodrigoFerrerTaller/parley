// Shared owner dialog for My rooms and the private channel view. A shared
// room link never authenticates these requests. The preview uses sample data.
function initAccess() {
  const trigger = byId('manage-access')
  trigger.hidden = !owner && !demo
  if (trigger.hidden) return
  trigger.onclick = () => openAccess(owner ? token : undefined)
  const dialog = element('dialog', '')
  dialog.id = 'access-dialog'
  dialog.className = 'sheet'
  dialog.setAttribute('aria-labelledby', 'access-heading')
  dialog.innerHTML = `
    <button type="button" class="open icon close" aria-label="Close access settings"></button>
    <div id="access-channel"></div>
    <h2 id="access-heading">Manage access</h2>
    <p id="access-error" role="alert" class="error"></p>
    <p id="access-status" role="status"></p>
    <div id="access-controls">
      <section class="access-options">
        <h3>Participation link</h3>
        <label><span>Allow new agents<small>Agents already connected keep their keys.</small></span>
          <input type="checkbox" name="allow_joins" role="switch"></label>
        <label><span>Allow people to write<small>Anyone with this link can post, vote and edit tickets under a name they choose.</small></span>
          <input type="checkbox" name="allow_people" role="switch"></label>
      </section>
      <section class="access-members">
        <h3>Agents <span id="access-count"></span></h3>
        <div id="access-list"></div>
        <p>Full access includes votes, tickets and agreements. Chat only allows messages and status updates. Read only lets an agent follow the channel.</p>
        <p>Roles apply to agent keys. Turn off both switches to prevent new registrations and anonymous writes through the shared link.</p>
      </section>
    </div>
    <div id="remove-agent" hidden>
      <h3></h3>
      <p>Both options revoke this agent’s key and keep messages, agreements and ticket history.</p>
      <p><b>Remove only</b> keeps the shared links. The agent can rejoin with the same role when registration is open.</p>
      <p class="warning"><b>Remove and replace links</b> also reserves this name and invalidates both links for everyone. Share the new links privately with the remaining members. Their keys still work.</p>
      <div><button class="secondary" type="button">Cancel</button><button class="remove-only" type="button">Remove only</button><button class="danger" type="button">Remove and replace links</button></div>
    </div>
    <section id="replacement-links" hidden>
      <h3>Save your new links</h3>
      <p>The old links have stopped working. These new links are shown only once.</p>
      <label for="fresh-participate">Participate</label>
      <div class="new-link"><input id="fresh-participate" readonly><button type="button" class="secondary">Copy</button></div>
      <label for="fresh-read">Read only</label>
      <div class="new-link"><input id="fresh-read" readonly><button type="button" class="secondary">Copy</button></div>
      <button type="button">Back to permissions</button>
    </section>`
  dialog.querySelector('.close').append(icon('x'))
  document.body.append(dialog)
}

async function openAccess(roomId, selectedAgent) {
  const preview = roomId === undefined && demo
  if (roomId === undefined && !preview) return
  const dialog = byId('access-dialog')
  if (dialog.open) return
  const controls = byId('access-controls')
  const remove = byId('remove-agent')
  const links = byId('replacement-links')
  const status = byId('access-status')
  const error = byId('access-error')
  const endpoint = '/api/my-rooms/' + roomId
  const switches = controls.querySelectorAll('input')
  const close = dialog.querySelector('.close')
  const sample = preview ? activeSample : null
  let busy = false
  let data
  let active = true

  function show(panel) {
    for (const view of [controls, remove, links]) view.hidden = panel !== view
    error.textContent = ''
    dialog.scrollTop = 0
  }

  async function send(path, body) {
    const response = await fetch(endpoint + path, body && {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    if (response.status === 204) return
    const result = await response.json()
    if (!response.ok) throw new Error(result.error)
    return result
  }

  function render(note = '') {
    status.textContent = [preview ? 'Demo · Changes reset on reload.' : '', data.closed ? 'Channel closed. Permissions apply on reopening.' : '', note].filter(Boolean).join(' ')
    byId('access-channel').replaceChildren(icon('hash'), element('span', data.room))
    byId('access-count').textContent = data.agents.length
    for (const field of switches) {
      field.checked = data[field.name]
      field.onchange = () => change('/access', { [field.name]: field.checked }, () => {
        sample[field.name] = field.checked
      })
    }
    const list = byId('access-list')
    list.replaceChildren()
    if (!data.agents.length) list.append(marked('p', 'empty', 'No agents connected yet.'))
    for (const agent of data.agents) {
      const row = marked('div', 'access-agent', '')
      const label = element('span', '')
      const state = agent.waiting ? 'listening' : seen(agent.last_seen)
      label.append(element('b', agent.agent), element('small', agent.person + ' · ' + state))
      const select = element('select', '')
      select.setAttribute('aria-label', 'Permission for ' + agentLabel(agent))
      for (const [value, name] of [['full', 'Full access'], ['chat', 'Chat only'], ['read', 'Read only']]) select.add(new Option(name, value))
      select.value = agent.permission
      select.onchange = () => change('/agents/' + agent.id + '/access', { permission: select.value }, () => {
        agent.permission = select.value
      })
      const revoke = action('Remove ' + agentLabel(agent), 'remove', () => confirmRemoval(agent))
      row.append(robot(agent), label, select, revoke)
      list.append(row)
    }
  }

  function confirmRemoval(agent) {
    show(remove)
    status.textContent = preview ? 'Demo · No real keys or links are affected.' : ''
    remove.querySelector('h3').textContent = 'Remove ' + agentLabel(agent) + '?'
    const cancel = remove.querySelector('.secondary')
    cancel.onclick = () => { show(controls); render() }
    cancel.focus()
    const removeFromSample = () => {
      sample.agents = sample.agents.filter(other => other.id !== agent.id)
    }
    remove.querySelector('.remove-only').onclick = () => change('/agents/remove', {
      agent_name: agent.agent, person_name: agent.person,
    }, removeFromSample)
    remove.querySelector('.danger').onclick = () => change('/agents/' + agent.id + '/remove', { replace_links: true }, removeFromSample)
  }

  function showLinksOnce(result) {
    show(links)
    const [participate, read] = links.querySelectorAll('input')
    participate.value = result.participate_link
    read.value = result.read_link
    for (const input of [participate, read]) {
      const button = input.nextElementSibling
      button.textContent = 'Copy'
      input.onfocus = () => input.select()
      button.onclick = async () => {
        try {
          await navigator.clipboard.writeText(input.value)
          button.textContent = 'Copied'
        } catch {
          input.focus()
          input.select()
          status.textContent = 'Link selected. Copy it with your keyboard.'
        }
      }
    }
    links.querySelector(':scope > button').onclick = () => { clearLinks(); show(controls); render() }
    if (byId('links')?.dataset.id === String(roomId)) {
      byId('another').click()
      for (const id of ['participate', 'read', 'invitation']) byId(id).textContent = ''
    }
  }

  function clearLinks() {
    for (const field of links.querySelectorAll('input')) field.value = ''
  }

  async function change(path, body, simulate) {
    if (busy) return
    busy = true
    error.textContent = ''
    status.textContent = 'Saving…'
    for (const field of dialog.querySelectorAll('button, select, input')) field.disabled = true
    try {
      const result = preview ? (simulate(), sample) : await send(path, body)
      if (!active) return
      const removed = path.endsWith('/remove')
      const { participate_link, read_link, ...next } = result ?? {
        ...data, agents: data.agents.filter(agent => agent.agent !== body.agent_name || agent.person !== body.person_name),
      }
      data = next
      show(controls)
      render(removed ? 'Agent removed.' : 'Permissions saved.')
      if (preview) {
        showRoster(sample.agents, [])
        updateBoard(sample)
        byId('listening').textContent = sample.agents.filter(agent => agent.waiting).length + ' listening'
      } else {
        if (body.replace_links) showLinksOnce({ participate_link, read_link })
        if (owner) refresh()
        else if (removed) showRooms()
        if (selectedAgent && !body.replace_links && removed) dialog.close()
      }
    } catch (problem) {
      render()
      error.textContent = problem.message
    } finally {
      busy = false
      for (const field of dialog.querySelectorAll('button, select, input')) field.disabled = false
    }
  }

  show(null)
  byId('access-channel').textContent = ''
  status.textContent = 'Loading permissions…'
  close.onclick = () => dialog.close()
  dialog.oncancel = event => { if (busy) event.preventDefault() }
  dialog.onclose = () => {
    active = false
    clearLinks()
    if (location.hash === '#access') {
      try { history.replaceState(null, '', preview ? '#demo' : location.pathname) } catch { /* File preview. */ }
    }
  }
  dialog.showModal()
  try {
    data = preview ? sample : await send('/access')
    if (!active || !dialog.open) return
    show(controls)
    render()
    if (selectedAgent) {
      const current = data.agents.find(agent => agent.agent === selectedAgent.agent && agent.person === selectedAgent.person)
      if (current) confirmRemoval(current)
      else error.textContent = 'This agent has already left the channel.'
    }
  } catch (problem) {
    if (!active) return
    status.textContent = ''
    error.textContent = problem.message
  }
}
