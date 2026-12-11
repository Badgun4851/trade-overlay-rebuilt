/**
 * Accounts, sessions, paid access, IP limits, support tickets.
 * Cloudflare Pages Function â€” KV namespace bound as VAULT.
 *
 * Routes (all JSON):
 *   POST /api/auth/register  {username, password, email}
 *   POST /api/auth/login     {username, password}
 *   POST /api/auth/logout
 *   GET  /api/auth/me
 *   POST /api/auth/password  {current, next}
 *   POST /api/auth/redeem    {code}
 *   POST /api/auth/grant     {username, days}          admin only
 *   POST /api/auth/code      {days, note}              admin only -> access code
 *   GET  /api/auth/users                                admin only -> summary
 *   POST /api/auth/support   {message, email, username}
 *
 * Auth: Authorization: Bearer <session token>
 * Passwords: PBKDF2-SHA256, 100,000 iterations (platform cap), per-user random salt.
 * Nothing here stores a plaintext password.
 */

const KEY = {
  user: (u) => `user:${String(u || '').toLowerCase()}`,
  session: (t) => `session:${t}`,
  ip: (h) => `ip:${h}`,
  email: (e) => `keylog:email:${String(e || '').toLowerCase()}`,
  ticket: (id) => `ticket:${id}`,
  code: (c) => `code:${String(c || '').toUpperCase()}`,
  rl: (k) => `rl:${k}`,
};

const SESSION_TTL = 60 * 60 * 24 * 30;      // 30 days
const PBKDF2_ITERS = 100000; // Cloudflare WebCrypto caps PBKDF2 at 100k
const MAX_ACCOUNTS_PER_IP = 3;
const MAX_LOGIN_FAILS = 8;
const LOGIN_FAIL_WINDOW = 900;              // 15 min
const CODE_TTL = 60 * 60 * 24 * 30;         // unused code lives 30 days
const PAID_DAYS_DEFAULT = 365;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization,Content-Type',
  'Access-Control-Max-Age': '86400',
};

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra },
  });
}

function fail(message, status = 400, extra = {}) {
  return json({ ok: false, error: message }, status, extra);
}

function b64(bytes) {
  let s = '';
  const arr = new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s);
}

function fromB64(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64url(bytes) {
  return b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomBytes(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

function randomToken(n = 32) {
  return b64url(randomBytes(n));
}

function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a ?? ''));
  const y = new TextEncoder().encode(String(b ?? ''));
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

async function pbkdf2(password, saltBytes, iterations) {
  const base = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
    base,
    256,
  );
  return new Uint8Array(bits);
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function clientIp(request) {
  return (
    request.headers.get('CF-Connecting-IP') ||
    (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim() ||
    'unknown'
  );
}

function usernameOk(u) {
  return typeof u === 'string' && /^[a-zA-Z0-9_.-]{3,32}$/.test(u);
}

function emailOk(e) {
  return typeof e === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) && e.length <= 200;
}

function normalizeUser(raw) {
  if (!raw) return null;
  const paidUntil = raw.paidUntil || 0;
  return {
    username: raw.username,
    email: raw.email || null,
    isAdmin: !!raw.isAdmin,
    createdAt: raw.createdAt,
    paidUntil,
    paid: paidUntil > Date.now(),
    lastNameChange: raw.lastNameChange || null,
  };
}

async function readJson(request) {
  const raw = await request.text();
  if (raw.length > 32 * 1024) throw new Error('payload too large');
  if (!raw) return {};
  return JSON.parse(raw);
}

async function getUser(env, username) {
  const raw = await env.VAULT.get(KEY.user(username), { type: 'json' });
  return raw || null;
}

async function putUser(env, user) {
  await env.VAULT.put(KEY.user(user.username), JSON.stringify(user));
}

/**
 * The first admin: username `admin`, password from ADMIN_PASSWORD (default
 * `btcwatch`), email from ADMIN_EMAIL. Created lazily, once, if it does not
 * exist yet. Re-running this never overwrites an existing admin.
 */
async function ensureAdmin(env) {
  const existing = await getUser(env, 'admin');
  if (existing) return existing;
  const password = env.ADMIN_PASSWORD || 'btcwatch';
  const email = env.ADMIN_EMAIL || 'robbab4851@gmail.com';
  const salt = randomBytes(16);
  const hash = await pbkdf2(password, salt, PBKDF2_ITERS);
  const now = Date.now();
  const admin = {
    username: 'admin',
    email,
    salt: b64(salt),
    hash: b64(hash),
    iters: PBKDF2_ITERS,
    isAdmin: true,
    createdAt: now,
    paidUntil: now + 3650 * 24 * 3600 * 1000, // admin does not expire
    ips: [],
    seeded: true,
  };
  // Guard against a race creating two admins.
  const again = await getUser(env, 'admin');
  if (again) return again;
  await putUser(env, admin);
  await env.VAULT.put(KEY.email(email), JSON.stringify({ username: 'admin', at: now, source: 'seed' }));
  return admin;
}

async function createSession(env, user, request) {
  const token = randomToken(32);
  const now = Date.now();
  await env.VAULT.put(
    KEY.session(token),
    JSON.stringify({
      username: user.username,
      isAdmin: !!user.isAdmin,
      ip: clientIp(request),
      createdAt: now,
      expiresAt: now + SESSION_TTL * 1000,
    }),
    { expirationTtl: SESSION_TTL },
  );
  return { token, expiresAt: now + SESSION_TTL * 1000 };
}

function bearer(request) {
  const auth = request.headers.get('Authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return '';
}

async function sessionUser(request, env) {
  const token = bearer(request);
  if (!token) return null;
  const s = await env.VAULT.get(KEY.session(token), { type: 'json' });
  if (!s || !s.username) return null;
  if (s.expiresAt && s.expiresAt < Date.now()) return null;
  const user = await getUser(env, s.username);
  if (!user) return null;
  return { user, session: s, token };
}

async function touchIp(env, request, username) {
  const ip = clientIp(request);
  const h = await sha256Hex(ip);
  const rec = (await env.VAULT.get(KEY.ip(h), { type: 'json' })) || {
    first: Date.now(),
    accounts: [],
  };
  rec.last = Date.now();
  if (username && !rec.accounts.includes(username)) rec.accounts.push(username);
  rec.count = rec.accounts.length;
  await env.VAULT.put(KEY.ip(h), JSON.stringify(rec));
  return { h, rec };
}

async function tooManyFails(env, username, ipHash) {
  const key = KEY.rl(`${ipHash}:${String(username).toLowerCase()}`);
  const n = parseInt((await env.VAULT.get(key)) || '0', 10) || 0;
  return { key, n };
}

async function bumpFail(env, key) {
  const n = parseInt((await env.VAULT.get(key)) || '0', 10) || 0;
  await env.VAULT.put(key, String(n + 1), { expirationTtl: LOGIN_FAIL_WINDOW });
}

// ---------------- handlers ----------------

async function register(request, env) {
  const body = await readJson(request);
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const email = String(body.email || '').trim();

  if (!usernameOk(username)) return fail('Username must be 3â€“32 characters: letters, numbers, dot, dash, underscore.');
  if (username.toLowerCase() === 'admin') return fail('That username is reserved.', 409);
  if (password.length < 8) return fail('Password must be at least 8 characters.');
  if (!emailOk(email)) return fail('Enter a valid email address.');

  await ensureAdmin(env);

  const existing = await getUser(env, username);
  if (existing) return fail('That username is taken.', 409);

  const emailKey = KEY.email(email);
  if (await env.VAULT.get(emailKey)) return fail('That email is already registered.', 409);

  const { h: ipHash, rec } = await touchIp(env, request, null);
  if ((rec.accounts || []).length >= MAX_ACCOUNTS_PER_IP) {
    return fail('This network has reached its account limit. Email support.', 429);
  }

  const salt = randomBytes(16);
  const hash = await pbkdf2(password, salt, PBKDF2_ITERS);
  const now = Date.now();
  const user = {
    username,
    email,
    salt: b64(salt),
    hash: b64(hash),
    iters: PBKDF2_ITERS,
    isAdmin: false,
    createdAt: now,
    paidUntil: 0,
    ips: [ipHash],
  };
  await putUser(env, user);
  await env.VAULT.put(emailKey, JSON.stringify({ username, at: now, ip: ipHash, source: 'register' }));
  await touchIp(env, request, username);

  const session = await createSession(env, user, request);
  return json({ ok: true, user: normalizeUser(user), session });
}

async function login(request, env) {
  const body = await readJson(request);
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!username || !password) return fail('Username and password are required.');

  await ensureAdmin(env);

  const ip = clientIp(request);
  const ipHash = await sha256Hex(ip);
  const { key: rlKey, n: fails } = await tooManyFails(env, username, ipHash);
  if (fails >= MAX_LOGIN_FAILS) return fail('Too many attempts. Wait 15 minutes or email support.', 429);

  const user = await getUser(env, username);
  if (!user) {
    await bumpFail(env, rlKey);
    return fail('Wrong username or password.', 401);
  }

  const salt = fromB64(user.salt);
  const hash = await pbkdf2(password, salt, user.iters || PBKDF2_ITERS);
  const expected = fromB64(user.hash);
  if (!safeEqual(b64(hash), b64(expected))) {
    await bumpFail(env, rlKey);
    return fail('Wrong username or password.', 401);
  }

  await env.VAULT.delete(rlKey).catch(() => null);
  user.lastLoginAt = Date.now();
  user.lastIp = ipHash;
  await putUser(env, user);
  await touchIp(env, request, user.username);

  const session = await createSession(env, user, request);
  return json({ ok: true, user: normalizeUser(user), session });
}

async function me(request, env) {
  const ctx = await sessionUser(request, env);
  if (!ctx) return json({ ok: false, signedIn: false }, 200);
  const { user } = ctx;
  const ipHash = await sha256Hex(clientIp(request));
  const ipRec = (await env.VAULT.get(KEY.ip(ipHash), { type: 'json' })) || {};
  return json({
    ok: true,
    signedIn: true,
    user: normalizeUser(user),
    network: { accountsOnNetwork: ipRec.count || 0, limit: MAX_ACCOUNTS_PER_IP },
  });
}

async function logout(request, env) {
  const token = bearer(request);
  if (token) await env.VAULT.delete(KEY.session(token)).catch(() => null);
  return json({ ok: true });
}

async function changePassword(request, env) {
  const ctx = await sessionUser(request, env);
  if (!ctx) return fail('Sign in first.', 401);
  const body = await readJson(request);
  const current = String(body.current || '');
  const next = String(body.next || '');
  if (next.length < 8) return fail('New password must be at least 8 characters.');

  const { user } = ctx;
  const salt = fromB64(user.salt);
  const hash = await pbkdf2(current, salt, user.iters || PBKDF2_ITERS);
  if (!safeEqual(b64(hash), user.hash)) return fail('Current password is wrong.', 401);

  const newSalt = randomBytes(16);
  const newHash = await pbkdf2(next, newSalt, PBKDF2_ITERS);
  user.salt = b64(newSalt);
  user.hash = b64(newHash);
  user.iters = PBKDF2_ITERS;
  await putUser(env, user);
  return json({ ok: true });
}

async function redeem(request, env) {
  const ctx = await sessionUser(request, env);
  if (!ctx) return fail('Sign in first.', 401);
  const body = await readJson(request);
  const code = String(body.code || '').trim().toUpperCase();
  if (!/^[A-Z0-9-]{6,32}$/.test(code)) return fail('That does not look like an access code.');

  const key = KEY.code(code);
  const rec = await env.VAULT.get(key, { type: 'json' });
  if (!rec) return fail('Code not found or already used.', 404);

  const { user } = ctx;
  const now = Date.now();
  const base = Math.max(now, user.paidUntil || 0);
  user.paidUntil = base + (rec.days || PAID_DAYS_DEFAULT) * 24 * 3600 * 1000;
  user.lastRedeemAt = now;
  user.lastRedeemCode = code;
  await putUser(env, user);
  await env.VAULT.delete(key);

  return json({ ok: true, user: normalizeUser(user), days: rec.days || PAID_DAYS_DEFAULT });
}

async function adminGrant(request, env) {
  const ctx = await sessionUser(request, env);
  if (!ctx || !ctx.user.isAdmin) return fail('Admin only.', 403);
  const body = await readJson(request);
  const username = String(body.username || '').trim();
  const days = Math.max(1, Math.min(3650, Number(body.days) || PAID_DAYS_DEFAULT));
  const user = await getUser(env, username);
  if (!user) return fail('No such user.', 404);
  const now = Date.now();
  user.paidUntil = Math.max(now, user.paidUntil || 0) + days * 24 * 3600 * 1000;
  user.grantedBy = ctx.user.username;
  user.grantedAt = now;
  await putUser(env, user);
  return json({ ok: true, user: normalizeUser(user), days });
}

async function adminCode(request, env) {
  const ctx = await sessionUser(request, env);
  if (!ctx || !ctx.user.isAdmin) return fail('Admin only.', 403);
  const body = await readJson(request);
  const days = Math.max(1, Math.min(3650, Number(body.days) || PAID_DAYS_DEFAULT));
  const raw = randomToken(9).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
  const code = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
  await env.VAULT.put(
    KEY.code(code),
    JSON.stringify({ days, note: String(body.note || '').slice(0, 200), createdBy: ctx.user.username, createdAt: Date.now() }),
    { expirationTtl: CODE_TTL },
  );
  return json({ ok: true, code, days, expiresInDays: 30 });
}

async function adminUsers(request, env) {
  const ctx = await sessionUser(request, env);
  if (!ctx || !ctx.user.isAdmin) return fail('Admin only.', 403);
  const out = [];
  let cursor;
  do {
    const page = await env.VAULT.list({ prefix: 'user:', cursor, limit: 1000 });
    for (const k of page.keys) {
      const u = await env.VAULT.get(k.name, { type: 'json' });
      if (!u) continue;
      out.push({
        username: u.username,
        email: u.email || null,
        isAdmin: !!u.isAdmin,
        paid: (u.paidUntil || 0) > Date.now(),
        paidUntil: u.paidUntil || 0,
        createdAt: u.createdAt || null,
        lastLoginAt: u.lastLoginAt || null,
      });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return json({ ok: true, count: out.length, users: out });
}

/**
 * Remove an account on request: user record, email keylog, and its entry in
 * every IP record. Live sessions stop working immediately because sessions
 * resolve through the user record.
 */
async function adminPurge(request, env) {
  const ctx = await sessionUser(request, env);
  if (!ctx || !ctx.user.isAdmin) return fail('Admin only.', 403);
  const body = await readJson(request);
  const username = String(body.username || '').trim();
  if (!usernameOk(username)) return fail('Invalid username.');
  if (username.toLowerCase() === 'admin' && ctx.user.username.toLowerCase() === 'admin') {
    return fail('Refusing to delete the admin account you are signed in as.', 400);
  }

  const user = await getUser(env, username);
  if (!user) return fail('No such user.', 404);

  if (user.email) await env.VAULT.delete(KEY.email(user.email)).catch(() => null);
  await env.VAULT.delete(KEY.user(username));

  let updated = 0;
  let cursor;
  do {
    const page = await env.VAULT.list({ prefix: 'ip:', cursor, limit: 1000 });
    for (const k of page.keys) {
      const rec = await env.VAULT.get(k.name, { type: 'json' });
      if (!rec || !Array.isArray(rec.accounts)) continue;
      if (!rec.accounts.includes(username)) continue;
      rec.accounts = rec.accounts.filter((u) => u !== username);
      rec.count = rec.accounts.length;
      await env.VAULT.put(k.name, JSON.stringify(rec));
      updated++;
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  return json({ ok: true, purged: username, ipRecordsUpdated: updated });
}

async function support(request, env) {
  const body = await readJson(request);
  const message = String(body.message || '').trim();
  if (message.length < 5) return fail('Tell us what went wrong (a few words at least).');
  if (message.length > 4000) return fail('Message is too long.');
  const id = `${Date.now().toString(36)}-${randomToken(4)}`.toUpperCase();
  const mail = String(body.email || '').trim();
  const rec = {
    id,
    message,
    email: emailOk(mail) ? mail : null,
    username: String(body.username || '').slice(0, 40) || null,
    ip: await sha256Hex(clientIp(request)),
    at: Date.now(),
    status: 'open',
  };
  await env.VAULT.put(KEY.ticket(id), JSON.stringify(rec));
  return json({ ok: true, ticket: id, mailto: `mailto:robbab4851@gmail.com?subject=Support%20${encodeURIComponent(id)}` });
}

// ---------------- router ----------------

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (!env || !env.VAULT) return fail('Vault not configured.', 503);

  const url = new URL(request.url);
  const parts = url.pathname.replace(/^\/api\/auth\/?/, '').split('/').filter(Boolean);
  const action = (parts[0] || '').toLowerCase();
  const method = request.method.toUpperCase();

  try {
    if (action === 'register' && method === 'POST') return await register(request, env);
    if (action === 'login' && method === 'POST') return await login(request, env);
    if (action === 'logout' && method === 'POST') return await logout(request, env);
    if (action === 'me' && method === 'GET') return await me(request, env);
    if (action === 'password' && method === 'POST') return await changePassword(request, env);
    if (action === 'redeem' && method === 'POST') return await redeem(request, env);
    if (action === 'grant' && method === 'POST') return await adminGrant(request, env);
    if (action === 'code' && method === 'POST') return await adminCode(request, env);
    if (action === 'users' && method === 'GET') return await adminUsers(request, env);
    if (action === 'purge' && method === 'POST') return await adminPurge(request, env);
    if (action === 'support' && method === 'POST') return await support(request, env);
    return fail('Unknown auth route.', 404);
  } catch (e) {
    return fail(String((e && e.message) || e), 500);
  }
}
