import { execFile } from 'node:child_process';
import { buildChildEnv } from './cli-resolver.mjs';

export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_BUFFER_BYTES = 32 * 1024 * 1024;

/**
 * Documented exit-code contract for `jimeng-canvas` / `dreamina-canvas` (schemaVersion "2").
 */
export const CANVAS_EXIT_CODES = {
  0: {
    category: 'ok',
    summary: 'Command succeeded.',
  },
  1: {
    category: 'failure_or_uncertain',
    summary: 'General or uncertain failure. For writes, inspect the original submitId / operationRef before retrying.',
  },
  2: {
    category: 'invalid_request',
    summary: 'Invalid command arguments, flags, or parameters.',
  },
  10: {
    category: 'confirmation_required',
    summary: 'Explicit user approval required (e.g., credit spend confirmation or node deletion confirmation). Present quote/ceiling to user and wait.',
  },
  11: {
    category: 'login_required',
    summary: 'Authentication required. Start device login and wait for authorization before retrying.',
  },
  13: {
    category: 'policy_or_permission_denied',
    summary: 'Denied by account entitlement, regional policy, or safety policy.',
  },
  20: {
    category: 'operation_incomplete',
    summary: 'Operation is still in progress after wait timeout. Resume waiting with the exact same operationRef / runId.',
  },
};

/**
 * Parse stdout into JSON if possible, handling either pure JSON or trailing JSON block.
 */
export function tryParseJson(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch {
    // Attempt to parse when a CLI emits a single-line notice before a JSON object
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace > 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Parse Go-style duration strings like '30s', '5m', '1m30s', '500ms' into milliseconds.
 */
export function parseDurationToMs(durationStr) {
  if (!durationStr || typeof durationStr !== 'string') return null;
  const trimmed = durationStr.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;

  const regex = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;
  let match;
  let total = 0;
  let matched = false;
  while ((match = regex.exec(trimmed)) !== null) {
    matched = true;
    const val = Number(match[1]);
    const unit = match[2];
    if (unit === 'ms') total += val;
    else if (unit === 's') total += val * 1000;
    else if (unit === 'm') total += val * 60_000;
    else if (unit === 'h') total += val * 3_600_000;
  }
  return matched ? Math.ceil(total) : null;
}

/**
 * Compute an appropriate child-process timeout that gives CLI-level `--poll` or `--timeout`
 * room to finish cleanly before Node kills the process.
 */
export function computeProcessTimeoutMs({ baseTimeoutMs, pollSeconds, cliTimeoutStr, env = process.env } = {}) {
  const configuredBase = Number(env.JIMENG_CLI_TIMEOUT_MS) > 0
    ? Number(env.JIMENG_CLI_TIMEOUT_MS)
    : (baseTimeoutMs || DEFAULT_TIMEOUT_MS);

  let needed = configuredBase;
  if (typeof pollSeconds === 'number' && pollSeconds > 0) {
    needed = Math.max(needed, pollSeconds * 1000 + 30_000);
  }
  const parsedCliTimeout = parseDurationToMs(cliTimeoutStr);
  if (parsedCliTimeout && parsedCliTimeout > 0) {
    needed = Math.max(needed, parsedCliTimeout + 30_000);
  }
  return needed;
}

/**
 * Escape a single argument safely for Windows `cmd.exe /d /s /c` when invoking `.cmd`/`.bat` shims
 * on Node.js >= 20.12 (where direct `execFile` on `.cmd` throws `EINVAL` per CVE-2024-27980).
 */
export function quoteWindowsCmdArg(arg) {
  const str = String(arg);
  if (str.length > 0 && !/[ \t"&()<>^|%]/.test(str)) {
    return str;
  }
  // Escape internal quotes and percent signs so cmd.exe does not expand %VAR%
  const escaped = str
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1')
    .replace(/%/g, '%%');
  return `"${escaped}"`;
}

/**
 * Prepare cross-platform `execFile` invocation tuple `{ file, argv, options }`
 * handling Windows `.exe`, `.ps1`, and `.cmd`/`.bat` wrappers safely.
 */
export function prepareProcessInvocation(binaryPath, args = [], platform = process.platform, env = process.env) {
  if (platform === 'win32' && typeof binaryPath === 'string') {
    const lower = binaryPath.toLowerCase();
    if (lower.endsWith('.ps1')) {
      const sysRoot = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
      const psExe = `${sysRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
      return {
        file: psExe,
        argv: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', binaryPath, ...args],
        verbatimArgs: false,
      };
    }
    if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
      const comspec = env.ComSpec || env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe';
      const commandLine = [quoteWindowsCmdArg(binaryPath), ...args.map(quoteWindowsCmdArg)].join(' ');
      return {
        file: comspec,
        argv: ['/d', '/s', '/c', `"${commandLine}"`],
        verbatimArgs: true,
      };
    }
  }
  return {
    file: binaryPath,
    argv: args,
    verbatimArgs: false,
  };
}

/**
 * Execute a CLI binary safely via `execFile` (no arbitrary shell interpolation).
 */
export function defaultExecFile({
  binaryPath,
  args = [],
  timeoutMs = DEFAULT_TIMEOUT_MS,
  env = process.env,
  extraEnv = {},
  cwd,
  platform = process.platform,
}) {
  return new Promise((resolve) => {
    const childEnv = buildChildEnv(env, extraEnv, { platform });
    const invocation = prepareProcessInvocation(binaryPath, args, platform, childEnv);
    execFile(
      invocation.file,
      invocation.argv,
      {
        env: childEnv,
        cwd: cwd || process.cwd(),
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        windowsHide: true,
        windowsVerbatimArguments: invocation.verbatimArgs,
      },
      (error, stdout = '', stderr = '') => {
        const outStr = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout || '');
        const errStr = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr || '');

        if (!error) {
          resolve({
            exitCode: 0,
            timedOut: false,
            signal: null,
            stdout: outStr,
            stderr: errStr,
          });
          return;
        }

        const timedOut = Boolean(error.killed && (error.signal === 'SIGTERM' || error.code === 'ETIMEDOUT'));
        const numericCode = typeof error.code === 'number' ? error.code : (timedOut ? 124 : 1);
        resolve({
          exitCode: numericCode,
          timedOut,
          signal: error.signal || null,
          spawnError: typeof error.code === 'string' ? `${error.code}: ${error.message}` : undefined,
          stdout: outStr,
          stderr: errStr,
        });
      }
    );
  });
}

/**
 * Runner wrapper that normalizes output from both `dreamina` and `jimeng-canvas` / `dreamina-canvas`.
 */
export class CliRunner {
  constructor({ executor = defaultExecFile, env = process.env } = {}) {
    this.executor = executor;
    this.env = env;
    this.canvasCapabilitiesCache = new Map();
  }

  async runDirect(directCli, args, options = {}) {
    if (!directCli?.installed || !directCli?.path) {
      return {
        ok: false,
        isError: true,
        payload: {
          ok: false,
          engine: 'dreamina',
          error: 'CLI_NOT_FOUND',
          message:
            'Official `dreamina` CLI was not found on this machine. Install the official Jimeng/Dreamina AIGC CLI or set JIMENG_CLI_PATH to its binary path.',
        },
      };
    }

    const timeoutMs = computeProcessTimeoutMs({
      baseTimeoutMs: options.timeoutMs,
      pollSeconds: options.pollSeconds,
      env: this.env,
    });

    const raw = await this.executor({
      binaryPath: directCli.path,
      args,
      timeoutMs,
      env: this.env,
      cwd: options.cwd,
    });

    const parsed = tryParseJson(raw.stdout) ?? tryParseJson(raw.stderr);
    const ok = raw.exitCode === 0 && !(parsed && parsed.ok === false);

    const payload = {
      ok,
      engine: 'dreamina',
      binary: directCli.path,
      args,
      exitCode: raw.exitCode,
      ...(raw.timedOut ? { timedOut: true, timeoutMs } : {}),
      ...(raw.spawnError ? { spawnError: raw.spawnError } : {}),
      ...(parsed !== null
        ? { result: parsed }
        : {
            stdout: raw.stdout.trim() || undefined,
            stderr: raw.stderr.trim() || undefined,
          }),
    };

    if (parsed !== null && raw.stderr.trim()) {
      payload.stderr = raw.stderr.trim();
    }

    return {
      ok,
      isError: !ok,
      payload,
    };
  }

  async runCanvas(canvasCli, subArgs, options = {}) {
    if (!canvasCli?.installed || !canvasCli?.path) {
      return {
        ok: false,
        isError: true,
        payload: {
          ok: false,
          engine: 'canvas',
          requestedTarget: canvasCli?.requestedTarget || 'auto',
          error: 'CANVAS_CLI_NOT_FOUND',
          message:
            'Official `jimeng-canvas` / `dreamina-canvas` CLI was not found on this machine. Install it or set JIMENG_CANVAS_CLI_PATH / DREAMINA_CANVAS_CLI_PATH.',
        },
      };
    }

    const globalFlags = ['--format', 'json', '--non-interactive'];
    const profile = options.profile || this.env.JIMENG_CANVAS_PROFILE;
    const region = options.region || this.env.JIMENG_CANVAS_REGION;

    if (profile) globalFlags.push('--profile', profile);
    if (region) globalFlags.push('--region', region);
    if (options.yes) globalFlags.push('--yes');

    const fullArgs = [...(canvasCli.defaultArgs || []), ...subArgs, ...globalFlags];

    const timeoutMs = computeProcessTimeoutMs({
      baseTimeoutMs: options.timeoutMs,
      cliTimeoutStr: options.cliTimeoutStr,
      env: this.env,
    });

    const raw = await this.executor({
      binaryPath: canvasCli.path,
      args: fullArgs,
      timeoutMs,
      env: this.env,
      extraEnv: canvasCli.extraEnv || {},
      cwd: options.cwd,
    });

    const parsed = tryParseJson(raw.stdout) ?? tryParseJson(raw.stderr);
    const exitMeta = CANVAS_EXIT_CODES[raw.exitCode] || {
      category: raw.timedOut ? 'process_timeout' : 'unknown_exit_code',
      summary: raw.timedOut
        ? `CLI process exceeded ${timeoutMs}ms timeout.`
        : `Exited with status code ${raw.exitCode}.`,
    };

    const ok = raw.exitCode === 0 && !(parsed && parsed.ok === false);
    // Exit 10 (confirmation_required) and Exit 20 (operation_incomplete) are structured control-flow states, not crashes
    const isSoftControlState = raw.exitCode === 10 || raw.exitCode === 20;

    const payload = {
      ok,
      engine: 'canvas',
      variant: canvasCli.variant,
      binary: canvasCli.path,
      args: subArgs,
      exitCode: raw.exitCode,
      exitCategory: exitMeta.category,
      exitSummary: exitMeta.summary,
      ...(raw.exitCode === 10 ? { requiresUserConfirmation: true } : {}),
      ...(raw.exitCode === 20 ? { operationStillRunning: true } : {}),
      ...(raw.timedOut ? { timedOut: true, timeoutMs } : {}),
      ...(raw.spawnError ? { spawnError: raw.spawnError } : {}),
      ...(parsed !== null
        ? { response: parsed }
        : {
            stdout: raw.stdout.trim() || undefined,
            stderr: raw.stderr.trim() || undefined,
          }),
    };

    if (parsed !== null && raw.stderr.trim()) {
      payload.stderr = raw.stderr.trim();
    }

    return {
      ok,
      isError: !ok && !isSoftControlState,
      payload,
    };
  }

  /**
   * Inspect `<canvasCli> schema --format json` once per binary path to auto-adapt
   * across CLI versions (e.g. v1.4 `model list` / `voice list` / `node find` vs v1.5 `model ls` / `voice ls` / `node ls`).
   */
  async getCanvasCapabilities(canvasCli) {
    const fallback = {
      modelListSubcmd: 'ls',
      hasModelFind: false,
      voiceListSubcmd: 'ls',
      nodeListSubcmd: 'ls',
      workflowListSubcmd: 'ls',
      hasCatalogList: true,
      hasSkillList: true,
      hasSpace: true,
      hasTeam: true,
      hasNodeVideoEdit: true,
      supportsVoiceName: false,
    };

    if (!canvasCli?.installed || !canvasCli?.path) return fallback;
    if (this.canvasCapabilitiesCache.has(canvasCli.path)) {
      return this.canvasCapabilitiesCache.get(canvasCli.path);
    }

    const res = await this.runCanvas(canvasCli, ['schema'], { timeoutMs: 15_000 });
    const subcommands = res.payload?.response?.data?.subcommands;
    if (!Array.isArray(subcommands)) {
      return fallback;
    }

    const findCmd = (list, name) => (Array.isArray(list) ? list.find((c) => c.name === name) : null);
    const hasSub = (parentName, subName) => Boolean(findCmd(findCmd(subcommands, parentName)?.subcommands, subName));

    const nodeCmd = findCmd(subcommands, 'node');
    const nodeCreateCmd = findCmd(nodeCmd?.subcommands, 'create');
    const nodeCreateAudio = findCmd(nodeCreateCmd?.subcommands, 'audio');
    const audioFlags = Array.isArray(nodeCreateAudio?.flags) ? nodeCreateAudio.flags.map((f) => f.name) : [];

    const capabilities = {
      modelListSubcmd: hasSub('model', 'ls') ? 'ls' : 'list',
      hasModelFind: hasSub('model', 'find'),
      voiceListSubcmd: hasSub('voice', 'ls') ? 'ls' : 'list',
      nodeListSubcmd: hasSub('node', 'ls') ? 'ls' : 'find',
      workflowListSubcmd: hasSub('workflow', 'ls') ? 'ls' : 'list',
      hasCatalogList: hasSub('catalog', 'list'),
      hasSkillList: hasSub('skill', 'list'),
      hasSpace: Boolean(findCmd(subcommands, 'space')),
      hasTeam: Boolean(findCmd(subcommands, 'team')),
      hasNodeVideoEdit: hasSub('node', 'video-edit'),
      supportsVoiceName: audioFlags.includes('voice-name'),
    };

    this.canvasCapabilitiesCache.set(canvasCli.path, capabilities);
    return capabilities;
  }
}

/**
 * Convert a runner result into an MCP CallToolResult object.
 */
export function toMcpToolResult({ isError, payload }) {
  return {
    isError: Boolean(isError),
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

/**
 * Helper to append CLI flags cleanly from key/value descriptors.
 */
export function pushFlag(args, flagName, value) {
  if (value === undefined || value === null || value === '') return;
  if (typeof value === 'boolean') {
    if (value) args.push(`--${flagName}`);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item !== undefined && item !== null && item !== '') {
        args.push(`--${flagName}`, String(item));
      }
    }
    return;
  }
  args.push(`--${flagName}`, String(value));
}
