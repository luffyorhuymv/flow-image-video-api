import { spawn } from 'child_process';

export const GFLOW_EXE = process.env.GFLOW_EXE || 'C:\\Users\\ADMIN\\.local\\bin\\gflow.exe';

export function tail(value, max = 6000) {
  if (!value) return '';
  const text = String(value);
  return text.length > max ? text.slice(-max) : text;
}

export function childEnv() {
  return {
    ...process.env,
    GFLOW_CLI_UPDATE_CHECK: '0',
    GFLOW_CLI_OUTPUT_DIR: process.env.GFLOW_CLI_OUTPUT_DIR || 'D:\\flow-cli'
  };
}

export function runGflow(args, timeoutMs = 15000, extraEnv = null) {
  return new Promise((resolve) => {
    const effectiveArgs = process.env.GFLOW_FAKE_SCRIPT ? [process.env.GFLOW_FAKE_SCRIPT, ...args] : args;
    const child = spawn(GFLOW_EXE, effectiveArgs, {
      env: extraEnv ? { ...childEnv(), ...extraEnv } : childEnv(),
      windowsHide: true
    });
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

export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function spawnDetached(args) {
  const child = spawn(GFLOW_EXE, args, {
    detached: true,
    stdio: 'ignore',
    env: childEnv(),
    windowsHide: true
  });
  child.unref();
}
