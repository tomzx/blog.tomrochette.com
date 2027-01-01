// Request handling for the blog comments worker.
//
// The worker stores comments and emoji reactions in D1, and signs
// users in with GitHub or Google OAuth. It is dependency-free so it can run
// under Cloudflare Workers and in Node's test runner. `handleRequest` takes its
// dependencies as arguments so tests can replace D1 and fetch.

export const SUGGESTED_EMOJIS = ['👍', '👎', '❤️', '😄', '🎉', '🤔'];

const EMOJI_CHAR_PATTERN = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Emoji_Component}\p{Regional_Indicator}\u200D\uFE0E\uFE0F\u20E3\u{E0020}-\u{E007F}]$/u;
const EMOJI_STRONG_PATTERN = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20E3]/u;
const DEFAULT_SITE_URL = 'https://tomrochette.com';
const DEFAULT_ALLOWED_ORIGINS = [
  'https://tomrochette.com',
  'https://www.tomrochette.com',
];
const MAX_POST_LENGTH = 512;
const MAX_REQUEST_BYTES = 64 * 1024;
const DEFAULT_COMMENT_MAX_LENGTH = 2000;
const MAX_COMMENT_LENGTH = 10000;
const SESSION_COOKIE = 'blog_session';
const OAUTH_STATE_COOKIE = 'blog_oauth_state';
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const OAUTH_STATE_TTL_SECONDS = 10 * 60;
const USER_AGENT = 'tomrochette.com-comments';

class HttpError extends Error {
  constructor(status, code, detail) {
    super(code);
    this.status = status;
    this.code = code;
    this.detail = detail || null;
  }
}

function errorBody(error) {
  const body = { error: error.code };
  if (error.detail) {
    body.detail = error.detail;
  }
  return body;
}

function appSecret(env) {
  if (!env.APP_SECRET) {
    throw new HttpError(500, 'server_not_configured');
  }
  return env.APP_SECRET;
}

function commentMaxLength(env) {
  const parsed = Number.parseInt(env.COMMENT_MAX_LENGTH || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_COMMENT_MAX_LENGTH;
  }
  return Math.min(parsed, MAX_COMMENT_LENGTH);
}

function siteUrl(env) {
  return (env.SITE_URL || DEFAULT_SITE_URL).replace(/\/+$/, '');
}

function isLocalOrigin(origin) {
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

function allowedOrigins(env) {
  const configured = (env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return [...new Set([...DEFAULT_ALLOWED_ORIGINS, ...configured])];
}

function isAllowedOrigin(origin, env) {
  return isLocalOrigin(origin) || allowedOrigins(env).includes(origin);
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  if (!origin) {
    return { Vary: 'Origin' };
  }
  if (!isAllowedOrigin(origin, env)) {
    return { Vary: 'Origin' };
  }
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Visitor-Id',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function baseHeaders(cors, extra = {}) {
  return {
    'Cache-Control': 'no-store',
    ...cors,
    ...extra,
  };
}

function jsonResponse(body, status, cors, cookies = []) {
  const response = new Response(JSON.stringify(body), {
    status,
    headers: baseHeaders(cors, { 'Content-Type': 'application/json; charset=utf-8' }),
  });
  for (const cookie of cookies) {
    response.headers.append('Set-Cookie', cookie);
  }
  return response;
}

function redirectResponse(location, cors, cookies = []) {
  const response = new Response(null, {
    status: 302,
    headers: baseHeaders(cors, { Location: location }),
  });
  for (const cookie of cookies) {
    response.headers.append('Set-Cookie', cookie);
  }
  return response;
}

function isSecureRequest(request) {
  const url = new URL(request.url);
  return url.protocol === 'https:' || request.headers.get('X-Forwarded-Proto') === 'https';
}

function serializeCookie(name, value, options = {}) {
  const parts = [`${name}=${value}`];
  if (options.maxAge !== undefined) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  }
  parts.push(`Path=${options.path || '/'}`);
  if (options.httpOnly !== false) {
    parts.push('HttpOnly');
  }
  if (options.secure) {
    parts.push('Secure');
  }
  if (options.sameSite) {
    parts.push(`SameSite=${options.sameSite}`);
  }
  return parts.join('; ');
}

function getCookie(request, name) {
  const header = request.headers.get('Cookie');
  if (!header) {
    return null;
  }
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) {
      continue;
    }
    const key = part.slice(0, index).trim();
    if (key !== name) {
      continue;
    }
    const value = part.slice(index + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}

function utf8ToBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function hmacBytes(value, secret) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value));
  return new Uint8Array(signature);
}

async function signValue(value, secret) {
  const encoded = utf8ToBase64Url(new TextEncoder().encode(value));
  const signature = utf8ToBase64Url(await hmacBytes(encoded, secret));
  return `${encoded}.${signature}`;
}

function safeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left.length !== right.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

async function verifyValue(token, secret) {
  if (typeof token !== 'string') {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return null;
  }
  const [encoded, signature] = parts;
  const expected = utf8ToBase64Url(await hmacBytes(encoded, secret));
  if (!safeEqual(signature, expected)) {
    return null;
  }
  try {
    return new TextDecoder().decode(base64UrlToBytes(encoded));
  } catch {
    return null;
  }
}

function randomToken(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function httpsUrl(value) {
  if (typeof value !== 'string') {
    return null;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function resolveReturnTo(value, env) {
  const fallback = `${siteUrl(env)}/`;
  if (typeof value !== 'string' || value.trim() === '') {
    return fallback;
  }
  try {
    const parsed = new URL(value);
    if (isAllowedOrigin(parsed.origin, env)) {
      return parsed.toString();
    }
  } catch {
    return fallback;
  }
  return fallback;
}

function requireAllowedOrigin(request, env) {
  const origin = request.headers.get('Origin');
  if (origin && !isAllowedOrigin(origin, env)) {
    throw new HttpError(403, 'origin_not_allowed');
  }
}

async function readJsonBody(request) {
  const text = await request.text();
  if (text.length > MAX_REQUEST_BYTES) {
    throw new HttpError(413, 'payload_too_large');
  }
  if (text.trim() === '') {
    throw new HttpError(400, 'invalid_json');
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid_json');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new HttpError(400, 'invalid_json');
  }
  return data;
}

function requirePost(value) {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'invalid_post');
  }
  const post = value.trim();
  if (
    post === '' ||
    post.length > MAX_POST_LENGTH ||
    !post.startsWith('/') ||
    /[\s\u0000-\u001f\u007f]/.test(post)
  ) {
    throw new HttpError(400, 'invalid_post');
  }
  return post;
}

function emojiGraphemeCount(emoji) {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
    let count = 0;
    for (const segment of segmenter.segment(emoji)) {
      if (segment.segment) {
        count += 1;
      }
    }
    return count;
  }
  return Array.from(emoji).length;
}

function requireEmoji(value) {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'invalid_emoji');
  }
  const emoji = value.trim();
  const chars = Array.from(emoji);
  if (
    emoji === '' ||
    emojiGraphemeCount(emoji) !== 1 ||
    chars.length > 16 ||
    new TextEncoder().encode(emoji).length > 64 ||
    !EMOJI_STRONG_PATTERN.test(emoji) ||
    !chars.every((char) => EMOJI_CHAR_PATTERN.test(char))
  ) {
    throw new HttpError(400, 'invalid_emoji');
  }
  return emoji;
}

function validateCommentBody(value, env) {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'invalid_comment');
  }
  const body = value.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (body === '' || body.length > commentMaxLength(env)) {
    throw new HttpError(400, 'invalid_comment');
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(body)) {
    throw new HttpError(400, 'invalid_comment');
  }
  return body;
}

async function readSession(request, env, context) {
  const raw = getCookie(request, SESSION_COOKIE);
  if (!raw) {
    return null;
  }
  const verified = await verifyValue(raw, appSecret(env));
  if (!verified) {
    return null;
  }
  let session;
  try {
    session = JSON.parse(verified);
  } catch {
    return null;
  }
  if (
    !session ||
    typeof session.uid !== 'string' ||
    typeof session.name !== 'string' ||
    typeof session.exp !== 'number'
  ) {
    return null;
  }
  if (session.exp <= Math.floor(context.now() / 1000)) {
    return null;
  }
  return session;
}

async function requireSession(request, env, context) {
  const session = await readSession(request, env, context);
  if (!session) {
    throw new HttpError(401, 'authentication_required');
  }
  return session;
}

function publicUser(session) {
  return {
    name: session.name,
    avatar: session.avatar || null,
    provider: session.provider || null,
    url: session.url || null,
  };
}

function configuredProviders(env) {
  const providers = [];
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) {
    providers.push('github');
  }
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
    providers.push('google');
  }
  return providers;
}

function callbackUrl(request, env, provider) {
  const override = provider === 'github' ? env.GITHUB_CALLBACK_URL : env.GOOGLE_CALLBACK_URL;
  if (override) {
    return override;
  }
  const origin = new URL(request.url).origin;
  return `${origin}/api/auth/${provider}/callback`;
}

function requireOAuthConfig(env, provider) {
  if (provider === 'github') {
    if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
      throw new HttpError(500, 'server_not_configured');
    }
    return;
  }
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    throw new HttpError(500, 'server_not_configured');
  }
}

function authorizeUrl(request, env, provider, state) {
  requireOAuthConfig(env, provider);
  const redirectUri = callbackUrl(request, env, provider);
  if (provider === 'github') {
    const params = new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID,
      redirect_uri: redirectUri,
      scope: 'read:user',
      state,
    });
    return `https://github.com/login/oauth/authorize?${params.toString()}`;
  }
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

async function fetchGithubProfile(context, code, request) {
  const { env } = context;
  requireOAuthConfig(env, 'github');
  const redirectUri = callbackUrl(request, env, 'github');
  const tokenBody = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    client_secret: env.GITHUB_CLIENT_SECRET,
    code,
    redirect_uri: redirectUri,
  });
  const tokenResponse = await context.fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': USER_AGENT,
    },
    body: tokenBody.toString(),
  });
  if (!tokenResponse.ok) {
    console.error('GitHub token exchange failed', { status: tokenResponse.status });
    throw new HttpError(502, 'oauth_failed', `token_http_${tokenResponse.status}`);
  }
  const tokenData = await tokenResponse.json().catch(() => null);
  if (!tokenData || typeof tokenData.access_token !== 'string') {
    const detail = tokenData && typeof tokenData.error === 'string'
      ? tokenData.error.slice(0, 64)
      : 'missing_access_token';
    console.error('GitHub token exchange rejected', {
      detail,
      description: tokenData && tokenData.error_description,
    });
    throw new HttpError(502, 'oauth_failed', detail);
  }
  const userResponse = await context.fetch('https://api.github.com/user', {
    headers: {
      Authorization: `Bearer ${tokenData.access_token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': USER_AGENT,
    },
  });
  if (!userResponse.ok) {
    console.error('GitHub user fetch failed', { status: userResponse.status });
    throw new HttpError(502, 'oauth_failed', `user_http_${userResponse.status}`);
  }
  const profile = await userResponse.json().catch(() => null);
  if (!profile || profile.id === undefined || profile.id === null) {
    console.error('GitHub user response missing id');
    throw new HttpError(502, 'oauth_failed', 'missing_user_id');
  }
  return {
    uid: `github:${profile.id}`,
    name: String(profile.name || profile.login || 'GitHub user'),
    avatar: httpsUrl(profile.avatar_url),
    url: httpsUrl(profile.html_url),
  };
}

async function fetchGoogleProfile(context, code, request) {
  const { env } = context;
  requireOAuthConfig(env, 'google');
  const redirectUri = callbackUrl(request, env, 'google');
  const tokenBody = new URLSearchParams({
    code,
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  });
  const tokenResponse = await context.fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: tokenBody.toString(),
  });
  if (!tokenResponse.ok) {
    throw new HttpError(502, 'oauth_failed');
  }
  const tokenData = await tokenResponse.json().catch(() => null);
  if (!tokenData || typeof tokenData.access_token !== 'string') {
    throw new HttpError(502, 'oauth_failed');
  }
  const userResponse = await context.fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: {
      Authorization: `Bearer ${tokenData.access_token}`,
      Accept: 'application/json',
    },
  });
  if (!userResponse.ok) {
    throw new HttpError(502, 'oauth_failed');
  }
  const profile = await userResponse.json().catch(() => null);
  if (!profile || typeof profile.sub !== 'string' || profile.sub === '') {
    throw new HttpError(502, 'oauth_failed');
  }
  return {
    uid: `google:${profile.sub}`,
    name: String(profile.name || profile.email || 'Google user'),
    avatar: httpsUrl(profile.picture),
    url: null,
  };
}

async function handleOAuthStart(request, context, provider, cors) {
  const url = new URL(request.url);
  const returnTo = resolveReturnTo(url.searchParams.get('returnTo'), context.env);
  const state = randomToken();
  const payload = await signValue(
    JSON.stringify({ state, returnTo, provider }),
    appSecret(context.env),
  );
  const cookie = serializeCookie(OAUTH_STATE_COOKIE, payload, {
    maxAge: OAUTH_STATE_TTL_SECONDS,
    path: '/api/auth',
    secure: isSecureRequest(request),
    sameSite: 'Lax',
  });
  return redirectResponse(authorizeUrl(request, context.env, provider, state), cors, [cookie]);
}

async function handleOAuthCallback(request, context, provider, cors) {
  const { env } = context;
  const url = new URL(request.url);
  const stateParam = url.searchParams.get('state') || '';
  const code = url.searchParams.get('code') || '';
  const clearStateCookie = serializeCookie(OAUTH_STATE_COOKIE, '', {
    maxAge: 0,
    path: '/api/auth',
    secure: isSecureRequest(request),
    sameSite: 'Lax',
  });
  const rawCookie = getCookie(request, OAUTH_STATE_COOKIE);
  let payload = null;
  if (rawCookie) {
    const verified = await verifyValue(rawCookie, appSecret(env));
    if (verified) {
      try {
        payload = JSON.parse(verified);
      } catch {
        payload = null;
      }
    }
  }
  if (
    !payload ||
    payload.provider !== provider ||
    !code ||
    !safeEqual(payload.state, stateParam)
  ) {
    return jsonResponse({ error: 'invalid_oauth_state' }, 400, cors, [clearStateCookie]);
  }
  const returnTo = resolveReturnTo(payload.returnTo, env);
  let profile;
  try {
    profile = provider === 'github'
      ? await fetchGithubProfile(context, code, request)
      : await fetchGoogleProfile(context, code, request);
  } catch (error) {
    if (error instanceof HttpError) {
      return jsonResponse(errorBody(error), error.status, cors, [clearStateCookie]);
    }
    console.error('OAuth profile fetch failed', error);
    const detail = error && typeof error.message === 'string'
      ? error.message.slice(0, 120)
      : 'unexpected_error';
    return jsonResponse({ error: 'oauth_failed', detail }, 502, cors, [clearStateCookie]);
  }
  const session = {
    uid: profile.uid,
    provider,
    name: profile.name,
    avatar: profile.avatar || null,
    url: profile.url || null,
    exp: Math.floor(context.now() / 1000) + SESSION_TTL_SECONDS,
  };
  const token = await signValue(JSON.stringify(session), appSecret(env));
  const sessionCookie = serializeCookie(SESSION_COOKIE, token, {
    maxAge: SESSION_TTL_SECONDS,
    path: '/',
    secure: isSecureRequest(request),
    sameSite: 'Lax',
  });
  return redirectResponse(returnTo, cors, [clearStateCookie, sessionCookie]);
}

function commentToJson(row, session) {
  return {
    id: row.id,
    body: row.body,
    createdAt: row.created_at,
    author: {
      provider: row.provider || null,
      name: row.author_name,
      avatar: row.author_avatar || null,
      url: row.author_url || null,
    },
    own: Boolean(session && session.uid === row.user_id),
  };
}

async function handleListComments(request, context, cors) {
  const url = new URL(request.url);
  const post = requirePost(url.searchParams.get('post'));
  const session = await readSession(request, context.env, context);
  const result = await context.env.DB
    .prepare(
      `SELECT id, post_slug, user_id, provider, author_name, author_avatar,
              author_url, body, created_at
       FROM comments
       WHERE post_slug = ?
       ORDER BY created_at ASC, id ASC`,
    )
    .bind(post)
    .all();
  return jsonResponse({
    comments: (result.results || []).map((row) => commentToJson(row, session)),
  }, 200, cors);
}

async function handleCreateComment(request, context, cors) {
  const { env } = context;
  requireAllowedOrigin(request, env);
  const session = await requireSession(request, env, context);
  const data = await readJsonBody(request);
  const post = requirePost(data.post);
  const body = validateCommentBody(data.body, env);
  const id = crypto.randomUUID();
  const createdAt = new Date(context.now()).toISOString();
  await env.DB
    .prepare(
      `INSERT INTO comments
        (id, post_slug, user_id, provider, author_name, author_avatar, author_url, body, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      post,
      session.uid,
      session.provider || '',
      session.name,
      session.avatar || null,
      session.url || null,
      body,
      createdAt,
    )
    .run();
  return jsonResponse({
    comment: {
      id,
      body,
      createdAt,
      author: {
        provider: session.provider || null,
        name: session.name,
        avatar: session.avatar || null,
        url: session.url || null,
      },
      own: true,
    },
  }, 201, cors);
}

async function handleDeleteComment(request, context, commentId, cors) {
  requireAllowedOrigin(request, context.env);
  const session = await requireSession(request, context.env, context);
  const result = await context.env.DB
    .prepare('DELETE FROM comments WHERE id = ? AND user_id = ?')
    .bind(commentId, session.uid)
    .run();
  if (!result || !result.meta || result.meta.changes < 1) {
    throw new HttpError(404, 'not_found');
  }
  return jsonResponse({ ok: true }, 200, cors);
}

async function fingerprintForRequest(request, env) {
  const signer = appSecret(env);
  const ip = request.headers.get('CF-Connecting-IP') ||
    (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() ||
    '';
  const userAgent = request.headers.get('User-Agent') || '';
  const language = request.headers.get('Accept-Language') || '';
  const visitor = (request.headers.get('X-Visitor-Id') || '').trim().slice(0, 128);
  const input = ['fingerprint', ip, userAgent, language, visitor].join('\n');
  const signature = await hmacBytes(input, signer);
  return Array.from(signature)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function reactionIdentity(request, context) {
  const session = await readSession(request, context.env, context);
  if (session) {
    return `user:${session.uid}`;
  }
  return `anon:${await fingerprintForRequest(request, context.env)}`;
}

async function reactionState(env, post, identity) {
  const counts = {};
  for (const emoji of SUGGESTED_EMOJIS) {
    counts[emoji] = 0;
  }
  const countRows = await env.DB
    .prepare(
      `SELECT emoji, COUNT(*) AS count
       FROM reactions
       WHERE post_slug = ?
       GROUP BY emoji
       ORDER BY count DESC, emoji ASC`,
    )
    .bind(post)
    .all();
  for (const row of countRows.results || []) {
    if (typeof row.emoji === 'string' && row.emoji !== '') {
      const count = Number(row.count);
      counts[row.emoji] = Number.isFinite(count) && count > 0 ? count : 0;
    }
  }
  let reacted = [];
  if (identity) {
    const mineRows = await env.DB
      .prepare('SELECT emoji FROM reactions WHERE post_slug = ? AND identity = ?')
      .bind(post, identity)
      .all();
    const mine = new Set((mineRows.results || []).map((row) => row.emoji));
    for (const emoji of SUGGESTED_EMOJIS) {
      if (mine.has(emoji)) {
        reacted.push(emoji);
        mine.delete(emoji);
      }
    }
    reacted = reacted.concat(Array.from(mine).filter((emoji) => typeof emoji === 'string' && emoji !== '').sort());
  }
  return {
    post,
    suggested: SUGGESTED_EMOJIS,
    counts,
    reacted,
  };
}

async function handleGetReactions(request, context, cors) {
  const url = new URL(request.url);
  const post = requirePost(url.searchParams.get('post'));
  const identity = await reactionIdentity(request, context);
  const state = await reactionState(context.env, post, identity);
  return jsonResponse(state, 200, cors);
}

async function handleDeleteReaction(request, context, cors) {
  const { env } = context;
  requireAllowedOrigin(request, env);
  const url = new URL(request.url);
  const post = requirePost(url.searchParams.get('post'));
  const emoji = requireEmoji(url.searchParams.get('emoji'));
  const identity = await reactionIdentity(request, context);
  const result = await env.DB
    .prepare('DELETE FROM reactions WHERE post_slug = ? AND emoji = ? AND identity = ?')
    .bind(post, emoji, identity)
    .run();
  const removed = Boolean(result && result.meta && result.meta.changes > 0);
  const state = await reactionState(env, post, identity);
  return jsonResponse({ ...state, removed }, 200, cors);
}

async function handleCreateReaction(request, context, cors) {
  const { env } = context;
  requireAllowedOrigin(request, env);
  const data = await readJsonBody(request);
  const post = requirePost(data.post);
  const emoji = requireEmoji(data.emoji);
  const identity = await reactionIdentity(request, context);
  const createdAt = new Date(context.now()).toISOString();
  const result = await env.DB
    .prepare(
      `INSERT INTO reactions (post_slug, emoji, identity, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (post_slug, identity) DO UPDATE SET
         emoji = excluded.emoji,
         created_at = excluded.created_at
       WHERE reactions.emoji != excluded.emoji`,
    )
    .bind(post, emoji, identity, createdAt)
    .run();
  const counted = Boolean(result && result.meta && result.meta.changes > 0);
  const state = await reactionState(env, post, identity);
  return jsonResponse({ ...state, counted }, counted ? 201 : 200, cors);
}

async function route(request, context, cors) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method.toUpperCase();
  const { env } = context;

  if (path === '/health') {
    if (method !== 'GET') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, cors);
    }
    return jsonResponse({ ok: true }, 200, cors);
  }

  if (path === '/api/auth/me') {
    if (method !== 'GET') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, cors);
    }
    const session = await readSession(request, env, context);
    return jsonResponse({
      user: session ? publicUser(session) : null,
      providers: configuredProviders(env),
    }, 200, cors);
  }

  if (path === '/api/auth/logout') {
    if (method !== 'POST') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, cors);
    }
    requireAllowedOrigin(request, env);
    const cookie = serializeCookie(SESSION_COOKIE, '', {
      maxAge: 0,
      path: '/',
      secure: isSecureRequest(request),
      sameSite: 'Lax',
    });
    return jsonResponse({ ok: true }, 200, cors, [cookie]);
  }

  const authMatch = path.match(/^\/api\/auth\/(github|google)(\/callback)?$/);
  if (authMatch) {
    if (method !== 'GET') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, cors);
    }
    const provider = authMatch[1];
    const isCallback = Boolean(authMatch[2]);
    return isCallback
      ? handleOAuthCallback(request, context, provider, cors)
      : handleOAuthStart(request, context, provider, cors);
  }

  if (path === '/api/comments') {
    if (method === 'GET') {
      return handleListComments(request, context, cors);
    }
    if (method === 'POST') {
      return handleCreateComment(request, context, cors);
    }
    return jsonResponse({ error: 'method_not_allowed' }, 405, cors);
  }

  const commentMatch = path.match(/^\/api\/comments\/([^/]+)$/);
  if (commentMatch) {
    if (method !== 'DELETE') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, cors);
    }
    let commentId;
    try {
      commentId = decodeURIComponent(commentMatch[1]);
    } catch {
      throw new HttpError(400, 'invalid_comment_id');
    }
    return handleDeleteComment(request, context, commentId, cors);
  }

  if (path === '/api/reactions') {
    if (method === 'GET') {
      return handleGetReactions(request, context, cors);
    }
    if (method === 'POST') {
      return handleCreateReaction(request, context, cors);
    }
    if (method === 'DELETE') {
      return handleDeleteReaction(request, context, cors);
    }
    return jsonResponse({ error: 'method_not_allowed' }, 405, cors);
  }

  throw new HttpError(404, 'not_found');
}

export async function handleRequest(request, env, deps = {}) {
  const context = {
    env,
    fetch: deps.fetch || ((...args) => globalThis.fetch(...args)),
    now: deps.now || Date.now,
  };
  const cors = corsHeaders(request, env);
  if (request.method.toUpperCase() === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors });
  }
  try {
    return await route(request, context, cors);
  } catch (error) {
    if (error instanceof HttpError) {
      return jsonResponse(errorBody(error), error.status, cors);
    }
    console.error('comments worker error', error);
    return jsonResponse({ error: 'internal_error' }, 500, cors);
  }
}
