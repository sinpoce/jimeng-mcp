import { z } from 'zod';
import { resolveCanvasCli } from '../cli-resolver.mjs';
import { pushFlag, toMcpToolResult } from '../runner.mjs';

const MOVABLE_NODE_TYPES = new Set(['image', 'video', 'audio', 'element', 'text', 'timeline']);

function roundCoord(val) {
  return Math.round(Number(val) * 100) / 100;
}

function layoutError(message) {
  return toMcpToolResult({
    isError: true,
    payload: {
      ok: false,
      engine: 'canvas',
      error: 'INVALID_LAYOUT_PARAMETERS',
      message,
    },
  });
}

/**
 * Normalize raw `node show` entries into layout records with bounding boxes.
 */
export function extractNodeLayouts(showResponseData) {
  const entries = Array.isArray(showResponseData?.nodes) ? showResponseData.nodes : [];
  const found = [];
  const missing = [];

  for (const item of entries) {
    if (item?.result !== 'FOUND' || !item?.node) {
      missing.push(item?.nodeId || 'unknown');
      continue;
    }
    const n = item.node;
    const layout = n.layout || {};
    const x = Number(layout.x ?? 0);
    const y = Number(layout.y ?? 0);
    const width = Number(layout.width ?? 360);
    const height = Number(layout.height ?? 360);

    found.push({
      nodeId: n.nodeId,
      type: n.type,
      title: n.title || '',
      status: n.status || '',
      parentNodeId: n.parentNodeId || null,
      x: roundCoord(x),
      y: roundCoord(y),
      width: roundCoord(width),
      height: roundCoord(height),
      right: roundCoord(x + width),
      bottom: roundCoord(y + height),
      centerX: roundCoord(x + width / 2),
      centerY: roundCoord(y + height / 2),
      zIndex: layout.zIndex ?? null,
    });
  }

  return { found, missing };
}

/**
 * Detect unintended bounding-box overlaps among sibling nodes sharing the same `parentNodeId`.
 */
export function detectLayoutOverlaps(nodes) {
  const overlaps = [];
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i];
      const b = nodes[j];
      if ((a.parentNodeId || null) !== (b.parentNodeId || null)) continue;

      const ox = Math.min(a.right, b.right) - Math.max(a.x, b.x);
      const oy = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y);
      if (ox > 0.5 && oy > 0.5) {
        overlaps.push({
          nodeA: a.nodeId,
          nodeB: b.nodeId,
          overlapWidth: roundCoord(ox),
          overlapHeight: roundCoord(oy),
          overlapArea: roundCoord(ox * oy),
        });
      }
    }
  }
  return overlaps;
}

/**
 * Compute target `(x, y)` coordinates for layout arrangement modes.
 */
export function computeLayoutPlan({
  action,
  nodes,
  moves = [],
  x,
  y,
  dx = 0,
  dy = 0,
  align_to,
  direction = 'horizontal',
  columns = 4,
  gap_x = 160,
  gap_y = 80,
  anchor_x,
  anchor_y,
  align_cross_axis = true,
  preserve_visual_order = false,
}) {
  const nodeMap = new Map(nodes.map((n) => [n.nodeId, n]));
  const ordered = [...nodes];

  if (preserve_visual_order && ['distribute', 'grid'].includes(action)) {
    ordered.sort((a, b) => {
      if (action === 'distribute' && direction === 'vertical') {
        return a.y - b.y || a.x - b.x;
      }
      if (Math.abs(a.y - b.y) > 40 && action === 'grid') {
        return a.y - b.y;
      }
      return a.x - b.x || a.y - b.y;
    });
  }

  if (action === 'move') {
    const explicitMoves =
      moves.length > 0
        ? moves
        : nodes.map((n) => ({
            node_id: n.nodeId,
            x,
            y,
          }));
    return explicitMoves
      .filter((m) => nodeMap.has(m.node_id))
      .map((m) => {
        const n = nodeMap.get(m.node_id);
        return {
          nodeId: n.nodeId,
          type: n.type,
          title: n.title,
          fromX: n.x,
          fromY: n.y,
          toX: roundCoord(m.x),
          toY: roundCoord(m.y),
        };
      });
  }

  if (action === 'translate') {
    return ordered.map((n) => ({
      nodeId: n.nodeId,
      type: n.type,
      title: n.title,
      fromX: n.x,
      fromY: n.y,
      toX: roundCoord(n.x + dx),
      toY: roundCoord(n.y + dy),
    }));
  }

  if (action === 'align') {
    const minX = Math.min(...ordered.map((n) => n.x));
    const maxRight = Math.max(...ordered.map((n) => n.right));
    const midX = (minX + maxRight) / 2;
    const minY = Math.min(...ordered.map((n) => n.y));
    const maxBottom = Math.max(...ordered.map((n) => n.bottom));
    const midY = (minY + maxBottom) / 2;

    return ordered.map((n) => {
      let toX = n.x;
      let toY = n.y;
      if (align_to === 'left') toX = minX;
      else if (align_to === 'right') toX = maxRight - n.width;
      else if (align_to === 'center_x') toX = midX - n.width / 2;
      else if (align_to === 'top') toY = minY;
      else if (align_to === 'bottom') toY = maxBottom - n.height;
      else if (align_to === 'center_y') toY = midY - n.height / 2;

      return {
        nodeId: n.nodeId,
        type: n.type,
        title: n.title,
        fromX: n.x,
        fromY: n.y,
        toX: roundCoord(toX),
        toY: roundCoord(toY),
      };
    });
  }

  const startX = anchor_x !== undefined ? anchor_x : Math.min(...ordered.map((n) => n.x));
  const startY = anchor_y !== undefined ? anchor_y : Math.min(...ordered.map((n) => n.y));

  if (action === 'distribute') {
    let curX = startX;
    let curY = startY;
    return ordered.map((n) => {
      let toX;
      let toY;
      if (direction === 'vertical') {
        toX = align_cross_axis ? startX : n.x;
        toY = curY;
        curY += n.height + gap_y;
      } else {
        toX = curX;
        toY = align_cross_axis ? startY : n.y;
        curX += n.width + gap_x;
      }
      return {
        nodeId: n.nodeId,
        type: n.type,
        title: n.title,
        fromX: n.x,
        fromY: n.y,
        toX: roundCoord(toX),
        toY: roundCoord(toY),
      };
    });
  }

  if (action === 'grid') {
    const cols = Math.max(1, Math.floor(columns));
    const rows = Math.ceil(ordered.length / cols);
    const colWidths = new Array(cols).fill(0);
    const rowHeights = new Array(rows).fill(0);

    ordered.forEach((n, idx) => {
      const r = Math.floor(idx / cols);
      const c = idx % cols;
      colWidths[c] = Math.max(colWidths[c], n.width);
      rowHeights[r] = Math.max(rowHeights[r], n.height);
    });

    const colX = new Array(cols).fill(startX);
    for (let c = 1; c < cols; c++) {
      colX[c] = colX[c - 1] + colWidths[c - 1] + gap_x;
    }

    const rowY = new Array(rows).fill(startY);
    for (let r = 1; r < rows; r++) {
      rowY[r] = rowY[r - 1] + rowHeights[r - 1] + gap_y;
    }

    return ordered.map((n, idx) => {
      const r = Math.floor(idx / cols);
      const c = idx % cols;
      return {
        nodeId: n.nodeId,
        type: n.type,
        title: n.title,
        fromX: n.x,
        fromY: n.y,
        toX: roundCoord(colX[c]),
        toY: roundCoord(rowY[r]),
      };
    });
  }

  return [];
}

export function registerCanvasLayoutTools(server, { runner, env = process.env }) {
  server.registerTool(
    'jimeng_canvas_layout',
    {
      title: 'Jimeng Canvas Node Drag, Move, Align & Smart Layout',
      description:
        'Drag/reposition and arrange nodes spatially on the Jimeng / Dreamina infinite canvas without touching mouse focus or spending credits: `inspect` bounding boxes & overlaps, `move` nodes to exact (x, y) coordinates, `translate` (drag selection by dx, dy offset), `align` (left/right/top/bottom/center_x/center_y), `distribute` into a clean row or column, or `grid` into a non-overlapping storyboard matrix using real node dimensions. Changes sync live to the macOS `即梦 AI.app` and web canvas.',
      inputSchema: z.object({
        target: z.enum(['auto', 'cn', 'global']).optional().describe('Target Canvas CLI (`auto`, `cn`, or `global`).'),
        profile: z.string().optional().describe('Optional profile override.'),
        region: z.string().optional().describe('Optional region override.'),
        project_id: z.string().optional().describe('Optional canvas `projectId` (defaults to current selected canvas).'),
        action: z
          .enum(['inspect', 'move', 'translate', 'align', 'distribute', 'grid'])
          .describe('Spatial layout operation.'),
        node_ids: z
          .array(z.string().min(1))
          .optional()
          .describe('Target node IDs. If omitted on `inspect`, `distribute`, or `grid`, automatically inspects up to `limit` nodes on the canvas.'),
        moves: z
          .array(
            z.object({
              node_id: z.string().min(1),
              x: z.number(),
              y: z.number(),
            })
          )
          .optional()
          .describe('For `move`: batch list of `{ node_id, x, y }` target coordinates.'),
        x: z.number().optional().describe('For `move` with `node_ids`: target X coordinate.'),
        y: z.number().optional().describe('For `move` with `node_ids`: target Y coordinate.'),
        dx: z.number().optional().describe('For `translate`: horizontal drag offset in canvas pixels (+right / -left).'),
        dy: z.number().optional().describe('For `translate`: vertical drag offset in canvas pixels (+down / -up).'),
        align_to: z
          .enum(['left', 'right', 'top', 'bottom', 'center_x', 'center_y'])
          .optional()
          .describe('For `align`: edge or center axis to align selected nodes to.'),
        direction: z
          .enum(['horizontal', 'vertical'])
          .optional()
          .describe('For `distribute`: stack nodes in a horizontal row or vertical column (default: "horizontal").'),
        columns: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('For `grid`: number of columns per row (default: 4).'),
        gap_x: z.number().min(0).optional().describe('Horizontal gap in pixels between nodes (default: 160).'),
        gap_y: z.number().min(0).optional().describe('Vertical gap in pixels between nodes (default: 80).'),
        anchor_x: z.number().optional().describe('Optional starting top-left X coordinate for `distribute` or `grid`.'),
        anchor_y: z.number().optional().describe('Optional starting top-left Y coordinate for `distribute` or `grid`.'),
        align_cross_axis: z
          .boolean()
          .optional()
          .describe('For `distribute`: align the perpendicular axis to `anchor_y`/`anchor_x` (default: true).'),
        preserve_visual_order: z
          .boolean()
          .optional()
          .describe('For `distribute` / `grid`: sort nodes by their existing visual (x, y) position instead of `node_ids` array order (default: false).'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe('Max nodes to auto-fetch when `node_ids` is omitted (default: 50).'),
        dry_run: z.boolean().optional().describe('Preview calculated coordinates and overlaps without writing to the canvas.'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params) => {
      const {
        target,
        profile,
        region,
        project_id,
        action,
        node_ids,
        moves = [],
        x,
        y,
        dx = 0,
        dy = 0,
        align_to,
        direction = 'horizontal',
        columns = 4,
        gap_x = 160,
        gap_y = 80,
        anchor_x,
        anchor_y,
        align_cross_axis = true,
        preserve_visual_order = false,
        limit = 50,
        dry_run = false,
      } = params;

      if (action === 'move') {
        const hasMovesList = Array.isArray(moves) && moves.length > 0;
        const hasSingleXY = Array.isArray(node_ids) && node_ids.length > 0 && x !== undefined && y !== undefined;
        if (!hasMovesList && !hasSingleXY) {
          return layoutError('For `move`, provide either `moves: [{ node_id, x, y }, ...]` or `node_ids` with both `x` and `y`.');
        }
      }
      if (action === 'translate' && dx === 0 && dy === 0) {
        return layoutError('For `translate`, specify a non-zero `dx` and/or `dy` pixel offset.');
      }
      if (action === 'align' && !align_to) {
        return layoutError('For `align`, `align_to` is required ("left", "right", "top", "bottom", "center_x", or "center_y").');
      }

      const cli = resolveCanvasCli({ target, env });
      const runOpts = { profile, region };

      let targetIds =
        action === 'move' && moves.length > 0
          ? [...new Set(moves.map((m) => m.node_id))]
          : node_ids
            ? [...new Set(node_ids)]
            : [];

      if (targetIds.length === 0) {
        if (!['inspect', 'distribute', 'grid'].includes(action)) {
          return layoutError(`\`node_ids\` is required when \`action\` is "${action}".`);
        }
        const caps = await runner.getCanvasCapabilities(cli);
        const lsArgs = ['node', caps.nodeListSubcmd, '--limit', String(limit)];
        pushFlag(lsArgs, 'project-id', project_id);
        const lsRes = await runner.runCanvas(cli, lsArgs, runOpts);
        if (!lsRes.ok) return toMcpToolResult(lsRes);
        const items = lsRes.payload?.response?.data?.items || [];
        targetIds = items.map((it) => it.nodeId).filter(Boolean);
        if (targetIds.length === 0) {
          return toMcpToolResult({
            isError: false,
            payload: {
              ok: true,
              action,
              nodes: [],
              overlaps: [],
              message: 'Canvas currently contains 0 nodes.',
            },
          });
        }
      }

      // Fetch full layout geometries via `node show`
      const showArgs = ['node', 'show'];
      pushFlag(showArgs, 'project-id', project_id);
      pushFlag(showArgs, 'node-id', targetIds);
      const showRes = await runner.runCanvas(cli, showArgs, runOpts);
      if (!showRes.ok) return toMcpToolResult(showRes);

      const { found, missing } = extractNodeLayouts(showRes.payload?.response?.data);
      const overlapsBefore = detectLayoutOverlaps(found);

      if (action === 'inspect') {
        const bounds =
          found.length > 0
            ? {
                minX: Math.min(...found.map((n) => n.x)),
                minY: Math.min(...found.map((n) => n.y)),
                maxX: Math.max(...found.map((n) => n.right)),
                maxY: Math.max(...found.map((n) => n.bottom)),
              }
            : null;
        return toMcpToolResult({
          isError: false,
          payload: {
            ok: true,
            action: 'inspect',
            projectId: showRes.payload?.response?.data?.projectId || project_id || null,
            nodeCount: found.length,
            bounds,
            overlaps: overlapsBefore,
            missingNodeIds: missing,
            nodes: found,
          },
        });
      }

      // Separate movable nodes from non-editable containers/groups
      const movableNodes = [];
      const skipped = [];
      for (const n of found) {
        if (MOVABLE_NODE_TYPES.has(n.type)) {
          movableNodes.push(n);
        } else {
          skipped.push({
            nodeId: n.nodeId,
            type: n.type,
            reason: `Node type "${n.type}" does not support \`node edit --x --y\`.`,
          });
        }
      }

      const plan = computeLayoutPlan({
        action,
        nodes: movableNodes,
        moves,
        x,
        y,
        dx,
        dy,
        align_to,
        direction,
        columns,
        gap_x,
        gap_y,
        anchor_x,
        anchor_y,
        align_cross_axis,
        preserve_visual_order,
      });

      const projectedNodes = movableNodes.map((n) => {
        const p = plan.find((item) => item.nodeId === n.nodeId);
        if (!p) return n;
        return {
          ...n,
          x: p.toX,
          y: p.toY,
          right: roundCoord(p.toX + n.width),
          bottom: roundCoord(p.toY + n.height),
        };
      });
      const overlapsAfter = detectLayoutOverlaps(projectedNodes);

      if (dry_run) {
        return toMcpToolResult({
          isError: false,
          payload: {
            ok: true,
            dryRun: true,
            action,
            plannedMoves: plan,
            skipped,
            missingNodeIds: missing,
            overlapsBeforeCount: overlapsBefore.length,
            overlapsAfterCount: overlapsAfter.length,
            overlapsAfter,
          },
        });
      }

      const applied = [];
      const failures = [];

      for (const step of plan) {
        if (Math.abs(step.fromX - step.toX) < 0.01 && Math.abs(step.fromY - step.toY) < 0.01) {
          applied.push({ ...step, unchanged: true });
          continue;
        }
        const editArgs = [
          'node',
          'edit',
          step.type,
          '--node-id',
          step.nodeId,
          '--x',
          String(step.toX),
          '--y',
          String(step.toY),
        ];
        pushFlag(editArgs, 'project-id', project_id);
        const editRes = await runner.runCanvas(cli, editArgs, runOpts);
        if (editRes.ok) {
          applied.push({ ...step, unchanged: false });
        } else {
          failures.push({
            nodeId: step.nodeId,
            toX: step.toX,
            toY: step.toY,
            exitCode: editRes.payload?.exitCode,
            error: editRes.payload?.response?.error || editRes.payload?.stderr || 'Failed to update node coordinates.',
          });
        }
      }

      return toMcpToolResult({
        isError: failures.length > 0,
        payload: {
          ok: failures.length === 0,
          action,
          movedCount: applied.filter((a) => !a.unchanged).length,
          unchangedCount: applied.filter((a) => a.unchanged).length,
          applied,
          skipped,
          missingNodeIds: missing,
          failures,
          overlapsBeforeCount: overlapsBefore.length,
          overlapsAfterCount: overlapsAfter.length,
          overlapsAfter,
        },
      });
    }
  );
}
