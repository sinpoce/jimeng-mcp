#!/usr/bin/env node
import {
  CliRunner,
  DesktopGuiBridge,
  SERVER_NAME,
  SERVER_VERSION,
  collectSystemStatus,
  startStdioServer,
} from '../src/index.mjs';

function printHelp() {
  const text = `${SERVER_NAME} v${SERVER_VERSION}
Universal Model Context Protocol (MCP) server for ByteDance Jimeng AI (即梦 AI) & Dreamina.

Usage:
  jimeng-mcp            Start the MCP server over stdio (default for MCP clients)
  jimeng-mcp doctor     Inspect detected official CLIs, versions, login state, and active canvas
  jimeng-mcp --version  Print server version
  jimeng-mcp --help     Show this help message

Environment Variables:
  JIMENG_CLI_PATH               Explicit path to official 'dreamina' direct AIGC CLI binary
  JIMENG_CANVAS_CLI_PATH        Explicit path to official 'jimeng-canvas' (CN) CLI binary
  DREAMINA_CANVAS_CLI_PATH      Explicit path to official 'dreamina-canvas' (Global) CLI binary
  JIMENG_DEFAULT_CANVAS_TARGET  Default canvas target: 'auto' (default), 'cn', or 'global'
  JIMENG_CANVAS_PROFILE         Optional default --profile override for Canvas CLI
  JIMENG_CANVAS_REGION          Optional default --region override for Canvas CLI
  JIMENG_CLI_TIMEOUT_MS         Default CLI execution timeout in ms (default: 120000)
  JIMENG_MCP_DISABLE_RAW_EXEC   Set to '1' to disable the raw 'jimeng_cli_exec' escape-hatch tool
`;
  process.stdout.write(text);
}

async function main() {
  const arg = process.argv[2];

  if (arg === '-h' || arg === '--help' || arg === 'help') {
    printHelp();
    return;
  }

  if (arg === '-v' || arg === '--version' || arg === 'version') {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }

  if (arg === 'doctor') {
    const runner = new CliRunner();
    const guiBridge = new DesktopGuiBridge();
    const report = await collectSystemStatus({ runner, guiBridge, includeAuth: true });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  await startStdioServer();
}

main().catch((err) => {
  process.stderr.write(`[${SERVER_NAME}] Fatal error: ${err?.stack || err}\n`);
  process.exit(1);
});
