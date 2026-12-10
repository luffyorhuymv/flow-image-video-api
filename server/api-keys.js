import crypto from 'crypto';

const KEY_PREFIX = 'gfsk_';
const KEY_HEX_LEN = 48;
const MAX_ACTIVE_KEYS = 100;
const TOUCH_THROTTLE_MS = 60 * 1000;

export function hashKey(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex');
}

export function createApiKey(db, name) {
  const active = db.prepare('SELECT COUNT(*) AS n FROM api_keys WHERE revoked_at IS NULL').get().n;
  if (active >= MAX_ACTIVE_KEYS) return { error: `Maximum of ${MAX_ACTIVE_KEYS} active keys reached.` };
  const id = crypto.randomUUID();
  const key = KEY_PREFIX + crypto.randomBytes(KEY_HEX_LEN / 2).toString('hex');
  const now = new Date().toISOString();
  db.prepare('INSERT INTO api_keys (id, name, key_hash, key_prefix, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, name, hashKey(key), key.slice(0, 12), now);
  return { id, key };
}

export function listApiKeys(db) {
  return db.prepare('SELECT id, name, key_prefix, created_at, last_used_at, revoked_at FROM api_keys ORDER BY created_at DESC').all();
}

export function revokeApiKey(db, id) {
  const row = db.prepare('SELECT id FROM api_keys WHERE id = ?').get(id);
  if (!row) return false;
  db.prepare('UPDATE api_keys SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?')
    .run(new Date().toISOString(), id);
  return true;
}

export function lookupApiKey(db, presented) {
  if (!presented || typeof presented !== 'string') return null;
  if (!presented.startsWith(KEY_PREFIX)) return null;
  const row = db.prepare('SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL').get(hashKey(presented));
  if (!row) return null;
  const nowMs = Date.now();
  const lastMs = row.last_used_at ? Date.parse(row.last_used_at) : 0;
  if (nowMs - lastMs > TOUCH_THROTTLE_MS) {
    db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(new Date(nowMs).toISOString(), row.id);
  }
  return row;
}
