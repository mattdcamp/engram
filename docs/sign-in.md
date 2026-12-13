# Sign-in (OpenID Connect)

Engram can sign people in itself, with any OpenID Connect provider. Authentik
is the one it is built and tested against (with a stub provider in the test
suite; see "Not covered" below). It is **off by default**: with it off, Engram
behaves exactly as before, and anyone who can reach it can use it (unless a
proxy in front signs people in).

## How it works

- The protocol is done by [Authlib](https://docs.authlib.org/)
  (`authlib.integrations.starlette_client`): discovery from
  `<issuer>/.well-known/openid-configuration`, the authorization-code flow with
  PKCE (S256), `state` and `nonce`, the token exchange, and ID-token validation
  (signature against the provider's JWKS, issuer, audience, expiry, nonce).
- The state, nonce and PKCE verifier live for 10 minutes in a signed cookie
  (`engram_auth_flow`) scoped to `/api/auth`, so nothing else ever carries it
  and a restart during a sign-in doesn't lose it.
- After a successful sign-in Engram stores a session row (subject, name,
  email, groups, expiry, the ID token for sign-out) in the `auth_sessions`
  table and gives the browser a cookie `engram_session` holding only a random
  session id, a timestamp and a signature (about 80 bytes; no tokens, so the
  WebSocket handshake stays small). The cookie is `HttpOnly`, `SameSite=Lax`,
  `Path=/`, and `Secure` when the request is https (see "Behind a proxy").
  The database keeps only a SHA-256 of the id.
- Every request checks the session server-side: it must exist, not be
  expired, belong to the provider and client in force, and the user's groups
  must still be allowed. Tightening the allowed groups, switching client or
  turning sign-in off takes effect at once. Sessions last 7 days by default;
  there is no sliding renewal: after the lifetime the next page load goes
  through the provider again (silently, if the provider's own session is still
  alive).
- The cookie signing secret is generated on first use and stored in the
  database (or set with `ENGRAM_AUTH_SESSION_SECRET`).

### What needs a session

With sign-in on, everything needs a session except:

| Open | Why |
|---|---|
| `/health` | probes, and the page's own "can I reach Engram" check |
| `/api/auth/login`, `/api/auth/callback`, `/api/auth/logout`, `/api/auth/me` | the sign-in itself (`me` answers 401 on its own when nobody is signed in) |
| `/signed-out`, `/assets/*`, `/brand/*`, root files of the build (favicon...) | what the signed-out page needs; none of it holds data |
| direct requests from this machine (loopback) | the backup hook inside the pod, `kubectl port-forward` (VLC), the desktop app |
| direct requests from a **trusted network** (setting, default empty) | media players and scripts on the LAN |

"Direct" means the request has no `X-Forwarded-For`, `X-Real-IP` or
`Forwarded` header. A request a proxy passed on is never let in by its peer
address, so a reverse proxy on the same machine does not open the app. If you
run such a proxy, make sure it sends `X-Forwarded-For` (nginx, Caddy, Traefik
and Envoy do by default).

Without a session: `/api/*` answers `401` JSON (never a redirect), a page load
(`GET` outside `/api`, including `/v1`, `/docs`) is redirected to
`/api/auth/login?next=<where it was going>`, and the WebSocket (`/ws`) is closed
with code 1008 before it is accepted. The cross-site request guard still runs
first.

The new interface handles a lost session the way it handles an expired gateway
sign-in: the notice at the top asks `/health` and `/api/auth/me`, says "Signed
out", and reloads once, which goes through the provider and back.

`next` is only ever a path on this site: anything with a scheme, host, `//`,
backslash or control character, or under `/api/auth`, becomes `/`.

## Settings

Settings, **Sign-in** in the new interface, or environment variables. A
variable that is set (and not blank) wins over the stored setting and makes
that field read-only in the interface.

| Setting | Variable | Default | |
|---|---|---|---|
| On/off | `ENGRAM_AUTH_ENABLED` | off | `true`/`false`. An unrecognised value counts as **on** |
| Issuer | `ENGRAM_AUTH_ISSUER` | | Authentik: `https://auth.example.org/application/o/<slug>/`. The discovery URL is accepted too |
| Client ID | `ENGRAM_AUTH_CLIENT_ID` | | |
| Client secret | `ENGRAM_AUTH_CLIENT_SECRET` | | Shown as "Set"/"Not set", never returned. Blank: public client (PKCE only) |
| Allowed groups | `ENGRAM_AUTH_ALLOWED_GROUPS` | (anyone) | Comma-separated, case-insensitive |
| Groups claim | `ENGRAM_AUTH_GROUPS_CLAIM` | `groups` | A dotted path (`realm_access.roles`) works too |
| Scopes | `ENGRAM_AUTH_SCOPES` | `openid profile email` | Must include `openid` |
| Session length | `ENGRAM_AUTH_SESSION_HOURS` | `168` | 1 to 8784 hours |
| Public URL | `ENGRAM_AUTH_PUBLIC_URL` | (from the request) | e.g. `https://rips.example.org`, no path |
| Trusted networks | `ENGRAM_AUTH_TRUSTED_NETWORKS` | (none) | CIDRs, comma-separated |
| Cookie secret | `ENGRAM_AUTH_SESSION_SECRET` | generated | Not shown in the interface |

The redirect URI is `<public URL>/api/auth/callback` (Settings shows the exact
value with a Copy button).

The API: `GET/PUT /api/auth/settings`, `POST /api/auth/test`,
`POST /api/auth/enable`, `POST /api/auth/disable`, `GET /api/auth/me`,
`POST /api/auth/logout` (`{"everywhere": true}` also ends the provider session).
These settings are not part of `PUT /api/config` or the settings export.

## Turning it on without locking yourself out

1. Fill in issuer, client ID and secret, Save.
2. **Test**: Engram reads the discovery document and the signing keys, and
   sends the token endpoint a made-up code with the client credentials. A
   provider answers `invalid_grant` once it has accepted the client and
   `invalid_client` when it hasn't; any other answer leaves the secret
   "not checked" (the next step checks it for real).
3. **Turn on**: Engram runs the test again, then sends your browser to the
   provider. Sign-in is switched on **only when that sign-in comes back** and
   only if your account passes the group rule. Anything else (a wrong secret,
   a redirect URI the provider doesn't know, a group mismatch, settings changed
   in the meantime) leaves it off and says why under Sign-in. Turn on must be
   started from the public URL, if one is set.

While it is on, the provider settings (issuer, client, secret, scopes, groups
claim, public URL) can't be changed: turn it off first. A change to the allowed
groups that would exclude the person making it is refused.

### Getting back in

- From the Engram machine itself (or `kubectl port-forward`), loopback needs no
  session: open Settings, Sign-in, Turn off.
- If the provider is down or the settings are wrong: set
  `ENGRAM_AUTH_ENABLED=false` and restart Engram. The variable wins over the
  stored switch; remove it (and turn sign-in on again from Settings) when the
  provider is back.

## Authentik

1. **Applications, Providers, Create**: *OAuth2/OpenID Provider*.
   - Authorization flow: your usual (implicit or explicit consent).
   - Client type: **Confidential** (or Public, and leave Engram's secret blank).
   - Redirect URIs: **Strict**, `https://rips.example.org/api/auth/callback`
     (exactly the value Engram shows).
   - **Signing key**: choose a certificate (e.g. *authentik Self-signed
     Certificate*). Without one Authentik signs ID tokens with HS256 and the
     client secret and publishes no JWKS; Engram's test reports "no signing
     keys" and Authlib expects an asymmetric key.
   - Scopes: the defaults `openid`, `email`, `profile`. Authentik's default
     `profile` mapping returns the user's group names in the **`groups`**
     claim, which is Engram's default.
   - "Include claims in id_token": either way works. When off, Engram reads
     name, email and groups from the userinfo endpoint (it asks userinfo
     whenever the groups claim or a name is missing from the ID token).
2. **Applications, Create**: name it, slug e.g. `engram`, pick the provider.
   The issuer is then `https://auth.example.org/application/o/engram/`.
3. Optional: bind a group or policy to the application in Authentik, and/or
   set **Allowed groups** in Engram.
4. Sign out everywhere uses the provider's `end_session_endpoint`
   (`/application/o/engram/end-session/`) with `id_token_hint` and
   `post_logout_redirect_uri=<public URL>/signed-out`. Whether Authentik
   returns to that address or shows its own page depends on its version and
   the provider's logout settings; by default it ends only that application's
   session at Authentik.

## Behind a proxy (and with a gateway that already does OIDC)

- **Public URL**: set it. Behind a TLS-terminating proxy the request reaches
  Engram as http, because uvicorn trusts `X-Forwarded-Proto` only from
  `FORWARDED_ALLOW_IPS` (default `127.0.0.1`); the app itself reads no
  forwarded header. With an https public URL the redirect URI is right and
  cookies get `Secure`. The proxy must pass the original `Host` header (a login
  on any other host is first sent to the public URL, so a rewritten Host would
  loop).
- **A gateway doing OIDC in front** (e.g. an Envoy Gateway `SecurityPolicy`
  against the same Authentik): both can run at once. The gateway signs the
  browser in first; when Engram then sends it to Authentik, Authentik already
  has a session and returns at once (with implicit consent), so the second
  sign-in is silent: one extra pair of redirects on the first page load and
  after either session expires. Use a separate Authentik provider/application
  for Engram (its own client ID and redirect URI).
- **To rely on Engram alone**: turn Engram's sign-in on (as above, through the
  gateway), check that a private window is sent to sign in and that the user
  name shows in the header, then remove the OIDC part of the gateway policy for
  this hostname (keep TLS and routing). Keep or delete the gateway's Authentik
  provider. The gateway's own cookie is then unused.
- The WebSocket goes through the gateway like any request and carries the
  session cookie.

## Not covered

- No API tokens or signed media links. Non-browser clients get in only from
  loopback (including `kubectl port-forward`) or a trusted network. With a
  trusted network set, anyone on it can use Engram without signing in.
- No roles: everyone allowed in can do everything, including changing
  settings and turning sign-in off.
- No refresh tokens and no back-channel logout: a user removed at the provider
  keeps their Engram session until it expires, unless the allowed groups change
  or sign-in is turned off (which ends every session).
- Only one provider at a time. No SAML, no local passwords.
- The old interface (`/v1`) is protected by the server (redirect to sign in)
  but has no sign-out button or signed-out notice.
- Behind the Vite dev server every request is loopback, so sign-in can't be
  exercised there; use the built app.
- DNS-rebinding and the loopback trust are unchanged from before: a request
  that reaches Engram from this machine is trusted as it always was.
- Tested only against an in-process stub provider shaped like Authentik, never
  against a real Authentik.
