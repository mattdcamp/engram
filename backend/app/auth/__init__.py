"""Built-in sign-in with an OpenID Connect provider (Authentik is the tested one).

Off by default. When off, nothing here touches a request: the middleware passes
everything straight through. See ``docs/sign-in.md`` for how it works, the
settings and environment variables, and how to get back in.

- ``config``: the effective settings (environment over database) and the
  in-memory switch the middleware reads.
- ``sessions``: the signed session cookie and the server-side session rows.
- ``provider``: the Authlib client, discovery and the connection test.
- ``middleware``: which requests need a session, and what they get without one.
- ``routes``: ``/api/auth/*``.
"""
