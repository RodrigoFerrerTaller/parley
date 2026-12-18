// The tests load this file into the server, so that sign-in does not call Google.
// The code "Ana" signs in the Google account "google-Ana" with the name "Ana". The code "bad" is refused.
globalThis.fetch = async (url, init) => {
  if (String(url) !== 'https://oauth2.googleapis.com/token') throw new Error(`Unexpected request to ${url}`)
  const form = init!.body as URLSearchParams
  if (form.get('code') === 'bad' || form.get('client_secret') !== 'test-secret' || !form.get('redirect_uri')!.endsWith('/auth/google/callback')) {
    return Response.json({ error: 'invalid_grant' }, { status: 400 })
  }
  const name = form.get('code')!
  const claims = { iss: 'https://accounts.google.com', aud: name === 'other-app' ? 'x' : 'test-client', sub: `google-${name}`, name }
  return Response.json({ id_token: `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.x` })
}
