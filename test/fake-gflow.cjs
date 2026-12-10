const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const args = process.argv.slice(2);
function argValue(flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : null;
}
function outDir() {
  const dir = argValue('--out') || argValue('--out-dir') || path.dirname(argValue('--out-file') || process.cwd());
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function writePng(dir, name = `fake-${crypto.randomUUID()}.png`) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex'));
  return file;
}
function writeMp4(dir, name = `fake-${crypto.randomUUID()}.mp4`) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 2, 0, 105, 115, 111, 109, 105, 115, 111, 50]));
  return file;
}
function result(extra = {}) {
  console.log(JSON.stringify({ status: 'success', succeeded: true, project_id: crypto.randomUUID(), media_id: crypto.randomUUID(), ...extra }));
}
if (args.includes('--version')) {
  console.log('fake-gflow 0.0.0');
  process.exit(0);
}
if (args[0] === 'models') {
  console.log(JSON.stringify({ image: [], video: [] }));
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'list') {
  const names = (process.env.GFLOW_FAKE_PROFILES || 'test_profile').split(',').map((n) => n.trim()).filter(Boolean);
  console.log(JSON.stringify(names.map((name, i) => ({
    name,
    is_default: i === 0,
    cookies_present: true,
    google_account: `${name}@example.com`,
    profile_dir: `/tmp/fake-profiles/${name}`
  }))));
  process.exit(0);
}
const command = `${args[0]} ${args[1]}`;
if (process.env.GFLOW_FAKE_FAIL_UNUSUAL === '1' && ['image', 'video'].includes(args[0])) {
  console.log(JSON.stringify({
    status: 'fail',
    succeeded: false,
    error: { message: 'RPC batchexecute failed: PUBLIC_ERROR_UNUSUAL_ACTIVITY_TOO_MUCH_TRAFFIC' }
  }));
  process.exit(1);
}
if (args[0] === 'image') {
  const dir = outDir();
  const count = Number(argValue('--count') || argValue('-n') || 1);
  for (let i = 0; i < count; i++) writePng(dir, `image-${i + 1}.png`);
  result();
} else if (args[0] === 'video' && ['t2v', 'i2v', 'r2v', 'edit', 'extend'].includes(args[1])) {
  const dir = outDir();
  writeMp4(dir, 'video-1.mp4');
  result();
} else if (args[0] === 'video' && ['assemble', 'captions'].includes(args[1])) {
  const outFile = argValue('--out-file');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  writeMp4(path.dirname(outFile), path.basename(outFile));
  result({ out_file: outFile });
} else if (args[0] === 'image' && args[1] === 'upscale') {
  writePng(outDir(), 'upscaled.png');
  result();
} else if (args[0] === 'video' && args[1] === 'upscale') {
  writeMp4(outDir(), 'upscaled.mp4');
  result();
} else {
  console.error(`unsupported fake command: ${command}`);
  process.exit(2);
}
