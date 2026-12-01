export const IMAGE_MODELS = new Set(['nano2', 'nano21', 'nano2.1', 'nano-2.1', 'nano-pro', 'nano2-lite', 'image4', 'imagen4']);
export const VIDEO_MODELS = new Set(['omni-flash', 'omni-1.2-flash', 'omni-1.2', 'veo-lite', 'veo-fast', 'veo-quality', 'veo-lite-lp']);
export const IMAGE_ASPECTS = new Set(['9:16', '16:9', '1:1', '4:3', '3:4']);
export const VIDEO_ASPECTS = new Set(['9:16', '16:9']);
export const RESOLUTIONS = new Set(['360p', '720p']);
export const CREDIT_JOB_TYPES = new Set(['video-t2v', 'video-i2v', 'video-r2v', 'video-edit', 'video-extend', 'video-upscale']);
export const EDIT_MODELS = new Set(['omni-1.2', 'omni-1.2-flash', 'omni-flash']);
export const IMAGE_SCALES = new Set(['2k', '4k']);
export const VIDEO_SCALES = new Set(['4k', '1080p', '720p', '270p']);
export const CAPTION_POSITIONS = new Set(['bottom', 'top', 'middle']);
export const DELOGO_REGIONS = new Set(['bottom-right', 'bottom-left', 'top-right', 'top-left', 'center']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROFILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function validateProfile(value) {
  return typeof value === 'string' && PROFILE_RE.test(value);
}

export function validatePrompt(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 2000;
}

export function intInRange(value, min, max) {
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max;
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0;
}

function intOrZero(value) {
  if (value === null || value === undefined || value === '') return false;
  return positiveInt(value) || Number(value) === 0;
}

function addCommon(args, p, outDir, outputFlag = '--out-dir') {
  if (p.profile) args.push('--profile', p.profile);
  if (p.project) args.push('--project', p.project);
  if (p.projectName) args.push('--project-name', p.projectName);
  if (outDir) args.push(outputFlag, outDir);
  args.push('--json');
  return args;
}

export function jobCostKind(type) {
  return CREDIT_JOB_TYPES.has(type) ? 'credit' : 'local';
}

export function buildJobArgs(job) {
  const p = job.payload || {};
  const outDir = job.outDir;
  switch (job.type) {
    case 'image-t2i':
      return addCommon(['image', 't2i', p.prompt, '--model', p.model, '--aspect', p.aspect, '--count', String(p.count)], p, outDir, '--out');
    case 'image-i2i': {
      const args = ['image', 'i2i', p.prompt, '--model', p.model, '--aspect', p.aspect, '--count', String(p.count)];
      for (const ref of p.refs || []) args.push('--ref', ref);
      return addCommon(args, p, outDir, '--out');
    }
    case 'video-t2v': {
      const args = ['video', 't2v', p.prompt, '--model', p.model, '--aspect', p.aspect, '--count', String(p.count)];
      if (positiveInt(p.duration)) args.push('--duration', String(p.duration));
      if (p.resolution) args.push('--resolution', p.resolution);
      if (intOrZero(p.maxCredits)) args.push('--max-credits', String(p.maxCredits));
      return addCommon(args, p, outDir);
    }
    case 'video-i2v': {
      const args = ['video', 'i2v', '--initial-frame', p.initialFrame, p.prompt, '--model', p.model, '--aspect', p.aspect, '--count', String(p.count)];
      if (p.endFrame) args.splice(4, 0, '--end-frame', p.endFrame);
      if (positiveInt(p.duration)) args.push('--duration', String(p.duration));
      if (p.resolution) args.push('--resolution', p.resolution);
      if (intOrZero(p.maxCredits)) args.push('--max-credits', String(p.maxCredits));
      return addCommon(args, p, outDir);
    }
    case 'video-r2v': {
      const args = ['video', 'r2v', p.prompt, '--model', p.model, '--aspect', p.aspect, '--count', String(p.count)];
      for (const ref of p.refs || []) args.push('--ref', ref);
      if (positiveInt(p.duration)) args.push('--duration', String(p.duration));
      if (p.resolution) args.push('--resolution', p.resolution);
      if (intOrZero(p.maxCredits)) args.push('--max-credits', String(p.maxCredits));
      return addCommon(args, p, outDir);
    }
    case 'video-edit': {
      const args = ['video', 'edit', p.source, p.prompt, '--model', p.model];
      for (const ref of p.refs || []) args.push('--ref', ref);
      if (p.aspect) args.push('--aspect', p.aspect);
      if (p.resolution) args.push('--resolution', p.resolution);
      if (intOrZero(p.maxCredits)) args.push('--max-credits', String(p.maxCredits));
      return addCommon(args, p, outDir);
    }
    case 'video-extend': {
      const args = ['video', 'extend', p.source, p.prompt];
      for (const ref of p.refs || []) args.push('--ref', ref);
      if (positiveInt(p.duration)) args.push('--duration', String(p.duration));
      if (p.aspect) args.push('--aspect', p.aspect);
      if (intOrZero(p.maxCredits)) args.push('--max-credits', String(p.maxCredits));
      args.push('--yes');
      return addCommon(args, p, outDir);
    }
    case 'image-upscale': {
      const args = ['image', 'upscale', p.mediaId, '--scale', p.scale];
      if (p.project) args.push('--project', p.project);
      if (p.profile) args.push('--profile', p.profile);
      args.push('--out', outDir, '--json');
      return args;
    }
    case 'video-upscale': {
      const args = ['video', 'upscale', p.mediaId];
      if (p.scale) args.push('--scale', p.scale);
      if (p.project) args.push('--project', p.project);
      if (p.profile) args.push('--profile', p.profile);
      args.push('--out', outDir, '--json');
      return args;
    }
    case 'video-captions': {
      const args = ['video', 'captions', p.file];
      if (p.srt) args.push('--srt', p.srt);
      if (p.language) args.push('--language', p.language);
      if (p.position) args.push('--position', p.position);
      if (intOrZero(p.margin)) args.push('--margin', String(p.margin));
      if (positiveInt(p.fontSize)) args.push('--font-size', String(p.fontSize));
      if (p.boxOpacity !== undefined && p.boxOpacity !== null && p.boxOpacity !== '') args.push('--box-opacity', String(p.boxOpacity));
      args.push('--out-file', p.outFile, '--json');
      return args;
    }
    case 'video-assemble': {
      const args = ['video', 'assemble', ...(p.clips || []), '--out-file', p.outFile];
      if (p.profile) args.push('--profile', p.profile);
      args.push('--json');
      return args;
    }
    default:
      throw new Error(`Unsupported job type: ${job.type}`);
  }
}

export function validateJobPayload(type, p) {
  const errors = [];
  const requirePrompt = () => {
    if (!validatePrompt(p.prompt)) errors.push('Prompt is required and must be at most 2000 characters.');
  };
  const requireProfile = () => {
    if (!validateProfile(p.profile)) errors.push('A valid profile is required.');
  };
  const commonVideo = () => {
    if (!VIDEO_MODELS.has(p.model)) errors.push('Invalid video model.');
    if (!VIDEO_ASPECTS.has(p.aspect)) errors.push('Video aspect must be 9:16 or 16:9.');
    if (!intInRange(p.count, 1, 4)) errors.push('Video count must be 1-4.');
    if (p.duration !== null && p.duration !== undefined && p.duration !== '' && !intInRange(p.duration, 3, 15)) errors.push('Duration must be 3-15 seconds.');
    if (p.resolution && !RESOLUTIONS.has(p.resolution)) errors.push('Resolution must be 360p or 720p.');
    if (p.maxCredits !== null && p.maxCredits !== undefined && p.maxCredits !== '' && !intInRange(p.maxCredits, 0, 1000)) errors.push('Max credits must be 0-1000.');
  };

  switch (type) {
    case 'image-t2i':
      requirePrompt();
      requireProfile();
      if (!IMAGE_MODELS.has(p.model)) errors.push('Invalid image model.');
      if (!IMAGE_ASPECTS.has(p.aspect)) errors.push('Invalid image aspect ratio.');
      if (!intInRange(p.count, 1, 4)) errors.push('Image count must be 1-4.');
      break;
    case 'image-i2i':
      requirePrompt();
      requireProfile();
      if (!IMAGE_MODELS.has(p.model)) errors.push('Invalid image model.');
      if (!IMAGE_ASPECTS.has(p.aspect)) errors.push('Invalid image aspect ratio.');
      if (!intInRange(p.count, 1, 4)) errors.push('Image count must be 1-4.');
      if (!Array.isArray(p.refs) || p.refs.length < 1 || p.refs.length > 7) errors.push('Image-to-image requires 1-7 reference assets.');
      break;
    case 'video-t2v':
      requirePrompt();
      requireProfile();
      commonVideo();
      break;
    case 'video-i2v':
      requirePrompt();
      requireProfile();
      commonVideo();
      if (!p.initialFrame) errors.push('Initial frame is required.');
      break;
    case 'video-r2v': {
      requirePrompt();
      requireProfile();
      commonVideo();
      const refs = Array.isArray(p.refs) ? p.refs : [];
      const cap = ['omni-flash', 'omni-1.2-flash', 'omni-1.2'].includes(p.model) ? 7 : 3;
      if (p.model === 'veo-quality') errors.push('veo-quality does not support reference-to-video.');
      if (refs.length < 1) errors.push('Reference-to-video requires at least one reference asset.');
      if (refs.length > cap) errors.push(`Model ${p.model} supports at most ${cap} reference images.`);
      break;
    }
    case 'video-edit':
      requirePrompt();
      requireProfile();
      if (!p.source) errors.push('A source video is required.');
      if (!EDIT_MODELS.has(p.model)) errors.push('Video edit supports Omni models only.');
      if (Array.isArray(p.refs) && p.refs.length > 5) errors.push('Video edit supports at most 5 reference images.');
      if (p.maxCredits !== null && p.maxCredits !== undefined && p.maxCredits !== '' && !intInRange(p.maxCredits, 0, 1000)) errors.push('Max credits must be 0-1000.');
      break;
    case 'video-extend':
      requirePrompt();
      requireProfile();
      if (!p.source) errors.push('A source video is required.');
      if (Array.isArray(p.refs) && p.refs.length > 3) errors.push('Video extend supports at most 3 reference images.');
      if (p.duration !== null && p.duration !== undefined && p.duration !== '' && !intInRange(p.duration, 3, 10)) errors.push('Extend duration must be 3-10 seconds.');
      if (p.maxCredits !== null && p.maxCredits !== undefined && p.maxCredits !== '' && !intInRange(p.maxCredits, 0, 1000)) errors.push('Max credits must be 0-1000.');
      break;
    case 'image-upscale':
      requireProfile();
      if (!isUuid(p.mediaId)) errors.push('A valid generated image media UUID is required.');
      if (!IMAGE_SCALES.has(p.scale)) errors.push('Image scale must be 2k or 4k.');
      break;
    case 'video-upscale':
      requireProfile();
      if (!isUuid(p.mediaId)) errors.push('A valid generated video media UUID is required.');
      if (p.scale && !VIDEO_SCALES.has(p.scale)) errors.push('Video scale must be 4k, 1080p, 720p or 270p.');
      break;
    case 'video-captions':
      requireProfile();
      if (!p.file) errors.push('A video file path or media UUID is required.');
      if (p.position && !CAPTION_POSITIONS.has(p.position)) errors.push('Caption position must be bottom, top or middle.');
      break;
    case 'video-assemble':
      if (!Array.isArray(p.clips) || p.clips.length < 2 || p.clips.length > 20) errors.push('Assemble requires 2-20 clips.');
      if (!p.outFile) errors.push('Output file is required.');
      break;
    case 'video-delogo':
      if (!p.file) errors.push('A video file path is required.');
      if (!p.outFile) errors.push('Output file is required.');
      if (p.region && !DELOGO_REGIONS.has(p.region)) errors.push('Delogo region must be bottom-right, bottom-left, top-right, top-left or center.');
      break;
    default:
      errors.push(`Unsupported job type: ${type}`);
  }
  return errors;
}
