import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { expandHome } from '../cli-resolver.mjs';
import { toMcpToolResult } from '../runner.mjs';

const MODIFIER_ENUM = z.enum(['cmd', 'ctrl', 'shift', 'alt', 'space', 'win']);

function desktopValidationError(message) {
  return toMcpToolResult({
    isError: true,
    payload: {
      ok: false,
      engine: 'desktop-gui',
      error: 'INVALID_PARAMETERS',
      message,
    },
  });
}

function buildResultWithOptionalImage(payload, imagePath, includeImage) {
  const content = [
    {
      type: 'text',
      text: JSON.stringify(payload, null, 2),
    },
  ];
  if (includeImage && imagePath && fs.existsSync(imagePath)) {
    try {
      const base64 = fs.readFileSync(imagePath).toString('base64');
      content.push({
        type: 'image',
        data: base64,
        mimeType: 'image/png',
      });
    } catch {
      // Keep text response even if reading image bytes fails
    }
  }
  return {
    isError: !payload?.ok,
    content,
  };
}

export function registerDesktopTools(server, { guiBridge }) {
  // 1. Desktop App & Window Lifecycle
  server.registerTool(
    'jimeng_desktop_app',
    {
      title: 'Jimeng Desktop App & Window Controller (macOS & Windows)',
      description:
        'Control the local `即梦 AI` / `Dreamina` desktop client on macOS (`即梦 AI.app`) and Windows (`即梦 AI.exe` / `Dreamina.exe`) in zero-interference background mode by default (never steals keyboard/window focus or moves the hardware mouse cursor): inspect state & window bounds (`status`, `list_windows`), launch in background (`launch`), explicitly bring window to foreground (`activate`, sets `background: false`), resize window (`resize_window`), or open a canvas `webUrl` (`open_canvas_web`).',
      inputSchema: z.object({
        action: z
          .enum(['status', 'list_windows', 'launch', 'activate', 'resize_window', 'open_canvas_web'])
          .describe('Desktop app management operation.'),
        background: z
          .boolean()
          .optional()
          .describe('Zero-interference background mode: do not bring window to front or steal focus (default: true for `launch`/`resize_window`, false only when action="activate").'),
        x: z.number().optional().describe('For `resize_window`: target screen X position.'),
        y: z.number().optional().describe('For `resize_window`: target screen Y position.'),
        width: z.number().positive().optional().describe('For `resize_window`: target window logical width (e.g. 1440).'),
        height: z.number().positive().optional().describe('For `resize_window`: target window logical height (e.g. 900).'),
        wait_seconds: z
          .number()
          .min(0.5)
          .max(30)
          .optional()
          .describe('For `launch` / `activate`: max seconds to wait for main window readiness (default: 6).'),
        web_url: z
          .string()
          .url()
          .optional()
          .describe('For `open_canvas_web`: Jimeng / Dreamina canvas `webUrl` to open.'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ action, background, x, y, width, height, wait_seconds = 6, web_url }) => {
      if (action === 'status' || action === 'list_windows') {
        return toMcpToolResult(await guiBridge.invoke({ cmd: 'status' }));
      }

      if (action === 'launch' || action === 'activate') {
        const bg = background !== undefined ? background : action !== 'activate';
        return toMcpToolResult(
          await guiBridge.invoke({
            cmd: 'activate',
            background: bg,
            waitSeconds: wait_seconds,
          })
        );
      }

      if (action === 'resize_window') {
        if (x === undefined && y === undefined && width === undefined && height === undefined) {
          return desktopValidationError('Provide (`x`, `y`) and/or (`width`, `height`) for `resize_window`.');
        }
        return toMcpToolResult(
          await guiBridge.invoke({
            cmd: 'activate',
            background: background ?? true,
            waitSeconds: wait_seconds,
            bounds: { x, y, width, height },
          })
        );
      }

      if (action === 'open_canvas_web') {
        if (!web_url) return desktopValidationError('`web_url` is required when `action` is "open_canvas_web".');
        return toMcpToolResult(await guiBridge.openUrlInBrowser(web_url));
      }

      return desktopValidationError(`Unsupported action: ${action}`);
    }
  );

  // 2. Shadow-Free 1:1 Logical Window Screenshot
  server.registerTool(
    'jimeng_desktop_screenshot',
    {
      title: 'Jimeng Desktop Window Screenshot (1:1 Coordinate Normalized, macOS & Windows)',
      description:
        'Capture a border/shadow-free PNG screenshot of the `即梦 AI` desktop window on macOS or Windows. Coordinates are normalized 1:1 (macOS 1x logical scale; Windows Per-Monitor DPI v2 + DWM visible frame bounds) so pixel `(x, y)` in the image matches `jimeng_desktop_ui_action` click/drag `(x, y)` coordinates 1:1.',
      inputSchema: z.object({
        window_id: z
          .number()
          .int()
          .optional()
          .describe('Optional target `windowId` from `jimeng_desktop_app` (defaults to the active on-screen `即梦 AI` window).'),
        save_path: z
          .string()
          .optional()
          .describe('Optional local file path to save the PNG screenshot.'),
        normalize_1x: z
          .boolean()
          .optional()
          .describe('Scale Retina capture to 1x logical window dimensions so pixel (x, y) == click/drag (x, y) 1:1 (default: true).'),
        return_image: z
          .boolean()
          .optional()
          .describe('Attach the PNG image directly in the MCP response for visual inspection (default: true).'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ window_id, save_path, normalize_1x = true, return_image = true }) => {
      const outputPath = save_path
        ? expandHome(save_path)
        : path.join(os.tmpdir(), 'jimeng-mcp-native', `screenshot-${Date.now()}.png`);

      const res = await guiBridge.invoke({
        cmd: 'screenshot',
        windowId: window_id,
        outputPath,
        normalize1x: normalize_1x,
      });

      if (!res.ok) return toMcpToolResult(res);
      return buildResultWithOptionalImage(res.payload, res.payload.path, return_image);
    }
  );

  // 3. Apple Vision UI Text & Coordinate Inspector (OCR)
  server.registerTool(
    'jimeng_desktop_inspect_ui',
    {
      title: 'Jimeng Desktop UI Text & Coordinate Inspector (macOS Vision & Windows WinRT OCR)',
      description:
        'Run built-in native OCR (Apple Vision on macOS; `Windows.Media.Ocr` on Windows 10/11, supporting Chinese & English) on the `即梦 AI` desktop window without moving the mouse cursor. Returns visible buttons, tabs, sidebar items, canvas node titles, and menus with exact window-relative `(center_x, center_y, x, y, width, height)` coordinates ready for clicking or dragging.',
      inputSchema: z.object({
        window_id: z.number().int().optional().describe('Optional target `windowId`.'),
        query: z
          .string()
          .optional()
          .describe('Optional case-insensitive substring filter (e.g. "无限画布", "生成", "导演台", or a node title).'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ window_id, query }) => {
      const res = await guiBridge.invoke({
        cmd: 'ocr',
        windowId: window_id,
        query,
      });
      return toMcpToolResult(res);
    }
  );

  // 4. Direct Mouse Drag, Pan, Zoom, Click, Scroll & Keyboard UI Action
  server.registerTool(
    'jimeng_desktop_ui_action',
    {
      title: 'Jimeng Desktop Mouse Drag, Pan, Zoom, Click & Keyboard Action (macOS & Windows)',
      description:
        'Interact with the `即梦 AI` desktop GUI window on macOS or Windows in **Zero-Interference Background Mode** by default (`background: true` — routes events directly to the app process via `CGEvent.postToPid` + `AXManualAccessibility` on macOS and `PostMessageW` on Windows, so the user\'s physical mouse cursor moves 0.0 px, foreground focus is never stolen, and clipboard is never touched!). Supports smooth cubic-eased dragging (`drag`, `drag_path`, `drag_from_text`), canvas panning (`pan_canvas`, defaulting to cursor-free `trackpad_scroll`), zooming (`zoom_canvas`), coordinate/OCR/DOM clicking (`click`, `click_text`), scrolling (`scroll`), Unicode Chinese/English typing (`type_text`), and hotkeys (`press_key`). Set `background: false` ONLY if the user explicitly asks to move the physical cursor.',
      inputSchema: z.object({
        action: z
          .enum([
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
          ])
          .describe('GUI interaction type.'),
        background: z
          .boolean()
          .optional()
          .describe('Zero-interference background delivery: never moves the physical mouse cursor and never steals window/keyboard focus (default: true).'),
        window_id: z.number().int().optional().describe('Optional target `windowId`.'),
        x: z
          .number()
          .optional()
          .describe('Window-relative logical X coordinate (for `click`, `double_click`, `right_click`, `hover`, `scroll`, `zoom_canvas`, or focus click before `type_text`).'),
        y: z
          .number()
          .optional()
          .describe('Window-relative logical Y coordinate.'),
        from_x: z
          .number()
          .optional()
          .describe('Start X coordinate (required for `drag`; optional start point for `pan_canvas`, defaulting to window center).'),
        from_y: z
          .number()
          .optional()
          .describe('Start Y coordinate (required for `drag`; optional start point for `pan_canvas`, defaulting to window center).'),
        to_x: z
          .number()
          .optional()
          .describe('Destination X coordinate for `drag` or `drag_from_text` (or use `dx`/`dy` relative delta instead).'),
        to_y: z
          .number()
          .optional()
          .describe('Destination Y coordinate for `drag` or `drag_from_text` (or use `dx`/`dy` relative delta instead).'),
        dx: z
          .number()
          .optional()
          .describe('Relative horizontal drag/pan delta in logical pixels (+right / -left) for `drag`, `drag_from_text`, or `pan_canvas`.'),
        dy: z
          .number()
          .optional()
          .describe('Relative vertical drag/pan delta in logical pixels (+down / -up) for `drag`, `drag_from_text`, or `pan_canvas`.'),
        waypoints: z
          .array(
            z.object({
              x: z.number(),
              y: z.number(),
            })
          )
          .min(2)
          .optional()
          .describe('For `drag_path`: ordered list of 2+ window-relative `{ x, y }` points for continuous polyline/curve dragging or lasso selection.'),
        button: z
          .enum(['left', 'right', 'middle'])
          .optional()
          .describe('Mouse button to hold/click (default: "left").'),
        modifiers: z
          .array(MODIFIER_ENUM)
          .optional()
          .describe('Modifier keys held during the action: `cmd`, `shift`, `alt` (e.g. Option-drag to duplicate node), `ctrl`, or `space` (Space+drag to pan canvas).'),
        steps: z
          .number()
          .int()
          .min(4)
          .max(200)
          .optional()
          .describe('Interpolated motion steps per drag segment (default: 25).'),
        duration_ms: z
          .number()
          .int()
          .min(40)
          .max(10_000)
          .optional()
          .describe('Total drag duration in milliseconds (default: 350).'),
        hold_before_move_ms: z
          .number()
          .int()
          .min(10)
          .max(2000)
          .optional()
          .describe('Milliseconds to hold mouseDown before starting drag motion so canvas nodes/clips engage cleanly (default: 60).'),
        hold_before_release_ms: z
          .number()
          .int()
          .min(10)
          .max(2000)
          .optional()
          .describe('Milliseconds to pause at drag destination before mouseUp so drop targets/ports register (default: 60).'),
        pan_method: z
          .enum(['space_drag', 'middle_drag', 'trackpad_scroll'])
          .optional()
          .describe('For `pan_canvas`: `space_drag` (Space + left drag, default), `middle_drag` (middle mouse button drag), or `trackpad_scroll` (2D pixel wheel pan without moving cursor).'),
        delta_x: z.number().int().optional().describe('For `scroll`: horizontal pixel scroll delta.'),
        delta_y: z
          .number()
          .int()
          .optional()
          .describe('For `scroll` or `zoom_canvas`: vertical pixel scroll delta (for `zoom_canvas`: positive = zoom in, negative = zoom out).'),
        text: z
          .string()
          .optional()
          .describe('Target visible UI label for `click_text` / `double_click_text` / `right_click_text` / `drag_from_text`, OR input string for `type_text`.'),
        match_index: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('0-based match index when multiple OCR labels match `text` (default: 0).'),
        offset_x: z
          .number()
          .optional()
          .describe('Optional horizontal pixel offset added to the matched OCR text center.'),
        offset_y: z
          .number()
          .optional()
          .describe('Optional vertical pixel offset added to the matched OCR text center.'),
        clear_first: z
          .boolean()
          .optional()
          .describe('For `type_text`: select all (`Cmd+A`) and clear existing field text before typing (default: false).'),
        key: z
          .string()
          .optional()
          .describe('For `press_key`: key name (e.g. "return", "escape", "space", "tab", "backspace", "delete", "up", "down", "left", "right", "a"-"z", "0"-"9", "-", "=", "[", "]").'),
        wait_after_ms: z
          .number()
          .int()
          .min(0)
          .max(5000)
          .optional()
          .describe('Pause in milliseconds after executing the action before returning/capturing screenshot (default: 180).'),
        include_screenshot_after: z
          .boolean()
          .optional()
          .describe('Capture and attach a fresh 1x window screenshot immediately after the action to visually verify the result (default: false).'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (params) => {
      const actionRes = await guiBridge.invoke({
        cmd: 'action',
        background: params.background ?? true,
        windowId: params.window_id,
        action: params.action,
        x: params.x,
        y: params.y,
        fromX: params.from_x,
        fromY: params.from_y,
        toX: params.to_x,
        toY: params.to_y,
        dx: params.dx,
        dy: params.dy,
        waypoints: params.waypoints,
        button: params.button,
        modifiers: params.modifiers,
        steps: params.steps,
        durationMs: params.duration_ms,
        holdBeforeMoveMs: params.hold_before_move_ms,
        holdBeforeReleaseMs: params.hold_before_release_ms,
        panMethod: params.pan_method,
        deltaX: params.delta_x,
        deltaY: params.delta_y,
        text: params.text,
        matchIndex: params.match_index,
        offsetX: params.offset_x,
        offsetY: params.offset_y,
        clearFirst: params.clear_first,
        key: params.key,
        waitAfterMs: params.wait_after_ms,
      });

      if (!actionRes.ok || !params.include_screenshot_after) {
        return toMcpToolResult(actionRes);
      }

      const shotPath = path.join(os.tmpdir(), 'jimeng-mcp-native', `after-${params.action}-${Date.now()}.png`);
      const shotRes = await guiBridge.invoke({
        cmd: 'screenshot',
        windowId: actionRes.payload?.window?.windowId ?? params.window_id,
        outputPath: shotPath,
        normalize1x: true,
      });

      const mergedPayload = {
        ...actionRes.payload,
        screenshotAfter: shotRes.ok ? shotRes.payload : { ok: false, error: shotRes.payload },
      };

      return buildResultWithOptionalImage(mergedPayload, shotRes.ok ? shotPath : null, shotRes.ok);
    }
  );
}
