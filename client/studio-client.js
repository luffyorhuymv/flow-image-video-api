import fs from 'fs';
import path from 'path';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8789';

function defaultTokenFile() {
  const base = process.env.LOCALAPPDATA || (process.env.HOME ? path.join(process.env.HOME, '.config') : '');
  return base ? path.join(base, 'gflow-studio-ui', 'ui-token.txt') : '';
}

function readTokenFile() {
  try {
    const file = process.env.FLOW_UI_TOKEN_FILE || defaultTokenFile();
    if (!file || !fs.existsSync(file)) return '';
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}
const JOB_TERMINAL = new Set(['success', 'partial', 'failed', 'stopped', 'timeout', 'interrupted', 'skipped']);
const RUN_TERMINAL = new Set(['success', 'partial', 'failed', 'stopped']);
const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm'
};
const EXT_BY_MIME = Object.fromEntries(
  Object.entries(MIME_BY_EXT).filter(([ext]) => ext !== '.jpeg').map(([ext, mime]) => [mime, ext])
);

export class StudioApiError extends Error {
  constructor(message, { status = 0, details = null, body = null } = {}) {
    super(message);
    this.name = 'StudioApiError';
    this.status = status;
    this.details = details;
    this.body = body;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class StudioClient {
  constructor({ baseUrl, token } = {}) {
    this.baseUrl = String(baseUrl || process.env.GFLOW_STUDIO_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.token = token ?? process.env.FLOW_UI_TOKEN ?? readTokenFile();
  }

  authHeaders() {
    return this.token ? { Authorization: `Bearer ${this.token}` } : {};
  }

  async request(method, apiPath, { body, query, form } = {}) {
    const url = new URL(`${this.baseUrl}${apiPath}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
      }
    }
    const init = { method, headers: this.authHeaders() };
    if (form) {
      init.body = form;
    } else if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch(url, init);
    } catch (error) {
      throw new StudioApiError(`Cannot reach gFlow Studio at ${this.baseUrl}: ${error.message}`, { status: 0 });
    }
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!response.ok) {
      throw new StudioApiError(data?.error?.message || `Request failed with HTTP ${response.status}`, {
        status: response.status,
        details: data?.error?.details || null,
        body: data || text
      });
    }
    return data;
  }

  get(apiPath, query) {
    return this.request('GET', apiPath, { query });
  }

  post(apiPath, body) {
    return this.request('POST', apiPath, { body: body ?? {} });
  }

  patch(apiPath, body) {
    return this.request('PATCH', apiPath, { body: body ?? {} });
  }

  delete(apiPath) {
    return this.request('DELETE', apiPath);
  }

  // ---- General ----

  health() {
    return this.get('/api/health');
  }

  models() {
    return this.get('/api/models');
  }

  profiles() {
    return this.get('/api/profiles');
  }

  login(profile) {
    return this.post('/api/profiles/login', { profile });
  }

  // ---- Workspaces ----

  listWorkspaces() {
    return this.get('/api/workspaces');
  }

  createWorkspace({ name, description = '', defaultSettings = {} }) {
    return this.post('/api/workspaces', { name, description, defaultSettings });
  }

  getWorkspace(id) {
    return this.get(`/api/workspaces/${id}`);
  }

  updateWorkspace(id, fields) {
    return this.patch(`/api/workspaces/${id}`, fields);
  }

  archiveWorkspace(id) {
    return this.delete(`/api/workspaces/${id}`);
  }

  // ---- Prompt templates ----

  listTemplates(workspaceId) {
    return this.get(`/api/workspaces/${workspaceId}/templates`);
  }

  createTemplate(workspaceId, { name, body }) {
    return this.post(`/api/workspaces/${workspaceId}/templates`, { name, body });
  }

  updateTemplate(id, fields) {
    return this.patch(`/api/templates/${id}`, fields);
  }

  deleteTemplate(id) {
    return this.delete(`/api/templates/${id}`);
  }

  // ---- Assets ----

  listAssets(workspaceId, { kind } = {}) {
    return this.get(`/api/workspaces/${workspaceId}/assets`, { kind });
  }

  async uploadAssets(workspaceId, filePaths) {
    const files = Array.isArray(filePaths) ? filePaths : [filePaths];
    const form = new FormData();
    for (const filePath of files) {
      const buffer = fs.readFileSync(filePath);
      const name = path.basename(filePath);
      const mime = MIME_BY_EXT[path.extname(name).toLowerCase()] || 'application/octet-stream';
      form.append('files', new Blob([buffer], { type: mime }), name);
    }
    return this.request('POST', `/api/workspaces/${workspaceId}/assets`, { form });
  }

  deleteAsset(id) {
    return this.delete(`/api/assets/${id}`);
  }

  assetFileUrl(id) {
    return `${this.baseUrl}/api/assets/${id}/file`;
  }

  async downloadAsset(id, destPath) {
    const response = await fetch(this.assetFileUrl(id), { headers: this.authHeaders() });
    if (!response.ok) {
      throw new StudioApiError(`Download failed with HTTP ${response.status}`, { status: response.status });
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!path.extname(destPath)) {
      const ext = EXT_BY_MIME[(response.headers.get('content-type') || '').split(';')[0].trim()];
      if (ext) destPath += ext;
    }
    fs.mkdirSync(path.dirname(path.resolve(destPath)), { recursive: true });
    fs.writeFileSync(destPath, buffer);
    return { path: destPath, size: buffer.length };
  }

  // ---- Storyboard ----

  parseStoryboard(script, { mode = 'structured' } = {}) {
    return this.post('/api/storyboard/parse', { script, mode });
  }

  // ---- Runs ----

  createRun({ workspaceId, kind = 'generation', input = {}, settings = {}, idempotencyKey = null, submit = false }) {
    return this.post('/api/runs', { workspaceId, kind, input, settings, idempotencyKey, submit });
  }

  listRuns({ workspaceId } = {}) {
    return this.get('/api/runs', { workspaceId });
  }

  getRun(id) {
    return this.get(`/api/runs/${id}`);
  }

  submitRun(id) {
    return this.post(`/api/runs/${id}/submit`);
  }

  continueRun(id) {
    return this.post(`/api/runs/${id}/continue`);
  }

  stopRun(id) {
    return this.post(`/api/runs/${id}/stop`);
  }

  assembleRun(id) {
    return this.post(`/api/runs/${id}/assemble`);
  }

  // ---- Scenes ----

  updateScene(id, fields) {
    return this.patch(`/api/scenes/${id}`, fields);
  }

  selectSceneImage(id, assetId) {
    return this.post(`/api/scenes/${id}/select-image`, { assetId });
  }

  // ---- Jobs ----

  listJobs() {
    return this.get('/api/jobs');
  }

  getJob(id) {
    return this.get(`/api/jobs/${id}`);
  }

  jobFileUrl(jobId, name) {
    return `${this.baseUrl}/api/jobs/${jobId}/files/${encodeURIComponent(name)}`;
  }

  async downloadJobFile(jobId, name, destPath) {
    const response = await fetch(this.jobFileUrl(jobId, name), { headers: this.authHeaders() });
    if (!response.ok) {
      throw new StudioApiError(`Download failed with HTTP ${response.status}`, { status: response.status });
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    fs.mkdirSync(path.dirname(path.resolve(destPath)), { recursive: true });
    fs.writeFileSync(destPath, buffer);
    return { path: destPath, size: buffer.length };
  }

  // ---- Asset actions (post-processing) ----

  assetAction(id, action, { profile, settings = {}, acknowledgeCredits = false } = {}) {
    return this.post(`/api/assets/${id}/actions`, { action, profile, settings, acknowledgeCredits });
  }

  upscaleImage(id, { profile, scale = '2k', acknowledgeCredits = true } = {}) {
    return this.assetAction(id, 'upscale-image', { profile, settings: { scale }, acknowledgeCredits });
  }

  upscaleVideo(id, { profile, scale, acknowledgeCredits = false } = {}) {
    return this.assetAction(id, 'upscale-video', { profile, settings: { scale }, acknowledgeCredits });
  }

  editVideo(id, { profile, prompt, model = 'omni-1.2', refs = [], maxCredits = null, acknowledgeCredits = false } = {}) {
    return this.assetAction(id, 'edit-video', { profile, settings: { prompt, model, refs, maxCredits }, acknowledgeCredits });
  }

  extendVideo(id, { profile, prompt, duration = null, refs = [], maxCredits = null, acknowledgeCredits = false } = {}) {
    return this.assetAction(id, 'extend-video', { profile, settings: { prompt, duration, refs, maxCredits }, acknowledgeCredits });
  }

  captions(id, { profile, position = 'bottom', language, srt, margin, fontSize, boxOpacity } = {}) {
    return this.assetAction(id, 'captions', { profile, settings: { position, language, srt, margin, fontSize, boxOpacity } });
  }

  assembleClips(id, { profile, assetIds = [] } = {}) {
    return this.assetAction(id, 'assemble', { profile, settings: { assetIds } });
  }

  // ---- High-level helpers ----

  generateImage({ workspaceId, profile, prompt, prompts, model = 'nano2', aspect = '16:9', count = 1, refs = [], idempotencyKey = null }) {
    const mode = refs.length ? 'image-i2i' : 'image-t2i';
    return this.createRun({
      workspaceId,
      kind: 'generation',
      input: { mode, prompt, prompts, model, aspect, count, refs },
      settings: { profile },
      idempotencyKey
    });
  }

  generateVideo({ workspaceId, profile, prompt, prompts, model = 'veo-fast', aspect = '16:9', count = 1, duration = null, resolution = null, maxCredits = null, refs = [], initialFrame = null, endFrame = null, idempotencyKey = null }) {
    const mode = initialFrame ? 'video-i2v' : (refs.length ? 'video-r2v' : 'video-t2v');
    return this.createRun({
      workspaceId,
      kind: 'generation',
      input: { mode, prompt, prompts, model, aspect, count, duration, resolution, maxCredits, refs, initialFrame, endFrame },
      settings: { profile },
      idempotencyKey
    });
  }

  async createStoryboardRun({
    workspaceId,
    profile,
    script = null,
    scenes = null,
    parseMode = 'structured',
    storyboardMode = 'review',
    imageModel = 'nano2',
    videoModel = 'omni-1.2-flash',
    aspect = '16:9',
    imageCount = 1,
    videoDuration = null,
    videoResolution = null,
    maxCredits = null,
    submit = true,
    idempotencyKey = null
  }) {
    let sceneList = scenes;
    if (!sceneList) {
      const parsed = await this.parseStoryboard(script, { mode: parseMode });
      sceneList = parsed.scenes;
    }
    return this.createRun({
      workspaceId,
      kind: 'storyboard',
      input: { scenes: sceneList, storyboardMode, imageModel, videoModel, aspect, imageCount, videoDuration, videoResolution, maxCredits },
      settings: { profile },
      idempotencyKey,
      submit
    });
  }

  async waitForJob(id, { timeoutMs = 10 * 60 * 1000, pollMs = 3000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { job } = await this.getJob(id);
      if (JOB_TERMINAL.has(job.status)) return job;
      if (Date.now() > deadline) {
        throw new StudioApiError(`Timed out waiting for job ${id} (last status: ${job.status})`, { status: 408 });
      }
      await sleep(pollMs);
    }
  }

  async waitForRun(id, { timeoutMs = 60 * 60 * 1000, pollMs = 5000, until = null } = {}) {
    const wanted = new Set(until ? [].concat(until) : []);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { run } = await this.getRun(id);
      if (RUN_TERMINAL.has(run.status) || wanted.has(run.status)) return run;
      if (Date.now() > deadline) {
        throw new StudioApiError(`Timed out waiting for run ${id} (last status: ${run.status})`, { status: 408 });
      }
      await sleep(pollMs);
    }
  }
}

export default StudioClient;
