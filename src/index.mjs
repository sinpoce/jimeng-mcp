import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DesktopGuiBridge, MacOSGuiBridge } from './desktop-gui.mjs';
import { CliRunner } from './runner.mjs';
import { registerCanvasTools } from './tools/canvas.mjs';
import { registerDesktopTools } from './tools/desktop.mjs';
import { registerDirectTools } from './tools/direct.mjs';
import { registerCanvasLayoutTools } from './tools/layout.mjs';
import { collectSystemStatus, registerStatusTools } from './tools/status.mjs';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');

export const SERVER_NAME = 'jimeng-mcp';
export const SERVER_VERSION = pkg.version;

export const SERVER_INSTRUCTIONS = `Control ByteDance Jimeng AI (即梦 AI) & Dreamina across CLI data layers and macOS Desktop GUI:
1. Call \`jimeng_status\` first to inspect installed CLIs (\`dreamina\`, \`jimeng-canvas\`, \`dreamina-canvas\`), login states, credits, active canvas, and macOS \`即梦 AI.app\` window & permissions.
2. Direct Engine (\`jimeng_direct_*\`, wrapping \`dreamina\`):
   - Fast standalone tasks without a canvas: \`jimeng_direct_text2image\` (up to 5.0/5.0Pro), \`jimeng_direct_image2image\`, \`jimeng_direct_image_upscale\`, \`jimeng_direct_video_generate\`, \`jimeng_direct_omni_video\` (Seedance 2.0/2.5 全能参考), and \`jimeng_direct_task\` (query & download).
3. Infinite Canvas Engine (\`jimeng_canvas_*\`, wrapping \`jimeng-canvas\` CN & \`dreamina-canvas\` Global):
   - Manage canvases (\`jimeng_canvas_project\`), live model/voice catalogs (\`jimeng_canvas_catalog\`), resources (\`jimeng_canvas_resource\`), typed nodes (\`jimeng_canvas_node_upsert\`), post-edits (\`jimeng_canvas_node_post_edit\`), credit quote/confirm/run (\`jimeng_canvas_node_lifecycle\`), workflows, and 3D Director Stage.
   - For moving/dragging/arranging nodes cleanly on the infinite canvas without moving the user's mouse, prefer \`jimeng_canvas_layout\` (\`move\`, \`translate\`, \`align\`, \`distribute\`, \`grid\`, \`inspect\`).
4. Desktop GUI & Mouse Drag Automation (\`jimeng_desktop_*\`, for macOS \`即梦 AI.app\` & Windows \`即梦 AI.exe\` / \`Dreamina.exe\`):
   - When physical UI interaction, viewport panning/zooming, dragging sidebar assets/timeline clips/wires, or clicking desktop-only controls is needed:
     a) Inspect windows via \`jimeng_desktop_app\` and inspect live screen layout via \`jimeng_desktop_screenshot\` (1:1 coordinate normalized!) or \`jimeng_desktop_inspect_ui\` (Apple Vision OCR on macOS / WinRT OCR on Windows).
     b) Perform smooth interpolated mouse drags (\`drag\`, \`drag_path\`, \`drag_from_text\`), canvas panning (\`pan_canvas\`), zooming (\`zoom_canvas\`), clicking (\`click\`, \`click_text\`), Unicode typing (\`type_text\`), or hotkeys (\`press_key\`) via \`jimeng_desktop_ui_action\`.`;

/**
 * Create and configure a new `jimeng-mcp` McpServer instance.
 */
export function createJimengMcpServer({ runner, guiBridge, env = process.env } = {}) {
  const cliRunner = runner || new CliRunner({ env });
  const desktopBridge = guiBridge || new DesktopGuiBridge({ env });

  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      instructions: SERVER_INSTRUCTIONS,
    }
  );

  const context = { runner: cliRunner, guiBridge: desktopBridge, env };
  registerStatusTools(server, context);
  registerDirectTools(server, context);
  registerCanvasTools(server, context);
  registerCanvasLayoutTools(server, context);
  registerDesktopTools(server, context);

  return { server, runner: cliRunner, guiBridge: desktopBridge };
}

/**
 * Connect the MCP server to stdio transport.
 */
export async function startStdioServer(options = {}) {
  const { server } = createJimengMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}

export { CliRunner, DesktopGuiBridge, MacOSGuiBridge, collectSystemStatus };
