/**
 * Private vault — Cloudflare Pages Function.
 *
 * Route: /api/vault/*  (file path functions/api/vault/[[path]].js)
 *
 * Token-gated key/value storage backed by a KV namespace bound as VAULT.
 * The bearer token lives only in the Pages environment (VAULT_TOKEN); it is
 * never stored in the repo or in this file.
 *
 * API
 *   GET    /api/vault                 -> { keys: [{ key, size, updatedAt }] }
 *   GET    /api/vault/<key>           -> { key, value, type, updatedAt, size }
 *   GET    /api/vault/<key>?raw=1     -> raw stored text
 *   PUT    /api/vault/<key>           -> body: { value, type? } or raw text
 *   DELETE /api/vault/<key>           -> { deleted: true }
 *
 * Auth: Authorization: Bearer <VAULT_TOKEN>  (or X-Vault-Token)
 * Keys: 1..200 chars of [A-Za-z0-9._/-], no leading slash, no "..".
 */

const KEY_PREFIX = 'v1:';
const MAX_VALUE_BYTES = 512 * 1024;
const MAX_KEYS = 5000;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(String(a || ''));
  const y = enc.encode(String(b || ''));
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

function authorized(request, env) {
  if (!env.VAULT_TOKEN) return false;
  const auth = request.headers.get('Authorization') || '';
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const header = (request.headers.get('X-Vault-Token') || '').trim();
  return safeEqual(bearer || header, env.VAULT_TOKEN);
}

function normalizeKey(segments) {
  const raw = (Array.isArray(segments) ? segments : [segments])
    .filter(s => s != null && s !== '')
    .join('/');
  if (!raw) return '';
  let key;
  try { key = decodeURIComponent(raw); } catch (_) { return null; }
  if (key.length < 1 || key.length > 200) return null;
  if (key.startsWith('/') || key.includes('..') || key.includes('\\')) return null;
  if (!/^[A-Za-z0-9._\/-]+$/.test(key)) return null;
  return key;
}

function segmentsOf(params) {
  const p = params && params.path;
  if (Array.isArray(p)) return p;
  return p ? [p] : [];
}

export async function onRequest(context) {
  const { request, params, env } = context;

  if (!env.VAULT) return json({ error: 'vault storage not configured (bind KV namespace VAULT)' }, 503);
  if (!env.VAULT_TOKEN) return json({ error: 'vault token not configured (set VAULT_TOKEN)' }, 503);
  if (!authorized(request, env)) return json({ error: 'unauthorized' }, 401);

  const method = request.method.toUpperCase();
  if (method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Methods': 'GET,PUT,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization,Content-Type,X-Vault-Token',
        'Access-Control-Max-Age': '86400',
      },
    });
  }

  const key = normalizeKey(segmentsOf(params));
  if (key === null) return json({ error: 'invalid key' }, 400);

  try {
    if (method === 'GET') {
      if (!key) {
        const out = [];
        let cursor;
        do {
          const page = await env.VAULT.list({ prefix: KEY_PREFIX, cursor, limit: 1000 });
          for (const k of page.keys) {
            out.push({
              key: k.name.slice(KEY_PREFIX.length),
              size: k.metadata && k.metadata.size != null ? k.metadata.size : null,
              updatedAt: k.metadata && k.metadata.updatedAt ? k.metadata.updatedAt : null,
            });
          }
          cursor = page.list_complete ? undefined : page.cursor;
        } while (cursor && out.length < MAX_KEYS);

        out.sort((a, b) => String(a.key).localeCompare(String(b.key)));
        return json({ keys: out, count: out.length });
      }

      const stored = await env.VAULT.getWithMetadata(KEY_PREFIX + key, { type: 'text' });
      if (stored.value == null) return json({ error: 'not found', key }, 404);

      const meta = stored.metadata || {};
      const url = new URL(request.url);
      if (url.searchParams.get('raw') === '1') {
        return new Response(stored.value, {
          status: 200,
          headers: {
            'Content-Type': meta.type || 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      }
      return json({
        key,
        value: stored.value,
        type: meta.type || 'text/plain; charset=utf-8',
        updatedAt: meta.updatedAt || null,
        size: meta.size != null ? meta.size : stored.value.length,
      });
    }

    if (method === 'PUT' || method === 'POST') {
      if (!key) return json({ error: 'missing key' }, 400);

      const raw = await request.text();
      if (raw.length > MAX_VALUE_BYTES) return json({ error: 'value too large', max: MAX_VALUE_BYTES }, 413);

      let value = raw;
      let type = request.headers.get('Content-Type') || 'text/plain; charset=utf-8';
      if ((type || '').includes('application/json')) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && typeof parsed.value === 'string') {
            value = parsed.value;
            if (typeof parsed.type === 'string' && parsed.type) type = parsed.type;
          }
        } catch (_) { /* store raw text as-is */ }
      }

      const meta = { type, updatedAt: new Date().toISOString(), size: value.length };
      await env.VAULT.put(KEY_PREFIX + key, value, { metadata: meta });
      return json({ ok: true, key, type, updatedAt: meta.updatedAt, size: meta.size });
    }

    if (method === 'DELETE') {
      if (!key) return json({ error: 'missing key' }, 400);
      await env.VAULT.delete(KEY_PREFIX + key);
      return json({ deleted: true, key });
    }

    return json({ error: 'method not allowed' }, 405);
  } catch (err) {
    return json({ error: 'vault error', detail: String(err && err.message || err) }, 500);
  }
}
