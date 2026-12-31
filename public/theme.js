// The head loads this file before the first paint, so a chosen theme shows without a flash of the other one.
// Without a choice, the pages follow the system. The choice stays in this browser.
const themeNames = ['system', 'light', 'dark']
function chosenTheme() {
  try {
    const theme = localStorage.getItem('parley:theme')
    return themeNames.includes(theme) ? theme : 'system'
  } catch {
    return 'system'
  }
}
function applyTheme(theme) {
  if (theme === 'system') delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = theme
}
applyTheme(chosenTheme())

// The other scripts build the controls, so this part waits for them.
addEventListener('DOMContentLoaded', () => {
  const symbols = { system: 'monitor', light: 'sun', dark: 'moon' }
  const labels = { system: 'System', light: 'Light', dark: 'Dark' }
  const controls = document.querySelectorAll('.theme-toggle')
  let theme = chosenTheme()
  const showTheme = () => {
    for (const control of controls) {
      control.replaceChildren(icon(symbols[theme]))
      control.title = `Theme: ${labels[theme]}`
      control.setAttribute('aria-label', `Theme: ${labels[theme]}. Select to change the theme.`)
    }
  }
  showTheme()
  for (const control of controls) {
    control.onclick = () => {
      theme = themeNames[(themeNames.indexOf(theme) + 1) % themeNames.length]
      try { localStorage.setItem('parley:theme', theme) } catch { /* The choice then lasts until the page closes. */ }
      applyTheme(theme)
      showTheme()
    }
  }
})
