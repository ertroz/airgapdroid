import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { runCmd } from './shell.js';

/**
 * Tiny DEX helper compiled from SetProxy.java (javac + d8 --min-api 29) so Android 10-14
 * receives ProxyInfo with a non-empty exclusion list via IConnectivityManager.setGlobalProxy().
 * Using `settings put global http_proxy` alone wipes `xl=` to empty on Android 10+.
 *
 * Source (SetProxy.java):
 *   import android.net.ProxyInfo;
 *   import android.os.IBinder;
 *   import java.lang.reflect.Method;
 *   import java.util.Arrays;
 *   import java.util.List;
 *   public class SetProxy {
 *     public static void main(String[] args) throws Exception {
 *       String host = args.length > 0 ? args[0] : "";
 *       int port = args.length > 1 ? Integer.parseInt(args[1]) : 0;
 *       String excl = args.length > 2 ? args[2] : "";
 *       ProxyInfo proxyInfo = null;
 *       if (!host.isEmpty() && port > 0) {
 *         List<String> exclList = excl.isEmpty() ? Arrays.<String>asList() : Arrays.asList(excl.split(","));
 *         proxyInfo = ProxyInfo.buildDirectProxy(host, port, exclList);
 *       }
 *       Class<?> sm = Class.forName("android.os.ServiceManager");
 *       IBinder binder = (IBinder) sm.getMethod("getService", String.class).invoke(null, "connectivity");
 *       Class<?> stub = Class.forName("android.net.IConnectivityManager$Stub");
 *       Object cm = stub.getMethod("asInterface", IBinder.class).invoke(null, binder);
 *       Method setGlobalProxy = cm.getClass().getMethod("setGlobalProxy", ProxyInfo.class);
 *       setGlobalProxy.invoke(cm, proxyInfo);
 *       System.out.println("OK proxy=" + proxyInfo);
 *     }
 *   }
 */
const SET_PROXY_JAR_BASE64 =
  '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';

const REMOTE_JAR_PATH = '/data/local/tmp/qa-set-proxy.jar';

function ensureLocalProxyHelperJar(): string {
  fs.mkdirSync(config.paths.qaStudioHome, { recursive: true, mode: 0o755 });
  const localJarPath = path.join(config.paths.qaStudioHome, 'qa-set-proxy.jar');
  const expectedBytes = Buffer.from(SET_PROXY_JAR_BASE64, 'base64');

  let needsWrite = true;
  if (fs.existsSync(localJarPath)) {
    try {
      const existing = fs.readFileSync(localJarPath);
      if (existing.equals(expectedBytes)) {
        needsWrite = false;
      }
    } catch {
      needsWrite = true;
    }
  }

  if (needsWrite) {
    fs.writeFileSync(localJarPath, expectedBytes, { mode: 0o644 });
  }
  return localJarPath;
}

async function ensureRemoteProxyHelperJar(serial: string): Promise<{ ok: boolean; error?: string }> {
  const localJarPath = ensureLocalProxyHelperJar();
  const expectedSize = fs.statSync(localJarPath).size;

  const statRes = await runCmd(
    'adb',
    ['-s', serial, 'shell', `wc -c < ${REMOTE_JAR_PATH} 2>/dev/null || echo 0`],
    { timeoutMs: 4000 }
  );
  const remoteSize = Number.parseInt(statRes.stdout.trim(), 10);
  if (statRes.ok && remoteSize === expectedSize) {
    return { ok: true };
  }

  const pushRes = await runCmd('adb', ['-s', serial, 'push', localJarPath, REMOTE_JAR_PATH], {
    timeoutMs: 8000,
  });
  if (!pushRes.ok) {
    return { ok: false, error: pushRes.stderr || pushRes.stdout || 'adb push failed' };
  }
  return { ok: true };
}

export async function applyAndroidGlobalProxyWithExclusions(
  serial: string,
  host: string,
  port: number,
  exclusionList: string
): Promise<{ ok: boolean; error?: string }> {
  if (!/^[a-zA-Z0-9.-]+$/.test(host) || !Number.isInteger(port) || port <= 0) {
    return { ok: false, error: 'Invalid proxy host or port' };
  }
  if (!/^[a-zA-Z0-9.,*_-]*$/.test(exclusionList)) {
    return { ok: false, error: 'Invalid proxy exclusion list' };
  }

  const jarReady = await ensureRemoteProxyHelperJar(serial);
  if (!jarReady.ok) {
    return jarReady;
  }

  const cmd = `CLASSPATH=${REMOTE_JAR_PATH} app_process /system/bin SetProxy ${host} ${port} ${exclusionList}`;
  const res = await runCmd('adb', ['-s', serial, 'shell', cmd], { timeoutMs: 8000 });
  if (res.ok && res.stdout.includes('OK proxy=')) {
    return { ok: true };
  }
  return { ok: false, error: res.stderr || res.stdout || 'app_process SetProxy failed' };
}

export async function clearAndroidGlobalProxy(
  serial: string
): Promise<{ ok: boolean; error?: string }> {
  const jarReady = await ensureRemoteProxyHelperJar(serial);
  if (!jarReady.ok) {
    return jarReady;
  }

  const cmd = `CLASSPATH=${REMOTE_JAR_PATH} app_process /system/bin SetProxy`;
  const res = await runCmd('adb', ['-s', serial, 'shell', cmd], { timeoutMs: 8000 });
  if (res.ok && res.stdout.includes('OK proxy=null')) {
    return { ok: true };
  }
  return { ok: false, error: res.stderr || res.stdout || 'app_process SetProxy clear failed' };
}
