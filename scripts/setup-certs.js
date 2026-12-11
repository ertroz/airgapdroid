#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const MITM_DIR = process.env.MITM_DIR?.trim() || path.join(ROOT_DIR, '.mitmproxy');
const OUT_DIR_LOCAL = path.join(ROOT_DIR, 'certs');
const OUT_DIR_HOME = path.join(os.homedir(), '.qa-studio', 'certs');
const CERT_PEM = path.join(MITM_DIR, 'mitmproxy-ca-cert.pem');
const CA_COMBINED = path.join(MITM_DIR, 'mitmproxy-ca.pem');

function resolveBinary(name, extraDirs = []) {
  const exts =
    process.platform === 'win32' && !name.toLowerCase().endsWith('.exe')
      ? [`${name}.exe`, name]
      : [name];
  const pathDirs = [
    ...(process.env.PATH || '').split(path.delimiter).filter(Boolean),
    ...extraDirs,
  ];
  for (const dir of pathDirs) {
    for (const ext of exts) {
      const full = path.join(dir, ext);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

function findOpenssl() {
  const winExtras =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Git\\usr\\bin',
          'C:\\Program Files (x86)\\Git\\usr\\bin',
          'C:\\Program Files\\OpenSSL-Win64\\bin',
          'C:\\Program Files\\OpenSSL\\bin',
        ]
      : [];
  return resolveBinary('openssl', winExtras);
}

function findContainerRuntime() {
  const home = os.homedir();
  const winExtras =
    process.platform === 'win32'
      ? [
          path.join(process.env.LOCALAPPDATA || '', 'Kiri', 'bin'),
          path.join(process.env.LOCALAPPDATA || '', 'Kiri'),
          path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Kiri', 'bin'),
          path.join(home, '.kiri', 'bin'),
        ]
      : [
          '/Applications/Kiri.app/Contents/MacOS',
          path.join(home, 'Applications/Kiri.app/Contents/MacOS'),
          path.join(home, '.kiri/bin'),
          '/opt/homebrew/bin',
          '/usr/local/bin',
        ];

  const kiriName = process.env.KIRI_BINARY?.trim() || 'kiri';
  const kiriBin = resolveBinary(kiriName, winExtras);
  if (kiriBin) {
    try {
      execFileSync(kiriBin, ['info'], { stdio: 'ignore', timeout: 5000 });
      return kiriBin;
    } catch {
      // Kiri not running; check Docker
    }
  }

  const dockerBin = resolveBinary('docker', winExtras);
  if (dockerBin) {
    try {
      execFileSync(dockerBin, ['info'], { stdio: 'ignore', timeout: 5000 });
      return dockerBin;
    } catch {
      // Docker not running
    }
  }

  return null;
}

function main() {
  console.log('============================================================');
  console.log(' AirgapDroid — Android SSL System Certificate Setup');
  console.log('============================================================');

  const opensslBin = findOpenssl();
  if (!opensslBin) {
    console.error('[ERROR] openssl is required but was not found.');
    if (process.platform === 'win32') {
      console.error('        Install Git for Windows (includes openssl) or Win64 OpenSSL, then re-run.');
    }
    process.exit(1);
  }

  fs.mkdirSync(MITM_DIR, { recursive: true });
  fs.mkdirSync(OUT_DIR_LOCAL, { recursive: true });
  fs.mkdirSync(OUT_DIR_HOME, { recursive: true });

  if (!fs.existsSync(CERT_PEM)) {
    console.log(`[1/3] mitmproxy CA certificate not found at ${CERT_PEM}.`);

    const runtimeBin = findContainerRuntime();
    if (runtimeBin) {
      console.log(`      Bootstrapping CA using official mitmproxy image via ${runtimeBin}...`);
      try {
        execFileSync(
          runtimeBin,
          [
            'run',
            '--rm',
            '-v',
            `${MITM_DIR}:/home/mitmproxy/.mitmproxy`,
            'mitmproxy/mitmproxy:latest',
            'sh',
            '-c',
            'mitmdump --set confdir=/home/mitmproxy/.mitmproxy -q & PID=$!; sleep 3; kill $PID 2>/dev/null || true',
          ],
          { stdio: 'ignore', timeout: 60_000 }
        );
      } catch {
        // Fallback to local OpenSSL generation below
      }
    }

    if (!fs.existsSync(CERT_PEM)) {
      console.log('      Generating local Root CA directly via OpenSSL...');
      const tmpKey = path.join(MITM_DIR, 'mitmproxy-ca-key.pem');
      execFileSync(opensslBin, ['genrsa', '-out', tmpKey, '2048'], { stdio: 'ignore' });
      execFileSync(
        opensslBin,
        [
          'req',
          '-x509',
          '-new',
          '-nodes',
          '-key',
          tmpKey,
          '-sha256',
          '-days',
          '3650',
          '-subj',
          '/CN=mitmproxy/O=AirgapDroid',
          '-addext',
          'basicConstraints=critical,CA:TRUE',
          '-addext',
          'keyUsage=critical,keyCertSign,cRLSign',
          '-out',
          CERT_PEM,
        ],
        { stdio: 'ignore' }
      );
      const combined = fs.readFileSync(tmpKey, 'utf8') + fs.readFileSync(CERT_PEM, 'utf8');
      fs.writeFileSync(CA_COMBINED, combined, { mode: 0o600 });
      try {
        fs.chmodSync(tmpKey, 0o600);
      } catch {
        // ignore chmod errors on Windows
      }
    }
  } else {
    console.log(`[1/3] Found existing mitmproxy CA certificate at ${CERT_PEM}.`);
  }

  if (!fs.existsSync(CERT_PEM)) {
    console.error(`[ERROR] Failed to locate or generate ${CERT_PEM}.`);
    process.exit(1);
  }

  console.log('[2/3] Computing Android subject_hash_old...');
  const hashOut = execFileSync(
    opensslBin,
    ['x509', '-inform', 'PEM', '-subject_hash_old', '-in', CERT_PEM],
    { encoding: 'utf8' }
  );
  const subjectHash = hashOut.split(/\r?\n/)[0]?.trim();

  if (!subjectHash) {
    console.error(`[ERROR] Could not compute subject_hash_old from ${CERT_PEM}.`);
    process.exit(1);
  }

  const androidCertName = `${subjectHash}.0`;
  const localTarget = path.join(OUT_DIR_LOCAL, androidCertName);
  const homeTarget = path.join(OUT_DIR_HOME, androidCertName);

  console.log(`[3/3] Writing Android system certificate: ${androidCertName}`);
  const pemPart = execFileSync(opensslBin, ['x509', '-inform', 'PEM', '-in', CERT_PEM], {
    encoding: 'utf8',
  });
  const textPart = execFileSync(
    opensslBin,
    ['x509', '-inform', 'PEM', '-text', '-noout', '-in', CERT_PEM],
    { encoding: 'utf8' }
  );
  const certContent = `${pemPart}${textPart}`;

  fs.writeFileSync(localTarget, certContent, { encoding: 'utf8', mode: 0o644 });
  fs.writeFileSync(homeTarget, certContent, { encoding: 'utf8', mode: 0o644 });

  console.log('');
  console.log('[SUCCESS] Android CA certificate generated:');
  console.log(`  - Project path : ${localTarget}`);
  console.log(`  - Studio path  : ${homeTarget}`);
  console.log('');
  console.log(`The Orchestrator will automatically push ${androidCertName} to`);
  console.log('/system/etc/security/cacerts/ with permission 644 on rooted devices (e.g., Redroid).');
}

main();
