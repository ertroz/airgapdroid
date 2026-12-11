#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const KIRI_NAME = process.env.KIRI_BINARY?.trim() || 'kiri';
const FORK_REPO = process.env.KIRI_REPO?.trim() || process.env.KIRI_FORK_REPO?.trim() || 'libracoder/kiri';
const RELEASES_API = `https://api.github.com/repos/${FORK_REPO}/releases/latest`;
const RELEASES_WEB = `https://github.com/${FORK_REPO}/releases/latest`;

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
  const dirs = getExtraDirs().filter((d) => fs.existsSync(d));
  if (dirs.length > 0) {
    env.PATH = `${dirs.join(path.delimiter)}${path.delimiter}${env.PATH || ''}`;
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

function openFileOrUrl(target) {
  if (process.platform === 'darwin') {
    spawn('open', [target], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', target], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }).unref();
  } else {
    spawn('xdg-open', [target], { detached: true, stdio: 'ignore' }).unref();
  }
}

async function main() {
  console.log('============================================================');
  console.log(' AirgapDroid — Kiri Container Runtime Setup');
  console.log(`   Binary    : ${KIRI_NAME}`);
  console.log(`   Fork Repo : ${FORK_REPO}`);
  console.log('============================================================');

  const env = buildEnv();
  const existingKiri = resolveBinary(KIRI_NAME, env);

  if (existingKiri) {
    console.log(`[OK] ${KIRI_NAME} is already installed at: ${existingKiri}`);
    console.log('[1/2] Ensuring Kiri engine is running...');
    try {
      execFileSync(existingKiri, ['info'], { stdio: 'ignore', env, timeout: 5000 });
    } catch {
      try {
        execFileSync(existingKiri, ['start'], { stdio: 'ignore', env, timeout: 45_000 });
      } catch {
        // ignore if engine needs manual first-run GUI open
      }
    }

    const dockerBin = resolveBinary('docker', env);
    if (dockerBin) {
      console.log("[2/2] Setting Docker CLI context to 'kiri' (optional convenience)...");
      try {
        execFileSync(dockerBin, ['context', 'use', 'kiri'], { stdio: 'ignore', env, timeout: 5000 });
      } catch {
        // ignore optional context switch errors
      }
    }

    console.log('');
    console.log('[DONE] Runtime is ready. Verify binderfs inside the System Check Wizard.');
    return;
  }

  console.log(`[INFO] '${KIRI_NAME}' was not found on PATH.`);
  console.log(`[INFO] Detected platform: ${process.platform} (${process.arch})`);
  console.log(`[INFO] Querying latest release from ${FORK_REPO}...`);

  const res = await fetch(RELEASES_API, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'AirgapDroid',
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    console.warn(`[WARN] GitHub Releases API returned HTTP ${res.status}.`);
    console.warn(`       Download manually from: ${RELEASES_WEB}`);
    process.exit(1);
  }

  const release = await res.json();
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const archTokens =
    process.arch === 'arm64' ? ['arm64', 'aarch64'] : ['x86_64', 'amd64', 'x64'];

  const findAsset = (exts, requireArch = true) =>
    assets.find((a) => {
      const name = String(a?.name || '').toLowerCase();
      const url = String(a?.browser_download_url || '');
      if (!url || name.includes('lite')) return false;
      const hasExt = exts.some((ext) => name.endsWith(ext));
      const hasArch = !requireArch || archTokens.some((tok) => name.includes(tok));
      return hasExt && hasArch;
    });

  let matched;
  if (process.platform === 'darwin') {
    matched = findAsset(['.dmg']);
  } else if (process.platform === 'win32') {
    matched = findAsset(['.msi', '.exe']) || findAsset(['.msi', '.exe'], false);
  } else {
    matched = findAsset(['.deb', '.rpm', '.tar.gz']) || findAsset(['.deb', '.rpm', '.tar.gz'], false);
  }

  if (!matched?.browser_download_url) {
    console.log(`[INFO] Open releases page to download the installer for ${process.platform}/${process.arch}:`);
    console.log(`       ${RELEASES_WEB}`);
    return;
  }

  const outFile = path.join(os.tmpdir(), path.basename(matched.name || `kiri-${process.arch}`));
  console.log(`[INFO] Downloading ${matched.browser_download_url}...`);
  const dlRes = await fetch(matched.browser_download_url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(180_000),
  });
  if (!dlRes.ok) {
    throw new Error(`Failed to download ${matched.name} (HTTP ${dlRes.status})`);
  }
  const buf = Buffer.from(await dlRes.arrayBuffer());
  fs.writeFileSync(`${outFile}.part`, buf);
  fs.renameSync(`${outFile}.part`, outFile);
  console.log(`[SUCCESS] Downloaded installer to ${outFile}`);

  if (process.platform === 'darwin' || process.platform === 'win32') {
    console.log('          Launching installer...');
    openFileOrUrl(outFile);
  } else if (outFile.endsWith('.deb')) {
    console.log(`          Run: sudo dpkg -i ${outFile}`);
  } else if (outFile.endsWith('.rpm')) {
    console.log(`          Run: sudo rpm -i ${outFile}`);
  }
}

main().catch((err) => {
  console.error('[ERROR]', err instanceof Error ? err.message : err);
  console.error(`        Download manually from: ${RELEASES_WEB}`);
  process.exit(1);
});
