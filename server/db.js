import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import path from 'path';

export function createDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      default_settings_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT
    );

    CREATE TABLE IF NOT EXISTS workspace_flow_projects (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      profile TEXT NOT NULL,
      flow_project_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, profile)
    );

    CREATE TABLE IF NOT EXISTS prompt_templates (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      mode TEXT,
      input_json TEXT NOT NULL DEFAULT '{}',
      settings_json TEXT NOT NULL DEFAULT '{}',
      idempotency_key TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      error TEXT
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_idempotency
      ON runs(workspace_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS scenes (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      idx INTEGER NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      script_text TEXT NOT NULL DEFAULT '',
      image_prompt TEXT NOT NULL DEFAULT '',
      video_prompt TEXT NOT NULL DEFAULT '',
      duration INTEGER,
      status TEXT NOT NULL DEFAULT 'draft',
      selected_image_asset_id TEXT,
      video_asset_id TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scene_assets (
      scene_id TEXT NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
      asset_id TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'reference',
      created_at TEXT NOT NULL,
      PRIMARY KEY (scene_id, asset_id, role)
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
      run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
      scene_id TEXT REFERENCES scenes(id) ON DELETE SET NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      result_json TEXT,
      out_dir TEXT NOT NULL,
      exit_code INTEGER,
      error TEXT,
      stdout_tail TEXT NOT NULL DEFAULT '',
      stderr_tail TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_run ON jobs(run_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, created_at);

    CREATE TABLE IF NOT EXISTS assets (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      origin TEXT NOT NULL,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]',
      path TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      width INTEGER,
      height INTEGER,
      duration REAL,
      media_id TEXT,
      flow_project_id TEXT,
      run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
      job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
      scene_id TEXT REFERENCES scenes(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_assets_workspace ON assets(workspace_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_assets_run ON assets(run_id, created_at);

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      key_prefix TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at TEXT
    );

    CREATE TABLE IF NOT EXISTS profile_settings (
      profile TEXT PRIMARY KEY,
      proxy TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS account_state (
      profile TEXT PRIMARY KEY,
      blocked_until TEXT,
      block_reason TEXT NOT NULL DEFAULT '',
      next_ok_at TEXT,
      block_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `);
  // Columns added after initial deploys — SQLite has no ADD COLUMN IF NOT EXISTS.
  for (const ddl of [
    'ALTER TABLE account_state ADD COLUMN next_ok_at TEXT',
    'ALTER TABLE account_state ADD COLUMN block_count INTEGER NOT NULL DEFAULT 0'
  ]) {
    try { db.exec(ddl); } catch { /* column already present */ }
  }
  return db;
}

export function rowToJson(row, jsonFields = []) {
  if (!row) return null;
  const out = { ...row };
  for (const field of jsonFields) {
    try {
      out[field] = out[field] ? JSON.parse(out[field]) : (field.endsWith('_json') ? {} : null);
    } catch {
      out[field] = null;
    }
  }
  return out;
}
