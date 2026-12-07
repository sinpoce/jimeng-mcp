import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import {
  buildChildEnv,
  discoverCanvasClis,
  expandHome,
  resolveDirectCli,
} from '../src/cli-resolver.mjs';
import { SWIFT_SOURCE_PATH, WINDOWS_PS1_PATH } from '../src/desktop-gui.mjs';
import { CliRunner, DesktopGuiBridge, createJimengMcpServer } from '../src/index.mjs';
import {
  computeProcessTimeoutMs,
  parseDurationToMs,
  prepareProcessInvocation,
  quoteWindowsCmdArg,
  tryParseJson,
} from '../src/runner.mjs';
import { computeLayoutPlan, detectLayoutOverlaps } from '../src/tools/layout.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '../bin/jimeng-mcp.mjs');

function createStubBinDir(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimeng-mcp-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const ext = process.platform === 'win32' ? '.exe' : '';
  const stubContent = process.platform === 'win32' ? 'MZ' : '#!/usr/bin/env sh\nexit 0\n';

  const dreaminaBin = path.join(tmpDir, `dreamina${ext}`);
  const jimengCanvasBin = path.join(tmpDir, `jimeng-canvas${ext}`);
  const dreaminaCanvasBin = path.join(tmpDir, `dreamina-canvas${ext}`);

  for (const p of [dreaminaBin, jimengCanvasBin, dreaminaCanvasBin]) {
    fs.writeFileSync(p, stubContent, { mode: 0o755 });
  }

  return {
    tmpDir,
    env: {
      ...process.env,
      JIMENG_CLI_PATH: dreaminaBin,
      JIMENG_CANVAS_CLI_PATH: jimengCanvasBin,
      DREAMINA_CANVAS_CLI_PATH: dreaminaCanvasBin,
    },
  };
}

async function connectTestClient(t, { executor, guiExecutor = null, env, platform }) {
  const runner = new CliRunner({ executor, env });
  const guiBridge = new DesktopGuiBridge({
    executor:
      guiExecutor ||
      (async () => ({
        ok: true,
        installed: false,
        running: false,
        windows: [],
      })),
    env,
    platform,
  });
  const { server } = createJimengMcpServer({ runner, guiBridge, env });
  const client = new Client({ name: 'jimeng-mcp-test-client', version: '1.2.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  return { client, runner, guiBridge };
}

test('helper utilities parse durations, tilde paths, and JSON cleanly', () => {
  assert.equal(expandHome('~/videos/shot1.mp4', '/mock/home', 'darwin'), '/mock/home/videos/shot1.mp4');
  assert.equal(expandHome('~\\videos\\shot1.mp4', 'C:\\Users\\Alice', 'win32'), 'C:\\Users\\Alice\\videos\\shot1.mp4');
  assert.equal(parseDurationToMs('30s'), 30_000);
  assert.equal(parseDurationToMs('2m15s'), 135_000);
  assert.equal(parseDurationToMs('500ms'), 500);
  assert.equal(computeProcessTimeoutMs({ baseTimeoutMs: 60_000, pollSeconds: 180, env: {} }), 210_000);
  assert.deepEqual(tryParseJson('Notice: refreshing token\n{"ok":true,"credits":120}'), {
    ok: true,
    credits: 120,
  });
});

test('Windows CLI resolver, PATH deduplication, and cmd/ps1 process invocation handle win32 edge cases', () => {
  const winFiles = new Set([
    'C:\\Users\\Alice\\AppData\\Local\\Programs\\dreamina\\dreamina.exe',
    'C:\\Users\\Alice\\.local\\jimeng-canvas\\bin\\dreamina-canvas.exe',
    'C:\\Users\\Alice\\AppData\\Local\\dreamina-canvas\\bin\\dreamina-canvas.exe',
  ]);
  const mockFs = {
    constants: { X_OK: 1 },
    statSync(p) {
      if (winFiles.has(p)) return { isFile: () => true };
      throw new Error('ENOENT');
    },
    accessSync() {},
  };

  const winEnv = {
    Path: 'C:\\Windows\\system32;C:\\Windows',
    LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
    APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
    SystemRoot: 'C:\\Windows',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
  };

  // Verify no duplicate Path/PATH keys on win32
  const childEnv = buildChildEnv(winEnv, { CUSTOM_FLAG: '1' }, { platform: 'win32', homedir: 'C:\\Users\\Alice' });
  const pathKeys = Object.keys(childEnv).filter((k) => k.toUpperCase() === 'PATH');
  assert.deepEqual(pathKeys, ['Path']);
  assert.ok(childEnv.Path.includes('C:\\Users\\Alice\\.local\\bin'));

  // Verify direct & canvas binary resolution on win32
  const direct = resolveDirectCli({
    env: winEnv,
    homedir: 'C:\\Users\\Alice',
    platform: 'win32',
    fsImpl: mockFs,
  });
  assert.equal(direct.installed, true);
  assert.equal(direct.path, 'C:\\Users\\Alice\\AppData\\Local\\Programs\\dreamina\\dreamina.exe');

  const canvases = discoverCanvasClis({
    env: winEnv,
    homedir: 'C:\\Users\\Alice',
    platform: 'win32',
    fsImpl: mockFs,
  });
  assert.equal(canvases.cn.installed, true);
  assert.equal(canvases.cn.path, 'C:\\Users\\Alice\\.local\\jimeng-canvas\\bin\\dreamina-canvas.exe');
  assert.deepEqual(canvases.cn.defaultArgs, ['--profile', 'jimeng_cn']);
  assert.equal(canvases.global.installed, true);
  assert.equal(canvases.global.path, 'C:\\Users\\Alice\\AppData\\Local\\dreamina-canvas\\bin\\dreamina-canvas.exe');

  // Verify safe `.cmd` and `.ps1` invocation builders on win32 (CVE-2024-27980 safe)
  assert.equal(quoteWindowsCmdArg('hello world & %PATH%'), '"hello world & %%PATH%%"');
  const cmdInv = prepareProcessInvocation('C:\\Tools\\jimeng-canvas.cmd', ['model', 'ls', '--type', 'video'], 'win32', winEnv);
  assert.equal(cmdInv.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(cmdInv.verbatimArgs, true);

  const ps1Inv = prepareProcessInvocation('C:\\Tools\\jimeng-canvas.ps1', ['version'], 'win32', winEnv);
  assert.ok(ps1Inv.file.endsWith('powershell.exe'));
  assert.ok(ps1Inv.argv.includes('-File'));
});

test('Windows & macOS native GUI helper scripts pass static parity and C# 5.0 compatibility checks', () => {
  assert.ok(fs.existsSync(SWIFT_SOURCE_PATH), 'macos_gui_helper.swift must exist');
  assert.ok(fs.existsSync(WINDOWS_PS1_PATH), 'windows_gui_helper.ps1 must exist');

  const swiftSrc = fs.readFileSync(SWIFT_SOURCE_PATH, 'utf8');
  const ps1Src = fs.readFileSync(WINDOWS_PS1_PATH, 'utf8');

  // Extract embedded C# block from PowerShell helper and verify pure C# 5.0 syntax (Windows PowerShell 5.1)
  const csMatch = ps1Src.match(/\$csharpSource = @'([\s\S]*?)'@/);
  assert.ok(csMatch, 'Embedded C# block must be present in windows_gui_helper.ps1');
  const csCode = csMatch[1];

  assert.equal(csCode.includes('$"'), false, 'Must not use C# 6 string interpolation ($") in PowerShell 5.1 Add-Type');
  assert.equal(csCode.includes('?.'), false, 'Must not use C# 6 null-conditional (?.) in PowerShell 5.1 Add-Type');
  assert.equal(/\bout\s+var\b/.test(csCode), false, 'Must not use C# 7 inline out var declarations');

  // Verify balanced braces in C# source
  const openBraces = (csCode.match(/\{/g) || []).length;
  const closeBraces = (csCode.match(/\}/g) || []).length;
  assert.equal(openBraces, closeBraces, 'C# braces must be balanced');

  // Verify all 15 UI action types exist identically in both macOS Swift and Windows PowerShell helpers
  const requiredActions = [
    'drag',
    'drag_path',
    'drag_from_text',
    'pan_canvas',
    'zoom_canvas',
    'click',
    'double_click',
    'right_click',
    'hover',
    'click_text',
    'double_click_text',
    'right_click_text',
    'scroll',
    'type_text',
    'press_key',
  ];
  for (const act of requiredActions) {
    assert.ok(swiftSrc.includes(`"${act}"`), `macos_gui_helper.swift missing action ${act}`);
    assert.ok(ps1Src.includes(`'${act}'`), `windows_gui_helper.ps1 missing action ${act}`);
  }
});

test('Windows DesktopGuiBridge encodes UTF-8 Chinese requests via Base64 to powershell.exe cleanly', async () => {
  const spawned = [];
  const winBridge = new DesktopGuiBridge({
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    procRunner: async (binary, args) => {
      spawned.push({ binary, args });
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          platform: 'win32',
          matchedText: { text: '无限画布', center_x: 110, center_y: 220 },
        }),
        stderr: '',
      };
    },
  });

  const res = await winBridge.invoke({
    cmd: 'action',
    action: 'drag_from_text',
    text: '角色资产_丑狐',
    toX: 680,
    toY: 420,
  });

  assert.equal(res.ok, true);
  assert.equal(spawned.length, 1);
  assert.ok(spawned[0].binary.toLowerCase().endsWith('powershell.exe'));
  const b64Idx = spawned[0].args.indexOf('-RequestBase64');
  assert.ok(b64Idx > 0);
  const decoded = JSON.parse(Buffer.from(spawned[0].args[b64Idx + 1], 'base64').toString('utf8'));
  assert.equal(decoded.text, '角色资产_丑狐');
  assert.equal(decoded.toX, 680);
  assert.deepEqual(decoded.appNames, ['即梦 AI', 'Dreamina']);

  // Also test Windows browser launch
  const urlRes = await winBridge.openUrlInBrowser('https://jimeng.jianying.com/ai-tool/ai-canvas/123');
  assert.equal(urlRes.ok, true);
  assert.equal(spawned.length, 2);
});

test('registers all 25 tools and dispatches full matrix across direct, canvas, layout, and desktop engines', async (t) => {
  const { env } = createStubBinDir(t);
  const cliCalls = [];
  const guiCalls = [];

  const v15Schema = {
    schemaVersion: '2',
    ok: true,
    data: {
      subcommands: [
        { name: 'model', subcommands: [{ name: 'ls' }] },
        { name: 'voice', subcommands: [{ name: 'ls' }] },
        { name: 'catalog', subcommands: [{ name: 'list' }] },
        { name: 'skill', subcommands: [{ name: 'list' }] },
        { name: 'space', subcommands: [{ name: 'current' }, { name: 'use' }] },
        { name: 'team', subcommands: [{ name: 'ls' }] },
        { name: 'node', subcommands: [{ name: 'ls' }, { name: 'video-edit' }, { name: 'create', subcommands: [{ name: 'audio', flags: [{ name: 'voice-id' }] }] }] },
        { name: 'workflow', subcommands: [{ name: 'ls' }] },
      ],
    },
  };

  const { client } = await connectTestClient(t, {
    env,
    guiExecutor: async (req) => {
      guiCalls.push(req);
      return {
        ok: true,
        action: req.action || req.cmd,
        window: { windowId: 1001, x: 0, y: 0, width: 1440, height: 900 },
        items: [{ text: '无限画布', center_x: 92, center_y: 188 }],
      };
    },
    executor: async (req) => {
      cliCalls.push(req);
      if (req.args[0] === 'schema') {
        return { exitCode: 0, stdout: JSON.stringify(v15Schema), stderr: '' };
      }
      if (req.args[0] === 'canvas' && req.args[1] === 'current') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            schemaVersion: '2',
            ok: true,
            data: { currentCanvas: { canvas: { projectId: 'proj_auto_1', webUrl: 'https://jimeng.jianying.com/canvas/1' } } },
          }),
          stderr: '',
        };
      }
      if (req.args[0] === 'node' && req.args[1] === 'show') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            schemaVersion: '2',
            ok: true,
            data: {
              projectId: 'proj_auto_1',
              nodes: [
                { result: 'FOUND', node: { nodeId: 'node_1', type: 'image', title: 'Shot 1', layout: { x: 100, y: 100, width: 400, height: 300 } } },
                { result: 'FOUND', node: { nodeId: 'node_2', type: 'video', title: 'Shot 2', layout: { x: 200, y: 120, width: 500, height: 300 } } },
              ],
            },
          }),
          stderr: '',
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ schemaVersion: '2', ok: true, data: { items: [] } }),
        stderr: '',
      };
    },
  });

  const { tools } = await client.listTools();
  assert.equal(tools.length, 25);

  // Exercise Direct CLI tools
  for (const call of [
    { name: 'jimeng_direct_auth', arguments: { action: 'login_headless' } },
    { name: 'jimeng_direct_auth', arguments: { action: 'check_login', device_code: 'dev_1', poll: 5 } },
    { name: 'jimeng_direct_session', arguments: { action: 'create', name: 'EP01' } },
    { name: 'jimeng_direct_text2image', arguments: { prompt: 'bamboo forest', resolution_type: '2k', ratio: '16:9' } },
    { name: 'jimeng_direct_image2image', arguments: { images: ['/tmp/a.png'], prompt: 'night', resolution_type: '2k' } },
    { name: 'jimeng_direct_image_upscale', arguments: { image: '/tmp/a.png', resolution_type: '4k' } },
    { name: 'jimeng_direct_video_generate', arguments: { mode: 'frames2video', first_frame: '/tmp/f1.png', last_frame: '/tmp/f2.png', video_resolution: '720p' } },
    { name: 'jimeng_direct_omni_video', arguments: { images: ['/tmp/c.png'], prompt: '@c walks', model_version: 'seedance2.5', video_resolution: '1080p' } },
    { name: 'jimeng_direct_task', arguments: { action: 'query', submit_id: 'sub_1', download_dir: '/tmp/out' } },
  ]) {
    const res = await client.callTool(call);
    assert.equal(res.isError, false, `Failed tool call: ${call.name}`);
  }

  // Exercise Canvas & Layout tools
  for (const call of [
    { name: 'jimeng_canvas_auth', arguments: { action: 'briefing' } },
    { name: 'jimeng_canvas_auth', arguments: { action: 'space_use', space_kind: 'personal' } },
    { name: 'jimeng_canvas_project', arguments: { action: 'create', name: 'Test Story' } },
    { name: 'jimeng_canvas_catalog', arguments: { action: 'catalog', types: ['image', 'video'] } },
    { name: 'jimeng_canvas_resource', arguments: { action: 'upload', file: '/tmp/ref.png', type: 'image' } },
    { name: 'jimeng_canvas_node_upsert', arguments: { operation: 'create', node_type: 'element', title: 'Hero', main: 'node:node_1' } },
    { name: 'jimeng_canvas_layout', arguments: { action: 'grid', node_ids: ['node_1', 'node_2'], columns: 2 } },
    { name: 'jimeng_canvas_node_post_edit', arguments: { action: 'upscale_video', node_ids: ['node_2'], resolution: '4k' } },
    { name: 'jimeng_canvas_node_lifecycle', arguments: { action: 'quote', node_ids: ['node_2'] } },
    { name: 'jimeng_canvas_operation', arguments: { action: 'status', operation_ref: 'op_1' } },
    { name: 'jimeng_canvas_workflow', arguments: { action: 'capabilities' } },
    { name: 'jimeng_canvas_director', arguments: { subcommand: 'catalog' } },
    { name: 'jimeng_cli_exec', arguments: { cli: 'jimeng-canvas', args: ['version'] } },
  ]) {
    const res = await client.callTool(call);
    assert.equal(res.isError, false, `Failed canvas tool call: ${call.name}`);
  }

  // Exercise Desktop GUI tools
  for (const call of [
    { name: 'jimeng_desktop_app', arguments: { action: 'status' } },
    { name: 'jimeng_desktop_screenshot', arguments: { return_image: false } },
    { name: 'jimeng_desktop_inspect_ui', arguments: { query: '无限画布' } },
    { name: 'jimeng_desktop_ui_action', arguments: { action: 'drag', from_x: 100, from_y: 100, to_x: 400, to_y: 300, modifiers: ['alt'] } },
    { name: 'jimeng_desktop_ui_action', arguments: { action: 'drag_path', waypoints: [{ x: 10, y: 10 }, { x: 80, y: 120 }, { x: 200, y: 140 }] } },
    { name: 'jimeng_desktop_ui_action', arguments: { action: 'pan_canvas', dx: -300, dy: 150 } },
    { name: 'jimeng_desktop_ui_action', arguments: { action: 'zoom_canvas', delta_y: 120 } },
    { name: 'jimeng_desktop_ui_action', arguments: { action: 'press_key', key: 'z', modifiers: ['cmd'] } },
  ]) {
    const res = await client.callTool(call);
    assert.equal(res.isError, false, `Failed desktop tool call: ${call.name}`);
  }

  // Pure unit check on layout helpers
  const aligned = computeLayoutPlan({
    action: 'align',
    align_to: 'right',
    nodes: [
      { nodeId: 'a', type: 'image', title: 'A', x: 0, y: 0, width: 200, height: 100, right: 200, bottom: 100 },
      { nodeId: 'b', type: 'image', title: 'B', x: 50, y: 200, width: 400, height: 100, right: 450, bottom: 300 },
    ],
  });
  assert.equal(aligned[0].toX, 250);
  assert.equal(aligned[1].toX, 50);
  assert.equal(detectLayoutOverlaps([]).length, 0);

  // Linux graceful degradation check
  const linuxBridge = new DesktopGuiBridge({ platform: 'linux', env });
  const unsupported = await linuxBridge.invoke({ cmd: 'status' });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.payload.error, 'UNSUPPORTED_OS');
});

test('live stdio MCP server starts cleanly and queries installed CLIs', async (t) => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN_PATH],
    stderr: 'pipe',
  });
  const client = new Client({ name: 'jimeng-mcp-stdio-e2e', version: '1.2.0' });

  await client.connect(transport);
  t.after(async () => {
    await client.close();
  });

  const { tools } = await client.listTools();
  assert.equal(tools.length, 25);

  const statusResult = await client.callTool({
    name: 'jimeng_status',
    arguments: { include_auth: true },
  });
  const statusJson = JSON.parse(statusResult.content[0].text);
  assert.equal(typeof statusJson.platform, 'string');
  assert.ok('direct' in statusJson.engines);
  assert.ok('canvas' in statusJson.engines);
  assert.ok('desktop' in statusJson.engines);
});
