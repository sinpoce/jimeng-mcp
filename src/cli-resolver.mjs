import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Read PATH from an environment object case-insensitively (handles Windows `Path` vs POSIX `PATH`).
 */
export function readEnvPath(env = process.env) {
  if (!env || typeof env !== 'object') return '';
  if (typeof env.PATH === 'string') return env.PATH;
  if (typeof env.Path === 'string') return env.Path;
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === 'PATH' && typeof v === 'string') return v;
  }
  return '';
}

/**
 * Check whether a path string is absolute on either the target platform or host platform
 * (e.g. `C:\...`, `D:/...`, `\\server\share`, or `/usr/...`).
 */
export function isPlatformAbsolute(p, platform = process.platform) {
  if (!p || typeof p !== 'string') return false;
  if (platform === 'win32') {
    return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\') || path.win32.isAbsolute(p);
  }
  return path.posix.isAbsolute(p);
}

/**
 * Join path segments using platform-appropriate separators (`path.win32` vs `path.posix`).
 */
export function platformJoin(platform, ...segments) {
  const impl = platform === 'win32' ? path.win32 : path.posix;
  return impl.join(...segments);
}

/**
 * Check if a candidate path points to an executable file.
 */
export function isExecutable(filePath, platform = process.platform, fsImpl = fs) {
  if (!filePath) return false;
  try {
    const stat = fsImpl.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform !== 'win32') {
      fsImpl.accessSync(filePath, fsImpl.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Expand tilde (~) in user-supplied paths safely across POSIX and Windows.
 */
export function expandHome(inputPath, homedir = os.homedir(), platform = process.platform) {
  if (!inputPath || typeof inputPath !== 'string') return inputPath;
  if (inputPath === '~') return homedir;
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return platformJoin(platform, homedir, inputPath.slice(2));
  }
  return inputPath;
}

/**
 * Build cross-platform candidate directories for finding official Jimeng / Dreamina CLIs,
 * even when an MCP GUI host spawns the server with a minimal PATH.
 */
export function getSearchDirs({ env = process.env, homedir = os.homedir(), platform = process.platform } = {}) {
  const pathSep = platform === 'win32' ? ';' : ':';
  const rawPath = readEnvPath(env);
  const fromPath = rawPath
    .split(pathSep)
    .map((p) => p.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  const standardDirs = [
    platformJoin(platform, homedir, '.local', 'bin'),
    platformJoin(platform, homedir, '.local', 'jimeng-canvas', 'bin'),
    platformJoin(platform, homedir, '.local', 'dreamina-canvas', 'bin'),
    platformJoin(platform, homedir, 'bin'),
  ];

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || platformJoin(platform, homedir, 'AppData', 'Local');
    const appData = env.APPDATA || platformJoin(platform, homedir, 'AppData', 'Roaming');
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    standardDirs.push(
      platformJoin(platform, localAppData, 'Programs', 'dreamina'),
      platformJoin(platform, localAppData, 'Programs', 'jimeng'),
      platformJoin(platform, localAppData, 'Programs', 'jimeng-canvas', 'bin'),
      platformJoin(platform, localAppData, 'Programs', 'dreamina-canvas', 'bin'),
      platformJoin(platform, localAppData, 'jimeng-canvas', 'bin'),
      platformJoin(platform, localAppData, 'dreamina-canvas', 'bin'),
      platformJoin(platform, localAppData, 'dreamina', 'bin'),
      platformJoin(platform, localAppData, 'Microsoft', 'WinGet', 'Links'),
      platformJoin(platform, localAppData, 'bin'),
      platformJoin(platform, appData, 'npm'),
      platformJoin(platform, homedir, 'scoop', 'shims'),
      platformJoin(platform, programFiles, 'dreamina'),
      platformJoin(platform, programFiles, 'jimeng-canvas')
    );
  } else {
    standardDirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin');
  }

  const seen = new Set();
  const result = [];
  for (const dir of [...fromPath, ...standardDirs]) {
    const expanded = expandHome(dir, homedir, platform);
    const normKey = platform === 'win32' ? expanded.toLowerCase() : expanded;
    if (!seen.has(normKey)) {
      seen.add(normKey);
      result.push(expanded);
    }
  }
  return result;
}

/**
 * Build an enriched environment for child CLI processes without duplicate `Path`/`PATH` keys on Windows.
 */
export function buildChildEnv(baseEnv = process.env, extraEnv = {}, options = {}) {
  const platform = options.platform || process.platform;
  const pathSep = platform === 'win32' ? ';' : ':';
  const dirs = getSearchDirs({ env: baseEnv, homedir: options.homedir, platform });
  const merged = {};

  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (k.toUpperCase() === 'PATH') continue;
    merged[k] = v;
  }
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (k.toUpperCase() === 'PATH') continue;
    merged[k] = v;
  }

  const pathKey = platform === 'win32' ? 'Path' : 'PATH';
  merged[pathKey] = dirs.join(pathSep);
  if (platform === 'win32') {
    // Also expose uppercase PATH only when consumers inspect it in JS; libuv on Windows handles single `Path` cleanly.
  } else {
    merged.PATH = dirs.join(pathSep);
  }
  return merged;
}

/**
 * Search for an executable binary by name across search directories.
 * On Windows, prefers native `.exe` before `.ps1`, `.cmd`, `.bat`.
 */
export function findBinary(names, options = {}) {
  const platform = options.platform || process.platform;
  const homedir = options.homedir || os.homedir();
  const fsImpl = options.fsImpl || fs;
  const exts = platform === 'win32' ? ['', '.exe', '.ps1', '.cmd', '.bat'] : [''];
  const dirs = getSearchDirs({ env: options.env, homedir, platform });

  for (const name of names) {
    if (isPlatformAbsolute(name, platform) || name.startsWith('~')) {
      const expanded = expandHome(name, homedir, platform);
      for (const ext of exts) {
        if (ext && expanded.toLowerCase().endsWith(ext)) {
          if (isExecutable(expanded, platform, fsImpl)) return expanded;
          continue;
        }
        if (isExecutable(expanded + ext, platform, fsImpl)) return expanded + ext;
      }
      continue;
    }
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = platformJoin(platform, dir, name + ext);
        if (isExecutable(candidate, platform, fsImpl)) return candidate;
      }
    }
  }
  return null;
}

/**
 * Resolve the official `dreamina` direct AIGC CLI.
 */
export function resolveDirectCli(options = {}) {
  const env = options.env || process.env;
  const homedir = options.homedir || os.homedir();
  const platform = options.platform || process.platform;
  const fsImpl = options.fsImpl || fs;

  const explicit = env.JIMENG_CLI_PATH || env.DREAMINA_CLI_PATH;
  if (explicit) {
    const resolved = findBinary([explicit], { env, homedir, platform, fsImpl });
    return {
      installed: Boolean(resolved),
      path: resolved,
      configuredPath: explicit,
      source: 'env',
      engine: 'dreamina',
    };
  }

  const resolved = findBinary(['dreamina', 'jimeng'], { env, homedir, platform, fsImpl });
  return {
    installed: Boolean(resolved),
    path: resolved,
    source: resolved ? 'auto' : 'missing',
    engine: 'dreamina',
  };
}

/**
 * Resolve all available Canvas CLI installations (`jimeng-canvas` CN & `dreamina-canvas` Global/Generic).
 */
export function discoverCanvasClis(options = {}) {
  const env = options.env || process.env;
  const homedir = options.homedir || os.homedir();
  const platform = options.platform || process.platform;
  const fsImpl = options.fsImpl || fs;

  // 1. CN jimeng-canvas wrapper or standalone binary
  let cnPath = null;
  let cnSource = 'missing';
  let cnDefaultArgs = [];
  let cnExtraEnv = {};

  const localAppData =
    platform === 'win32' ? env.LOCALAPPDATA || platformJoin(platform, homedir, 'AppData', 'Local') : null;

  const cnBundleCandidates =
    platform === 'win32'
      ? [
          {
            bin: platformJoin(platform, homedir, '.local', 'jimeng-canvas', 'bin', 'dreamina-canvas.exe'),
            stateDir: platformJoin(platform, homedir, '.local', 'jimeng-canvas', 'state'),
          },
          {
            bin: platformJoin(platform, localAppData, 'jimeng-canvas', 'bin', 'dreamina-canvas.exe'),
            stateDir: platformJoin(platform, localAppData, 'jimeng-canvas', 'state'),
          },
        ]
      : [
          {
            bin: platformJoin(platform, homedir, '.local', 'jimeng-canvas', 'bin', 'dreamina-canvas'),
            stateDir: platformJoin(platform, homedir, '.local', 'jimeng-canvas', 'state'),
          },
        ];

  if (env.JIMENG_CANVAS_CLI_PATH) {
    cnPath = findBinary([env.JIMENG_CANVAS_CLI_PATH], { env, homedir, platform, fsImpl });
    cnSource = 'env';
  } else if (platform === 'win32') {
    // On Windows, prefer direct `.exe` inside jimeng-canvas bundle over `.cmd` shims to avoid cmd.exe overhead
    const directBundle = cnBundleCandidates.find((c) => isExecutable(c.bin, platform, fsImpl));
    if (directBundle) {
      cnPath = directBundle.bin;
      cnSource = 'bundle';
      cnDefaultArgs = ['--profile', 'jimeng_cn'];
      cnExtraEnv = { DREAMINA_CANVAS_STATE_DIR: directBundle.stateDir };
    } else {
      cnPath = findBinary(['jimeng-canvas'], { env, homedir, platform, fsImpl });
      if (cnPath) cnSource = 'auto';
    }
  } else {
    cnPath = findBinary(['jimeng-canvas'], { env, homedir, platform, fsImpl });
    if (cnPath) {
      cnSource = 'auto';
    } else {
      const directBundle = cnBundleCandidates.find((c) => isExecutable(c.bin, platform, fsImpl));
      if (directBundle) {
        cnPath = directBundle.bin;
        cnSource = 'bundle';
        cnDefaultArgs = ['--profile', 'jimeng_cn'];
        cnExtraEnv = { DREAMINA_CANVAS_STATE_DIR: directBundle.stateDir };
      }
    }
  }

  // 2. Global / generic `dreamina-canvas` binary (excluding CN bundle directories)
  let globalPath = null;
  let globalSource = 'missing';
  if (env.DREAMINA_CANVAS_CLI_PATH) {
    globalPath = findBinary([env.DREAMINA_CANVAS_CLI_PATH], { env, homedir, platform, fsImpl });
    globalSource = 'env';
  } else {
    const excludedDirs = new Set(
      cnBundleCandidates.map((c) => {
        const d = (platform === 'win32' ? path.win32 : path.posix).dirname(c.bin);
        return platform === 'win32' ? d.toLowerCase() : path.resolve(d);
      })
    );

    const dirs = getSearchDirs({ env, homedir, platform }).filter((d) => {
      const key = platform === 'win32' ? path.win32.normalize(d).toLowerCase() : path.resolve(d);
      return !excludedDirs.has(key);
    });

    const exts = platform === 'win32' ? ['', '.exe', '.ps1', '.cmd', '.bat'] : [''];
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = platformJoin(platform, dir, 'dreamina-canvas' + ext);
        if (isExecutable(candidate, platform, fsImpl)) {
          globalPath = candidate;
          globalSource = 'auto';
          break;
        }
      }
      if (globalPath) break;
    }
  }

  return {
    cn: {
      installed: Boolean(cnPath),
      path: cnPath,
      source: cnSource,
      variant: 'cn',
      defaultArgs: cnDefaultArgs,
      extraEnv: cnExtraEnv,
    },
    global: {
      installed: Boolean(globalPath),
      path: globalPath,
      source: globalSource,
      variant: 'global',
      defaultArgs: [],
      extraEnv: {},
    },
  };
}

/**
 * Select the target Canvas CLI based on requested target ('auto' | 'cn' | 'global').
 */
export function resolveCanvasCli(options = {}) {
  const env = options.env || process.env;
  const requestedTarget = options.target || env.JIMENG_DEFAULT_CANVAS_TARGET || 'auto';
  const discovered = discoverCanvasClis(options);

  if (requestedTarget === 'cn') {
    if (discovered.cn.installed) return { ...discovered.cn, requestedTarget };
    if (discovered.global.installed) {
      return {
        ...discovered.global,
        variant: 'cn-via-global',
        defaultArgs: ['--region', 'cn'],
        requestedTarget,
      };
    }
    return { installed: false, path: null, variant: 'cn', requestedTarget, defaultArgs: [], extraEnv: {} };
  }

  if (requestedTarget === 'global') {
    if (discovered.global.installed) return { ...discovered.global, requestedTarget };
    return { installed: false, path: null, variant: 'global', requestedTarget, defaultArgs: [], extraEnv: {} };
  }

  if (discovered.cn.installed) return { ...discovered.cn, requestedTarget };
  if (discovered.global.installed) return { ...discovered.global, requestedTarget };
  return { installed: false, path: null, variant: 'auto', requestedTarget, defaultArgs: [], extraEnv: {} };
}
