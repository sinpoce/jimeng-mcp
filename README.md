# jimeng-mcp

[English](#english) | [中文](#中文)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)](https://nodejs.org)
[![MCP Tools: 25](https://img.shields.io/badge/MCP_Tools-25-purple.svg)](https://modelcontextprotocol.io)

---

## English

MCP server for **Dreamina / Jimeng AI (即梦 AI)** wrapping both official CLIs (`dreamina` & `jimeng-canvas` / `dreamina-canvas`), spatial canvas layout, and zero-interference macOS & Windows desktop GUI control.

### Capabilities

- **Direct CLI (`jimeng_direct_*`)**: Text-to-image (up to 5.0Pro / 4K), image-to-image, 8K upscale, text/image/frame-to-video, Seedance 2.0/2.5 Omni-Reference (`multimodal2video`), OAuth login, credits, and async task download.
- **Infinite Canvas CLI (`jimeng_canvas_*`)**: Canvases, typed nodes (`image`, `video`, `audio`, `element`, `text`, `timeline`), post-edit (`upscale`, `cutout`, `interpolate`, `video-edit`, `depth-capture`, `promote`), credit quote/confirm/run, workflows, and 3D Director Stage. Auto-adapts across CN (`jimeng-canvas`) and Global (`dreamina-canvas`) releases.
- **Spatial Layout (`jimeng_canvas_layout`)**: Move, relative-translate, align, distribute, and grid-arrange canvas nodes with automatic bounding-box overlap detection.
- **Zero-Interference Desktop GUI (`jimeng_desktop_*`)**: Background 1:1 screenshots, offline OCR, and smooth mouse drag/pan/zoom/click/Unicode input for macOS (`即梦 AI.app`) and Windows (`即梦 AI.exe` / `Dreamina.exe`) without moving the physical cursor, stealing focus, or touching the clipboard.

### Quick Start

Requires **Node.js >= 18** and at least one official Dreamina / Jimeng CLI installed locally.

```bash
git clone https://github.com/sinpoce/jimeng-mcp.git
cd jimeng-mcp
npm install
npm run doctor
```

### MCP Configuration

**Claude Desktop / Cursor / Windsurf / Antigravity (`mcp_config.json`)**

```json
{
  "mcpServers": {
    "jimeng-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/jimeng-mcp/bin/jimeng-mcp.mjs"]
    }
  }
}
```

**Claude Code**

```bash
claude mcp add jimeng-mcp -- node /absolute/path/to/jimeng-mcp/bin/jimeng-mcp.mjs
```

### Tools (25)

| Group | Tools |
| :--- | :--- |
| **System (1)** | `jimeng_status` |
| **Direct CLI (8)** | `jimeng_direct_auth`, `jimeng_direct_session`, `jimeng_direct_text2image`, `jimeng_direct_image2image`, `jimeng_direct_image_upscale`, `jimeng_direct_video_generate`, `jimeng_direct_omni_video`, `jimeng_direct_task` |
| **Canvas & Layout (12)** | `jimeng_canvas_auth`, `jimeng_canvas_project`, `jimeng_canvas_catalog`, `jimeng_canvas_resource`, `jimeng_canvas_node_upsert`, `jimeng_canvas_layout`, `jimeng_canvas_node_post_edit`, `jimeng_canvas_node_lifecycle`, `jimeng_canvas_operation`, `jimeng_canvas_workflow`, `jimeng_canvas_director`, `jimeng_cli_exec` |
| **Desktop GUI (4)** | `jimeng_desktop_app`, `jimeng_desktop_screenshot`, `jimeng_desktop_inspect_ui`, `jimeng_desktop_ui_action` |

### Environment Variables (Optional)

| Variable | Default | Description |
| :--- | :--- | :--- |
| `JIMENG_CLI_PATH` | Auto-detect | Path to `dreamina` binary |
| `JIMENG_CANVAS_CLI_PATH` | Auto-detect | Path to `jimeng-canvas` (CN) binary |
| `DREAMINA_CANVAS_CLI_PATH` | Auto-detect | Path to `dreamina-canvas` (Global) binary |
| `JIMENG_DEFAULT_CANVAS_TARGET` | `auto` | `auto`, `cn`, or `global` |
| `JIMENG_DESKTOP_APP_PATH` | Auto-detect | Path to macOS `.app` or Windows `.exe` |
| `JIMENG_CLI_TIMEOUT_MS` | `120000` | Base command timeout in ms |
| `JIMENG_MCP_DISABLE_RAW_EXEC` | `0` | Set `1` to disable `jimeng_cli_exec` |

---

## 中文

**即梦 AI（Jimeng AI / Dreamina）** MCP 服务器，集成官方双 CLI（`dreamina` 直出 + `jimeng-canvas` / `dreamina-canvas` 无限画布）、画布空间排版以及 macOS / Windows 桌面客户端零打扰后台控制。

### 核心能力

- **直出引擎 (`jimeng_direct_*`)**：文生图（最高 5.0Pro / 4K）、图生图、8K 超分、文/图/首尾帧/多帧视频、Seedance 2.0/2.5 全能参考（`multimodal2video`）、设备码登录、查积分与结果下载。
- **无限画布引擎 (`jimeng_canvas_*`)**：画布管理、Typed 节点（图片/视频/音频/Element/文本/时间轴）、后编辑（超清/抠图/补帧/改视频/动捕/样片转正片）、积分报价审批、工作流与 3D 导演台，自动适配国内版与国际版 CLI。
- **空间拖拽排版 (`jimeng_canvas_layout`)**：节点坐标移动、相对偏移拖动、六向对齐、行列分布、无重叠网格排版与碰撞检测。
- **桌面零打扰 GUI (`jimeng_desktop_*`)**：支持 macOS（`即梦 AI.app`）与 Windows（`即梦 AI.exe` / `Dreamina.exe`）后台 1:1 截图、本地离线 OCR 及平滑拖拽/平移/缩放/点击/中文输入，默认不移动物理鼠标、不抢焦点、不碰剪贴板。

### 快速开始

需安装 **Node.js >= 18** 及至少一套即梦 / Dreamina 官方 CLI。

```bash
git clone https://github.com/sinpoce/jimeng-mcp.git
cd jimeng-mcp
npm install
npm run doctor
```

### 客户端配置

将上方 `mcp_config.json` 中的路径替换为本地 `bin/jimeng-mcp.mjs` 绝对路径即可接入 Claude Desktop、Cursor、Windsurf、Antigravity 或 Codex。

## License

[MIT](./LICENSE)
