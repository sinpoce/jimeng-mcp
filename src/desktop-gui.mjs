import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBinary } from './cli-resolver.mjs';
import { tryParseJson } from './runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SWIFT_SOURCE_PATH = path.resolve(__dirname, '../native/macos_gui_helper.swift');
export const WINDOWS_PS1_PATH = path.resolve(__dirname, '../native/windows_gui_helper.ps1');

function execFilePromise(binary, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      binary,
      args,
      {
        timeout: options.timeoutMs || 30_000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: options.env || process.env,
      },
      (error, stdout = '', stderr = '') => {
        resolve({
          exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error,
        });
      }
    );
  });
}

/**
 * Resolve Windows PowerShell 5.1 (`powershell.exe`) on Windows 10/11.
 * Note: Windows PowerShell 5.1 is deliberately preferred over PowerShell 7 (`pwsh`)
 * for native WinRT `Windows.Media.Ocr` interop (`ContentType = WindowsRuntime`).
 */
export function resolveWindowsPowerShell({ env = process.env, fsImpl = fs } = {}) {
  const sysRoot = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
  const systemPs = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    if (fsImpl.statSync(systemPs).isFile()) return systemPs;
  } catch {}
  return findBinary(['powershell'], { env, platform: 'win32', fsImpl }) || 'powershell.exe';
}

/**
 * Unified cross-platform Desktop GUI Bridge supporting:
 * - macOS (`darwin`): Native compiled Swift (`CoreGraphics` + `Vision` OCR)
 * - Windows (`win32`): Native Windows PowerShell + C# P/Invoke (`user32` / `dwmapi` `SendInput` + WinRT `Windows.Media.Ocr`)
 */
export class DesktopGuiBridge {
  constructor({ executor = null, procRunner = execFilePromise, env = process.env, platform = process.platform } = {}) {
    this.customExecutor = executor;
    this.procRunner = procRunner;
    this.env = env;
    this.platform = platform;
    this.compiledMacBinaryPath = null;
    this.macCompilePromise = null;
  }

  isSupportedPlatform() {
    return this.platform === 'darwin' || this.platform === 'win32' || Boolean(this.customExecutor);
  }

  getAppConfig() {
    return {
      bundleId: this.env.JIMENG_DESKTOP_BUNDLE_ID || 'com.dreamina.desktop',
      appPath: this.env.JIMENG_DESKTOP_APP_PATH || undefined,
      appNames: ['即梦 AI', 'Dreamina'],
    };
  }

  async ensureCompiledMacHelper() {
    if (this.compiledMacBinaryPath && fs.existsSync(this.compiledMacBinaryPath)) {
      return { ok: true, binaryPath: this.compiledMacBinaryPath };
    }
    if (this.macCompilePromise) {
      return this.macCompilePromise;
    }

    this.macCompilePromise = (async () => {
      if (!fs.existsSync(SWIFT_SOURCE_PATH)) {
        return {
          ok: false,
          error: 'SWIFT_SOURCE_MISSING',
          message: `Native helper source not found at ${SWIFT_SOURCE_PATH}.`,
        };
      }

      const swiftc = findBinary(['swiftc'], { env: this.env, platform: this.platform });
      if (!swiftc) {
        return {
          ok: false,
          error: 'SWIFTC_NOT_FOUND',
          message:
            'Apple `swiftc` compiler was not found. Install Xcode Command Line Tools (`xcode-select --install`) to enable macOS desktop GUI automation.',
        };
      }

      const srcContent = fs.readFileSync(SWIFT_SOURCE_PATH, 'utf8');
      const hash = crypto.createHash('sha256').update(srcContent).digest('hex').slice(0, 12);
      const cacheDir = path.join(os.tmpdir(), 'jimeng-mcp-native');
      fs.mkdirSync(cacheDir, { recursive: true });
      const targetBin = path.join(cacheDir, `jimeng_macos_gui_helper_${hash}`);

      if (fs.existsSync(targetBin)) {
        this.compiledMacBinaryPath = targetBin;
        return { ok: true, binaryPath: targetBin };
      }

      const tmpBin = `${targetBin}.tmp.${process.pid}`;
      const compileRes = await this.procRunner(swiftc, ['-O', SWIFT_SOURCE_PATH, '-o', tmpBin], {
        timeoutMs: 60_000,
        env: this.env,
      });

      if (compileRes.exitCode !== 0 || !fs.existsSync(tmpBin)) {
        try {
          fs.rmSync(tmpBin, { force: true });
        } catch {}
        return {
          ok: false,
          error: 'SWIFT_COMPILE_FAILED',
          message: `Failed to compile macOS GUI helper: ${compileRes.stderr.trim() || compileRes.error?.message || 'unknown error'}`,
        };
      }

      fs.chmodSync(tmpBin, 0o755);
      fs.renameSync(tmpBin, targetBin);
      this.compiledMacBinaryPath = targetBin;
      return { ok: true, binaryPath: targetBin };
    })();

    try {
      return await this.macCompilePromise;
    } finally {
      this.macCompilePromise = null;
    }
  }

  async invoke(requestObj, { timeoutMs = 35_000 } = {}) {
    if (!this.isSupportedPlatform()) {
      return {
        ok: false,
        isError: true,
        payload: {
          ok: false,
          error: 'UNSUPPORTED_OS',
          platform: this.platform,
          message:
            'Desktop GUI window/mouse automation (`jimeng_desktop_*`) supports macOS (`darwin`) and Windows (`win32`). On Linux, use `jimeng_canvas_layout` and `jimeng_canvas_*` / `jimeng_direct_*` tools.',
        },
      };
    }

    const fullReq = {
      ...this.getAppConfig(),
      ...requestObj,
    };

    if (this.customExecutor) {
      const mockOut = await this.customExecutor(fullReq);
      return {
        ok: Boolean(mockOut?.ok),
        isError: !mockOut?.ok,
        payload: mockOut,
      };
    }

    let raw;

    if (this.platform === 'win32') {
      if (!fs.existsSync(WINDOWS_PS1_PATH)) {
        return {
          ok: false,
          isError: true,
          payload: {
            ok: false,
            error: 'WINDOWS_HELPER_MISSING',
            message: `Windows GUI helper script not found at ${WINDOWS_PS1_PATH}.`,
          },
        };
      }
      const psExe = resolveWindowsPowerShell({ env: this.env });
      const b64 = Buffer.from(JSON.stringify(fullReq), 'utf8').toString('base64');
      raw = await this.procRunner(
        psExe,
        [
          '-NoProfile',
          '-NonInteractive',
          '-STA',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          WINDOWS_PS1_PATH,
          '-RequestBase64',
          b64,
        ],
        {
          timeoutMs,
          env: this.env,
        }
      );
    } else {
      const compiled = await this.ensureCompiledMacHelper();
      if (!compiled.ok) {
        return {
          ok: false,
          isError: true,
          payload: compiled,
        };
      }
      raw = await this.procRunner(compiled.binaryPath, [JSON.stringify(fullReq)], {
        timeoutMs,
        env: this.env,
      });
    }

    const parsed = tryParseJson(raw.stdout) ?? tryParseJson(raw.stderr);
    if (parsed) {
      return {
        ok: Boolean(parsed.ok),
        isError: !parsed.ok,
        payload: parsed,
      };
    }

    return {
      ok: false,
      isError: true,
      payload: {
        ok: false,
        error: 'GUI_HELPER_EXEC_ERROR',
        platform: this.platform,
        exitCode: raw.exitCode,
        stdout: raw.stdout.trim() || undefined,
        stderr: raw.stderr.trim() || undefined,
      },
    };
  }

  async openUrlInBrowser(url) {
    if (!this.isSupportedPlatform()) {
      return {
        ok: false,
        isError: true,
        payload: { ok: false, error: 'UNSUPPORTED_OS', message: 'Browser launch requires macOS or Windows.' },
      };
    }
    if (this.customExecutor) {
      const res = await this.customExecutor({ cmd: 'open_url', url });
      return { ok: Boolean(res?.ok), isError: !res?.ok, payload: res };
    }

    let raw;
    if (this.platform === 'win32') {
      const psExe = resolveWindowsPowerShell({ env: this.env });
      const b64Url = Buffer.from(String(url), 'utf8').toString('base64');
      raw = await this.procRunner(
        psExe,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$u = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64Url}')); Start-Process $u`,
        ],
        { timeoutMs: 10_000, env: this.env }
      );
    } else {
      raw = await this.procRunner('/usr/bin/open', [url], { timeoutMs: 10_000, env: this.env });
    }

    const ok = raw.exitCode === 0;
    return {
      ok,
      isError: !ok,
      payload: ok
        ? { ok: true, openedUrl: url }
        : { ok: false, error: 'OPEN_URL_FAILED', stderr: raw.stderr.trim() },
    };
  }
}

// Keep backwards-compatible alias export
export { DesktopGuiBridge as MacOSGuiBridge };
