const $ = (id) => document.getElementById(id);
const state = {
  token: localStorage.getItem('gflow-ui-token') || '',
  workspace: null,
  workspaces: [],
  profiles: [],
  assets: [],
  templates: [],
  runs: [],
  selectedRun: null,
  selectedAsset: null,
  selectedJob: null,
  selectedRefs: new Set(),
  parsedScenes: [],
  composer: 'generate',
  health: null,
  keys: [],
  rfb: null,
  loginPoll: null
};

const IMAGE_MODELS = ['nano2', 'nano21', 'nano-pro', 'nano2-lite', 'image4'];
const VIDEO_MODELS = ['omni-1.2-flash', 'omni-flash', 'omni-1.2', 'veo-lite', 'veo-fast', 'veo-quality', 'veo-lite-lp'];
const CREDIT_MODES = new Set(['video-t2v', 'video-i2v', 'video-r2v']);

function esc(value = '') {
  return String(value).replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
}

function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(el._timer);
  el._timer = setTimeout(() => { el.hidden = true; }, 3200);
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (!(options.body instanceof FormData)) headers['Content-Type'] = 'application/json';
  if (state.token) headers['x-api-key'] = state.token;
  const response = await fetch(path, { ...options, headers });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401) $('authNotice').hidden = false;
    throw new Error(data?.error?.message || `Yêu cầu thất bại: ${response.status}`);
  }
  $('authNotice').hidden = true;
  return data;
}

const STATUS_LABELS = {
  draft: 'nháp', queued: 'đang chờ', running: 'đang chạy', success: 'thành công',
  partial: 'một phần', failed: 'lỗi', timeout: 'quá giờ', awaiting_review: 'chờ duyệt',
  image_queued: 'chờ ảnh', image_running: 'đang tạo ảnh', image_done: 'ảnh xong',
  video_queued: 'chờ video', video_running: 'đang tạo video', video_done: 'video xong',
  assembling: 'đang ghép', stopped: 'đã dừng', skipped: 'bỏ qua', interrupted: 'gián đoạn'
};
const TYPE_LABELS = {
  generation: 'tạo media', storyboard: 'kịch bản',
  'image-t2i': 'Chữ → Ảnh', 'image-i2i': 'Ảnh → Ảnh',
  'video-t2v': 'Chữ → Video', 'video-i2v': 'Ảnh → Video', 'video-r2v': 'Tham chiếu → Video',
  'image-upscale': 'Upscale ảnh', 'video-upscale': 'Upscale video',
  'video-edit': 'Sửa video', 'video-extend': 'Nối video',
  'video-captions': 'Gắn captions', 'video-assemble': 'Ghép video'
};
const ORIGIN_LABELS = { upload: 'tải lên', generated: 'đã tạo', processed: 'đã xử lý' };

function statusPill(status) {
  const key = status || 'draft';
  return `<span class="status status-${esc(key)}">${esc(STATUS_LABELS[key] || key)}</span>`;
}

function typeLabel(type) {
  return TYPE_LABELS[type] || type || '—';
}

function originLabel(origin) {
  return ORIGIN_LABELS[origin] || origin || '—';
}

function fillSelect(select, values, selected) {
  select.innerHTML = values.map((v) => `<option value="${esc(v)}" ${v === selected ? 'selected' : ''}>${esc(v)}</option>`).join('');
}

async function loadHealth() {
  try {
    const health = await api('/api/health');
    state.health = health;
    const pill = $('healthPill');
    pill.className = `pill ${health.ok ? 'pill-ok' : 'pill-bad'}`;
    pill.textContent = health.ok ? `gflow ${health.gflowVersion}` : 'gflow không khả dụng';
  } catch {
    $('healthPill').className = 'pill pill-bad';
    $('healthPill').textContent = 'API bị khóa/ngoại tuyến';
  }
}

async function loadProfiles() {
  try {
    const data = await api('/api/profiles');
    state.profiles = data.profiles || [];
    const names = state.profiles.map((p) => p.name || p.profile || p).filter(Boolean);
    const old = localStorage.getItem('gflow-profile') || names[0];
    $('profileSelect').innerHTML = names.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join('');
    if (names.includes(old)) $('profileSelect').value = old;
    renderAccounts();
  } catch (error) {
    toast(error.message);
  }
}

async function loadWorkspaces() {
  const data = await api('/api/workspaces');
  state.workspaces = data.workspaces || [];
  if (!state.workspace && state.workspaces.length) state.workspace = state.workspaces[0];
  if (state.workspace) {
    const fresh = state.workspaces.find((w) => w.id === state.workspace.id);
    state.workspace = fresh || null;
  }
  renderWorkspaces();
  if (state.workspace) await Promise.all([loadAssets(), loadTemplates(), loadRuns()]);
}

async function ensureWorkspace() {
  if (state.workspace) return state.workspace;
  const data = await api('/api/workspaces', { method: 'POST', body: JSON.stringify({ name: 'Studio mặc định' }) });
  state.workspace = data.workspace;
  await loadWorkspaces();
  return state.workspace;
}

async function loadAssets() {
  if (!state.workspace) return;
  const data = await api(`/api/workspaces/${state.workspace.id}/assets`);
  state.assets = data.assets || [];
  renderAssets();
  renderRefPicker();
}

async function loadTemplates() {
  if (!state.workspace) return;
  const data = await api(`/api/workspaces/${state.workspace.id}/templates`);
  state.templates = data.templates || [];
  renderTemplates();
}

async function loadRuns(selectLatest = false) {
  if (!state.workspace) return;
  const data = await api(`/api/runs?workspaceId=${encodeURIComponent(state.workspace.id)}`);
  state.runs = data.runs || [];
  renderRuns();
  if (selectLatest && state.runs[0]) await selectRun(state.runs[0].id);
  else if (state.selectedRun) await selectRun(state.selectedRun.id, true).catch(() => {});
}

function renderWorkspaces() {
  $('workspaceList').innerHTML = state.workspaces.map((ws) => `
    <button type="button" class="workspace-item ${ws.id === state.workspace?.id ? 'is-active' : ''}" data-workspace="${ws.id}">
      <div class="item-title"><span>${esc(ws.name)}</span><span>${ws.asset_count || 0}</span></div>
      <div class="item-sub">${ws.run_count || 0} lượt chạy</div>
    </button>`).join('') || '<div class="empty">Chưa có workspace.</div>';
}

function assetThumb(asset) {
  return asset.kind === 'video'
    ? `<video src="${asset.url}" muted playsinline preload="metadata"></video>`
    : `<img src="${asset.url}" alt="${esc(asset.name)}" loading="lazy">`;
}

function renderAssets() {
  $('assetGrid').innerHTML = state.assets.map((asset) => `
    <button type="button" class="asset-card ${state.selectedAsset?.id === asset.id ? 'is-selected' : ''}" data-asset="${asset.id}" title="${esc(asset.name)}">
      ${assetThumb(asset)}<span class="asset-name">${esc(asset.name)}</span>
    </button>`).join('') || '<div class="empty">Chưa có asset tải lên hoặc tạo ra.</div>';
}

function renderTemplates() {
  $('templateList').innerHTML = state.templates.map((tpl) => `
    <button type="button" class="template-item" data-template="${tpl.id}">
      <div class="item-title">${esc(tpl.name)}</div><div class="item-sub">${esc(tpl.body.slice(0, 90))}</div>
    </button>`).join('') || '<div class="empty">Chưa có mẫu prompt.</div>';
}

function renderRefPicker() {
  const images = state.assets.filter((a) => a.kind === 'image');
  $('refPicker').innerHTML = images.map((asset) => `
    <label class="ref-choice" title="${esc(asset.name)}"><img src="${asset.url}" alt=""><input type="checkbox" value="${asset.id}" ${state.selectedRefs.has(asset.id) ? 'checked' : ''}></label>
  `).join('') || '<span class="hint">Chưa có ảnh tham chiếu.</span>';
}

function selectedRefValues() {
  return [...state.selectedRefs];
}

function currentModeFields() {
  const mode = $('generationMode').value;
  const isVideo = mode.startsWith('video-');
  document.querySelectorAll('.video-only').forEach((el) => { el.style.display = isVideo ? '' : 'none'; });
  $('creditAckWrap').hidden = !CREDIT_MODES.has(mode);
  $('genAspect').innerHTML = isVideo
    ? '<option value="16:9">16:9</option><option value="9:16">9:16</option>'
    : '<option value="16:9">16:9</option><option value="9:16">9:16</option><option value="1:1">1:1</option><option value="4:3">4:3</option><option value="3:4">3:4</option>';
  fillSelect($('genModel'), isVideo ? VIDEO_MODELS : IMAGE_MODELS, isVideo ? 'omni-1.2-flash' : 'nano2');
}

async function createGenerationRun() {
  await ensureWorkspace();
  const mode = $('generationMode').value;
  const prompts = $('genPrompt').value.split('\n').map((s) => s.trim()).filter(Boolean);
  const refs = selectedRefValues();
  const input = {
    mode,
    prompt: prompts[0] || '',
    prompts,
    model: $('genModel').value,
    aspect: $('genAspect').value,
    count: Number($('genCount').value || 1),
    duration: $('genDuration').value || null,
    resolution: $('genResolution').value || null,
    maxCredits: $('genMaxCredits').value === '' ? null : Number($('genMaxCredits').value),
    refs,
    initialFrame: mode === 'video-i2v' ? refs[0] : undefined,
    endFrame: mode === 'video-i2v' ? refs[1] : undefined
  };
  if (mode === 'video-i2v') input.refs = [];
  const settings = { profile: $('profileSelect').value };
  if (CREDIT_MODES.has(mode) && !$('creditAck').checked) {
    $('composerError').textContent = 'Hãy xác nhận cảnh báo credits trước.';
    return;
  }
  $('composerError').textContent = '';
  const data = await api('/api/runs', { method: 'POST', body: JSON.stringify({ workspaceId: state.workspace.id, kind: 'generation', input, settings, idempotencyKey: crypto.randomUUID() }) });
  toast('Đã tạo run và đưa vào hàng đợi.');
  await loadRuns();
  await selectRun(data.run.id);
}

function renderSceneEditor() {
  $('sceneEditor').innerHTML = state.parsedScenes.map((scene, i) => `
    <article class="scene-card" data-scene-index="${i}">
      <div class="scene-head"><input type="checkbox" data-scene-enabled ${scene.enabled !== false ? 'checked' : ''}><strong>${i + 1}. ${esc(scene.title || `Cảnh ${i + 1}`)}</strong><input data-scene-title value="${esc(scene.title || '')}" aria-label="Tên cảnh"></div>
      <div class="scene-fields">
        <label>Prompt ảnh<textarea data-scene-image>${esc(scene.image_prompt || scene.script_text || '')}</textarea></label>
        <label>Prompt video<textarea data-scene-video>${esc(scene.video_prompt || scene.script_text || '')}</textarea></label>
        <label>Thời lượng<input data-scene-duration type="number" min="3" max="15" value="${scene.duration || ''}" placeholder="tự động"></label>
      </div>
    </article>`).join('') || '<div class="empty">Tách kịch bản để chỉnh các cảnh.</div>';
}

function collectScenes() {
  return [...document.querySelectorAll('[data-scene-index]')].map((card, index) => ({
    idx: index + 1,
    title: card.querySelector('[data-scene-title]').value.trim(),
    script_text: state.parsedScenes[index]?.script_text || '',
    image_prompt: card.querySelector('[data-scene-image]').value.trim(),
    video_prompt: card.querySelector('[data-scene-video]').value.trim(),
    duration: card.querySelector('[data-scene-duration]').value || null,
    enabled: card.querySelector('[data-scene-enabled]').checked,
    references: []
  })).filter((scene) => scene.enabled && (scene.image_prompt || scene.video_prompt));
}

async function parseStoryboard(mode) {
  const script = $('scriptInput').value.trim();
  if (!script) return toast('Hãy dán kịch bản trước.');
  $('parseStatus').textContent = 'Đang tách cảnh…';
  try {
    const data = await api('/api/storyboard/parse', { method: 'POST', body: JSON.stringify({ script, mode }) });
    state.parsedScenes = data.scenes || [];
    renderSceneEditor();
    $('parseStatus').textContent = `${state.parsedScenes.length} cảnh${data.warnings?.length ? ` • ${data.warnings.join(' ')}` : ''}`;
  } catch (error) {
    $('parseStatus').textContent = error.message;
  }
}

async function createStoryboardRun() {
  await ensureWorkspace();
  const scenes = collectScenes();
  if (!scenes.length) return toast('Không có cảnh nào được bật.');
  if (!$('storyCreditAck').checked) return toast('Hãy xác nhận cảnh báo credits của giai đoạn video.');
  const input = {
    mode: 'storyboard',
    storyboardMode: $('storyboardMode').value,
    scenes,
    imageModel: $('storyImageModel').value,
    videoModel: $('storyVideoModel').value,
    aspect: $('storyAspect').value,
    imageCount: Number($('storyImageCount').value || 1),
    maxCredits: $('storyMaxCredits').value === '' ? null : Number($('storyMaxCredits').value)
  };
  const settings = { profile: $('profileSelect').value, aspect: input.aspect };
  const data = await api('/api/runs', { method: 'POST', body: JSON.stringify({ workspaceId: state.workspace.id, kind: 'storyboard', input, settings, idempotencyKey: crypto.randomUUID() }) });
  await api(`/api/runs/${data.run.id}/submit`, { method: 'POST', body: '{}' });
  toast('Đã đưa giai đoạn ảnh vào hàng đợi.');
  await loadRuns();
  await selectRun(data.run.id);
}

function renderRuns() {
  $('runsList').innerHTML = state.runs.map((run) => `
    <button type="button" class="run-item ${state.selectedRun?.id === run.id ? 'is-active' : ''}" data-run="${run.id}">
      <div class="item-title"><span>${esc(typeLabel(run.kind))} ${statusPill(run.status)}</span><span class="item-sub">${new Date(run.created_at).toLocaleTimeString('vi-VN')}</span></div>
      <div class="item-sub">${esc(typeLabel(run.mode || ''))} • ${esc(run.id.slice(0, 8))}</div>
    </button>`).join('') || '<div class="empty">Chưa có run nào.</div>';
}

async function selectRun(id, silent = false) {
  const data = await api(`/api/runs/${id}`);
  state.selectedRun = data.run;
  renderRuns();
  renderRunDetail(data.run);
  if (!silent) $('runDetail').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function renderRunDetail(run) {
  const controls = [];
  if (run.status === 'awaiting_review') controls.push('<button class="button button-primary" data-run-action="continue">Tiếp tục tạo video</button>');
  if (['queued', 'running', 'awaiting_review'].includes(run.status)) controls.push('<button class="button button-danger" data-run-action="stop">Dừng job đang chờ</button>');
  if (run.scenes?.some((s) => s.videos?.length)) controls.push('<button class="button button-secondary" data-run-action="assemble">Ghép các cảnh thành công</button>');

  const scenesHtml = (run.scenes || []).map((scene) => `
    <section class="scene-output">
      <div class="item-title"><span>${scene.idx}. ${esc(scene.title)}</span>${statusPill(scene.status)}</div>
      ${scene.error ? `<p class="form-error">${esc(scene.error)}</p>` : ''}
      <div class="media-grid">${(scene.images || []).map((a) => mediaCard(a, scene)).join('')}${(scene.videos || []).map((a) => mediaCard(a, scene)).join('')}</div>
    </section>`).join('');

  const jobsHtml = (run.jobs || []).map((job) => `
    <button type="button" class="queue-item" data-job="${job.id}"><div class="item-title"><span>${esc(typeLabel(job.type))}</span>${statusPill(job.status)}</div><div class="item-sub">${esc(job.id)} ${job.error ? `• ${esc(job.error)}` : ''}${job.waitReason ? ` • ⏱ ${esc(job.waitReason)}` : ''}</div></button>`).join('');

  $('runDetail').innerHTML = `
    <div class="item-title"><span>Run ${esc(run.id.slice(0, 8))}</span>${statusPill(run.status)}</div>
    <div class="item-sub">${esc(typeLabel(run.kind))} • ${new Date(run.created_at).toLocaleString('vi-VN')}</div>
    <div class="action-row">${controls.join('')}</div>
    ${scenesHtml || ''}
    <h3 style="margin-top:14px">Các job</h3>${jobsHtml || '<div class="empty">Chưa có job.</div>'}`;
}

function mediaCard(asset, scene = null) {
  const select = scene && asset.kind === 'image' ? `<button class="mini-btn" data-select-image="${scene.id}:${asset.id}">Chọn</button>` : '';
  return `<div class="media-card"><button type="button" class="asset-card" data-asset="${asset.id}">${assetThumb(asset)}<span class="asset-name">${esc(asset.name)}</span></button><div class="media-actions">${select}</div></div>`;
}

async function loadQueue() {
  try {
    const data = await api('/api/jobs');
    $('queueList').innerHTML = (data.jobs || []).slice(0, 12).map((job) => `
      <button type="button" class="queue-item" data-job="${job.id}"><div class="item-title"><span>${esc(typeLabel(job.type))}</span>${statusPill(job.status)}</div><div class="item-sub">${esc(job.id.slice(0, 8))} ${job.error ? `• ${esc(job.error)}` : ''}${job.waitReason ? ` • ⏱ ${esc(job.waitReason)}` : ''}</div></button>`).join('') || '<div class="empty">Hàng đợi trống.</div>';
  } catch {}
}

function renderInspector() {
  const box = $('inspector');
  const asset = state.selectedAsset;
  const job = state.selectedJob;
  if (asset) {
    box.innerHTML = `
      ${asset.kind === 'video' ? `<video class="preview-media" src="${asset.url}" controls playsinline></video>` : `<img class="preview-media" src="${asset.url}" alt="${esc(asset.name)}">`}
      <ul class="meta-list"><li>Tên<code>${esc(asset.name)}</code></li><li>Loại<code>${esc(asset.kind)} / ${esc(originLabel(asset.origin))}</code></li><li>Media ID<code>${esc(asset.media_id || '—')}</code></li><li>Project<code>${esc(asset.flow_project_id || '—')}</code></li><li>Dung lượng<code>${Math.round((asset.size || 0) / 1024)} KB</code></li></ul>
      <div class="inspector-actions">
        ${asset.kind === 'image' ? `<select id="imageScale"><option value="2k">Upscale 2K</option><option value="4k">Upscale 4K (Ultra)</option></select><button class="button button-secondary" data-asset-action="upscale-image">Upscale ảnh</button>` : ''}
        ${asset.kind === 'video' ? `<select id="videoScale"><option value="1080p">1080p</option><option value="720p">720p</option><option value="270p">270p GIF</option><option value="4k">4K (Ultra)</option></select><button class="button button-secondary" data-asset-action="upscale-video">Upscale/xuất video</button><textarea id="videoActionPrompt" rows="3" placeholder="Prompt sửa/nối video"></textarea><button class="button button-secondary" data-asset-action="edit-video">Sửa video</button><button class="button button-secondary" data-asset-action="extend-video">Nối video</button><button class="button button-secondary" data-asset-action="captions">Gắn captions (local)</button>` : ''}
      </div>`;
    return;
  }
  if (job) {
    box.innerHTML = `
      <div class="item-title"><span>${esc(typeLabel(job.type))}</span>${statusPill(job.status)}</div>
      <ul class="meta-list"><li>Job<code>${esc(job.id)}</code></li><li>Run<code>${esc(job.runId || '—')}</code></li><li>Mã thoát<code>${job.exitCode ?? '—'}</code></li></ul>
      ${job.error ? `<p class="form-error">${esc(job.error)}</p>` : ''}
      <div class="media-grid">${(job.files || []).map((f) => `<div class="media-card">${f.kind === 'video' ? `<video src="${f.url}" controls></video>` : `<img src="${f.url}" alt="">`}<span class="asset-name">${esc(f.name)}</span></div>`).join('')}</div>
      <h3>stdout</h3><pre class="job-log">${esc(job.stdoutTail || '')}</pre><h3>stderr</h3><pre class="job-log">${esc(job.stderrTail || '')}</pre>`;
    return;
  }
  box.innerHTML = '<div class="empty"><h3>Chưa chọn gì</h3><p>Chọn một asset hoặc job để xem chi tiết.</p></div>';
}

async function inspectAsset(id) {
  state.selectedJob = null;
  state.selectedAsset = state.assets.find((a) => a.id === id) || null;
  if (!state.selectedAsset) {
    const run = state.selectedRun;
    state.selectedAsset = run?.scenes?.flatMap((s) => [...(s.images || []), ...(s.videos || [])]).find((a) => a.id === id) || null;
  }
  renderAssets();
  renderInspector();
}

async function inspectJob(id) {
  const data = await api(`/api/jobs/${id}`);
  state.selectedAsset = null;
  state.selectedJob = data.job;
  renderInspector();
}

async function assetAction(action) {
  const asset = state.selectedAsset;
  if (!asset) return;
  const settings = {};
  if (action === 'upscale-image') settings.scale = $('imageScale')?.value;
  if (action === 'upscale-video') settings.scale = $('videoScale')?.value;
  if (action === 'edit-video' || action === 'extend-video') settings.prompt = $('videoActionPrompt')?.value.trim();
  const creditActions = new Set(['upscale-video', 'edit-video', 'extend-video']);
  const credit = creditActions.has(action) || settings.scale === '4k';
  if (credit && !confirm('Thao tác này có thể tiêu Flow/Veo credits. Tiếp tục?')) return;
  const data = await api(`/api/assets/${asset.id}/actions`, {
    method: 'POST',
    body: JSON.stringify({ action, profile: $('profileSelect').value, acknowledgeCredits: true, settings })
  });
  state.selectedJob = data.job;
  state.selectedAsset = null;
  renderInspector();
  await loadQueue();
}

function renderAccounts() {
  $('accountList').innerHTML = state.profiles.map((p) => {
    const name = p.name || p.profile || '';
    const signed = Boolean(p.cookies_present);
    const rot = p.rotation || {};
    let rotLine = '';
    if (rot.blocked_until) {
      const mins = Math.max(1, Math.round((Date.parse(rot.blocked_until) - Date.now()) / 60000));
      rotLine = `<div class="account-email" style="color:var(--red)">tạm khóa ${mins}p nữa (rate limit) — <a href="#" data-unblock="${esc(name)}">mở lại</a></div>`;
    } else if (signed && typeof rot.recent_hourly_jobs === 'number') {
      rotLine = `<div class="account-email">${rot.recent_hourly_jobs}/${rot.hourly_cap} job trong giờ qua</div>`;
    }
    return `<div class="account-item">
      <div class="item-title"><span><span class="dot ${signed && !rot.blocked_until ? 'dot-ok' : 'dot-bad'}"></span>${esc(name)}${p.is_default ? ' <span class="item-sub">mặc định</span>' : ''}</span></div>
      <div class="account-email">${esc(p.google_account || (signed ? 'đã có session' : 'chưa đăng nhập'))}</div>
      <div class="account-email">proxy: ${esc(p.proxy || 'không')} — <a href="#" data-proxy-edit="${esc(name)}">sửa</a></div>
      ${rotLine}
    </div>`;
  }).join('') || '<div class="empty">Chưa có tài khoản nào.</div>';
  $('accountList').querySelectorAll('[data-proxy-edit]').forEach((link) => {
    link.addEventListener('click', async (event) => {
      event.preventDefault();
      const name = link.dataset.proxyEdit;
      const current = state.profiles.find((x) => (x.name || x.profile) === name)?.proxy || '';
      const value = prompt(`Proxy cho "${name}" (http://host:port hoặc socks5://host:port, KHÔNG user:pass — proxy có password không load được Flow). Để trống = xoá:`, current);
      if (value === null) return;
      try {
        await api(`/api/profiles/${encodeURIComponent(name)}/proxy`, { method: 'PUT', body: JSON.stringify({ proxy: value.trim() }) });
        toast('Đã lưu proxy.');
        await loadProfiles();
      } catch (error) { toast(error.message); }
    });
  });
  $('accountList').querySelectorAll('[data-unblock]').forEach((link) => {
    link.addEventListener('click', async (event) => {
      event.preventDefault();
      try {
        await api(`/api/profiles/${encodeURIComponent(link.dataset.unblock)}/unblock`, { method: 'POST' });
        await loadProfiles();
      } catch (error) { toast(error.message); }
    });
  });
}

function closeLoginModal() {
  $('loginModal').hidden = true;
  if (state.rfb) {
    try { state.rfb.disconnect(); } catch {}
    state.rfb = null;
  }
  clearInterval(state.loginPoll);
  state.loginPoll = null;
}

async function connectVnc() {
  const screen = $('novncScreen');
  try {
    const { default: RFB } = await import('/novnc/core/rfb.js');
    if ($('loginModal').hidden) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const url = `${proto}://${location.host}/ws/vnc?token=${encodeURIComponent(state.token)}`;
    if (state.rfb) { try { state.rfb.disconnect(); } catch {} }
    state.rfb = new RFB(screen, url, {});
    state.rfb.scaleViewport = true;
    state.rfb.addEventListener('clipboard', (event) => {
      const text = event?.detail?.text;
      if (typeof text === 'string' && text) $('vncClipInput').value = text;
    });
    state.rfb.addEventListener('connect', () => {
      state.vncRetries = 0;
      $('loginStatus').textContent = 'Đã kết nối — đăng nhập Google trong màn hình bên dưới.';
      const empty = $('novncEmpty'); if (empty) empty.remove();
    });
    state.rfb.addEventListener('disconnect', () => {
      if ($('loginModal').hidden) return;
      // x11vnc needs a few seconds to come up after the session starts, and
      // wifi/tailnet blips happen — retry instead of giving up immediately.
      state.vncRetries = (state.vncRetries || 0) + 1;
      if (state.vncRetries <= 10) {
        $('loginStatus').textContent = `Đang kết nối lại màn hình xa… (lần ${state.vncRetries})`;
        setTimeout(() => { if (!$('loginModal').hidden) connectVnc(); }, 2000);
      } else {
        $('loginStatus').textContent = 'Mất kết nối màn hình xa. Đóng hộp này rồi bấm Thêm lại để nối lại phiên.';
      }
    });
  } catch (error) {
    $('loginStatus').textContent = `Không tải được noVNC: ${error.message}`;
  }
}

function pollLoginStatus() {
  clearInterval(state.loginPoll);
  state.loginPoll = setInterval(async () => {
    try {
      const status = await api('/api/profiles/login-remote/status');
      if (status.state === 'done' || status.verified) {
        toast(`Đăng nhập thành công: ${status.profile || ''}`);
        closeLoginModal();
        await loadProfiles();
      } else if (status.state === 'expired') {
        $('loginStatus').textContent = 'Phiên hết hạn sau 10 phút. Thử lại.';
      } else if (status.state === 'failed') {
        $('loginStatus').textContent = 'Phiên đã bị huỷ.';
      } else if (status.state === 'ready' && $('loginStatus').textContent === '') {
        $('loginStatus').textContent = `Phiên còn ~${status.expiresInSec}s.`;
      }
    } catch {}
  }, 5000);
}

async function openLoginModal() {
  $('loginModal').hidden = false;
  $('loginStatus').textContent = '';
  await connectVnc();
  pollLoginStatus();
}

async function startAddAccount() {
  const status = await api('/api/profiles/login-remote/status').catch(() => null);
  if (status?.state === 'ready') {
    await openLoginModal();
    return;
  }
  const name = prompt('Tên profile mới (chữ, số, gạch ngang):');
  if (!name || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name.trim())) {
    if (name) toast('Tên không hợp lệ.');
    return;
  }
  if (state.health?.remoteLogin?.ok) {
    await api('/api/profiles/login-remote', { method: 'POST', body: JSON.stringify({ profile: name.trim() }) });
    await openLoginModal();
  } else {
    await api('/api/profiles/login', { method: 'POST', body: JSON.stringify({ profile: name.trim() }) });
    toast('Chrome đã mở trên máy server — hoàn tất sign-in rồi bấm lại danh sách.');
    setTimeout(() => loadProfiles(), 15000);
  }
}

async function loadKeys() {
  try {
    const data = await api('/api/keys');
    state.keys = data.keys || [];
    $('keysPanel').hidden = false;
    renderKeys();
  } catch (error) {
    if (/master/i.test(error.message)) $('keysPanel').hidden = true;
  }
}

function renderKeys() {
  $('keyList').innerHTML = (state.keys || []).map((key) => `
    <div class="key-item ${key.revoked_at ? 'revoked' : ''}">
      <div class="item-title"><span>${esc(key.name)} <code class="item-sub">${esc(key.key_prefix)}…</code></span>
      ${key.revoked_at ? '<span class="item-sub">đã thu hồi</span>' : `<button class="mini-btn" type="button" data-revoke-key="${key.id}">Thu hồi</button>`}</div>
      <div class="key-meta">tạo ${new Date(key.created_at).toLocaleDateString('vi-VN')}${key.last_used_at ? ` • dùng cuối ${new Date(key.last_used_at).toLocaleString('vi-VN')}` : ' • chưa dùng'}</div>
    </div>`).join('') || '<div class="empty">Chưa có key nào.</div>';
}

function bindEvents() {
  $('tokenForm').addEventListener('submit', (e) => {
    e.preventDefault();
    state.token = $('tokenInput').value.trim();
    localStorage.setItem('gflow-ui-token', state.token);
    initData();
  });
  $('profileSelect').addEventListener('change', () => localStorage.setItem('gflow-profile', $('profileSelect').value));
  $('newWorkspaceBtn').addEventListener('click', () => { $('workspaceForm').hidden = !$('workspaceForm').hidden; $('workspaceName').focus(); });
  $('workspaceForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = await api('/api/workspaces', { method: 'POST', body: JSON.stringify({ name: $('workspaceName').value.trim() }) });
    state.workspace = data.workspace;
    $('workspaceForm').hidden = true;
    await loadWorkspaces();
  });
  document.addEventListener('click', async (e) => {
    const wsBtn = e.target.closest('[data-workspace]');
    if (wsBtn) {
      state.workspace = state.workspaces.find((w) => w.id === wsBtn.dataset.workspace);
      state.selectedRun = null;
      state.selectedRefs.clear();
      renderWorkspaces();
      await Promise.all([loadAssets(), loadTemplates(), loadRuns()]);
    }
    const assetBtn = e.target.closest('[data-asset]');
    if (assetBtn) await inspectAsset(assetBtn.dataset.asset);
    const jobBtn = e.target.closest('[data-job]');
    if (jobBtn) await inspectJob(jobBtn.dataset.job);
    const runBtn = e.target.closest('[data-run]');
    if (runBtn) await selectRun(runBtn.dataset.run);
    const tplBtn = e.target.closest('[data-template]');
    if (tplBtn) {
      const tpl = state.templates.find((t) => t.id === tplBtn.dataset.template);
      if (tpl) $('genPrompt').value = tpl.body;
    }
    const actionBtn = e.target.closest('[data-asset-action]');
    if (actionBtn) await assetAction(actionBtn.dataset.assetAction);
    const runAction = e.target.closest('[data-run-action]');
    if (runAction) {
      const id = state.selectedRun?.id;
      if (!id) return;
      const action = runAction.dataset.runAction;
      if (action === 'assemble') await api(`/api/runs/${id}/assemble`, { method: 'POST', body: '{}' });
      else await api(`/api/runs/${id}/${action}`, { method: 'POST', body: '{}' });
      await selectRun(id, true);
    }
    const selectImage = e.target.closest('[data-select-image]');
    if (selectImage) {
      const [sceneId, assetId] = selectImage.dataset.selectImage.split(':');
      await api(`/api/scenes/${sceneId}/select-image`, { method: 'POST', body: JSON.stringify({ assetId }) });
      if (state.selectedRun) await selectRun(state.selectedRun.id, true);
    }
    const revokeBtn = e.target.closest('[data-revoke-key]');
    if (revokeBtn) {
      const key = (state.keys || []).find((k) => k.id === revokeBtn.dataset.revokeKey);
      if (!key || !confirm(`Thu hồi key "${key.name}"? Máy đang dùng key này sẽ mất quyền ngay.`)) return;
      await api(`/api/keys/${key.id}`, { method: 'DELETE' });
      await loadKeys();
    }
  });
  document.addEventListener('change', (e) => {
    const ref = e.target.closest('.ref-choice input');
    if (ref) ref.checked ? state.selectedRefs.add(ref.value) : state.selectedRefs.delete(ref.value);
  });
  $('assetUpload').addEventListener('change', async () => {
    if (!state.workspace || !$('assetUpload').files.length) return;
    const form = new FormData();
    for (const file of $('assetUpload').files) form.append('files', file);
    await api(`/api/workspaces/${state.workspace.id}/assets`, { method: 'POST', body: form });
    $('assetUpload').value = '';
    await loadAssets();
  });
  $('saveTemplateBtn').addEventListener('click', async () => {
    const body = $('genPrompt').value.trim();
    const name = prompt('Tên mẫu prompt');
    if (!body || !name || !state.workspace) return;
    await api(`/api/workspaces/${state.workspace.id}/templates`, { method: 'POST', body: JSON.stringify({ name, body }) });
    await loadTemplates();
  });
  $('generateTab').addEventListener('click', () => setComposer('generate'));
  $('storyboardTab').addEventListener('click', () => setComposer('storyboard'));
  $('generationMode').addEventListener('change', currentModeFields);
  $('generateBtn').addEventListener('click', () => createGenerationRun().catch((e) => { $('composerError').textContent = e.message; }));
  $('parseStructuredBtn').addEventListener('click', () => parseStoryboard('structured'));
  $('parseAiBtn').addEventListener('click', () => parseStoryboard('ai'));
  $('createStoryboardBtn').addEventListener('click', () => createStoryboardRun().catch((e) => toast(e.message)));
  $('refreshRunsBtn').addEventListener('click', () => loadRuns());
  $('clearSelectionBtn').addEventListener('click', () => { state.selectedAsset = null; state.selectedJob = null; renderAssets(); renderInspector(); });
  $('addAccountBtn').addEventListener('click', () => startAddAccount().catch((e) => toast(e.message)));
  $('loginCloseBtn').addEventListener('click', () => closeLoginModal());
  $('loginFullBtn').addEventListener('click', () => {
    const modal = $('loginModal').querySelector('.modal');
    if (document.fullscreenElement) document.exitFullscreen();
    else modal.requestFullscreen?.();
  });
  $('vncClipBtn').addEventListener('click', () => {
    const text = $('vncClipInput').value;
    if (!text) return;
    if (!state.rfb) { toast('Chưa kết nối màn hình xa.'); return; }
    state.rfb.clipboardPasteFrom(text);
    $('loginStatus').textContent = 'Đã gửi clipboard — click vào màn hình xa rồi Ctrl+V.';
  });
  $('vncTypeBtn').addEventListener('click', async () => {
    const text = $('vncClipInput').value;
    if (!text) return;
    if (!state.rfb) { toast('Chưa kết nối màn hình xa.'); return; }
    $('loginStatus').textContent = 'Đang gõ vào màn hình xa…';
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      let keysym;
      if (cp >= 0x20 && cp <= 0x7e) keysym = cp;
      else keysym = 0x01000000 + cp;
      state.rfb.sendKey(keysym, null);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    $('loginStatus').textContent = 'Đã gõ xong.';
  });
  $('vncClipInput').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); $('vncClipBtn').click(); }
  });
  document.addEventListener('fullscreenchange', () => {
    $('loginFullBtn').textContent = document.fullscreenElement ? 'Thoát full' : 'Toàn màn hình';
    // noVNC rescales on window resize; fullscreen changes the viewport too
    window.dispatchEvent(new Event('resize'));
  });
  $('loginAbortBtn').addEventListener('click', async () => {
    try { await api('/api/profiles/login-remote', { method: 'DELETE' }); } catch {}
    closeLoginModal();
  });
  $('newKeyBtn').addEventListener('click', () => { $('keyForm').hidden = !$('keyForm').hidden; $('keyName').focus(); });
  $('keyForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('keyName').value.trim();
    if (!name) return;
    const data = await api('/api/keys', { method: 'POST', body: JSON.stringify({ name }) });
    $('keyForm').hidden = true;
    $('keyName').value = '';
    $('keyRevealValue').textContent = data.key;
    $('keyReveal').hidden = false;
    await loadKeys();
  });
  $('keyCopyBtn').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('keyRevealValue').textContent);
      toast('Đã copy key.');
    } catch {
      toast('Copy thất bại — hãy copy thủ công.');
    }
  });
}

function setComposer(mode) {
  state.composer = mode;
  $('generateTab').classList.toggle('is-active', mode === 'generate');
  $('storyboardTab').classList.toggle('is-active', mode === 'storyboard');
  $('generatePanel').hidden = mode !== 'generate';
  $('storyboardPanel').hidden = mode !== 'storyboard';
}

async function initData() {
  await loadHealth();
  await loadProfiles();
  await loadWorkspaces();
  await loadQueue();
  await loadKeys();
}

function init() {
  $('tokenInput').value = state.token;
  fillSelect($('storyImageModel'), IMAGE_MODELS, 'nano2');
  fillSelect($('storyVideoModel'), VIDEO_MODELS, 'omni-1.2-flash');
  bindEvents();
  currentModeFields();
  renderSceneEditor();
  renderInspector();
  initData().catch((e) => toast(e.message));
  setInterval(() => { loadQueue(); if (state.workspace) loadRuns(); }, 3500);
}

init();
