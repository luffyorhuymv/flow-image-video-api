import fs from 'fs';
import path from 'path';

export const MEDIA_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.mov', '.webm']);
export const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
export const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm']);

export function safeJoin(root, relativePath) {
  const base = path.resolve(root);
  const target = path.resolve(base, relativePath);
  if (!target.startsWith(base + path.sep) && target !== base) return null;
  return target;
}

export function ensureInside(root, target) {
  const base = path.resolve(root);
  const resolved = path.resolve(target);
  return resolved.startsWith(base + path.sep) || resolved === base ? resolved : null;
}

export function mediaKind(name) {
  const ext = path.extname(name).toLowerCase();
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (IMAGE_EXTENSIONS.has(ext) || ext === '.gif') return 'image';
  return 'file';
}

export function scanDirectoryFiles(dir, urlPrefix = '') {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && MEDIA_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
    .map((entry) => {
      const fullPath = path.join(dir, entry.name);
      const stat = fs.statSync(fullPath);
      return {
        name: entry.name,
        url: `${urlPrefix}${encodeURIComponent(entry.name)}`,
        kind: mediaKind(entry.name),
        size: stat.size,
        path: fullPath
      };
    });
}

export function listFilesRecursive(dir) {
  const out = [];
  const walk = (current) => {
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (entry.isFile() && MEDIA_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) out.push(fullPath);
    }
  };
  walk(dir);
  return out;
}
