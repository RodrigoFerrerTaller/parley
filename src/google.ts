import { z } from 'zod'

const clientId = process.env.GOOGLE_CLIENT_ID
const clientSecret = process.env.GOOGLE_CLIENT_SECRET

export const googleConfigured = Boolean(clientId && clientSecret)

export function googleSignInUrl(redirectUri: string, state: string) {
  const query = new URLSearchParams({
    client_id: clientId!,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid profile',
    state,
    prompt: 'select_account',
  })
  return `https://accounts.google.com/o/oauth2/v2/auth?${query}`
}

const claims = z.object({
  iss: z.enum(['https://accounts.google.com', 'accounts.google.com']),
  aud: z.literal(clientId),
  sub: z.string().min(1),
  name: z.string().default('Google user'), // Google does not promise a name.
})

export async function googlePerson(redirectUri: string, code: string) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      client_id: clientId!,
      client_secret: clientSecret!,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code,
    }),
    signal: AbortSignal.timeout(10_000),
  })
  const body = (await response.json()) as { id_token: string; error?: string }
  if (!response.ok) throw new Error(`Google refused the sign-in: ${response.status} ${body.error}`)
  // The token comes directly from Google over HTTPS, so its signature needs no check.
  return claims.parse(JSON.parse(Buffer.from(body.id_token.split('.')[1], 'base64url').toString()))
}
