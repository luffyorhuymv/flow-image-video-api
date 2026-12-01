const SCENE_HEADING = /^\s*(?:scene|shot|cảnh)\s*#?\s*(\d+|[ivxlcdm]+)\s*[:\-–—.]?\s*(.*)$/i;
const NUMBERED_LINE = /^\s*(?:\d+[.)]|[-*•])\s+(.+)$/;

function cleanText(value) {
  return String(value || '').replace(/\r\n/g, '\n').trim();
}

function titleFromText(text, fallback) {
  const first = cleanText(text).split('\n')[0].replace(/\s+/g, ' ');
  return (first || fallback).slice(0, 80);
}

export function parseStoryboardStructured(script) {
  const text = cleanText(script);
  if (!text) return { scenes: [], warnings: ['Script is empty.'] };

  const warnings = [];
  const chunks = [];
  let current = null;

  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const heading = trimmed.match(SCENE_HEADING);
    if (heading) {
      if (current) chunks.push(current);
      const title = `Scene ${heading[1]}${heading[2] ? `: ${heading[2].trim()}` : ''}`;
      current = { title, body: heading[2] || '' };
      continue;
    }
    const numbered = trimmed.match(NUMBERED_LINE);
    if (!current && numbered) {
      if (chunks.length || text.split('\n').every((l) => NUMBERED_LINE.test(l.trim()) || !l.trim())) {
        current = { title: titleFromText(numbered[1], `Scene ${chunks.length + 1}`), body: numbered[1] };
        chunks.push(current);
        current = null;
        continue;
      }
    }
    if (!current) current = { title: '', body: '' };
    current.body += (current.body ? '\n' : '') + trimmed;
  }
  if (current) chunks.push(current);

  let scenes = chunks.map((chunk, index) => {
    const body = cleanText(chunk.body || chunk.title);
    return {
      idx: index + 1,
      title: titleFromText(chunk.title || body, `Scene ${index + 1}`),
      script_text: body,
      image_prompt: body,
      video_prompt: body,
      duration: null,
      enabled: true,
      references: []
    };
  }).filter((scene) => scene.script_text);

  if (scenes.length <= 1) {
    scenes = text
      .split(/\n\s*\n+/)
      .map((part) => cleanText(part))
      .filter(Boolean)
      .map((part, index) => ({
        idx: index + 1,
        title: titleFromText(part, `Scene ${index + 1}`),
        script_text: part,
        image_prompt: part,
        video_prompt: part,
        duration: null,
        enabled: true,
        references: []
      }));
  }

  if (scenes.length > 20) {
    warnings.push('Storyboard is limited to 20 scenes; extra scenes were dropped.');
    scenes = scenes.slice(0, 20).map((scene, index) => ({ ...scene, idx: index + 1 }));
  }

  if (!scenes.length) warnings.push('No scenes could be parsed. Add one scene per line, numbered lines, or blank-line-separated paragraphs.');
  return { scenes, warnings };
}

export function hasLlmConfig(env = process.env) {
  return Boolean(env.GFLOW_CLI_LLM_API_KEY || env.GFLOW_CLI_LLM_BASE_URL);
}

export function llmModel(env = process.env) {
  return env.STUDIO_LLM_MODEL || env.GFLOW_CLI_LLM_MODEL || 'gpt-4o-mini';
}

export function buildStoryboardLlmPrompt(script) {
  return [
    'Split this script into at most 20 production scenes.',
    'Return ONLY JSON with {"scenes":[{"title":"","script_text":"","image_prompt":"","video_prompt":"","duration":null}]}.',
    'Keep prompts concise and visually explicit. Durations must be 3-10 or null.',
    '',
    cleanText(script)
  ].join('\n');
}
