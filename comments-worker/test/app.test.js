import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handleRequest, SUGGESTED_EMOJIS } from '../src/app.js';

const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);
const SCHEMA = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => readFileSync(new URL(name, MIGRATIONS_DIR), 'utf8'))
  .join('\n');
const NOW = Date.UTC(2026, 0, 1);
const ORIGIN = 'https://tomrochette.com';
const POST = '/posts/hello/';

function makeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  return {
    prepare(sql) {
      const statement = db.prepare(sql);
      let params = [];
      const api = {
        bind(...values) {
          params = values;
          return api;
        },
        async first() {
          return statement.get(...params) ?? null;
        },
        async all() {
          return { success: true, results: statement.all(...params), meta: {} };
        },
        async run() {
          const result = statement.run(...params);
          return {
            success: true,
            meta: {
              changes: result.changes,
              last_row_id: result.lastInsertRowid,
            },
          };
        },
      };
      return api;
    },
  };
}

function makeEnv(overrides = {}) {
  const env = {
    DB: makeD1(),
    APP_SECRET: 'test-app-secret',
    GITHUB_CLIENT_ID: 'github-client-id',
    GITHUB_CLIENT_SECRET: 'github-client-secret',
    GOOGLE_CLIENT_ID: 'google-client-id',
    GOOGLE_CLIENT_SECRET: 'google-client-secret',
    SITE_URL: 'https://tomrochette.com',
    ALLOWED_ORIGINS: 'https://tomrochette.com',
    COMMENT_MAX_LENGTH: '2000',
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

function makeFetch(overrides = {}) {
  const calls = [];
  const fetch = async (url, options = {}) => {
    const target = String(url);
    calls.push({ url: target, options });
    if (target === 'https://github.com/login/oauth/access_token') {
      if (overrides.githubToken) return overrides.githubToken();
      return new Response(JSON.stringify({ access_token: 'github-access-token' }), { status: 200 });
    }
    if (target === 'https://api.github.com/user') {
      if (overrides.githubUser) return overrides.githubUser();
      return new Response(JSON.stringify({
        id: 42,
        login: 'octocat',
        name: 'Octo Cat',
        avatar_url: 'https://avatars.githubusercontent.com/u/42?v=4',
        html_url: 'https://github.com/octocat',
      }), { status: 200 });
    }
    if (target === 'https://oauth2.googleapis.com/token') {
      if (overrides.googleToken) return overrides.googleToken();
      return new Response(JSON.stringify({ access_token: 'google-access-token' }), { status: 200 });
    }
    if (target === 'https://openidconnect.googleapis.com/v1/userinfo') {
      if (overrides.googleUser) return overrides.googleUser();
      return new Response(JSON.stringify({
        sub: 'google-user-1',
        name: 'Google User',
        picture: 'https://lh3.googleusercontent.com/a/picture',
      }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${target}`);
  };
  return { fetch, calls };
}

function makeRequest(path, { method = 'GET', headers = {}, body, origin = ORIGIN } = {}) {
  const finalHeaders = new Headers();
  if (origin !== null) {
    finalHeaders.set('Origin', origin);
  }
  for (const [key, value] of Object.entries(headers)) {
    finalHeaders.set(key, value);
  }
  let requestBody;
  if (body !== undefined) {
    if (typeof body === 'string') {
      requestBody = body;
      if (!finalHeaders.has('Content-Type')) {
        finalHeaders.set('Content-Type', 'application/json');
      }
    } else {
      requestBody = JSON.stringify(body);
      if (!finalHeaders.has('Content-Type')) {
        finalHeaders.set('Content-Type', 'application/json');
      }
    }
  }
  return new Request(`https://comments.test${path}`, {
    method,
    headers: finalHeaders,
    body: requestBody,
  });
}

function cookieHeaderFromResponse(response, prefix) {
  const cookies = response.headers.getSetCookie();
  const match = cookies.find((cookie) => cookie.startsWith(prefix));
  return match ? match.split(';')[0] : null;
}

function setCookieFromResponse(response, prefix) {
  return response.headers.getSetCookie().find((cookie) => cookie.startsWith(prefix)) || null;
}

async function loginGithub(env, deps, { returnTo = `https://tomrochette.com${POST}` } = {}) {
  const start = await handleRequest(
    makeRequest(`/api/auth/github?returnTo=${encodeURIComponent(returnTo)}`, { origin: null }),
    env,
    deps,
  );
  assert.equal(start.status, 302);
  const authorize = new URL(start.headers.get('Location'));
  const state = authorize.searchParams.get('state');
  const stateCookie = cookieHeaderFromResponse(start, 'blog_oauth_state=');
  assert.ok(stateCookie);
  const callback = await handleRequest(
    makeRequest(`/api/auth/github/callback?code=github-code&state=${encodeURIComponent(state)}`, {
      origin: null,
      headers: { Cookie: stateCookie },
    }),
    env,
    deps,
  );
  assert.equal(callback.status, 302);
  const sessionCookie = cookieHeaderFromResponse(callback, 'blog_session=');
  assert.ok(sessionCookie);
  return { start, authorize, state, stateCookie, callback, sessionCookie };
}

async function loginGoogle(env, deps, { returnTo = `https://tomrochette.com${POST}` } = {}) {
  const start = await handleRequest(
    makeRequest(`/api/auth/google?returnTo=${encodeURIComponent(returnTo)}`, { origin: null }),
    env,
    deps,
  );
  assert.equal(start.status, 302);
  const authorize = new URL(start.headers.get('Location'));
  const state = authorize.searchParams.get('state');
  const stateCookie = cookieHeaderFromResponse(start, 'blog_oauth_state=');
  const callback = await handleRequest(
    makeRequest(`/api/auth/google/callback?code=google-code&state=${encodeURIComponent(state)}`, {
      origin: null,
      headers: { Cookie: stateCookie },
    }),
    env,
    deps,
  );
  assert.equal(callback.status, 302);
  const sessionCookie = cookieHeaderFromResponse(callback, 'blog_session=');
  assert.ok(sessionCookie);
  return { start, authorize, state, stateCookie, callback, sessionCookie };
}

test('health responds and only approved origins get CORS headers', async () => {
  const env = makeEnv();
  const deps = { fetch: makeFetch().fetch, now: () => NOW };

  const allowed = await handleRequest(makeRequest('/health'), env, deps);
  assert.equal(allowed.status, 200);
  assert.deepEqual(await allowed.json(), { ok: true });
  assert.equal(allowed.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.equal(allowed.headers.get('Access-Control-Allow-Credentials'), 'true');

  const denied = await handleRequest(makeRequest('/health', { origin: 'https://attacker.test' }), env, deps);
  assert.equal(denied.status, 200);
  assert.equal(denied.headers.get('Access-Control-Allow-Origin'), null);

  const preflight = await handleRequest(makeRequest('/api/comments', { method: 'OPTIONS' }), env, deps);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /X-Visitor-Id/);
  assert.match(preflight.headers.get('Access-Control-Allow-Methods'), /DELETE/);

  const method = await handleRequest(makeRequest('/health', { method: 'POST' }), env, deps);
  assert.equal(method.status, 405);
});

test('me returns null without a valid session and ignores tampered cookies', async () => {
  const env = makeEnv();
  const deps = { fetch: makeFetch().fetch, now: () => NOW };

  const anonymous = await handleRequest(makeRequest('/api/auth/me'), env, deps);
  assert.equal(anonymous.status, 200);
  assert.deepEqual(await anonymous.json(), { user: null, providers: ['github', 'google'] });

  const tampered = await handleRequest(
    makeRequest('/api/auth/me', { headers: { Cookie: 'blog_session=not-a-session' } }),
    env,
    deps,
  );
  assert.equal(tampered.status, 200);
  assert.deepEqual(await tampered.json(), { user: null, providers: ['github', 'google'] });

  const { sessionCookie } = await loginGithub(env, deps);
  const tamperedCookie = `${sessionCookie.slice(0, -2)}xx`;
  const changed = await handleRequest(
    makeRequest('/api/auth/me', { headers: { Cookie: tamperedCookie } }),
    env,
    deps,
  );
  assert.deepEqual(await changed.json(), { user: null, providers: ['github', 'google'] });
});

test('GitHub sign-in sets a session, creates a comment, and only the author can delete it', async () => {
  const env = makeEnv();
  const fake = makeFetch();
  const deps = { fetch: fake.fetch, now: () => NOW };

  const login = await loginGithub(env, deps);
  assert.equal(login.authorize.origin, 'https://github.com');
  assert.equal(login.authorize.pathname, '/login/oauth/authorize');
  assert.equal(login.authorize.searchParams.get('client_id'), 'github-client-id');
  assert.equal(login.authorize.searchParams.get('redirect_uri'), 'https://comments.test/api/auth/github/callback');
  assert.equal(login.authorize.searchParams.get('scope'), 'read:user');
  assert.ok(login.state);

  const stateCookie = setCookieFromResponse(login.start, 'blog_oauth_state=');
  assert.match(stateCookie, /Max-Age=600/);
  assert.match(stateCookie, /Path=\/api\/auth/);
  assert.match(stateCookie, /HttpOnly/);
  assert.match(stateCookie, /Secure/);
  assert.match(stateCookie, /SameSite=Lax/);

  const tokenCall = fake.calls.find((call) => call.url === 'https://github.com/login/oauth/access_token');
  assert.ok(tokenCall);
  assert.equal(tokenCall.options.headers['Content-Type'], 'application/x-www-form-urlencoded');
  const tokenBody = new URLSearchParams(tokenCall.options.body);
  assert.equal(tokenBody.get('code'), 'github-code');
  assert.equal(tokenBody.get('client_id'), 'github-client-id');
  assert.equal(tokenBody.get('client_secret'), 'github-client-secret');
  assert.equal(tokenBody.get('redirect_uri'), 'https://comments.test/api/auth/github/callback');
  const userCall = fake.calls.find((call) => call.url === 'https://api.github.com/user');
  assert.equal(userCall.options.headers.Authorization, 'Bearer github-access-token');

  assert.equal(login.callback.headers.get('Location'), `https://tomrochette.com${POST}`);
  const sessionSetCookie = setCookieFromResponse(login.callback, 'blog_session=');
  assert.match(sessionSetCookie, /Max-Age=2592000/);
  assert.match(sessionSetCookie, /Path=\//);
  assert.match(sessionSetCookie, /HttpOnly/);
  assert.match(sessionSetCookie, /Secure/);
  assert.match(sessionSetCookie, /SameSite=Lax/);

  const me = await handleRequest(
    makeRequest('/api/auth/me', { headers: { Cookie: login.sessionCookie } }),
    env,
    deps,
  );
  assert.deepEqual(await me.json(), {
    user: {
      name: 'Octo Cat',
      avatar: 'https://avatars.githubusercontent.com/u/42?v=4',
      provider: 'github',
      url: 'https://github.com/octocat',
    },
    providers: ['github', 'google'],
  });

  const denied = await handleRequest(
    makeRequest('/api/comments', { method: 'POST', body: { post: POST, body: 'Hello' } }),
    env,
    deps,
  );
  assert.equal(denied.status, 401);
  assert.deepEqual(await denied.json(), { error: 'authentication_required' });

  const created = await handleRequest(
    makeRequest('/api/comments', {
      method: 'POST',
      headers: { Cookie: login.sessionCookie },
      body: { post: POST, body: '  Hello\r\nworld  ' },
    }),
    env,
    deps,
  );
  assert.equal(created.status, 201);
  const { comment } = await created.json();
  assert.ok(comment.id);
  assert.equal(comment.body, 'Hello\nworld');
  assert.equal(comment.createdAt, '2026-01-01T00:00:00.000Z');
  assert.equal(comment.own, true);
  assert.deepEqual(comment.author, {
    provider: 'github',
    name: 'Octo Cat',
    avatar: 'https://avatars.githubusercontent.com/u/42?v=4',
    url: 'https://github.com/octocat',
  });

  const list = await handleRequest(
    makeRequest(`/api/comments?post=${encodeURIComponent(POST)}`, { origin: null }),
    env,
    deps,
  );
  const anonymousList = await list.json();
  assert.equal(anonymousList.comments.length, 1);
  assert.equal(anonymousList.comments[0].id, comment.id);
  assert.equal(anonymousList.comments[0].own, false);

  const ownList = await handleRequest(
    makeRequest(`/api/comments?post=${encodeURIComponent(POST)}`, {
      origin: null,
      headers: { Cookie: login.sessionCookie },
    }),
    env,
    deps,
  );
  assert.equal((await ownList.json()).comments[0].own, true);

  const otherPost = await handleRequest(
    makeRequest('/api/comments?post=%2Fposts%2Fother%2F', { origin: null }),
    env,
    deps,
  );
  assert.deepEqual(await otherPost.json(), { comments: [] });

  const googleLogin = await loginGoogle(env, deps);
  const foreignDelete = await handleRequest(
    makeRequest(`/api/comments/${comment.id}`, {
      method: 'DELETE',
      headers: { Cookie: googleLogin.sessionCookie },
    }),
    env,
    deps,
  );
  assert.equal(foreignDelete.status, 404);
  assert.deepEqual(await foreignDelete.json(), { error: 'not_found' });

  const deleteOwn = await handleRequest(
    makeRequest(`/api/comments/${comment.id}`, {
      method: 'DELETE',
      headers: { Cookie: login.sessionCookie },
    }),
    env,
    deps,
  );
  assert.equal(deleteOwn.status, 200);
  assert.deepEqual(await deleteOwn.json(), { ok: true });

  const missingDelete = await handleRequest(
    makeRequest(`/api/comments/${comment.id}`, {
      method: 'DELETE',
      headers: { Cookie: login.sessionCookie },
    }),
    env,
    deps,
  );
  assert.equal(missingDelete.status, 404);
});

test('Google sign-in exchanges the code and loads the user profile', async () => {
  const env = makeEnv();
  const fake = makeFetch();
  const deps = { fetch: fake.fetch, now: () => NOW };

  const login = await loginGoogle(env, deps);
  assert.equal(login.authorize.origin, 'https://accounts.google.com');
  assert.equal(login.authorize.pathname, '/o/oauth2/v2/auth');
  assert.equal(login.authorize.searchParams.get('client_id'), 'google-client-id');
  assert.equal(login.authorize.searchParams.get('redirect_uri'), 'https://comments.test/api/auth/google/callback');
  assert.equal(login.authorize.searchParams.get('response_type'), 'code');
  assert.equal(login.authorize.searchParams.get('scope'), 'openid email profile');

  const tokenCall = fake.calls.find((call) => call.url === 'https://oauth2.googleapis.com/token');
  const tokenBody = new URLSearchParams(tokenCall.options.body);
  assert.equal(tokenBody.get('code'), 'google-code');
  assert.equal(tokenBody.get('grant_type'), 'authorization_code');
  assert.equal(tokenBody.get('client_secret'), 'google-client-secret');

  const me = await handleRequest(
    makeRequest('/api/auth/me', { headers: { Cookie: login.sessionCookie } }),
    env,
    deps,
  );
  assert.deepEqual(await me.json(), {
    user: {
      name: 'Google User',
      avatar: 'https://lh3.googleusercontent.com/a/picture',
      provider: 'google',
      url: null,
    },
    providers: ['github', 'google'],
  });
});

test('OAuth callback rejects a missing or mismatched state and clears the state cookie', async () => {
  const env = makeEnv();
  const deps = { fetch: makeFetch().fetch, now: () => NOW };

  const missing = await handleRequest(
    makeRequest('/api/auth/github/callback?code=abc&state=abc', { origin: null }),
    env,
    deps,
  );
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), { error: 'invalid_oauth_state' });
  assert.match(setCookieFromResponse(missing, 'blog_oauth_state='), /Max-Age=0/);

  const start = await handleRequest(makeRequest('/api/auth/github', { origin: null }), env, deps);
  const stateCookie = cookieHeaderFromResponse(start, 'blog_oauth_state=');
  const mismatched = await handleRequest(
    makeRequest('/api/auth/github/callback?code=abc&state=wrong', {
      origin: null,
      headers: { Cookie: stateCookie },
    }),
    env,
    deps,
  );
  assert.equal(mismatched.status, 400);
  assert.deepEqual(await mismatched.json(), { error: 'invalid_oauth_state' });
});

test('OAuth provider failures and missing configuration return errors', async () => {
  const env = makeEnv();
  const failingFetch = makeFetch({
    githubToken: () => new Response('nope', { status: 500 }),
  });
  const deps = { fetch: failingFetch.fetch, now: () => NOW };

  const start = await handleRequest(makeRequest('/api/auth/github', { origin: null }), env, deps);
  const state = new URL(start.headers.get('Location')).searchParams.get('state');
  const stateCookie = cookieHeaderFromResponse(start, 'blog_oauth_state=');
  const failed = await handleRequest(
    makeRequest(`/api/auth/github/callback?code=abc&state=${state}`, {
      origin: null,
      headers: { Cookie: stateCookie },
    }),
    env,
    deps,
  );
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: 'oauth_failed', detail: 'token_http_500' });

  const rejectedFetch = makeFetch({
    githubToken: () => new Response(JSON.stringify({
      error: 'incorrect_client_credentials',
      error_description: 'The client_id and/or client_secret passed are incorrect.',
    }), { status: 200 }),
  });
  const rejectedDeps = { fetch: rejectedFetch.fetch, now: () => NOW };
  const rejectedStart = await handleRequest(makeRequest('/api/auth/github', { origin: null }), env, rejectedDeps);
  const rejectedState = new URL(rejectedStart.headers.get('Location')).searchParams.get('state');
  const rejectedCookie = cookieHeaderFromResponse(rejectedStart, 'blog_oauth_state=');
  const rejected = await handleRequest(
    makeRequest(`/api/auth/github/callback?code=abc&state=${rejectedState}`, {
      origin: null,
      headers: { Cookie: rejectedCookie },
    }),
    env,
    rejectedDeps,
  );
  assert.equal(rejected.status, 502);
  assert.deepEqual(await rejected.json(), {
    error: 'oauth_failed',
    detail: 'incorrect_client_credentials',
  });

  const unconfigured = makeEnv({ GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined });
  const startGoogle = await handleRequest(makeRequest('/api/auth/google', { origin: null }), unconfigured, deps);
  assert.equal(startGoogle.status, 500);
  assert.deepEqual(await startGoogle.json(), { error: 'server_not_configured' });
  const listed = await handleRequest(makeRequest('/api/auth/me'), unconfigured, deps);
  assert.deepEqual(await listed.json(), { user: null, providers: ['github'] });

  const noSecret = makeEnv({ APP_SECRET: undefined });
  const reactions = await handleRequest(
    makeRequest(`/api/reactions?post=${encodeURIComponent(POST)}`),
    noSecret,
    deps,
  );
  assert.equal(reactions.status, 500);
  assert.deepEqual(await reactions.json(), { error: 'server_not_configured' });
});

test('returnTo is restricted to allowed origins', async () => {
  const env = makeEnv();
  const deps = { fetch: makeFetch().fetch, now: () => NOW };

  const start = await handleRequest(
    makeRequest(`/api/auth/github?returnTo=${encodeURIComponent('https://evil.example/phish')}`, { origin: null }),
    env,
    deps,
  );
  const state = new URL(start.headers.get('Location')).searchParams.get('state');
  const stateCookie = cookieHeaderFromResponse(start, 'blog_oauth_state=');
  const callback = await handleRequest(
    makeRequest(`/api/auth/github/callback?code=abc&state=${state}`, {
      origin: null,
      headers: { Cookie: stateCookie },
    }),
    env,
    deps,
  );
  assert.equal(callback.headers.get('Location'), 'https://tomrochette.com/');
});

test('expired and tampered sessions are rejected', async () => {
  const env = makeEnv();
  const deps = { fetch: makeFetch().fetch, now: () => NOW };
  const { sessionCookie } = await loginGithub(env, deps);

  const later = { fetch: deps.fetch, now: () => NOW + 31 * 24 * 60 * 60 * 1000 };
  const expired = await handleRequest(
    makeRequest('/api/auth/me', { headers: { Cookie: sessionCookie } }),
    env,
    later,
  );
  assert.deepEqual(await expired.json(), { user: null, providers: ['github', 'google'] });
});

test('logout clears the session cookie', async () => {
  const env = makeEnv();
  const deps = { fetch: makeFetch().fetch, now: () => NOW };
  const { sessionCookie } = await loginGithub(env, deps);

  const response = await handleRequest(
    makeRequest('/api/auth/logout', {
      method: 'POST',
      headers: { Cookie: sessionCookie },
    }),
    env,
    deps,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  const cleared = setCookieFromResponse(response, 'blog_session=');
  assert.match(cleared, /Max-Age=0/);
  assert.match(cleared, /Path=\//);
});

test('comment input is validated', async () => {
  const env = makeEnv({ COMMENT_MAX_LENGTH: '10' });
  const deps = { fetch: makeFetch().fetch, now: () => NOW };
  const { sessionCookie } = await loginGithub(env, deps);

  async function postComment(body, options = {}) {
    return handleRequest(
      makeRequest('/api/comments', {
        method: 'POST',
        headers: { Cookie: sessionCookie, ...(options.headers || {}) },
        body,
        origin: options.origin ?? ORIGIN,
      }),
      env,
      deps,
    );
  }

  assert.equal((await postComment({ post: POST, body: '   ' })).status, 400);
  assert.deepEqual(await (await postComment({ post: POST, body: '   ' })).json(), { error: 'invalid_comment' });
  assert.equal((await postComment({ post: POST, body: 'way too long' })).status, 400);
  assert.equal((await postComment({ post: 'no-leading-slash', body: 'Hi' })).status, 400);
  assert.deepEqual(await (await postComment({ post: 'no-leading-slash', body: 'Hi' })).json(), { error: 'invalid_post' });
  assert.equal((await postComment({ post: '/bad path', body: 'Hi' })).status, 400);
  assert.equal((await postComment({ post: POST, body: 123 })).status, 400);
  assert.equal((await postComment('{not json')).status, 400);
  assert.deepEqual(await (await postComment('{not json')).json(), { error: 'invalid_json' });
  assert.equal((await postComment({ post: POST, body: 'Ok' }, { origin: 'https://attacker.test' })).status, 403);

  const missingPost = await handleRequest(makeRequest('/api/comments'), env, deps);
  assert.equal(missingPost.status, 400);
  assert.deepEqual(await missingPost.json(), { error: 'invalid_post' });

  const wrongMethod = await handleRequest(
    makeRequest('/api/comments', { method: 'PUT', body: { post: POST, body: 'Hi' } }),
    env,
    deps,
  );
  assert.equal(wrongMethod.status, 405);
});

test('anonymous reactions keep one reaction per fingerprint and article', async () => {
  const env = makeEnv();
  const deps = { fetch: makeFetch().fetch, now: () => NOW };

  const baseHeaders = {
    'CF-Connecting-IP': '203.0.113.10',
    'User-Agent': 'TestBrowser/1.0',
    'Accept-Language': 'en-US',
    'X-Visitor-Id': 'visitor-a',
  };

  async function getReactions(headers = baseHeaders, post = POST, origin = ORIGIN) {
    return handleRequest(
      makeRequest(`/api/reactions?post=${encodeURIComponent(post)}`, { headers, origin }),
      env,
      deps,
    );
  }

  async function react(emoji, headers = baseHeaders, post = POST, origin = ORIGIN) {
    return handleRequest(
      makeRequest('/api/reactions', {
        method: 'POST',
        headers,
        body: { post, emoji },
        origin,
      }),
      env,
      deps,
    );
  }

  const initial = await getReactions();
  assert.equal(initial.status, 200);
  const initialState = await initial.json();
  assert.deepEqual(initialState, {
    post: POST,
    suggested: SUGGESTED_EMOJIS,
    counts: Object.fromEntries(SUGGESTED_EMOJIS.map((emoji) => [emoji, 0])),
    reacted: [],
  });

  const first = await react('👍');
  assert.equal(first.status, 201);
  const firstState = await first.json();
  assert.equal(firstState.counted, true);
  assert.equal(firstState.counts['👍'], 1);
  assert.deepEqual(firstState.reacted, ['👍']);
  assert.equal('fingerprint' in firstState, false);

  const duplicate = await react('👍');
  assert.equal(duplicate.status, 200);
  const duplicateState = await duplicate.json();
  assert.equal(duplicateState.counted, false);
  assert.equal(duplicateState.counts['👍'], 1);
  assert.deepEqual(duplicateState.reacted, ['👍']);

  const secondEmoji = await react('❤️');
  assert.equal(secondEmoji.status, 201);
  const secondState = await secondEmoji.json();
  assert.equal(secondState.counted, true);
  assert.equal(secondState.counts['👍'], 0);
  assert.equal(secondState.counts['❤️'], 1);
  assert.deepEqual(secondState.reacted, ['❤️']);

  const differentVisitor = await react('👍', { ...baseHeaders, 'X-Visitor-Id': 'visitor-b' });
  assert.equal(differentVisitor.status, 201);
  const differentVisitorState = await differentVisitor.json();
  assert.equal(differentVisitorState.counted, true);
  assert.equal(differentVisitorState.counts['👍'], 1);
  assert.equal(differentVisitorState.counts['❤️'], 1);
  assert.deepEqual(differentVisitorState.reacted, ['👍']);

  const differentIp = await react('🎉', { ...baseHeaders, 'CF-Connecting-IP': '203.0.113.11' });
  assert.equal(differentIp.status, 201);
  assert.equal((await differentIp.json()).counts['🎉'], 1);

  const readAsVisitorA = await (await getReactions()).json();
  assert.equal(readAsVisitorA.counts['👍'], 1);
  assert.equal(readAsVisitorA.counts['❤️'], 1);
  assert.equal(readAsVisitorA.counts['🎉'], 1);
  assert.deepEqual(readAsVisitorA.reacted, ['❤️']);

  const readAsVisitorB = await (await getReactions({ ...baseHeaders, 'X-Visitor-Id': 'visitor-b' })).json();
  assert.deepEqual(readAsVisitorB.reacted, ['👍']);

  const otherPost = await (await react('👍', baseHeaders, '/posts/other/')).json();
  assert.equal(otherPost.counts['👍'], 1);

  const invalidEmoji = await react('hello');
  assert.equal(invalidEmoji.status, 400);
  assert.deepEqual(await invalidEmoji.json(), { error: 'invalid_emoji' });

  const invalidPost = await react('👍', baseHeaders, 'posts/no-slash');
  assert.equal(invalidPost.status, 400);
  assert.deepEqual(await invalidPost.json(), { error: 'invalid_post' });

  const badOrigin = await react('👍', baseHeaders, POST, 'https://attacker.test');
  assert.equal(badOrigin.status, 403);
  assert.deepEqual(await badOrigin.json(), { error: 'origin_not_allowed' });

  const countsUnchanged = await (await getReactions()).json();
  assert.equal(countsUnchanged.counts['👍'], 1);
  assert.equal(countsUnchanged.counts['❤️'], 1);
  assert.equal(countsUnchanged.counts['🎉'], 1);

  const missingPost = await handleRequest(makeRequest('/api/reactions'), env, deps);
  assert.equal(missingPost.status, 400);
});

test('signed-in reactions use the account identity instead of the fingerprint', async () => {
  const env = makeEnv();
  const deps = { fetch: makeFetch().fetch, now: () => NOW };
  const login = await loginGithub(env, deps);
  const baseHeaders = {
    'CF-Connecting-IP': '203.0.113.15',
    'User-Agent': 'TestBrowser/1.0',
    'Accept-Language': 'en-US',
    'X-Visitor-Id': 'visitor-a',
  };
  const authHeaders = { ...baseHeaders, Cookie: login.sessionCookie };

  async function getReactions(headers) {
    return handleRequest(
      makeRequest(`/api/reactions?post=${encodeURIComponent(POST)}`, { headers }),
      env,
      deps,
    );
  }

  async function react(emoji, headers) {
    return handleRequest(
      makeRequest('/api/reactions', {
        method: 'POST',
        headers,
        body: { post: POST, emoji },
      }),
      env,
      deps,
    );
  }

  async function remove(emoji, headers) {
    return handleRequest(
      makeRequest(`/api/reactions?post=${encodeURIComponent(POST)}&emoji=${encodeURIComponent(emoji)}`, {
        method: 'DELETE',
        headers,
      }),
      env,
      deps,
    );
  }

  const first = await react('👍', authHeaders);
  assert.equal(first.status, 201);
  assert.deepEqual((await first.json()).reacted, ['👍']);

  const otherDevice = await react('👍', {
    ...authHeaders,
    'CF-Connecting-IP': '203.0.113.99',
    'User-Agent': 'OtherBrowser/2.0',
    'X-Visitor-Id': 'visitor-b',
  });
  assert.equal(otherDevice.status, 200);
  const otherDeviceState = await otherDevice.json();
  assert.equal(otherDeviceState.counted, false);
  assert.equal(otherDeviceState.counts['👍'], 1);

  const signedInView = await getReactions({
    ...authHeaders,
    'CF-Connecting-IP': '203.0.113.99',
    'X-Visitor-Id': 'visitor-b',
  });
  assert.deepEqual((await signedInView.json()).reacted, ['👍']);

  const anonymousView = await getReactions(baseHeaders);
  const anonymousState = await anonymousView.json();
  assert.equal(anonymousState.counts['👍'], 1);
  assert.deepEqual(anonymousState.reacted, []);

  const anonymousReaction = await react('🎉', baseHeaders);
  assert.equal(anonymousReaction.status, 201);
  const twoReaders = await (await anonymousReaction.json());
  assert.equal(twoReaders.counts['👍'], 1);
  assert.equal(twoReaders.counts['🎉'], 1);

  const replacement = await react('❤️', authHeaders);
  assert.equal(replacement.status, 201);
  const replacedState = await replacement.json();
  assert.equal(replacedState.counts['👍'], 0);
  assert.equal(replacedState.counts['🎉'], 1);
  assert.equal(replacedState.counts['❤️'], 1);
  assert.deepEqual(replacedState.reacted, ['❤️']);

  const foreignRemove = await remove('❤️', baseHeaders);
  assert.equal((await foreignRemove.json()).removed, false);

  const removed = await remove('❤️', authHeaders);
  const removedState = await removed.json();
  assert.equal(removedState.removed, true);
  assert.equal(removedState.counts['❤️'], 0);
  assert.deepEqual(removedState.reacted, []);
});

test('reactions accept any emoji and can be removed', async () => {
  const env = makeEnv();
  const deps = { fetch: makeFetch().fetch, now: () => NOW };
  const baseHeaders = {
    'CF-Connecting-IP': '203.0.113.20',
    'User-Agent': 'TestBrowser/1.0',
    'Accept-Language': 'en-US',
    'X-Visitor-Id': 'visitor-a',
  };

  async function react(emoji, headers = baseHeaders) {
    return handleRequest(
      makeRequest('/api/reactions', {
        method: 'POST',
        headers,
        body: { post: POST, emoji },
      }),
      env,
      deps,
    );
  }

  async function remove(emoji, headers = baseHeaders, origin = ORIGIN) {
    return handleRequest(
      makeRequest(`/api/reactions?post=${encodeURIComponent(POST)}&emoji=${encodeURIComponent(emoji)}`, {
        method: 'DELETE',
        headers,
        origin,
      }),
      env,
      deps,
    );
  }

  async function getReactions(headers = baseHeaders) {
    return handleRequest(
      makeRequest(`/api/reactions?post=${encodeURIComponent(POST)}`, { headers }),
      env,
      deps,
    );
  }

  const family = await react('👨‍👩‍👧‍👦');
  assert.equal(family.status, 201);
  const familyState = await family.json();
  assert.equal(familyState.counted, true);
  assert.equal(familyState.counts['👨‍👩‍👧‍👦'], 1);
  assert.deepEqual(familyState.reacted, ['👨‍👩‍👧‍👦']);
  assert.deepEqual(familyState.suggested, SUGGESTED_EMOJIS);

  const flagResponse = await react('🇨🇦');
  assert.equal(flagResponse.status, 201);
  const flagState = await flagResponse.json();
  assert.equal(flagState.counts['🇨🇦'], 1);
  assert.equal('👨‍👩‍👧‍👦' in flagState.counts, false);
  assert.deepEqual(flagState.reacted, ['🇨🇦']);

  const toneResponse = await react('👍🏽');
  assert.equal(toneResponse.status, 201);
  const toneState = await toneResponse.json();
  assert.equal(toneState.counts['👍🏽'], 1);
  assert.equal('🇨🇦' in toneState.counts, false);
  assert.deepEqual(toneState.reacted, ['👍🏽']);

  for (const invalid of ['', '   ', '123', '😀abc', 'hello world', '😀😀', '👍❤️', '😀1']) {
    const response = await react(invalid);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid_emoji' });
  }

  const beforeRemove = await (await getReactions()).json();
  assert.equal(beforeRemove.counts['👍🏽'], 1);
  assert.equal('👨‍👩‍👧‍👦' in beforeRemove.counts, false);
  assert.equal('🇨🇦' in beforeRemove.counts, false);
  assert.ok(beforeRemove.reacted.includes('👍🏽'));

  const foreignRemove = await (await remove('👍🏽', { ...baseHeaders, 'X-Visitor-Id': 'visitor-b' })).json();
  assert.equal(foreignRemove.removed, false);
  assert.equal(foreignRemove.counts['👍🏽'], 1);

  const removed = await remove('👍🏽');
  assert.equal(removed.status, 200);
  const removedState = await removed.json();
  assert.equal(removedState.removed, true);
  assert.equal('👍🏽' in removedState.counts, false);
  assert.equal(removedState.reacted.includes('👍🏽'), false);

  const repeatRemove = await remove('👍🏽');
  assert.equal(repeatRemove.status, 200);
  assert.equal((await repeatRemove.json()).removed, false);

  const stillThere = await (await getReactions()).json();
  assert.equal('🇨🇦' in stillThere.counts, false);
  assert.equal('👍🏽' in stillThere.counts, false);

  const missingEmoji = await handleRequest(
    makeRequest(`/api/reactions?post=${encodeURIComponent(POST)}`, { method: 'DELETE', headers: baseHeaders }),
    env,
    deps,
  );
  assert.equal(missingEmoji.status, 400);
  assert.deepEqual(await missingEmoji.json(), { error: 'invalid_emoji' });

  const missingPost = await handleRequest(
    makeRequest(`/api/reactions?emoji=${encodeURIComponent('🔥')}`, { method: 'DELETE', headers: baseHeaders }),
    env,
    deps,
  );
  assert.equal(missingPost.status, 400);
  assert.deepEqual(await missingPost.json(), { error: 'invalid_post' });

  const badOrigin = await remove('🔥', baseHeaders, 'https://attacker.test');
  assert.equal(badOrigin.status, 403);
  assert.deepEqual(await badOrigin.json(), { error: 'origin_not_allowed' });
});

test('unknown routes return 404', async () => {
  const env = makeEnv();
  const deps = { fetch: makeFetch().fetch, now: () => NOW };
  const response = await handleRequest(makeRequest('/api/unknown'), env, deps);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'not_found' });
});
