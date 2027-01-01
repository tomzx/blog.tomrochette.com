# Blog comments worker

A lightweight Cloudflare Worker that stores article comments and anonymous emoji reactions in D1.

It replaces giscus.
Readers sign in with GitHub or Google to post a comment.
Anyone can leave an emoji reaction without signing in, and the worker records one reaction per reader and article.
A reader can remove their reaction or replace it with another emoji.

## What the worker exposes

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Readiness check. |
| `GET` | `/api/auth/me` | Returns the signed-in user, or `user: null`, plus the configured `providers`. |
| `GET` | `/api/auth/github` | Starts GitHub OAuth. Accepts `returnTo`. |
| `GET` | `/api/auth/github/callback` | Completes GitHub OAuth and sets the session cookie. |
| `GET` | `/api/auth/google` | Starts Google OAuth. Accepts `returnTo`. |
| `GET` | `/api/auth/google/callback` | Completes Google OAuth and sets the session cookie. |
| `POST` | `/api/auth/logout` | Clears the session cookie. |
| `GET` | `/api/comments?post=<path>` | Lists comments for an article. |
| `POST` | `/api/comments` | Adds a comment. Requires a session. Body: `{ "post": "/slug/", "body": "text" }`. |
| `DELETE` | `/api/comments/<id>` | Deletes the signed-in user's own comment. |
| `GET` | `/api/reactions?post=<path>` | Returns reaction counts, suggested emojis, and the current reader's reactions. |
| `POST` | `/api/reactions` | Records or replaces the reader's reaction. Accepts one emoji. Body: `{ "post": "/slug/", "emoji": "👍" }`. |
| `DELETE` | `/api/reactions?post=<path>&emoji=<emoji>` | Removes the current reader's reaction. |

`post` is the article path, which matches the `data-post` value that the Hugo comments partial renders from `.RelPermalink`.

Comments are plain text.
The browser renders them with `textContent`, so the worker stores the text without HTML sanitizing.

## How reactions are deduplicated

Each reaction row stores an `identity` value.
For a signed-in reader, the identity is `user:` followed by the account id from the session cookie.
For an anonymous reader, the identity is `anon:` followed by an HMAC fingerprint computed from:

- `CF-Connecting-IP`
- `User-Agent`
- `Accept-Language`
- `X-Visitor-Id`, a random id the page stores in `localStorage`

A unique index on `(post_slug, identity)` allows one reaction per reader and article.
Repeating the same reaction returns `200` with `counted: false` and does not increment the count.
Posting a different emoji replaces the reader's existing reaction with the new one.
`DELETE /api/reactions` removes the row for that identity and emoji, which is how the page undoes a reaction on a second click.

The fingerprint stops anonymous readers from accidental repeats and casual vote stuffing.
It is not a strong identity check: a reader who clears `localStorage`, changes browser, or changes network gets a new fingerprint.
The fingerprint is never returned to the browser.

`SUGGESTED_EMOJIS` in `src/app.js` sets the quick buttons returned as `suggested` and the default grid in the picker.
The worker accepts any single emoji, including flags, skin tones, and joined sequences.
It rejects multiple emoji or non-emoji text.
The page also offers a text field for typing or pasting an emoji.

## Setup

### 1. Create the D1 database

```bash
cd comments-worker
npm install
npx wrangler login
npx wrangler d1 create blog-comments
```

Paste the returned `database_id` into `wrangler.toml`.

Apply the schema:

```bash
npx wrangler d1 migrations apply blog-comments --remote
```

### 2. Register the OAuth apps

GitHub:

1. Open GitHub Settings, Developer settings, OAuth Apps, New OAuth App.
2. Set Homepage URL to `https://tomrochette.com`.
3. Set Authorization callback URL to `https://comments.tomrochette.com/api/auth/github/callback`.
4. Copy the client id and generate a client secret.

Google:

1. Open Google Cloud Console, APIs & Services, Credentials, Create credentials, OAuth client ID.
2. Choose Web application.
3. Add `https://comments.tomrochette.com/api/auth/google/callback` as an authorized redirect URI.
4. Copy the client id and client secret.
5. Configure the OAuth consent screen with the `openid`, `email`, and `profile` scopes, and publish the app so anyone can sign in.

If the worker uses a different hostname, replace `comments.tomrochette.com` in both callback URLs and update `config/_default/params.toml` in the Hugo site.

### 3. Set the secrets

```bash
npx wrangler secret put APP_SECRET
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

`APP_SECRET` signs session and OAuth state cookies and keys the reaction fingerprint HMAC.
Generate it with `openssl rand -hex 32`.
Changing it signs everyone out and changes every reaction fingerprint.

Optional secrets `GITHUB_CALLBACK_URL` and `GOOGLE_CALLBACK_URL` override the callback URL derived from the request host, which is useful for local development.

### 4. Deploy and attach the domain

Add a custom domain to the worker, either in the Cloudflare dashboard under Workers & Routes or by uncommenting the `routes` block in `wrangler.toml`, then deploy:

```bash
npx wrangler deploy
```

Use a hostname under `tomrochette.com`, such as `comments.tomrochette.com`.
The session cookie is `SameSite=Lax`, so it is only sent when the site and the worker are on the same site.
A `workers.dev` hostname is a different site and would make sign-in fail.

The Hugo site reads the worker URL from `[comments] apiBase` in `config/_default/params.toml`.
`config/development/params.toml` points local Hugo builds at `http://localhost:8787`.

## Local development

Create `comments-worker/.dev.vars` with the OAuth test credentials and an app secret:

```bash
APP_SECRET=dev-secret
GITHUB_CLIENT_ID=...
GITHUB_CLIENT_SECRET=...
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
```

Create local tables and start the worker:

```bash
npm run migrate:local
npm run dev
```

Run Hugo in another terminal:

```bash
hugo server
```

`hugo server` uses the development config and sends comment requests to `http://localhost:8787`.
GitHub OAuth apps allow one callback URL, so use a separate development OAuth app, or set `GITHUB_CALLBACK_URL` and `GOOGLE_CALLBACK_URL` to the local callback and register that URL with a development app.

## Moderation

Authors can delete their own comments from the article page.
To remove or inspect other comments, use D1 directly:

```bash
npx wrangler d1 execute blog-comments --remote --command "SELECT id, post_slug, author_name, body, created_at FROM comments ORDER BY created_at DESC LIMIT 50"
npx wrangler d1 execute blog-comments --remote --command "DELETE FROM comments WHERE id = '<id>'"
```

## Tests

```bash
cd comments-worker
npm test
```

The tests run the worker in Node with an in-memory SQLite database (`node:sqlite`) and a fake OAuth fetch, covering both sign-in flows, session handling, comment validation and deletion, reaction deduplication, CORS, and OAuth state checks.
