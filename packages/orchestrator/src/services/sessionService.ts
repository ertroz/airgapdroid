import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import type {
  ActiveSession,
  AndroidVersion,
  RuntimeMode,
  SessionAutomationStep,
} from '../types.js';
import {
  applyAndroidGlobalProxyWithExclusions,
  clearAndroidGlobalProxy,
} from '../utils/androidProxyHelper.js';
import { runCmd, sleep } from '../utils/shell.js';
import { isAndroidVersionAllowed } from './licenseService.js';
import { logcatService } from './logcatService.js';
import { screenStreamService } from './screenStreamService.js';
import {
  buildWsScrcpyStreamUrl,
  startMitmproxyService,
  startWsScrcpyService,
} from './provisionerService.js';
import {
  detectHostProxyIp,
  findAndroidCaCertificate,
  getKiriEnv,
  listAdbDevices,
  resolveContainerRuntime,
} from './systemService.js';

const SUPPORTED_VERSIONS: AndroidVersion[] = ['11', '12', '13', '14'];
const REDROID_ADB_SERIAL = '127.0.0.1:5555';
const PROXY_EXCLUSION_LIST = '127.0.0.1,localhost';

export function resolveRedroidImage(androidVersion: AndroidVersion): string {
  // Apple Silicon lacks 32-bit ARM (aarch32) execution; use 64-bit-only Redroid images where available
  const use64Only =
    process.platform === 'darwin' && process.arch === 'arm64' && androidVersion !== '11';
  return use64Only
    ? `redroid/redroid:${androidVersion}.0.0_64only-latest`
    : `redroid/redroid:${androidVersion}.0.0-latest`;
}

let currentSession: ActiveSession = createIdleSession();

function createIdleSession(): ActiveSession {
  return {
    active: false,
    mode: null,
    deviceSerial: null,
    proxyPort: config.mitmProxyPort,
    metroPort: config.metroPort,
    wsScrcpyUrl: `http://localhost:${config.wsScrcpyPort}`,
    mitmWebUrl: `http://localhost:${config.mitmWebPort}`,
    metroReversed: false,
    proxyConfigured: false,
    sslCertInjected: false,
    automations: [],
  };
}

export function getActiveSession(): ActiveSession {
  return { ...currentSession, automations: [...currentSession.automations] };
}

async function cleanupRedroidContainers(runtimeBin?: string): Promise<number> {
  const bin = runtimeBin || (await resolveContainerRuntime()).binary;
  const env = getKiriEnv();
  const existing = await runCmd(
    bin,
    ['ps', '-a', '--filter', 'name=^/qa-android-', '--format', '{{.ID}}'],
    { timeoutMs: 10_000, env }
  );

  if (!existing.ok || !existing.stdout) return 0;

  const ids = existing.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (ids.length === 0) return 0;

  await runCmd(bin, ['rm', '-f', ...ids], { timeoutMs: 25_000, env });
  return ids.length;
}

async function waitForAdbDeviceReady(
  serial: string,
  maxWaitMs = 45_000,
  containerCtx?: { binary: string; containerName: string }
): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  const env = getKiriEnv();
  while (Date.now() < deadline) {
    await runCmd('adb', ['connect', serial], { timeoutMs: 5000 });
    const stateRes = await runCmd('adb', ['-s', serial, 'get-state'], { timeoutMs: 5000 });
    if (stateRes.ok && stateRes.stdout.includes('device')) {
      const bootRes = await runCmd('adb', ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], {
        timeoutMs: 5000,
      });
      if (bootRes.ok && bootRes.stdout.trim() === '1') {
        return true;
      }
    }

    if (containerCtx) {
      const psRes = await runCmd(
        containerCtx.binary,
        ['ps', '-a', '--filter', `name=^/${containerCtx.containerName}$`, '--format', '{{.Status}}'],
        { timeoutMs: 5000, env }
      );
      const status = psRes.stdout.trim();
      if (/^(Exited|Dead)/i.test(status)) {
        throw new Error(
          `Redroid container ${containerCtx.containerName} exited unexpectedly (${status}). ` +
            'Guest kernel likely lacks Android binderfs — open System Check and run Auto-Configure Binder Kernel.'
        );
      }
    }

    await sleep(1500);
  }
  return false;
}

async function injectCertIntoStore(
  serial: string,
  cert: { fullPath: string; fileName: string },
  storeDir: string,
  tmpDir: string,
  propagateMountNamespaces: boolean
): Promise<{ ok: boolean; method: string; error?: string }> {
  const targetPath = `${storeDir}/${cert.fileName}`;
  const pushRes = await runCmd('adb', ['-s', serial, 'push', cert.fullPath, targetPath], {
    timeoutMs: 10_000,
  });

  if (pushRes.ok) {
    await runCmd(
      'adb',
      [
        '-s',
        serial,
        'shell',
        `chmod 644 ${targetPath} && (chcon u:object_r:system_security_cacerts_file:s0 ${targetPath} 2>/dev/null || true)`,
      ],
      { timeoutMs: 5000 }
    );
    return { ok: true, method: `direct (${storeDir})` };
  }

  // Fallback for read-only /system or APEX mounts (e.g., Android 14 APEX / overlayfs)
  const prepScript = [
    `rm -rf ${tmpDir}`,
    `mkdir -p ${tmpDir}`,
    `cp ${storeDir}/* ${tmpDir}/ 2>/dev/null || true`,
  ].join(' && ');
  await runCmd('adb', ['-s', serial, 'shell', prepScript], { timeoutMs: 8000 });

  const tmpCertPath = `${tmpDir}/${cert.fileName}`;
  const pushTmp = await runCmd('adb', ['-s', serial, 'push', cert.fullPath, tmpCertPath], {
    timeoutMs: 10_000,
  });

  if (!pushTmp.ok) {
    return {
      ok: false,
      method: `tmpfs (${storeDir})`,
      error: pushTmp.stderr || pushRes.stderr || 'read-only filesystem',
    };
  }

  const mountScriptLines = [
    `chmod 644 ${tmpCertPath}`,
    `mount -t tmpfs tmpfs ${storeDir}`,
    `cp ${tmpDir}/* ${storeDir}/`,
    `chmod 644 ${storeDir}/*`,
    `chcon u:object_r:system_security_cacerts_file:s0 ${storeDir}/* 2>/dev/null || true`,
  ];

  if (propagateMountNamespaces) {
    // Propagate the tmpfs CA mount to zygote / system_server namespaces on Android 14+
    mountScriptLines.push(
      `if command -v nsenter >/dev/null 2>&1; then ` +
        `for p in $(pidof zygote zygote64 system_server 2>/dev/null); do ` +
        `nsenter --mount=/proc/$p/ns/mnt -- sh -c "mount -t tmpfs tmpfs ${storeDir} && cp ${tmpDir}/* ${storeDir}/ && chmod 644 ${storeDir}/* && (chcon u:object_r:system_security_cacerts_file:s0 ${storeDir}/* 2>/dev/null || true)" 2>/dev/null || true; ` +
        `done; ` +
        `fi`
    );
  }

  const bindRes = await runCmd('adb', ['-s', serial, 'shell', mountScriptLines.join(' && ')], {
    timeoutMs: 12_000,
  });

  if (bindRes.ok) {
    return { ok: true, method: `tmpfs overlay (${storeDir})` };
  }

  return {
    ok: false,
    method: `tmpfs (${storeDir})`,
    error: bindRes.stderr || pushRes.stderr || 'mount failed',
  };
}

async function pushUserCaFallbackToDownloads(serial: string): Promise<string | null> {
  const candidates = [
    path.join(config.paths.mitmRepoDir, 'mitmproxy-ca-cert.cer'),
    path.join(config.paths.mitmRepoDir, 'mitmproxy-ca-cert.pem'),
    path.join(config.paths.certsHomeDir, 'mitmproxy-ca-cert.cer'),
  ];
  const source = candidates.find((candidate) => fs.existsSync(candidate));
  if (!source) return null;

  const target = '/sdcard/Download/airgapdroid-mitm-ca.cer';
  const pushRes = await runCmd('adb', ['-s', serial, 'push', source, target], {
    timeoutMs: 8000,
  });
  return pushRes.ok ? target : null;
}

async function injectAndroidSystemCaCert(
  serial: string
): Promise<{ injected: boolean; status: SessionAutomationStep['status']; detail: string }> {
  const cert = findAndroidCaCertificate();
  if (!cert) {
    return {
      injected: false,
      status: 'skipped',
      detail: 'No Android system CA certificate (<hash>.0) found in ~/.qa-studio/certs/.',
    };
  }

  // Ensure ADB runs as root on Redroid / rooted emulators
  const rootRes = await runCmd('adb', ['-s', serial, 'root'], { timeoutMs: 6000 });
  const rootRestarted =
    rootRes.ok && !/cannot run as root/i.test(`${rootRes.stdout} ${rootRes.stderr}`);
  if (rootRestarted) {
    await sleep(600);
    if (serial.includes(':')) {
      await runCmd('adb', ['connect', serial], { timeoutMs: 4000 });
    }
  }

  const uidRes = await runCmd('adb', ['-s', serial, 'shell', 'id -u'], { timeoutMs: 4000 });
  if (!uidRes.ok || uidRes.stdout.trim() !== '0') {
    const pushedUserCa = await pushUserCaFallbackToDownloads(serial);
    return {
      injected: false,
      status: 'warning',
      detail: pushedUserCa
        ? `Non-rooted target: system CA skipped. Pushed ${pushedUserCa} — install it in Android Settings -> Security -> Install a certificate -> CA certificate if your APK trusts user CAs.`
        : 'Non-rooted target: system CA injection skipped (install ~/.mitmproxy/mitmproxy-ca-cert.cer as User CA on the device if your APK trusts user CAs).',
    };
  }

  await runCmd('adb', ['-s', serial, 'remount'], { timeoutMs: 8000 });

  const systemRes = await injectCertIntoStore(
    serial,
    cert,
    '/system/etc/security/cacerts',
    '/data/local/tmp/qa-cacerts',
    false
  );

  // Android 14+ (API 34+) Conscrypt reads system CAs from /apex/com.android.conscrypt/cacerts
  const apexCheck = await runCmd(
    'adb',
    ['-s', serial, 'shell', '[ -d /apex/com.android.conscrypt/cacerts ] && echo yes || echo no'],
    { timeoutMs: 5000 }
  );
  const hasApexStore = apexCheck.ok && apexCheck.stdout.includes('yes');

  if (!hasApexStore) {
    if (systemRes.ok) {
      return {
        injected: true,
        status: 'ok',
        detail: `Injected ${cert.fileName} into ${systemRes.method} (chmod 644).`,
      };
    }
    return {
      injected: false,
      status: 'warning',
      detail: `Could not write CA certificate to /system/etc/security/cacerts/: ${systemRes.error}.`,
    };
  }

  const apexRes = await injectCertIntoStore(
    serial,
    cert,
    '/apex/com.android.conscrypt/cacerts',
    '/data/local/tmp/qa-apex-cacerts',
    true
  );

  if (systemRes.ok && apexRes.ok) {
    return {
      injected: true,
      status: 'ok',
      detail: `Injected ${cert.fileName} into /system/etc/security/cacerts and Android 14+ APEX ${apexRes.method}.`,
    };
  }

  if (apexRes.ok || systemRes.ok) {
    return {
      injected: true,
      status: apexRes.ok ? 'ok' : 'warning',
      detail: apexRes.ok
        ? `Injected ${cert.fileName} into Android 14+ APEX ${apexRes.method} (/system skipped: ${systemRes.error}).`
        : `Injected ${cert.fileName} into ${systemRes.method}, but Android 14+ APEX failed (${apexRes.error}).`,
    };
  }

  return {
    injected: false,
    status: 'warning',
    detail: `Could not inject CA certificate into system or APEX stores: ${apexRes.error || systemRes.error}.`,
  };
}

async function applyDeviceHttpProxy(
  serial: string,
  proxyHost: string,
  enabled: boolean
): Promise<{ ok: boolean; detail: string }> {
  if (enabled) {
    const proxyTarget = `${proxyHost}:${config.mitmProxyPort}`;
    // Android 10+ `settings put global http_proxy` resets the exclusion list (`xl=`) to empty.
    // Call ConnectivityManager.setGlobalProxy(ProxyInfo) via SetProxy helper so 127.0.0.1,localhost bypasses mitmweb.
    const cmProxyRes = await applyAndroidGlobalProxyWithExclusions(
      serial,
      proxyHost,
      config.mitmProxyPort,
      PROXY_EXCLUSION_LIST
    );
    if (cmProxyRes.ok) {
      await runCmd('adb', ['-s', serial, 'shell', 'settings', 'delete', 'global', 'http_proxy'], {
        timeoutMs: 5000,
      });
      return {
        ok: true,
        detail: `Configured global HTTP proxy to ${proxyTarget} with enforced exclusion list (${PROXY_EXCLUSION_LIST}; inspect in mitmweb on :${config.mitmWebPort}).`,
      };
    }

    // Fallback for non-rooted direct-ADB targets without NETWORK_SETTINGS permission
    const proxyRes = await runCmd(
      'adb',
      ['-s', serial, 'shell', 'settings', 'put', 'global', 'http_proxy', proxyTarget],
      { timeoutMs: 8000 }
    );
    await runCmd(
      'adb',
      [
        '-s',
        serial,
        'shell',
        'settings',
        'put',
        'global',
        'global_http_proxy_exclusion_list',
        PROXY_EXCLUSION_LIST,
      ],
      { timeoutMs: 6000 }
    );
    return {
      ok: proxyRes.ok,
      detail: proxyRes.ok
        ? `Configured global http_proxy to ${proxyTarget} (fallback; ${cmProxyRes.error || 'unrooted target'}).`
        : `Could not configure global http_proxy: ${proxyRes.stderr}`,
    };
  }

  const cmClearRes = await clearAndroidGlobalProxy(serial);
  if (cmClearRes.ok) {
    await runCmd('adb', ['-s', serial, 'shell', 'settings', 'delete', 'global', 'http_proxy'], {
      timeoutMs: 5000,
    });
    return {
      ok: true,
      detail: `Bypassed HTTP proxy on ${serial} (direct host/VPN routing active).`,
    };
  }

  const resetProxy = await runCmd(
    'adb',
    ['-s', serial, 'shell', 'settings', 'put', 'global', 'http_proxy', ':0'],
    { timeoutMs: 6000 }
  );
  await runCmd('adb', ['-s', serial, 'shell', 'settings', 'delete', 'global', 'http_proxy'], {
    timeoutMs: 6000,
  });
  await runCmd(
    'adb',
    ['-s', serial, 'shell', 'settings', 'delete', 'global', 'global_http_proxy_exclusion_list'],
    { timeoutMs: 6000 }
  );
  return {
    ok: resetProxy.ok,
    detail: resetProxy.ok
      ? `Bypassed HTTP proxy on ${serial} (direct host/VPN routing active).`
      : `Proxy reset skipped or device offline (${resetProxy.stderr}).`,
  };
}

/**
 * Tunnel mitmproxy port (8080) over ADB reverse for direct-ADB devices so USB/Wi-Fi ADB
 * targets reach the laptop's mitmweb + VPN without needing Wi-Fi LAN firewall access.
 */
async function setupDirectAdbProxyTunnel(serial: string): Promise<{ ok: boolean; stderr: string }> {
  const res = await runCmd(
    'adb',
    ['-s', serial, 'reverse', `tcp:${config.mitmProxyPort}`, `tcp:${config.mitmProxyPort}`],
    { timeoutMs: 8000 }
  );
  return { ok: res.ok, stderr: res.stderr || res.stdout };
}

async function removeDirectAdbProxyTunnel(serial: string): Promise<void> {
  await runCmd(
    'adb',
    ['-s', serial, 'reverse', '--remove', `tcp:${config.mitmProxyPort}`],
    { timeoutMs: 5000 }
  );
}

/**
 * Redroid defaults to hardcoded 8.8.8.8 + Private DNS (DoT 853), which bypasses
 * host/laptop VPN split-DNS whenever traffic does not go through mitmproxy
 * (e.g., native sockets, gRPC, or proxy-bypassed SSL-pinned APKs).
 * Redirect outbound port 53 to the container bridge gateway DNS (e.g. 172.17.0.1).
 */
async function configureRedroidVpnDns(serial: string): Promise<SessionAutomationStep> {
  const dnsScript = [
    'settings put global private_dns_mode off',
    'settings delete global private_dns_specifier 2>/dev/null || true',
    'GW=$(ip route show table all 2>/dev/null | sed -n "s/^default via \\([0-9.]*\\).*/\\1/p" | head -n 1)',
    'if [ -z "$GW" ] && [ -f /etc/resolv.conf ]; then GW=$(sed -n "s/^nameserver[[:space:]]\\+\\([0-9.]*\\).*/\\1/p" /etc/resolv.conf | grep -v "^127\\." | head -n 1); fi',
    'if [ -z "$GW" ]; then echo "NO_GATEWAY"; exit 1; fi',
    'iptables -t nat -N QA_VPN_DNS 2>/dev/null || true',
    'iptables -t nat -F QA_VPN_DNS',
    'iptables -t nat -C OUTPUT -j QA_VPN_DNS 2>/dev/null || iptables -t nat -A OUTPUT -j QA_VPN_DNS',
    'iptables -t nat -A QA_VPN_DNS -p udp --dport 53 ! -d "$GW" -j DNAT --to-destination "$GW:53"',
    'iptables -t nat -A QA_VPN_DNS -p tcp --dport 53 ! -d "$GW" -j DNAT --to-destination "$GW:53"',
    'echo "QA_DNS_GW=$GW"',
  ].join('; ');

  const res = await runCmd('adb', ['-s', serial, 'shell', dnsScript], { timeoutMs: 8000 });
  const gwMatch = res.stdout.match(/QA_DNS_GW=([0-9.]+)/);
  if (res.ok && gwMatch) {
    return {
      step: 'VPN-Aware DNS Forwarding',
      status: 'ok',
      detail: `Disabled Private DNS and forwarded Redroid DNS (:53) to host/VPN bridge DNS (${gwMatch[1]}).`,
    };
  }

  return {
    step: 'VPN-Aware DNS Forwarding',
    status: 'warning',
    detail: `Could not apply iptables DNS forwarding (${res.stderr || res.stdout || 'unsupported kernel nat'}); proxy-based DNS still works.`,
  };
}

export async function startSession(params: {
  mode: RuntimeMode;
  androidVersion?: AndroidVersion;
  deviceSerial?: string;
  proxyHost?: string;
  proxyEnabled?: boolean;
}): Promise<ActiveSession> {
  const { mode } = params;
  const proxyEnabled = params.proxyEnabled !== false;
  const automations: SessionAutomationStep[] = [];

  if (mode !== 'docker' && mode !== 'direct-adb') {
    throw new Error('Invalid mode. Expected "docker" or "direct-adb".');
  }

  // Stop any previously active session cleanly first
  if (currentSession.active) {
    await stopSession();
  }

  let serial = '';
  let containerName: string | undefined;
  let androidVersion: AndroidVersion | undefined;
  let activeEngine: ActiveSession['containerEngine'];

  if (mode === 'docker') {
    androidVersion = params.androidVersion ?? '14';
    if (!SUPPORTED_VERSIONS.includes(androidVersion)) {
      throw new Error(`Unsupported Android version "${androidVersion}". Choose 11, 12, 13, or 14.`);
    }

    if (!isAndroidVersionAllowed(androidVersion)) {
      const err = new Error(
        `Android ${androidVersion} requires a Pro License. Free Tier includes Android 14.`
      ) as Error & { statusCode?: number };
      err.statusCode = 403;
      throw err;
    }

    const runtime = await resolveContainerRuntime();
    if (runtime.engine === 'none') {
      throw new Error(
        'No container runtime (Kiri or Docker) is running. Open System Check Wizard to install or start Kiri.'
      );
    }
    activeEngine = runtime.engine;

    const removedCount = await cleanupRedroidContainers(runtime.binary);
    if (removedCount > 0) {
      automations.push({
        step: 'Cleanup old containers',
        status: 'ok',
        detail: `Stopped and removed ${removedCount} existing qa-android-* container(s) via ${runtime.engine}.`,
      });
    }

    containerName = `qa-android-${androidVersion}`;
    const image = resolveRedroidImage(androidVersion);

    const containerRun = await runCmd(
      runtime.binary,
      [
        'run',
        '-d',
        '--name',
        containerName,
        '--privileged',
        '--add-host',
        'host.docker.internal:host-gateway',
        '-p',
        '5555:5555',
        image,
        'androidboot.redroid_gpu_mode=guest',
        'androidboot.redroid_width=1080',
        'androidboot.redroid_height=1920',
        'androidboot.redroid_dpi=420',
      ],
      { timeoutMs: 120_000, env: getKiriEnv() }
    );

    if (!containerRun.ok) {
      throw new Error(
        `Failed to start Redroid container via ${runtime.engine} (${image}): ${containerRun.stderr || containerRun.stdout}`
      );
    }

    automations.push({
      step: `Redroid container (${runtime.engine})`,
      status: 'ok',
      detail: `Started ${containerName} via ${runtime.binary} (${image}, 1080x1920 @ 420 DPI, guest GPU).`,
    });

    serial = REDROID_ADB_SERIAL;
    const booted = await waitForAdbDeviceReady(serial, 45_000, {
      binary: runtime.binary,
      containerName,
    });
    if (!booted) {
      // Try one more adb connect so user can still observe boot progress via ws-scrcpy
      await runCmd('adb', ['connect', serial], { timeoutMs: 5000 });
      const stateCheck = await runCmd('adb', ['-s', serial, 'get-state'], { timeoutMs: 4000 });
      if (!stateCheck.ok || !stateCheck.stdout.includes('device')) {
        throw new Error(
          `ADB could not connect to ${serial}. Check container status and guest binderfs support in System Check.`
        );
      }
      automations.push({
        step: 'ADB Connect',
        status: 'warning',
        detail: `Connected to ${serial}, Android is still finishing first boot.`,
      });
    } else {
      automations.push({
        step: 'ADB Connect',
        status: 'ok',
        detail: `Connected to ${serial} and confirmed sys.boot_completed=1.`,
      });
    }
  } else {
    const requestedSerial = params.deviceSerial?.trim();
    const devices = await listAdbDevices();
    const readyDevices = devices.filter((d) => d.state === 'device');

    if (requestedSerial) {
      const matched = readyDevices.find((d) => d.serial === requestedSerial);
      if (!matched) {
        throw new Error(
          `ADB device "${requestedSerial}" is not connected or not authorized. Check USB debugging and refresh devices.`
        );
      }
      serial = matched.serial;
    } else if (readyDevices.length > 0) {
      serial = readyDevices[0].serial;
    } else {
      throw new Error(
        'No authorized ADB devices found. Connect a physical device (USB/Wi-Fi) or start a local emulator first.'
      );
    }

    automations.push({
      step: 'Direct ADB Target',
      status: 'ok',
      detail: `Attached to connected device ${serial}.`,
    });
  }

  // Automation 1: Auto SSL CA Cert Injection (must run before `adb reverse` because `adb root` restarts adbd)
  const certResult = await injectAndroidSystemCaCert(serial);
  automations.push({
    step: 'HTTPS CA Certificate Injection',
    status: certResult.status,
    detail: certResult.detail,
  });

  // Automation 2: Auto ADB Reverse for React Native Metro Bundler (8081)
  const reverseRes = await runCmd(
    'adb',
    ['-s', serial, 'reverse', `tcp:${config.metroPort}`, `tcp:${config.metroPort}`],
    { timeoutMs: 8000 }
  );
  const metroReversed = reverseRes.ok;
  automations.push({
    step: 'Metro Bundler Reverse (8081)',
    status: metroReversed ? 'ok' : 'warning',
    detail: metroReversed
      ? `Executed adb -s ${serial} reverse tcp:8081 tcp:8081 for React Native Fast Refresh.`
      : `Could not set ADB reverse 8081: ${reverseRes.stderr}`,
  });

  // Automation 2b: Forward Redroid DNS (8.8.8.8) to host/VPN bridge DNS so VPN split-DNS works even without proxy
  if (mode === 'docker') {
    const dnsStep = await configureRedroidVpnDns(serial);
    automations.push(dnsStep);
  }

  // Automation 3: Resolve proxyHost (prefer USB `adb reverse` in direct-adb so VPN firewalls don't block Wi-Fi LAN)
  const explicitProxyHost = params.proxyHost?.trim() || config.proxyHostOverride;
  let proxyHost = explicitProxyHost || detectHostProxyIp(mode, activeEngine ?? 'kiri');

  if (!explicitProxyHost && mode === 'direct-adb') {
    if (proxyEnabled) {
      const tunnel = await setupDirectAdbProxyTunnel(serial);
      if (tunnel.ok) {
        proxyHost = '127.0.0.1';
        automations.push({
          step: `USB Proxy Tunnel (${config.mitmProxyPort})`,
          status: 'ok',
          detail: `Executed adb -s ${serial} reverse tcp:${config.mitmProxyPort} tcp:${config.mitmProxyPort} so traffic routes through host mitmweb & laptop VPN over ADB.`,
        });
      } else {
        automations.push({
          step: `USB Proxy Tunnel (${config.mitmProxyPort})`,
          status: 'warning',
          detail: `Could not bind adb reverse ${config.mitmProxyPort} (${tunnel.stderr}); falling back to LAN host IP ${proxyHost}.`,
        });
      }
    } else {
      await removeDirectAdbProxyTunnel(serial);
      proxyHost = '127.0.0.1';
    }
  }

  const proxyApply = await applyDeviceHttpProxy(serial, proxyHost, proxyEnabled);
  const proxyConfigured = proxyEnabled && proxyApply.ok;
  automations.push({
    step: 'Global HTTP Proxy (8080)',
    status: proxyEnabled ? (proxyApply.ok ? 'ok' : 'warning') : 'skipped',
    detail: proxyApply.detail,
  });

  // Automation 4: Ensure ws-scrcpy (:8000) and mitmweb (:8082) sidecar services are running
  const [scrcpyResult, mitmResult] = await Promise.all([
    startWsScrcpyService({ mode, containerName, serial }),
    startMitmproxyService(),
  ]);
  automations.push({
    step: `Screen Stream (ws-scrcpy :${config.wsScrcpyPort})`,
    status: scrcpyResult.ok ? 'ok' : 'warning',
    detail: scrcpyResult.message,
  });
  automations.push({
    step: `Network Inspector (mitmweb :${config.mitmWebPort})`,
    status: mitmResult.ok ? 'ok' : 'warning',
    detail: mitmResult.message,
  });

  // Start Live Error Logcat WebSocket streamer
  logcatService.start(serial);

  currentSession = {
    active: true,
    mode,
    containerEngine: activeEngine,
    androidVersion,
    containerName,
    deviceSerial: serial,
    proxyHost,
    proxyPort: config.mitmProxyPort,
    metroPort: config.metroPort,
    wsScrcpyUrl: scrcpyResult.streamUrl || buildWsScrcpyStreamUrl(scrcpyResult.adbTarget),
    mitmWebUrl: `http://localhost:${config.mitmWebPort}`,
    metroReversed,
    proxyConfigured,
    sslCertInjected: certResult.injected,
    startedAt: new Date().toISOString(),
    automations,
  };

  return getActiveSession();
}

export async function setSessionProxyEnabled(enabled: boolean): Promise<ActiveSession> {
  if (!currentSession.active || !currentSession.deviceSerial) {
    throw new Error('No active session. Start a device session first.');
  }

  const serial = currentSession.deviceSerial;
  const mode = currentSession.mode ?? 'docker';
  let proxyHost =
    currentSession.proxyHost?.trim() ||
    detectHostProxyIp(mode, currentSession.containerEngine ?? 'kiri');

  const extraAutomations: SessionAutomationStep[] = [];
  if (mode === 'direct-adb' && !config.proxyHostOverride) {
    if (enabled) {
      const tunnel = await setupDirectAdbProxyTunnel(serial);
      if (tunnel.ok) {
        proxyHost = '127.0.0.1';
        extraAutomations.push({
          step: `USB Proxy Tunnel (${config.mitmProxyPort})`,
          status: 'ok',
          detail: `Executed adb -s ${serial} reverse tcp:${config.mitmProxyPort} tcp:${config.mitmProxyPort} so traffic routes through host mitmweb & laptop VPN over ADB.`,
        });
      } else {
        proxyHost = detectHostProxyIp(mode, currentSession.containerEngine ?? 'kiri');
        extraAutomations.push({
          step: `USB Proxy Tunnel (${config.mitmProxyPort})`,
          status: 'warning',
          detail: `Could not bind adb reverse ${config.mitmProxyPort} (${tunnel.stderr}); falling back to LAN host IP ${proxyHost}.`,
        });
      }
    } else {
      await removeDirectAdbProxyTunnel(serial);
    }
  }

  const res = await applyDeviceHttpProxy(serial, proxyHost, enabled);
  if (enabled && !res.ok) {
    throw new Error(res.detail);
  }

  const replacedSteps = new Set([
    'Global HTTP Proxy (8080)',
    ...extraAutomations.map((a) => a.step),
  ]);

  currentSession = {
    ...currentSession,
    proxyHost,
    proxyConfigured: enabled ? res.ok : false,
    automations: [
      ...currentSession.automations.filter((a) => !replacedSteps.has(a.step)),
      ...extraAutomations,
      {
        step: 'Global HTTP Proxy (8080)',
        status: enabled ? (res.ok ? 'ok' : 'warning') : 'skipped',
        detail: res.detail,
      },
    ],
  };

  return getActiveSession();
}

export async function stopSession(): Promise<{
  stopped: boolean;
  steps: SessionAutomationStep[];
  session: ActiveSession;
}> {
  const steps: SessionAutomationStep[] = [];
  const serial = currentSession.deviceSerial;
  const mode = currentSession.mode;

  // Stop live logcat & screen stream first
  logcatService.stop();
  await screenStreamService.stop(serial || undefined);

  if (serial) {
    // Reset global HTTP proxy to :0 so device internet works normally again
    const resetProxy = await applyDeviceHttpProxy(serial, '', false);
    steps.push({
      step: 'Reset HTTP Proxy',
      status: resetProxy.ok ? 'ok' : 'warning',
      detail: resetProxy.ok
        ? `Reset global http_proxy to :0 on ${serial}.`
        : resetProxy.detail,
    });

    // Remove reverse port mappings (Metro 8081 & Direct-ADB proxy 8080)
    await runCmd(
      'adb',
      ['-s', serial, 'reverse', '--remove', `tcp:${config.metroPort}`],
      { timeoutMs: 5000 }
    );
    await removeDirectAdbProxyTunnel(serial);

    if (mode === 'docker' || serial.includes(':')) {
      await runCmd('adb', ['disconnect', serial], { timeoutMs: 5000 });
      steps.push({
        step: 'ADB Disconnect',
        status: 'ok',
        detail: `Disconnected ADB target ${serial}.`,
      });
    }
  }

  // Always clean up any running qa-android-* containers when stopping a Docker session
  if (mode === 'docker' || currentSession.containerName) {
    const removed = await cleanupRedroidContainers();
    steps.push({
      step: 'Stop Redroid Container',
      status: 'ok',
      detail:
        removed > 0
          ? `Stopped and removed ${removed} Redroid container(s). Host RAM reclaimed.`
          : 'No active Redroid containers remaining.',
    });
  }

  currentSession = createIdleSession();

  return {
    stopped: true,
    steps,
    session: getActiveSession(),
  };
}

/**
 * Maximum RAM reclamation on app exit:
 * 1. Stops any active QA session (Redroid container + proxy reset).
 * 2. Stops QA Studio's own compose services (qa-studio-ws-scrcpy & qa-studio-mitmweb).
 * 3. If Kiri is active, AUTO_STOP_KIRI_ON_EXIT is enabled, and zero other user containers
 *    are running, cleanly stops the Kiri engine so host RAM drops to ~0 MB.
 */
export async function cleanupStudioOnShutdown(): Promise<void> {
  await stopSession();

  const runtime = await resolveContainerRuntime();
  if (runtime.engine === 'none') return;

  const env = getKiriEnv();

  // Stop QA Studio's own infrastructure containers so Kiri VM can sleep or stop cleanly
  await runCmd(runtime.binary, ['stop', 'qa-studio-ws-scrcpy', 'qa-studio-mitmweb'], {
    timeoutMs: 12_000,
    env,
  });

  if (runtime.engine === 'kiri' && config.autoStopKiriOnExit) {
    const remaining = await runCmd(runtime.binary, ['ps', '-q'], {
      timeoutMs: 5000,
      env,
    });
    const hasOtherRunningContainers = Boolean(remaining.ok && remaining.stdout.trim().length > 0);
    if (!hasOtherRunningContainers) {
      await runCmd(runtime.binary, ['engine', 'stop'], { timeoutMs: 10_000, env });
    }
  }
}
