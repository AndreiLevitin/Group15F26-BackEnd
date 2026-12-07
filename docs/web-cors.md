# Calling the API from a web page (AB#125)

The phone app needs none of this: native apps send no `Origin` header, so
CORS never applies to them. It is for any browser page calling the API (for
example a web version of the company view). That includes a page served from
the API's own domain: browsers send `Origin` on its POST requests too, so
its origin must be listed as well.

## Allowing a web page

In Vercel → Project → Settings → Environment Variables, set
`CORS_ALLOWED_ORIGINS` to the page's origin, then redeploy:

```
CORS_ALLOWED_ORIGINS=https://company.example.com
```

Several origins are comma separated. Each must be a bare origin:
`https://` (plain `http://` only for `localhost` or `127.0.0.1`), the host and an optional
port, no path, no trailing slash, no `*`. Anything else is ignored and
logged ("CORS_ALLOWED_ORIGINS: ignoring …"), so a typo can never open the
API to every site. The local Expo web dev server (`http://localhost:8081`,
`http://127.0.0.1:8081`) is always allowed.

## What an allowed page gets

- **Preflight (`OPTIONS`)** on every route a page uses (sign-up, sign-in,
  sign-out, refresh-session, consent, profile, the trip and company routes):
  204 with `Access-Control-Allow-Origin` set to the page's origin, methods
  `GET, POST, OPTIONS`, headers `Authorization, Content-Type, Accept`, and
  `Access-Control-Max-Age: 600` (the browser reuses the answer for 10
  minutes).
- **Requests** from that origin run normally and carry
  `Access-Control-Allow-Origin`, so the page can read the answer, including
  errors such as 401.
- **Any other origin** gets 403 on the preflight, and a request from it is
  refused (`origin_not_allowed`) before any work is done.

Signing in from a page still needs the user's own account; CORS only decides
which sites may ask, not who may see what. Access rules (sessions, company
staff, row-level security) are unchanged.

Code: `src/lib/cors.ts`. Tests: `tests/cors.test.ts`,
`tests/api-routes.test.ts` (every browser-facing route answers an allowed
preflight).
