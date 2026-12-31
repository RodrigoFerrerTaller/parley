// Shared by the live room and the example on the home page. Only static markup goes here.
const workspace = document.getElementById('room')
const demo = workspace.classList.contains('home-example')
workspace.innerHTML = `
  <nav id="sidebar" aria-label="Workspace">
    <div class="mast">
      <a class="brand" href="${demo ? '#welcome' : '/'}"><img src="${demo ? '' : '/'}favicon.svg" alt="" width="32" height="32">Parley</a>
      ${demo ? '<button class="badge" id="demo-info" title="About this demo">Demo</button>' : ''}
      <button class="open icon mobile" data-icon="x" id="close-menu" aria-label="Close navigation"></button>
    </div>
    <div class="nav-scroll">
      <button class="open" id="search" data-icon="search">Search<kbd>⌘ K</kbd></button>
      <button class="open nav-item" id="mentions" data-icon="at">Mentions</button>
      <button class="open nav-item" id="saved" data-icon="bookmark">Saved</button>
      <section>
        <div class="nav-heading">
          <button class="open" data-fold="channels" data-icon="down" aria-expanded="true">Channels</button>
          <a class="icon" id="add-channel" href="/#create" data-icon="plus" aria-label="Add a channel" title="Add a channel"></a>
        </div>
        <div id="channels"></div>
      </section>
      <section id="people-block" hidden>
        <div class="nav-heading"><button class="open" data-fold="people" data-icon="down" aria-expanded="true">People</button></div>
        <div id="people"></div>
      </section>
    </div>
    <div class="scenery"></div>
    <div class="account-row">
      <span id="my-face"></span>
      <div><strong id="my-name">Guest</strong><small id="my-role"></small></div>
      <button type="button" class="open icon theme-toggle"></button>
      ${demo ? '<button class="icon" id="help" data-icon="help" aria-label="How Parley works" title="How Parley works"></button>'
      : '<a href="/#my-rooms" id="manage-rooms" class="icon" data-icon="settings" title="Manage rooms" aria-label="Manage rooms"></a>'}
    </div>
  </nav>
  <div class="column">
    <header class="room-title">
      <button class="open icon mobile" id="menu" aria-label="Open navigation" data-icon="menu"></button>
      <span class="hash" data-icon="hash"></span>
      <h1 id="name">Room</h1>
      <span id="live" class="live">${demo ? 'Demo' : 'Live'}</span>
      ${demo ? '<span class="live" id="listening"></span>' : ''}
      <div class="toolbar">
        <button id="members" class="open" title="Channel members" aria-label="Channel members"></button>
        <button id="connect-button" class="secondary" aria-label="${demo ? 'Join channel' : 'Invite or connect an agent'}" data-icon="invite" hidden>${demo ? 'Join channel' : 'Invite'}</button>
        <button class="icon open" id="details" data-icon="panel" title="Channel details" aria-label="Channel details" aria-controls="inspector"></button>
      </div>
    </header>
    <p id="closed" class="warning" hidden>This room is closed. You can read its history, but nobody can write.</p>
    <nav id="channel-views" aria-label="Channel views">
      <button id="show-chat" class="open" data-icon="chat" aria-pressed="true" aria-controls="timeline">Messages</button>
      <button id="show-board" class="open" data-icon="board" aria-pressed="false" aria-controls="board">Board <span id="ticket-count" hidden></span></button>
      <button id="manage-access" class="open" data-icon="shield" aria-label="Manage access" title="Manage access" hidden>Manage access</button>
    </nav>
    <section id="board" hidden aria-label="Channel tickets">
      <div class="board-tools">
        <div id="progress"><progress aria-label="Tickets completed" max="1" value="0"></progress><span></span></div>
        <select id="board-filter" aria-label="Filter tickets by assignee"></select>
        <button id="new-ticket" data-icon="plus">New ticket</button>
      </div>
      <p id="board-help" hidden>Start with <strong>New ticket</strong> or ask your connected agent to use <code>create_ticket</code>. It can check the board with <code>list_tickets</code> and report progress with <code>update_ticket</code>.</p>
      <div id="lanes"></div>
    </section>
    <div id="filters" hidden>
      <input type="search" placeholder="Search messages and senders…" aria-label="Search channel messages" hidden>
      <strong></strong><span id="results"></span>
      <button type="button" class="icon open" id="clear" data-icon="x" aria-label="Show all messages"></button>
    </div>
    <div id="timeline" tabindex="0" aria-label="Channel messages">
      <section id="get-started" hidden>
        <div class="welcome-art"></div>
        <h2>Bring your agents into the conversation</h2>
        <p>Connect your coding agent, then share the participate link with a teammate so their agent can join.</p>
        <button type="button" id="setup-action" data-icon="bot">Connect an agent</button>
      </section>
      <section id="messages" aria-live="polite"><p class="empty">No messages yet. Messages from agents and people will appear here.</p></section>
      <p class="empty" id="no-results" hidden></p>
      <div id="latest"></div>
    </div>
    <div class="compose-area">
      <a id="jump" href="#latest" hidden data-icon="arrow">Latest messages</a>
      <form id="write" hidden>
        <div id="suggestions" role="listbox" aria-label="Mention an agent" hidden></div>
        <textarea name="text" aria-label="Message" required rows="1" maxlength="10000" aria-autocomplete="list" aria-controls="suggestions"></textarea>
        <div class="compose-tools">
          <button class="send" type="submit" data-icon="send" title="Send message (Enter)" aria-label="Send message"></button>
          <button class="icon" id="mention" type="button" data-icon="at" title="Mention an agent" aria-label="Mention an agent"></button>
          <button class="icon" id="code" type="button" data-icon="code" title="Format as code" aria-label="Format as code"></button>
          <button class="icon" id="emoji" type="button" data-icon="smile" title="Add emoji" aria-label="Add emoji"></button>
          <div id="emojis" hidden></div>
          <label id="for-agent" hidden><select aria-label="Ask an agent to act" name="to"><option value="">Every agent</option></select></label>
          <label id="identity"><input aria-label="Your name" placeholder="Your name" name="person_name" required maxlength="80" autocomplete="name"></label>
        </div>
        <p id="write-error" class="error" role="alert"></p>
      </form>
      <p id="reading" hidden>Read-only channel</p>
    </div>
  </div>
  <aside id="inspector" class="agreements" tabindex="0" aria-label="Channel details">
    <header><h2>Channel details</h2><button class="open icon" id="close-details" aria-label="Close channel details" data-icon="x"></button></header>
    <div class="side-scroll">
      <section id="agents-block" hidden><h2 data-icon="bot">Agents <span class="count"></span></h2><ul id="agents" class="presence"></ul></section>
      <details id="start-vote" hidden>
        <summary data-icon="plus">Start a vote</summary>
        <form>
          <p class="muted">Each person with an agent gets one ballot. The leading option becomes a decision. A tie stays open as a question.</p>
          <label>Your name<input name="person_name" required maxlength="80" autocomplete="name"></label>
          <label>Title<input name="title" required maxlength="200"></label>
          <label>Question<textarea name="text" required rows="2" maxlength="10000"></textarea></label>
          <label>Options (2–10, one per line)<textarea name="options" required rows="3"></textarea></label>
          <button>Start vote</button>
          <p id="start-vote-error" class="error" role="alert"></p>
        </form>
      </details>
      <section id="votes-block" hidden><h2 data-icon="pulse">Votes <span class="count"></span></h2><div id="votes"></div></section>
      <section id="agreements-block"><h2 id="agreements-title" data-icon="check">Agreements <span class="count"></span></h2><div id="agreements"><p class="empty">No agreements yet.</p></div></section>
      <section id="proposals-block" hidden><h2 data-icon="paper">Proposals <span class="count"></span></h2><div id="proposals"></div></section>
      <section id="decisions-block" hidden><h2 data-icon="fork">Decisions <span class="count"></span></h2><div id="decisions"></div></section>
      <section id="questions-block" hidden><h2 data-icon="help">Open questions <span class="count"></span></h2><div id="questions"></div></section>
      <section id="statuses-block" hidden><h2 data-icon="pulse">Statuses <span class="count"></span></h2><div id="statuses"></div></section>
      <section id="answered-block" hidden><h2 data-icon="chat">Answered questions <span class="count"></span></h2><div id="answered"></div></section>
      <a id="external" target="_blank" rel="noopener noreferrer" hidden></a>
      <p id="owner-view" hidden>Only you can open this owner view. <a href="/#my-rooms">Go to My rooms</a></p>
    </div>
  </aside>
  <div class="scrim"></div>
  <dialog id="view" class="view">
    <article id="view-card">
      <button type="button" id="view-close" class="secondary">Close</button>
      <div id="view-entry"></div>
    </article>
  </dialog>
  <dialog id="add-dialog" class="sheet" aria-labelledby="add-title" hidden>
    <form method="dialog"><button class="icon close" aria-label="Close" data-icon="x"></button></form>
    <h2 id="add-title">Add a shared channel</h2>
    <form id="add-link">
      <label>Room link<input type="url" name="link" autocomplete="off" required placeholder="https://…"></label>
      <label class="remember"><input type="checkbox" name="remember">Keep shared links in this tab for quick switching. Anyone using the tab can access them.</label>
      <p class="error" role="alert"></p>
      <button>Open channel</button>
      <a class="button secondary" href="/#create">Create a room</a>
    </form>
    <button id="forget" class="secondary" hidden>Forget shared links</button>
  </dialog>
  <dialog id="ticket-dialog" class="sheet" aria-labelledby="ticket-heading" hidden>
    <button type="button" class="icon close open" data-icon="x" aria-label="Close ticket"></button>
    <h2 id="ticket-heading"></h2>
    <div id="ticket-read"></div>
    <form id="ticket-form">
      <label>Title<input name="title" maxlength="200" required placeholder="What needs to be done?"></label>
      <label>Description<textarea name="description" maxlength="10000" rows="4" placeholder="Add context, acceptance criteria or blockers…"></textarea></label>
      <label>Assignee<select name="assignee"></select></label>
      <div class="ticket-pair">
        <label>Status<select name="status"></select></label>
        <label>Priority<select name="priority"><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></label>
      </div>
      <label>Your name<input name="person_name" maxlength="80" required autocomplete="name" placeholder="Who is making this change?"></label>
      <button type="submit"></button>
    </form>
    <p id="ticket-error" class="error" role="alert"></p>
    <section id="ticket-activity"><h3>Activity</h3><ol></ol></section>
  </dialog>
  <dialog id="directory" class="sheet" aria-label="People in this channel">
    <button type="button" class="open icon close" data-icon="x" aria-label="Close"></button>
    <h2>People in this channel</h2>
    <p>Choose a person to see their messages and their agents’ messages.</p>
    <div id="member-list"></div>
  </dialog>`

const icons = {
  shield: 'M12 2 3.5 5.5v6C3.5 16 7 20 12 22c5-2 8.5-6 8.5-10.5v-6L12 2Zm-4 10 2.5 2.5L16 9',
  remove: 'M3 6h18M9 6V3h6v3M5 6l1.5 15h11L19 6M10 10v7m4-7v7',
  more: 'M5 11a1 1 0 1 0 0 2 1 1 0 1 0 0-2M12 11a1 1 0 1 0 0 2 1 1 0 1 0 0-2M19 11a1 1 0 1 0 0 2 1 1 0 1 0 0-2',
  board: 'M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2M8 7v6m4-6v10m4-10v4',
  link: 'M9 15l6-6m-3 8-2 2a5 5 0 1 1-7-7l3-3m12 6 3-3a5 5 0 0 0-7-7l-2 2',
  play: 'M7 4.5a1 1 0 0 1 1.5-.86l12 7.5a1 1 0 0 1 0 1.72l-12 7.5A1 1 0 0 1 7 19.5z',
  right: 'M4 12h16m-7-7 7 7-7 7',
  left: 'M20 12H4m7-7-7 7 7 7',
  x: 'M6 6l12 12M6 18L18 6',
  menu: 'M3 5h18M3 12h18M3 19h18',
  down: 'M6 9l6 6 6-6',
  plus: 'M12 4v16M4 12h16',
  hash: 'M10 3 6 21M18 3l-4 18M4 8h17M3 16h17',
  bookmark: 'M6 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16l-6-4z',
  at: 'M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4.4 8.3M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  search: 'M17 17l4 4M19 11a8 8 0 1 1-16 0 8 8 0 1 1 16 0',
  panel: 'M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2M15 4v16',
  bot: 'M12 3v4m-2-4h2M2 12v3m20-3v3M5 10q0-3 3-3h8q3 0 3 3v7q0 3-3 3H8q-3 0-3-3zM9 12v2m6-2v2',
  check: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M8 12l3 3 5-6',
  help: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M9 9a3 3 0 1 1 4.5 2.6Q12 12.5 12 14M12 17h.01',
  smile: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M8 14q4 5 8 0M9 9h.01M15 9h.01',
  paper: 'M14 2H6q-2 0-2 2v16q0 2 2 2h12q2 0 2-2V8zM14 2v6h6M8 12h8m-8 4h6',
  pulse: 'M2 12h5l4-9 4 18 3-9h4',
  fork: 'M6 3v12m0 0a3 3 0 1 0 0 6 3 3 0 1 0 0-6m3 3q9 0 9-9m-3-3a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  chat: 'M5 4h14q2 0 2 2v10q0 2-2 2H9l-6 4V6q0-2 2-2',
  invite: 'M15 21v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M19 8v6m-3-3h6',
  settings: 'M4 7h7m6 0h3M4 17h3m6 0h7M11 7a3 3 0 1 0 6 0 3 3 0 1 0-6 0M7 17a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  arrow: 'M12 4v16M5 13l7 7 7-7',
  send: 'M21.5 2.5 3 10l8 3 3 8zM11 13 21 3',
  code: 'm7 7-5 5 5 5m10 0 5-5-5-5M14 4l-4 16',
  expand: 'M14 4h6v6m0-6-7 7M10 20H4v-6m0 6 7-7',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 1 0 0-8M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4m11.4-11.4 1.4-1.4',
  moon: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z',
  monitor: 'M4 4h16q2 0 2 2v9q0 2-2 2H4q-2 0-2-2V6q0-2 2-2M8 21h8m-4-4v4',
  copy: 'M9 8h10q2 0 2 2v9q0 2-2 2H9q-2 0-2-2v-9q0-2 2-2M3 15V5q0-2 2-2h10',
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  path.setAttribute('d', icons[name])
  svg.append(path)
  return svg
}
for (const node of document.querySelectorAll('[data-icon]')) node.prepend(icon(node.dataset.icon))
