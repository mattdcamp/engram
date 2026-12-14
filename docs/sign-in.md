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
- Engram adds its own checks on top. A token response without an ID token is
  refused. Engram verifies the ID token itself with the nonce it sent, and
  takes the user's claims only from that verified token (never from a
  `userinfo` object in the token response). The audience must contain the
  client ID (Authlib on its own checks only `azp`); with more than one
  audience, `azp` must be the client ID. The issuer must be the configured
  one. Authlib is pinned to 1.9.x (`>=1.9.11,<1.10`), the version these
  checks were written against. Only public-key
  signatures are accepted (RS\*, PS\*, ES\*, EdDSA): `alg: none`, and HS256
  signed with the client secret, are refused even if the provider advertises
  them. A provider with no `jwks_uri`, or one that signs only with a shared
  secret, is refused. Keys are always fetched from `jwks_uri`, never taken
  from the discovery document itself.
- The discovery document must name the configured issuer. No endpoint in it
  may point at a link-local address (169.254.0.0/16, fe80::/10) or a cloud
  metadata host, and the endpoints Engram's server calls itself (token,
  userinfo, JWKS) must be https when the issuer is. The same refusal applies
  to every address the issuer's and each endpoint's host name resolves to.
  Endpoints on another host than the issuer are allowed, since some providers
  split them. Redirects are never followed.
- The state, nonce and PKCE verifier live for 10 minutes in a signed cookie,
  so a restart during a sign-in doesn't lose it. On https it is
  `__Host-engram_auth_flow` with `Path=/` (the prefix requires that path); on
  plain http it is `engram_auth_flow`, scoped to `/api/auth`. As with the
  session cookie, each request reads only the name for its own scheme.
- After a successful sign-in Engram stores a session row (subject, name,
  email, groups, expiry, the ID token for sign-out) in the `auth_sessions`
  table and gives the browser a cookie holding only a random session id, a
  timestamp and a signature (about 80 bytes; no tokens, so the WebSocket
  handshake stays small). The cookie is `HttpOnly`, `SameSite=Lax` and
  `Path=/`. On https (see "Behind a proxy") it is `Secure` and named
  `__Host-engram_session`, so the browser takes it only from this exact host
  over https: a sibling subdomain or a plain-http page can't plant one. On
  plain http (a LAN address, loopback) it is `engram_session`. Each request
  reads only the name for its own scheme. The database keeps only a SHA-256 of
  the id.
- Every request checks the session server-side: it must exist, not be
  expired, belong to the provider and client in force, and the user's groups
  must still be allowed. Tightening the allowed groups, switching client or
  turning sign-in off takes effect at once. Sessions last 7 days by default
  (30 days at most);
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
| direct requests from this machine (loopback), addressed to `localhost`, `*.localhost` or an IP | the backup hook inside the pod (`127.0.0.1`), `kubectl port-forward` (VLC on `localhost:PORT`), the desktop app |
| direct requests from a **trusted network** (setting, default empty), addressed to an IP or a loopback name | media players and scripts on the LAN |
| with **Media player links** on (setting, default off): `GET`/`HEAD` of exactly `/api/jobs/{job}/titles/{title}/media` or `.../playlist.m3u` carrying a valid link token for that same job and title | "Open in player" and "Copy stream URL" in a media player such as VLC; see [Media player links](#media-player-links) |

"Direct" means the request has no `X-Forwarded-For`, `X-Real-IP` or
`Forwarded` header. A request a proxy passed on is never let in by its peer
address, so a reverse proxy on the same machine does not open the app. If you
run such a proxy, make sure it sends `X-Forwarded-For` (nginx, Caddy, Traefik
and Envoy do by default).

"Addressed to" is the `Host` header. This stops **DNS rebinding**: a web page
on an attacker's domain can point its own name at `127.0.0.1` (which reaches
Engram through a running `kubectl port-forward`) or at a LAN address. Its
requests then come from loopback or the LAN, but they carry the attacker's
host name, so they get no bypass. A media player on the LAN must therefore
use Engram's IP address, not a host name, to skip sign-in.

Without a session: `/api/*` answers `401` JSON (never a redirect), a page load
(`GET` outside `/api`, including `/v1`, `/docs`) is redirected to
`/api/auth/login?next=<where it was going>`, and the WebSocket (`/ws`) is closed
with code 1008 before it is accepted. The cross-site request guard still runs
first.

The new interface handles a lost session the way it handles an expired gateway
sign-in: the notice at the top asks `/health`, and `/api/auth/me` too when
`/health` says Engram's sign-in is on (`"sign_in": true`). It then says "Signed
out" and reloads once, which goes through the provider and back.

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
| Allowed groups | `ENGRAM_AUTH_ALLOWED_GROUPS` | (anyone) | Comma-separated, case-insensitive. Blank needs an explicit "let everyone at the provider in" to turn on |
| Admin groups | `ENGRAM_AUTH_ADMIN_GROUPS` | (as allowed groups) | Who may change these settings or turn sign-in off while it is on |
| Groups claim | `ENGRAM_AUTH_GROUPS_CLAIM` | `groups` | A dotted path (`realm_access.roles`) works too |
| Scopes | `ENGRAM_AUTH_SCOPES` | `openid profile email` | Must include `openid` (Settings refuses a list without it; a variable without it gets it added, with an error in the log) |
| Session length | `ENGRAM_AUTH_SESSION_HOURS` | `168` | 1 to 720 hours (30 days) |
| Public URL | `ENGRAM_AUTH_PUBLIC_URL` | (from the request) | e.g. `https://rips.example.org`, no path. Must be set to turn sign-in on, and https unless its host is this machine (`localhost`, `127.0.0.1`: a purely local install) |
| Trusted networks | `ENGRAM_AUTH_TRUSTED_NETWORKS` | (none) | CIDRs, comma-separated, none wider than /8 (IPv4) or /32 (IPv6). A list with a wider one is ignored whole |
| Media player links | `ENGRAM_AUTH_MEDIA_LINKS` | off | `true`/`false`. An unrecognised value counts as **off**. See [Media player links](#media-player-links) |
| Cookie secret | `ENGRAM_AUTH_SESSION_SECRET` | generated | Not shown in the interface |

The redirect URI is `<public URL>/api/auth/callback` (Settings shows the exact
value with a Copy button).

The API: `GET/PUT /api/auth/settings`, `POST /api/auth/setup-code`,
`POST /api/auth/test`, `POST /api/auth/enable`, `POST /api/auth/disable`,
`GET /api/auth/me`, `POST /api/auth/logout` (`{"everywhere": true}` also ends
the provider session). These settings are not part of `PUT /api/config` or the
settings export.

### Who may change the settings

- All the settings routes (`settings`, `setup-code`, `test`, `enable`,
  `disable`) accept loopback, and other addresses only with **LAN access** on
  (on by default for a headless install), like Engram's other routes that make
  the server send requests.
- **While sign-in is off**, saving settings and turning it on also need proof
  that you run the server: either the request comes from the server itself
  (loopback, addressed to `localhost` or an IP, not through a proxy), or it
  carries the **setup code**. Settings, Sign-in has a *Write code to the log*
  button; Engram then writes a line like
  `Sign-in setup code: 7KQ2-M9XD (type it in Settings, Sign-in; good for 30 more minutes)`
  to its log, at WARNING level. Read it with `kubectl logs`, `docker logs` or
  the console, and type it into the Setup code box; it is sent with each Save
  and Turn on. The code lasts 30 minutes and is kept only in memory (a restart
  forgets it). Asking again while one is live gives the same code, and writes
  it to the log at most once a minute. Wrong codes never throw it away: after
  five wrong codes within a minute every try is refused (HTTP 429) until the
  minute has passed, which keeps guessing to about 150 tries over a code's
  life. Without this, anyone who could reach Engram
  while sign-in is off could point it at their own provider and turn it on.
- **While sign-in is on**, every change (and Turn off) needs the loopback
  bypass or a signed-in user in the **admin groups**. With no admin groups set,
  everyone who is allowed in counts as an admin, and Settings says so. A
  trusted network is never an admin. A change that would take away your own
  admin rights, or your own access, is refused.
- Changing the issuer or client ID drops the stored client secret unless a new
  one is sent with the change, so a secret is never sent to a provider it
  wasn't made for. With the secret set by `ENGRAM_AUTH_CLIENT_SECRET`, the
  issuer and client ID can't be changed in Settings.

## Media player links

A media player (VLC, mpv) can't sign in, so with sign-in on the plain stream
and playlist addresses of a track answer `401` to it. With **Media player
links** on, "Open in player" and "Copy stream URL" (on a ripped track in the
new interface) ask `GET /api/jobs/{job}/titles/{title}/play-link`, which
answers addresses that carry a signed token:

- **One track.** The token names one job id and one title id. It opens only
  `GET`/`HEAD` of that track's `/media` and `/playlist.m3u`: no other path,
  no other method, no WebSocket. A player's Range requests (seeking) and
  reconnects are checked the same way each time and need no cookie.
- **Read-only.** It plays or downloads the file; it changes nothing.
- **12 hours.** It stops working 12 hours after it was made. Fetching the
  playlist again reuses its token, so it never extends a link.
- **Anyone holding the link** can use it for that time, from anywhere that
  reaches Engram. Treat a copied link like the file itself.
- Turning the setting off stops every link at once. Turned back on, links
  younger than 12 hours work again; changing the cookie secret ends them for
  good. There is no way to stop just one.
- The token is signed with the cookie secret (`ENGRAM_AUTH_SESSION_SECRET` or
  the generated one) under its own salt; an expired, altered, missing or
  wrong-track token gets the normal `401`.
- The links use the public URL when you are on it, and otherwise the address
  you opened Engram at (a LAN IP, `localhost` through a port-forward).
- The token is a query parameter. Engram replaces it with `***` in the
  uvicorn access log; a proxy in front logs its own requests and may record it.

With sign-in on and the setting off, `play-link` answers `available: false`
and the interface says where to turn links on. With sign-in off it answers the
plain addresses, which never expire. Only an admin can change the setting.

## Turning it on without locking yourself out

1. Fill in issuer, client ID, secret, public URL and allowed groups, Save
   (with the setup code, unless you're on the server itself).
2. **Test**: Engram reads the discovery document and the signing keys, and
   sends the token endpoint a made-up code with the client credentials. A
   provider answers `invalid_grant` once it has accepted the client and
   `invalid_client` when it hasn't; any other answer leaves the secret
   "not checked" (the next step checks it for real).
3. **Turn on**: Engram runs the test again, then sends your browser to the
   provider. Sign-in is switched on **only when that sign-in comes back** and
   only if your account passes the group rule and is in the admin groups
   (with none set, anyone allowed in is). Anything else (a wrong secret,
   a redirect URI the provider doesn't know, a group mismatch, settings changed
   in the meantime) leaves it off and says why under Sign-in. Turn on must be
   started from the public URL, which must be set and be https, from every
   machine, the server itself included. Only a public URL on this machine
   (`http://localhost:8000`, a purely local install) may be http. Without
   this, sign-in turned on over a port-forward would give people coming
   through the gateway plain, non-Secure cookies and an http redirect URI. With no allowed groups it also needs
   the "let everyone with an account at the provider sign in" box ticked.

While it is on, the provider settings (issuer, client, secret, scopes, groups
claim, public URL) can't be changed: turn it off first. A change to the allowed
groups that would exclude the person making it is refused.

### Getting back in

- From the Engram machine itself (or `kubectl port-forward`), loopback needs no
  session: open `http://localhost:PORT/settings`, Sign-in, Turn off (use
  `localhost` or `127.0.0.1` in the address, not a host name).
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

- No API tokens. Non-browser clients get in only from loopback (including
  `kubectl port-forward`) or a trusted network, apart from media players
  holding a [media player link](#media-player-links) (one track, 12 hours,
  setting off by default). With a trusted network set, anyone on it can use
  Engram without signing in.
- No roles beyond the admin groups: everyone allowed in can use all of
  Engram, and (without admin groups) change the sign-in settings too.
- No refresh tokens and no back-channel logout: a user removed at the provider
  keeps their Engram session until it expires, unless the allowed groups change
  or sign-in is turned off (which ends every session).
- Only one provider at a time. No SAML, no local passwords.
- The old interface (`/v1`) is protected by the server (redirect to sign in)
  but has no sign-out button or signed-out notice.
- Behind the Vite dev server every request is loopback, so sign-in can't be
  exercised there; use the built app.
- With sign-in **off**, the rest of the API is as open as it always was
  (including to DNS rebinding through a `kubectl port-forward`); only the
  sign-in settings themselves need the setup code.
- The link-local/metadata check resolves host names, but the connection isn't
  pinned to the address checked, so a name that changes between the check and
  the request (DNS rebinding against the server) isn't caught. The setup code
  is what keeps a stranger from setting the issuer at all.
- The setup code lives in one process's memory: with several Engram workers
  it would not be shared (Engram runs one).
- Tested only against an in-process stub provider shaped like Authentik, never
  against a real Authentik.
