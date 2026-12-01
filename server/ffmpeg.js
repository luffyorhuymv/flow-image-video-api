import { spawn } from 'child_process';
import { tail } from './gflow.js';

export const FFMPEG_EXE = process.env.FFMPEG_EXE || 'ffmpeg';
export const FFPROBE_EXE = process.env.FFPROBE_EXE || 'ffprobe';

export const DELOGO_REGIONS = new Set(['bottom-right', 'bottom-left', 'top-right', 'top-left', 'center']);

function run(exe, args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(exe, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > 1024 * 1024) stdout = tail(stdout, 1024 * 1024);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 256 * 1024) stderr = tail(stderr, 256 * 1024);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: String(error), timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

export function runFfmpeg(args, timeoutMs = 5 * 60 * 1000) {
  return run(FFMPEG_EXE, args, timeoutMs);
}

export async function probeVideoSize(file) {
  const result = await run(FFPROBE_EXE, [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height', '-of', 'json', file
  ], 15000);
  try {
    const stream = JSON.parse(result.stdout)?.streams?.[0];
    const width = Number(stream?.width);
    const height = Number(stream?.height);
    return Number.isInteger(width) && Number.isInteger(height) ? { width, height } : null;
  } catch {
    return null;
  }
}

export function delogoRegion(payload, width, height) {
  const explicit = ['x', 'y', 'w', 'h'].every((key) => Number.isInteger(Number(payload[key])));
  if (explicit) {
    return { x: Number(payload.x), y: Number(payload.y), w: Number(payload.w), h: Number(payload.h) };
  }
  const w = Math.max(48, Math.round(width * 0.16));
  const h = Math.max(28, Math.round(height * 0.1));
  const mx = Math.round(width * 0.015);
  const my = Math.round(height * 0.015);
  switch (payload.region || 'bottom-right') {
    case 'bottom-left': return { x: mx, y: height - h - my, w, h };
    case 'top-right': return { x: width - w - mx, y: my, w, h };
    case 'top-left': return { x: mx, y: my, w, h };
    case 'center': return { x: Math.round((width - w) / 2), y: Math.round((height - h) / 2), w, h };
    default: return { x: width - w - mx, y: height - h - my, w, h };
  }
}

export async function runDelogo(payload, timeoutMs = 5 * 60 * 1000) {
  const size = await probeVideoSize(payload.file);
  if (!size) {
    return { code: -1, stdout: '', stderr: `Cannot probe video dimensions: ${payload.file}`, timedOut: false };
  }
  const region = delogoRegion(payload, size.width, size.height);
  const args = [
    '-y', '-i', payload.file,
    '-vf', `delogo=x=${region.x}:y=${region.y}:w=${region.w}:h=${region.h}`,
    '-c:a', 'copy', '-movflags', '+faststart', payload.outFile
  ];
  const result = await runFfmpeg(args, timeoutMs);
  return { ...result, region };
}
