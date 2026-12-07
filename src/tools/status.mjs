import { z } from 'zod';
import { discoverCanvasClis, resolveCanvasCli, resolveDirectCli } from '../cli-resolver.mjs';
import { toMcpToolResult } from '../runner.mjs';

/**
 * Collect comprehensive diagnostic status for both official Jimeng / Dreamina CLIs
 * and the macOS `即梦 AI.app` desktop client.
 */
export async function collectSystemStatus({ runner, guiBridge = null, env = process.env, includeAuth = true } = {}) {
  const directCli = resolveDirectCli({ env });
  const canvasClis = discoverCanvasClis({ env });
  const defaultCanvas = resolveCanvasCli({ env, target: 'auto' });

  const tasks = [];

  // 1. Direct `dreamina` CLI probe
  const directReport = {
    installed: directCli.installed,
    path: directCli.path,
    source: directCli.source,
    version: null,
    loggedIn: null,
    credits: null,
  };

  if (directCli.installed) {
    tasks.push(
      (async () => {
        const verRes = await runner.runDirect(directCli, ['version'], { timeoutMs: 10_000 });
        directReport.version = verRes.payload?.result ?? verRes.payload?.stdout ?? null;

        if (includeAuth) {
          const creditRes = await runner.runDirect(directCli, ['user_credit'], { timeoutMs: 15_000 });
          if (creditRes.ok) {
            directReport.loggedIn = true;
            directReport.credits = creditRes.payload?.result ?? creditRes.payload?.stdout ?? null;
          } else {
            const msg =
              creditRes.payload?.stdout ||
              creditRes.payload?.stderr ||
              JSON.stringify(creditRes.payload?.result || '');
            directReport.loggedIn = false;
            directReport.authMessage = msg;
          }
        }
      })()
    );
  }

  // 2. Canvas CLIs (`jimeng-canvas` CN & `dreamina-canvas` Global) probes
  const buildCanvasReport = (cliInfo) => ({
    installed: cliInfo.installed,
    path: cliInfo.path,
    source: cliInfo.source,
    variant: cliInfo.variant,
    version: null,
    auth: null,
    currentCanvas: null,
  });

  const cnReport = buildCanvasReport(canvasClis.cn);
  const globalReport = buildCanvasReport(canvasClis.global);

  const probeCanvasVariant = async (cliInfo, report, checkCurrentCanvas) => {
    if (!cliInfo.installed) return;
    const verRes = await runner.runCanvas(cliInfo, ['version'], { timeoutMs: 10_000 });
    report.version = verRes.payload?.response?.data ?? verRes.payload?.stdout ?? null;

    if (includeAuth) {
      const authRes = await runner.runCanvas(cliInfo, ['auth', 'status'], { timeoutMs: 15_000 });
      report.auth = authRes.payload?.response?.data ?? authRes.payload?.response ?? null;

      if (checkCurrentCanvas && report.auth?.loggedIn) {
        const curRes = await runner.runCanvas(cliInfo, ['canvas', 'current'], { timeoutMs: 15_000 });
        if (curRes.ok) {
          report.currentCanvas = curRes.payload?.response?.data ?? null;
        }
      }
    }
  };

  tasks.push(probeCanvasVariant(canvasClis.cn, cnReport, defaultCanvas.path === canvasClis.cn.path));
  tasks.push(
    probeCanvasVariant(
      canvasClis.global,
      globalReport,
      defaultCanvas.path === canvasClis.global.path && canvasClis.global.path !== canvasClis.cn.path
    )
  );

  // 3. macOS Desktop App (`即梦 AI.app`) GUI & permission probe
  let desktopReport = {
    supported: false,
    platform: process.platform,
  };

  if (guiBridge && guiBridge.isSupportedPlatform()) {
    tasks.push(
      (async () => {
        const guiStatus = await guiBridge.invoke({ cmd: 'status' }, { timeoutMs: 25_000 });
        if (guiStatus.ok) {
          desktopReport = {
            supported: true,
            ...guiStatus.payload,
          };
        } else {
          desktopReport = {
            supported: false,
            error: guiStatus.payload?.error,
            message: guiStatus.payload?.message,
          };
        }
      })()
    );
  }

  await Promise.all(tasks);

  const anyInstalled =
    directCli.installed ||
    canvasClis.cn.installed ||
    canvasClis.global.installed ||
    Boolean(desktopReport?.installed);

  return {
    ok: anyInstalled,
    platform: process.platform,
    nodeVersion: process.version,
    defaultCanvasTarget: defaultCanvas.installed ? defaultCanvas.variant : 'none',
    engines: {
      direct: directReport,
      canvas: {
        cn: cnReport,
        global: globalReport,
      },
      desktop: desktopReport,
    },
    ...(anyInstalled
      ? {}
      : {
          hint: 'Neither `dreamina`, `jimeng-canvas` / `dreamina-canvas`, nor `即梦 AI.app` was detected. Install at least one official Jimeng/Dreamina CLI or configure JIMENG_CLI_PATH / JIMENG_CANVAS_CLI_PATH.',
        }),
  };
}

export function registerStatusTools(server, { runner, guiBridge, env = process.env }) {
  server.registerTool(
    'jimeng_status',
    {
      title: 'Jimeng / Dreamina CLI & Desktop App Status',
      description:
        'Check installed official Jimeng AI / Dreamina CLIs (`dreamina` direct AIGC CLI and `jimeng-canvas` / `dreamina-canvas` infinite canvas CLI), OAuth login states, remaining credits, active canvas, and macOS `即梦 AI.app` desktop window & Accessibility/ScreenCapture permissions. Call this first before running generation or GUI drag workflows.',
      inputSchema: z.object({
        include_auth: z
          .boolean()
          .optional()
          .describe('Check live login status, account credits, and current selected canvas (default: true).'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ include_auth = true }) => {
      const report = await collectSystemStatus({
        runner,
        guiBridge,
        env,
        includeAuth: include_auth,
      });
      return toMcpToolResult({ isError: !report.ok, payload: report });
    }
  );
}
