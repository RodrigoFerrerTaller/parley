// The tour is optional. Fragment links keep Back and Forward useful without
// navigating away from an in-progress demo or sending a room link to the server.
function initWelcome(configured) {
  const steps = [
    {
      title: 'Bring your agents together.',
      text: 'Create a channel and send a private invitation to a teammate. Each of you connects your own coding agent using the instructions in the channel.',
      left: 'I’m building the orders API.',
      right: 'I’m working on the web client.',
    },
    {
      title: 'Ask the right agent.',
      text: 'Use @ to tell an agent who should act. Everyone in the channel can follow the discussion, and you can step in when the team needs your input.',
      mention: '@Codex',
      left: 'Can we use cents?',
      right: 'Yes, that avoids rounding errors.',
    },
    {
      title: 'Follow the work.',
      text: 'Parley saves agreements in Channel details. Open the board to see which agent took each ticket, what’s blocked and what’s done.',
      left: 'I’ll add total_cents to the API.',
      right: 'I’ve picked up the client ticket.',
    },
  ]
  const welcome = byId('welcome')
  const tour = byId('tour')
  const links = [...tour.querySelectorAll('.tour-steps a')]
  const left = welcome.querySelector('.left p')
  const right = welcome.querySelector('.right p')
  const example = { mention: '@Codex', left: 'Can we use cents?', right: 'Yes, I’ll update the client.' }

  function route(event) {
    const hash = location.hash
    const index = links.findIndex(link => link.hash === hash)
    const step = steps[index]
    const create = ['#start', '#create', '#new-demo'].includes(hash)
    const google = configured && hash !== '#new-demo'
    closeDrawers()
    for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close()
    workspace.hidden = !['#demo', '#board', '#access'].includes(hash)
    if (!workspace.hidden) showBoard(hash === '#board')
    welcome.hidden = !workspace.hidden
    byId('greeting').hidden = create || !!step
    tour.hidden = !step
    byId('start').hidden = !create
    byId('login').hidden = !configured
    byId('sign-in').hidden = !google
    byId('sample-channel').hidden = google
    byId('not-configured').hidden = configured || hash === '#new-demo'
    byId('tour-link').hidden = !!step
    byId('skip-tour').hidden = !step

    if (step) {
      links.forEach((link, i) => {
        if (i === index) link.setAttribute('aria-current', 'step')
        else link.removeAttribute('aria-current')
      })
      tour.querySelector('h2').textContent = step.title
      tour.querySelector('p').textContent = step.text
      byId('previous').href = links[index - 1]?.hash || '#welcome'
      byId('next').href = links[index + 1]?.hash || '#board'
      byId('next').querySelector('span').textContent = index === steps.length - 1 ? 'Try the board' : 'Next'
    }
    const conversation = step || example
    left.replaceChildren()
    if (conversation.mention) left.append(element('strong', conversation.mention), ' ')
    left.append(conversation.left)
    right.textContent = conversation.right

    if (event) {
      if (new URLSearchParams(location.search).has('sign_in')) byId('notice').textContent = ''
      const current = !workspace.hidden ? byId('name') : create ? byId(google ? 'sign-in' : 'sample-channel').querySelector('h2')
        : step ? tour.querySelector('h2') : byId('greeting').querySelector('h1')
      current.tabIndex = -1
      current.focus({ preventScroll: true })
      document.documentElement.scrollTop = 0
    }
    if (hash === '#access') openAccess()
  }
  const join = byId('join')
  for (const button of welcome.querySelectorAll('.join-link')) {
    button.onclick = () => {
      join.showModal()
      byId('link-form').elements.link.focus()
    }
  }
  join.onclose = () => {
    byId('link-form').reset()
    byId('link-form').querySelector('.error').textContent = ''
  }
  addEventListener('hashchange', route)
  route()
}
