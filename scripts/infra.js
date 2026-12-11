#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const action = process.argv[2] || 'up';
const kiriName = process.env.KIRI_BINARY?.trim() || 'kiri';

function getExtraDirs() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    return [
      path.join(localAppData, 'Kiri', 'bin'),
      path.join(localAppData, 'Kiri'),
      path.join(programFiles, 'Kiri', 'bin'),
      path.join(programFiles, 'Kiri'),
      path.join(home, '.kiri', 'bin'),
    ];
  }
  return [
    '/Applications/Kiri.app/Contents/MacOS',
    '/Applications/Kiri.app/Contents/Resources/bin',
    path.join(home, 'Applications/Kiri.app/Contents/MacOS'),
    path.join(home, 'Applications/Kiri.app/Contents/Resources/bin'),
    path.join(home, '.kiri/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
}

function buildEnv() {
  const env = { ...process.env };
  const extraDirs = getExtraDirs().filter((d) => fs.existsSync(d));
  if (extraDirs.length > 0) {
    env.PATH = `${extraDirs.join(path.delimiter)}${path.delimiter}${env.PATH || ''}`;
  }

  if (process.platform === 'darwin') {
    const guestDir = env.KIRI_GUEST_DIR?.trim() || path.join(os.homedir(), '.qa-studio', 'kiri-guest');
    const kernelName = process.arch === 'arm64' ? 'Image' : 'bzImage';
    if (fs.existsSync(path.join(guestDir, kernelName))) {
      env.KIRI_GUEST_DIR = guestDir;
    }
  }
  return env;
}

function resolveBinary(name, env) {
  if (name.includes('/') || name.includes('\\') || path.isAbsolute(name)) {
    return fs.existsSync(name) ? name : null;
  }
  const exts =
    process.platform === 'win32' && !name.toLowerCase().endsWith('.exe')
      ? [`${name}.exe`, name]
      : [name];
  for (const dir of (env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const full = path.join(dir, ext);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

function runInherit(bin, args, env) {
  const res = spawnSync(bin, args, { cwd: ROOT_DIR, env, stdio: 'inherit' });
  process.exit(res.status ?? 1);
}

const env = buildEnv();
const kiriBin = resolveBinary(kiriName, env);

if (kiriBin) {
  try {
    execFileSync(kiriBin, ['info'], { stdio: 'ignore', env, timeout: 5000 });
  } catch {
    try {
      execFileSync(kiriBin, ['start'], { stdio: 'ignore', env, timeout: 45_000 });
    } catch {
      // continue and let compose report any daemon error
    }
  }

  const composeArgs =
    action === 'up'
      ? ['compose', 'up', '-d']
      : action === 'down'
        ? ['compose', 'down']
        : ['compose', action];
  runInherit(kiriBin, composeArgs, env);
}

const dockerBin = resolveBinary('docker', env);
if (dockerBin) {
  const composeArgs =
    action === 'up'
      ? ['compose', 'up', '-d']
      : action === 'down'
        ? ['compose', 'down']
        : ['compose', action];
  runInherit(dockerBin, composeArgs, env);
}

console.error("[ERROR] Neither 'kiri' nor 'docker' was found on PATH.");
if (process.platform === 'win32') {
  console.error('  1. Run: npm run runtime:install (or install Kiri .msi from https://github.com/libracoder/kiri/releases/latest)');
  console.error('  2. Open Kiri once so WSL2 setup completes.');
} else {
  console.error('  1. Install Kiri Official: brew install --cask libracoder/kiri/kiri (or run: npm run runtime:install)');
  console.error('  2. Open Kiri.app at least once to finish initial CLI setup.');
}
process.exit(1);
