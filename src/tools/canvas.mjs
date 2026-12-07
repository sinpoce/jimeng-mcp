import { z } from 'zod';
import { expandHome, resolveCanvasCli, resolveDirectCli } from '../cli-resolver.mjs';
import { pushFlag, toMcpToolResult } from '../runner.mjs';

const TARGET_SCHEMA = z
  .enum(['auto', 'cn', 'global'])
  .optional()
  .describe('Target Canvas CLI distribution: `auto` (prefers CN `jimeng-canvas` if installed, else `dreamina-canvas`), `cn` (Jimeng China), or `global` (Dreamina International).');

const COMMON_CONTEXT_FIELDS = {
  target: TARGET_SCHEMA,
  profile: z.string().optional().describe('Optional local auth profile name override (e.g. "jimeng_cn" or "default").'),
  region: z.string().optional().describe('Optional region override (e.g. "cn").'),
};

function canvasValidationError(message) {
  return toMcpToolResult({
    isError: true,
    payload: {
      ok: false,
      engine: 'canvas',
      error: 'INVALID_PARAMETERS',
      message,
    },
  });
}

async function resolveProjectIdOrCurrent(runner, cli, projectId, runOpts) {
  if (projectId) return projectId;
  const cur = await runner.runCanvas(cli, ['canvas', 'current'], runOpts);
  const currentId =
    cur.payload?.response?.data?.currentCanvas?.canvas?.projectId ||
    cur.payload?.response?.data?.projectId ||
    null;
  return currentId;
}

export function registerCanvasTools(server, { runner, env = process.env }) {
  // 1. Auth, Account, Briefing, Space & Team
  server.registerTool(
    'jimeng_canvas_auth',
    {
      title: 'Jimeng Canvas Auth, Briefing & Space',
      description:
        'Manage authentication (`status`, `account`, `login`, `wait`, `refresh`, `logout`), read environment `briefing` / promotions, and inspect or switch personal/team spaces (`team_list`, `space_current`, `space_use`) in `jimeng-canvas` / `dreamina-canvas`.',
      inputSchema: z.object({
        ...COMMON_CONTEXT_FIELDS,
        action: z
          .enum([
            'status',
            'account',
            'briefing',
            'login',
            'wait',
            'refresh',
            'logout',
            'team_list',
            'space_current',
            'space_use',
          ])
          .describe('Auth, briefing, or workspace action.'),
        no_browser: z
          .boolean()
          .optional()
          .describe('For `login`: do not auto-open the system browser; return the authorization link so the agent can present it cleanly (default: false).'),
        force: z.boolean().optional().describe('For `login`: force a fresh device login session.'),
        device_code: z
          .string()
          .optional()
          .describe('For `wait`: device code returned by `login` (required when action="wait").'),
        timeout: z
          .string()
          .optional()
          .describe('For `wait`: Go-style wait duration such as "5m" or "120s".'),
        space_kind: z
          .enum(['personal', 'team'])
          .optional()
          .describe('For `space_use`: target space kind ("personal" or "team").'),
        team_id: z
          .string()
          .optional()
          .describe('For `space_use` when `space_kind="team"`: target team ID from `team_list`.'),
        limit: z.number().int().positive().optional().describe('For `team_list`: pagination page size.'),
        cursor: z.string().optional().describe('For `team_list`: pagination cursor.'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({
      target,
      profile,
      region,
      action,
      no_browser,
      force,
      device_code,
      timeout,
      space_kind,
      team_id,
      limit,
      cursor,
    }) => {
      const cli = resolveCanvasCli({ target, env });
      const runOpts = { profile, region, cliTimeoutStr: timeout };

      if (action === 'status') return toMcpToolResult(await runner.runCanvas(cli, ['auth', 'status'], runOpts));
      if (action === 'account') return toMcpToolResult(await runner.runCanvas(cli, ['auth', 'account'], runOpts));
      if (action === 'briefing') return toMcpToolResult(await runner.runCanvas(cli, ['briefing'], runOpts));
      if (action === 'refresh') return toMcpToolResult(await runner.runCanvas(cli, ['auth', 'refresh'], runOpts));
      if (action === 'logout') return toMcpToolResult(await runner.runCanvas(cli, ['auth', 'logout'], runOpts));

      if (action === 'login') {
        const args = ['auth', 'login'];
        pushFlag(args, 'no-browser', no_browser);
        pushFlag(args, 'force', force);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'wait') {
        if (!device_code) return canvasValidationError('`device_code` is required when `action` is "wait".');
        const args = ['auth', 'wait'];
        pushFlag(args, 'device-code', device_code);
        pushFlag(args, 'timeout', timeout);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      const caps = await runner.getCanvasCapabilities(cli);

      if (action === 'team_list') {
        if (!caps.hasTeam) {
          return canvasValidationError('The installed Canvas CLI release does not support `team ls` (requires v1.5+).');
        }
        const args = ['team', 'ls'];
        pushFlag(args, 'limit', limit);
        pushFlag(args, 'cursor', cursor);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'space_current') {
        if (!caps.hasSpace) {
          return canvasValidationError('The installed Canvas CLI release does not support `space current` (requires v1.5+).');
        }
        return toMcpToolResult(await runner.runCanvas(cli, ['space', 'current'], runOpts));
      }

      if (action === 'space_use') {
        if (!caps.hasSpace) {
          return canvasValidationError('The installed Canvas CLI release does not support `space use` (requires v1.5+).');
        }
        if (!space_kind) return canvasValidationError('`space_kind` ("personal" or "team") is required when `action` is "space_use".');
        const args = ['space', 'use', space_kind];
        if (team_id) args.push(team_id);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      return canvasValidationError(`Unsupported action: ${action}`);
    }
  );

  // 2. Canvas Project Management
  server.registerTool(
    'jimeng_canvas_project',
    {
      title: 'Jimeng Infinite Canvas Project Manager',
      description:
        'List, inspect, select, or create Jimeng / Dreamina infinite canvases (`current`, `list`, `create`, `use`). Always share the returned `webUrl` with the user once a working canvas is selected or created.',
      inputSchema: z.object({
        ...COMMON_CONTEXT_FIELDS,
        action: z.enum(['current', 'list', 'create', 'use']).describe('Canvas project operation.'),
        name: z.string().optional().describe('Canvas title (required when action="create").'),
        project_id: z
          .string()
          .optional()
          .describe('Canvas `projectId` UUID (required when action="use"; optional custom ID when action="create").'),
        use: z
          .boolean()
          .optional()
          .describe('For `create`: immediately switch active canvas to the newly created canvas (default: true).'),
        limit: z.number().int().positive().optional().describe('For `list`: max canvases to return.'),
        cursor: z.string().optional().describe('For `list`: pagination cursor.'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ target, profile, region, action, name, project_id, use = true, limit, cursor }) => {
      const cli = resolveCanvasCli({ target, env });
      const runOpts = { profile, region };

      if (action === 'current') {
        return toMcpToolResult(await runner.runCanvas(cli, ['canvas', 'current'], runOpts));
      }

      if (action === 'list') {
        const args = ['canvas', 'ls'];
        pushFlag(args, 'limit', limit);
        pushFlag(args, 'cursor', cursor);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'create') {
        if (!name) return canvasValidationError('`name` is required when `action` is "create".');
        const args = ['canvas', 'create', name];
        pushFlag(args, 'project-id', project_id);
        pushFlag(args, 'use', use);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'use') {
        if (!project_id) return canvasValidationError('`project_id` is required when `action` is "use".');
        return toMcpToolResult(await runner.runCanvas(cli, ['canvas', 'use', project_id], runOpts));
      }

      return canvasValidationError(`Unsupported action: ${action}`);
    }
  );

  // 3. Model, Voice, Skill & Schema Discovery
  server.registerTool(
    'jimeng_canvas_catalog',
    {
      title: 'Jimeng Canvas Models, Voices & Capabilities Catalog',
      description:
        'Discover live callable models (`models`, `model_spec`), TTS voices (`voices`), combined catalogs (`catalog`), creative skills (`skills`), or CLI command contracts (`schema`). Automatically adapts subcommands across Canvas CLI v1.4 and v1.5+. Always pass the returned canonical `model` ID (never a display name) when creating or editing nodes.',
      inputSchema: z.object({
        ...COMMON_CONTEXT_FIELDS,
        action: z
          .enum(['models', 'model_spec', 'voices', 'catalog', 'skills', 'schema'])
          .describe('Catalog discovery operation.'),
        type: z
          .enum(['image', 'video', 'audio'])
          .optional()
          .describe('Filter by media type ("image", "video", or "audio").'),
        types: z
          .array(z.enum(['image', 'video', 'audio']))
          .optional()
          .describe('For `catalog`: list multiple media model types in parallel.'),
        query: z
          .string()
          .optional()
          .describe('For `models`: model display name or alias filter (e.g. "seedance"). For `model_spec`: canonical model name. For `schema`: command path (e.g. "node create video").'),
        kind: z
          .enum(['generation', 'post_edit'])
          .optional()
          .describe('For `model_spec`: capability kind ("generation" or "post_edit").'),
        model: z
          .string()
          .optional()
          .describe('For `voices` or `catalog`: filter TTS voices by audio model ID.'),
        offset: z.number().int().min(0).optional().describe('For `voices`: pagination offset.'),
        count: z.number().int().positive().optional().describe('For `voices`: page size.'),
        source: z.string().optional().describe('For `skills`: skill source filter.'),
        skill_id: z.string().optional().describe('For `skills`: exact skill ID.'),
        keyword: z.string().optional().describe('For `skills`: search keyword.'),
        status: z.string().optional().describe('For `skills`: status filter.'),
        limit: z.number().int().positive().optional().describe('For `skills`: pagination limit.'),
        cursor: z.string().optional().describe('For `skills`: pagination cursor.'),
        refresh: z.boolean().optional().describe('Force refresh catalog from backend.'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({
      target,
      profile,
      region,
      action,
      type,
      types,
      query,
      kind,
      model,
      offset,
      count,
      source,
      skill_id,
      keyword,
      status,
      limit,
      cursor,
      refresh,
    }) => {
      const cli = resolveCanvasCli({ target, env });
      const runOpts = { profile, region };
      const caps = await runner.getCanvasCapabilities(cli);

      if (action === 'models') {
        let args;
        if (query && caps.hasModelFind) {
          args = ['model', 'find', query];
        } else {
          args = ['model', caps.modelListSubcmd];
          if (query) args.push(query);
          if (caps.modelListSubcmd === 'ls') pushFlag(args, 'refresh', refresh);
        }
        pushFlag(args, 'type', type);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'model_spec') {
        if (!query) return canvasValidationError('`query` (canonical model name) is required when `action` is "model_spec".');
        const args = ['model', query];
        pushFlag(args, 'type', type);
        pushFlag(args, 'kind', kind);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'voices') {
        const args = ['voice', caps.voiceListSubcmd];
        pushFlag(args, 'model', model);
        pushFlag(args, 'offset', offset);
        pushFlag(args, 'count', count);
        if (caps.voiceListSubcmd === 'ls') pushFlag(args, 'refresh', refresh);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'catalog') {
        if (!caps.hasCatalogList) {
          // Graceful fallback on v1.4: run `model list`
          const args = ['model', caps.modelListSubcmd];
          pushFlag(args, 'type', type || (types && types[0]));
          return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
        }
        const args = ['catalog', 'list'];
        pushFlag(args, 'type', types && types.length > 0 ? types : type);
        pushFlag(args, 'voice-model', model);
        pushFlag(args, 'refresh', refresh);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'skills') {
        if (!caps.hasSkillList) {
          return canvasValidationError('The installed Canvas CLI release does not support `skill list` (requires v1.5+).');
        }
        const args = ['skill', 'list'];
        pushFlag(args, 'source', source);
        pushFlag(args, 'id', skill_id);
        pushFlag(args, 'keyword', keyword);
        pushFlag(args, 'status', status);
        pushFlag(args, 'limit', limit);
        pushFlag(args, 'cursor', cursor);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'schema') {
        const args = ['schema'];
        if (query) args.push(query);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      return canvasValidationError(`Unsupported action: ${action}`);
    }
  );

  // 4. Canvas Resources (Upload / Get / Download)
  server.registerTool(
    'jimeng_canvas_resource',
    {
      title: 'Jimeng Canvas Resource Upload, Inspect & Download',
      description:
        'Upload local media files (image, video, audio) or remote URLs into a canvas project (`upload`), inspect a resource status (`get`), or download completed media (`download`).',
      inputSchema: z.object({
        ...COMMON_CONTEXT_FIELDS,
        action: z.enum(['upload', 'get', 'download']).describe('Resource operation.'),
        project_id: z
          .string()
          .optional()
          .describe('Canvas `projectId` UUID. If omitted on `upload`, automatically resolves from `canvas current`.'),
        resource_id: z
          .string()
          .optional()
          .describe('Resource ID (required for `get` and `download`; optional client-specified UUID for `upload`).'),
        file: z.string().optional().describe('For `upload`: local file path to upload.'),
        source_url: z.string().optional().describe('For `upload`: remote source URL to import.'),
        type: z
          .enum(['image', 'video', 'audio'])
          .optional()
          .describe('For `upload`: resource media type ("image", "video", or "audio").'),
        name: z.string().optional().describe('For `upload`: display name for the uploaded asset.'),
        import_kind: z.string().optional().describe('For `upload`: optional import kind.'),
        output: z
          .string()
          .optional()
          .describe('For `download`: local output file path or existing target directory (default: current directory).'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({
      target,
      profile,
      region,
      action,
      project_id,
      resource_id,
      file,
      source_url,
      type,
      name,
      import_kind,
      output,
    }) => {
      const cli = resolveCanvasCli({ target, env });
      const runOpts = { profile, region };

      if (action === 'upload') {
        if (!file && !source_url) {
          return canvasValidationError('Either `file` or `source_url` is required when `action` is "upload".');
        }
        const resolvedProjectId = await resolveProjectIdOrCurrent(runner, cli, project_id, runOpts);
        if (!resolvedProjectId) {
          return canvasValidationError(
            '`project_id` is required for `resource upload` when no active canvas is selected. Select or create a canvas first with `jimeng_canvas_project`.'
          );
        }
        const args = ['resource', 'upload'];
        pushFlag(args, 'project-id', resolvedProjectId);
        if (file) pushFlag(args, 'file', expandHome(file));
        pushFlag(args, 'source-url', source_url);
        pushFlag(args, 'type', type);
        pushFlag(args, 'resource-id', resource_id);
        pushFlag(args, 'name', name);
        pushFlag(args, 'import-kind', import_kind);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'get') {
        if (!resource_id) return canvasValidationError('`resource_id` is required when `action` is "get".');
        const args = ['resource', 'get', resource_id];
        pushFlag(args, 'project-id', project_id);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'download') {
        if (!resource_id) return canvasValidationError('`resource_id` is required when `action` is "download".');
        const args = ['resource', 'download', resource_id];
        pushFlag(args, 'project-id', project_id);
        if (output) pushFlag(args, 'output', expandHome(output));
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      return canvasValidationError(`Unsupported action: ${action}`);
    }
  );

  // 5. Typed Canvas Node Create / Edit
  server.registerTool(
    'jimeng_canvas_node_upsert',
    {
      title: 'Jimeng Canvas Node Create & Edit',
      description:
        'Create or edit typed nodes (`image`, `video`, `audio`, `element`, `text`, `timeline`) on a Jimeng / Dreamina infinite canvas. Supports upstream references via `refs` (e.g. `node:<nodeId>` or `resource:<resourceId>`) and inline prompt bindings (`{{node:<nodeId>}}`). Omit `x`/`y` for smart automatic canvas placement. Note: if `run: true` returns `exitCode: 10` (`requiresUserConfirmation`), present the credit quote/ceiling to the user and get explicit approval before calling `jimeng_canvas_node_lifecycle` (`confirm` -> `run`).',
      inputSchema: z.object({
        ...COMMON_CONTEXT_FIELDS,
        operation: z.enum(['create', 'edit']).describe('Create a new node or edit an existing saved node.'),
        node_type: z
          .enum(['image', 'video', 'audio', 'element', 'text', 'timeline'])
          .describe('Typed canvas node kind.'),
        project_id: z.string().optional().describe('Target canvas `projectId` (defaults to current selected canvas).'),
        node_id: z
          .string()
          .optional()
          .describe('Node ID (required for `edit`; optional client-generated stable ID for `create`).'),
        update_id: z.string().optional().describe('Optional idempotency update ID.'),
        x: z.number().optional().describe('Optional canvas X coordinate (omit for smart auto-placement).'),
        y: z.number().optional().describe('Optional canvas Y coordinate (omit for smart auto-placement).'),
        title: z.string().optional().describe('Optional human-readable node title on the canvas.'),
        tags: z.array(z.string()).optional().describe('Optional tags attached to the node.'),
        clear_tags: z.boolean().optional().describe('Clear existing tags on the node.'),
        clear_generation: z.boolean().optional().describe('For `edit` on media nodes: clear existing generation config.'),
        mode: z
          .string()
          .optional()
          .describe('Generation mode (e.g. "t2v", "i2v", "first_last_frame", "m2v" for video; TTS/music mode for audio).'),
        prompt: z
          .string()
          .optional()
          .describe('Generation prompt. Bind referenced objects in-place using `{{node:<nodeId>}}` when supported.'),
        model: z
          .string()
          .optional()
          .describe('Canonical model identifier from `jimeng_canvas_catalog` (never pass display names).'),
        ratio: z.string().optional().describe('Aspect ratio (e.g. "16:9", "9:16", "1:1", "21:9").'),
        resolution: z.string().optional().describe('Output resolution (e.g. "2k", "4k", "720p", "1080p").'),
        duration: z.number().optional().describe('For `video` or `audio`: target duration in seconds.'),
        count: z.number().int().positive().optional().describe('Output count within one node (prefer 1 node per deliverable).'),
        background: z.string().optional().describe('For `image`: optional background mode (e.g. transparent).'),
        quality: z.string().optional().describe('For `image`: optional quality tier.'),
        refs: z
          .array(z.string())
          .optional()
          .describe('Ordered upstream references, e.g. `["node:node_abc", "resource:..."]`.'),
        resource_ids: z
          .array(z.string())
          .optional()
          .describe('For `create`: bind existing project Resource IDs directly into this node.'),
        resource_sources: z.array(z.string()).optional().describe('Optional `--resource-source` entries.'),
        import_kind: z.string().optional().describe('Optional `--import-kind` value.'),
        voice_id: z.string().optional().describe('For `audio`: TTS voice ID from `jimeng_canvas_catalog` (`action: "voices"`).'),
        voice_name: z.string().optional().describe('For `audio` (v1.4 compatibility): TTS voice name.'),
        scenario: z.string().optional().describe('For `audio`: optional dubbing/TTS scenario.'),
        main: z
          .string()
          .optional()
          .describe('For `element`: primary visual reference (`node:<id>` or `resource:<id>`). Required when creating an element.'),
        auxiliary: z
          .array(z.string())
          .optional()
          .describe('For `element`: auxiliary reference bindings (additional angles/details).'),
        voice: z.string().optional().describe('For `element`: optional bound voice reference.'),
        description: z.string().optional().describe('For `element`: element identity description.'),
        text: z.string().optional().describe('For `text`: markdown/plain text body content.'),
        clips: z
          .array(z.string())
          .optional()
          .describe('For `timeline`: ordered visual media clip specs (`--clip`).'),
        audio_clips: z
          .array(z.string())
          .optional()
          .describe('For `timeline`: ordered audio track clip specs (`--audio-clip`).'),
        dry_run: z.boolean().optional().describe('Validate node creation/editing without persisting changes.'),
        run: z
          .boolean()
          .optional()
          .describe('For media nodes (`image`, `video`, `audio`): save, quote, and trigger generation immediately.'),
        submit_id: z.string().optional().describe('Idempotent submit ID when `run: true`.'),
        credit_token: z.string().optional().describe('Short-lived credit approval token from `jimeng_canvas_node_lifecycle` (`confirm`).'),
        credit_ceiling: z.number().int().min(0).optional().describe('Approved maximum credit spend ceiling when `run: true`.'),
        wait: z.boolean().optional().describe('Wait for generation to reach terminal state when `run: true`.'),
        emit_accepted: z.boolean().optional().describe('Emit accepted state metadata (`--emit-accepted`).'),
        timeout: z.string().optional().describe('Wait timeout duration string (e.g. "120s", "5m").'),
        interval: z.string().optional().describe('Poll interval duration string (e.g. "3s").'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params) => {
      const {
        target,
        profile,
        region,
        operation,
        node_type,
        project_id,
        node_id,
        update_id,
        x,
        y,
        title,
        tags,
        clear_tags,
        clear_generation,
        mode,
        prompt,
        model,
        ratio,
        resolution,
        duration,
        count,
        background,
        quality,
        refs,
        resource_ids,
        resource_sources,
        import_kind,
        voice_id,
        voice_name,
        scenario,
        main,
        auxiliary,
        voice,
        description,
        text,
        clips,
        audio_clips,
        dry_run,
        run,
        submit_id,
        credit_token,
        credit_ceiling,
        wait,
        emit_accepted,
        timeout,
        interval,
      } = params;

      if (operation === 'edit' && !node_id) {
        return canvasValidationError('`node_id` is required when `operation` is "edit".');
      }
      if ((x !== undefined) !== (y !== undefined)) {
        return canvasValidationError('`x` and `y` coordinates must be provided together (or omit both for smart placement).');
      }
      if (operation === 'create' && node_type === 'element' && !main) {
        return canvasValidationError('`main` reference is required when creating an `element` node.');
      }

      const cli = resolveCanvasCli({ target, env });
      const caps = await runner.getCanvasCapabilities(cli);
      const args = ['node', operation, node_type];

      pushFlag(args, 'project-id', project_id);
      pushFlag(args, 'node-id', node_id);
      pushFlag(args, 'update-id', update_id);
      pushFlag(args, 'x', x);
      pushFlag(args, 'y', y);
      pushFlag(args, 'dry-run', dry_run);
      pushFlag(args, 'title', title);
      pushFlag(args, 'import-kind', import_kind);

      if (node_type !== 'text') {
        pushFlag(args, 'resource-source', resource_sources);
      }
      if (['image', 'video', 'audio', 'element'].includes(node_type)) {
        pushFlag(args, 'tag', tags);
        pushFlag(args, 'clear-tags', clear_tags);
      }
      if (operation === 'create' && ['image', 'video', 'audio'].includes(node_type)) {
        pushFlag(args, 'resource-id', resource_ids);
      }
      if (operation === 'edit' && ['image', 'video', 'audio'].includes(node_type)) {
        pushFlag(args, 'clear-generation', clear_generation);
      }

      if (node_type === 'image') {
        pushFlag(args, 'mode', mode);
        pushFlag(args, 'prompt', prompt);
        pushFlag(args, 'model', model);
        pushFlag(args, 'ratio', ratio);
        pushFlag(args, 'resolution', resolution);
        pushFlag(args, 'background', background);
        pushFlag(args, 'quality', quality);
        pushFlag(args, 'count', count);
        pushFlag(args, 'ref', refs);
      } else if (node_type === 'video') {
        pushFlag(args, 'mode', mode);
        pushFlag(args, 'prompt', prompt);
        pushFlag(args, 'model', model);
        pushFlag(args, 'ratio', ratio);
        pushFlag(args, 'resolution', resolution);
        pushFlag(args, 'duration', duration);
        pushFlag(args, 'count', count);
        pushFlag(args, 'ref', refs);
      } else if (node_type === 'audio') {
        pushFlag(args, 'mode', mode);
        pushFlag(args, 'prompt', prompt);
        pushFlag(args, 'model', model);
        pushFlag(args, 'duration', duration);
        pushFlag(args, 'voice-id', voice_id);
        if (voice_name && caps.supportsVoiceName) {
          pushFlag(args, 'voice-name', voice_name);
        }
        pushFlag(args, 'scenario', scenario);
        pushFlag(args, 'ref', refs);
      } else if (node_type === 'element') {
        pushFlag(args, 'description', description);
        pushFlag(args, 'main', main);
        pushFlag(args, 'voice', voice);
        pushFlag(args, 'auxiliary', auxiliary);
      } else if (node_type === 'text') {
        pushFlag(args, 'text', text);
      } else if (node_type === 'timeline') {
        pushFlag(args, 'clip', clips);
        pushFlag(args, 'audio-clip', audio_clips);
      }

      if (['image', 'video', 'audio'].includes(node_type)) {
        pushFlag(args, 'run', run);
        pushFlag(args, 'submit-id', submit_id);
        pushFlag(args, 'credit-token', credit_token);
        pushFlag(args, 'credit-ceiling', credit_ceiling);
        pushFlag(args, 'wait', wait);
        pushFlag(args, 'emit-accepted', emit_accepted);
        pushFlag(args, 'timeout', timeout);
        pushFlag(args, 'interval', interval);
      }

      return toMcpToolResult(
        await runner.runCanvas(cli, args, { profile, region, cliTimeoutStr: timeout })
      );
    }
  );

  // 6. Post-Edit Media Nodes
  server.registerTool(
    'jimeng_canvas_node_post_edit',
    {
      title: 'Jimeng Canvas Media Post-Edit (Upscale / Cutout / Interpolate / Promote)',
      description:
        'Run post-editing operations on existing canvas media nodes: `upscale_image`, `upscale_video`, `cutout_image`, `interpolate_video`, `video_edit`, `depth_capture_video`, or `promote_video_sample` (upgrade draft sample to full resolution). Post-edit operations create new nodes and submit immediately.',
      inputSchema: z.object({
        ...COMMON_CONTEXT_FIELDS,
        action: z
          .enum([
            'upscale_image',
            'upscale_video',
            'cutout_image',
            'interpolate_video',
            'video_edit',
            'depth_capture_video',
            'promote_video_sample',
          ])
          .describe('Post-editing operation.'),
        node_ids: z
          .array(z.string().min(1))
          .min(1)
          .describe('Source node IDs (`promote_video_sample` takes exactly 1 node ID).'),
        project_id: z.string().optional().describe('Target canvas `projectId`.'),
        resolution: z
          .string()
          .optional()
          .describe('Target resolution (required for `upscale_image`, `upscale_video`, and `promote_video_sample`; optional for `depth_capture_video`).'),
        model: z.string().optional().describe('Optional canonical post-edit model override (for upscale).'),
        fps: z.number().int().positive().optional().describe('Target frame rate (required for `interpolate_video`).'),
        prompt: z.string().optional().describe('Edit prompt (required for `video_edit`).'),
        refs: z.array(z.string()).optional().describe('Optional reference nodes/resources for `video_edit`.'),
        submit_ids: z
          .array(z.string())
          .optional()
          .describe('Optional idempotent submit IDs (1 per `node_ids` entry).'),
        title: z.string().optional().describe('Optional output node title (omit by default to preserve source marker).'),
        credit_token: z.string().optional().describe('Short-lived credit confirmation token.'),
        credit_ceiling: z.number().int().min(0).optional().describe('Approved maximum credit spend ceiling.'),
        dry_run: z.boolean().optional().describe('Preview without executing.'),
        wait: z.boolean().optional().describe('Wait until terminal state.'),
        timeout: z.string().optional().describe('Wait timeout duration (e.g. "180s").'),
        interval: z.string().optional().describe('Poll interval duration (e.g. "3s").'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({
      target,
      profile,
      region,
      action,
      node_ids,
      project_id,
      resolution,
      model,
      fps,
      prompt,
      refs,
      submit_ids,
      title,
      credit_token,
      credit_ceiling,
      dry_run,
      wait,
      timeout,
      interval,
    }) => {
      const cli = resolveCanvasCli({ target, env });
      const caps = await runner.getCanvasCapabilities(cli);

      const cmdMap = {
        upscale_image: ['node', 'upscale', 'image'],
        upscale_video: ['node', 'upscale', 'video'],
        cutout_image: ['node', 'cutout', 'image'],
        interpolate_video: ['node', 'interpolate', 'video'],
        video_edit: ['node', 'video-edit'],
        depth_capture_video: ['node', 'depth-capture', 'video'],
        promote_video_sample: ['node', 'promote', 'video-sample'],
      };

      if (action === 'video_edit' && !caps.hasNodeVideoEdit) {
        return canvasValidationError('The installed Canvas CLI release does not support `node video-edit` (requires v1.5+).');
      }
      if (['upscale_image', 'upscale_video', 'promote_video_sample'].includes(action) && !resolution) {
        return canvasValidationError(`\`resolution\` is required when \`action\` is "${action}".`);
      }
      if (action === 'interpolate_video' && fps === undefined) {
        return canvasValidationError('`fps` is required when `action` is "interpolate_video".');
      }
      if (action === 'video_edit' && !prompt) {
        return canvasValidationError('`prompt` is required when `action` is "video_edit".');
      }
      if (action === 'promote_video_sample' && node_ids.length !== 1) {
        return canvasValidationError('`promote_video_sample` accepts exactly 1 source node in `node_ids`.');
      }

      const args = [...cmdMap[action]];
      pushFlag(args, 'project-id', project_id);

      if (action === 'promote_video_sample') {
        pushFlag(args, 'node-id', node_ids[0]);
        pushFlag(args, 'submit-id', submit_ids?.[0]);
      } else {
        pushFlag(args, 'node-id', node_ids);
        pushFlag(args, 'submit-id', submit_ids);
      }

      pushFlag(args, 'resolution', resolution);
      if (action === 'upscale_image' || action === 'upscale_video') {
        pushFlag(args, 'model', model);
      }
      if (action === 'interpolate_video') {
        pushFlag(args, 'fps', fps);
      }
      if (action === 'video_edit') {
        pushFlag(args, 'prompt', prompt);
        pushFlag(args, 'ref', refs);
      }

      pushFlag(args, 'title', title);
      pushFlag(args, 'credit-token', credit_token);
      pushFlag(args, 'credit-ceiling', credit_ceiling);
      pushFlag(args, 'dry-run', dry_run);
      pushFlag(args, 'wait', wait);
      pushFlag(args, 'timeout', timeout);
      pushFlag(args, 'interval', interval);

      return toMcpToolResult(
        await runner.runCanvas(cli, args, { profile, region, cliTimeoutStr: timeout })
      );
    }
  );

  // 7. Node Lifecycle: List / Show / Quote / Confirm / Run / Delete
  server.registerTool(
    'jimeng_canvas_node_lifecycle',
    {
      title: 'Jimeng Canvas Node Inspect, Quote, Confirm, Run & Delete',
      description:
        'Manage existing canvas nodes: search/list (`list`), read full node details & generated resource IDs (`show`), estimate credit cost (`quote`), exchange user-approved ceiling for a credit token (`confirm`), run generation (`run`), or safely delete nodes (`delete_confirm`, `delete_status`, `delete`). Never call `confirm` or `delete_confirm` without explicit user approval.',
      inputSchema: z.object({
        ...COMMON_CONTEXT_FIELDS,
        action: z
          .enum(['list', 'show', 'quote', 'confirm', 'run', 'delete_confirm', 'delete_status', 'delete'])
          .describe('Node lifecycle action.'),
        project_id: z.string().optional().describe('Target canvas `projectId` (defaults to current canvas).'),
        node_ids: z
          .array(z.string().min(1))
          .optional()
          .describe('Target node IDs (required for all actions except `list`).'),
        query: z.string().optional().describe('For `list`: search query text.'),
        name: z.string().optional().describe('For `list`: filter by node title.'),
        types: z.array(z.string()).optional().describe('For `list`: filter by node types (image, video, audio, element, text, timeline).'),
        statuses: z.array(z.string()).optional().describe('For `list`: filter by node statuses.'),
        tags: z.array(z.string()).optional().describe('For `list`: filter by node tags.'),
        limit: z.number().int().positive().optional().describe('For `list`: max items to return.'),
        offset: z.number().int().min(0).optional().describe('For `list`: pagination offset.'),
        credit_ceiling: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('For `confirm`: user-approved maximum credit ceiling.'),
        credit_token: z
          .string()
          .optional()
          .describe('For `run`: short-lived credit token returned by `confirm`.'),
        submit_ids: z
          .array(z.string())
          .optional()
          .describe('For `run`: positional idempotent submit IDs (must match `node_ids` count when supplied).'),
        update_id: z
          .string()
          .optional()
          .describe('For `delete_confirm`, `delete_status`, or `delete`: batch update ID.'),
        delete_token: z
          .string()
          .optional()
          .describe('For `delete`: deletion approval token returned by `delete_confirm`.'),
        wait: z.boolean().optional().describe('For `run`: wait for generation completion.'),
        timeout: z.string().optional().describe('For `run`: wait timeout duration (e.g. "120s", "5m").'),
        interval: z.string().optional().describe('For `run`: poll interval duration (e.g. "3s").'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({
      target,
      profile,
      region,
      action,
      project_id,
      node_ids,
      query,
      name,
      types,
      statuses,
      tags,
      limit,
      offset,
      credit_ceiling,
      credit_token,
      submit_ids,
      update_id,
      delete_token,
      wait,
      timeout,
      interval,
    }) => {
      const cli = resolveCanvasCli({ target, env });
      const caps = await runner.getCanvasCapabilities(cli);
      const runOpts = { profile, region, cliTimeoutStr: timeout };

      if (action === 'list') {
        const args = ['node', caps.nodeListSubcmd];
        pushFlag(args, 'project-id', project_id);
        pushFlag(args, 'query', query);
        pushFlag(args, 'name', name);
        pushFlag(args, 'type', types);
        pushFlag(args, 'status', statuses);
        pushFlag(args, 'tag', tags);
        pushFlag(args, 'limit', limit);
        pushFlag(args, 'offset', offset);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (!node_ids || node_ids.length === 0) {
        return canvasValidationError(`\`node_ids\` (at least 1 node ID) is required when \`action\` is "${action}".`);
      }

      if (action === 'show' || action === 'quote') {
        const args = ['node', action];
        pushFlag(args, 'project-id', project_id);
        pushFlag(args, 'node-id', node_ids);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'confirm') {
        if (credit_ceiling === undefined) {
          return canvasValidationError('`credit_ceiling` is required when `action` is "confirm".');
        }
        const args = ['node', 'confirm'];
        pushFlag(args, 'project-id', project_id);
        pushFlag(args, 'node-id', node_ids);
        pushFlag(args, 'credit-ceiling', credit_ceiling);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'run') {
        if (submit_ids && submit_ids.length > 0 && submit_ids.length !== node_ids.length) {
          return canvasValidationError('When `submit_ids` is provided for `node run`, its length must equal `node_ids.length` (one submit ID per node).');
        }
        const args = ['node', 'run'];
        pushFlag(args, 'project-id', project_id);
        pushFlag(args, 'node-id', node_ids);
        pushFlag(args, 'submit-id', submit_ids);
        pushFlag(args, 'credit-token', credit_token);
        pushFlag(args, 'wait', wait);
        pushFlag(args, 'timeout', timeout);
        pushFlag(args, 'interval', interval);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'delete_confirm' || action === 'delete_status') {
        if (!update_id) {
          return canvasValidationError(`\`update_id\` is required when \`action\` is "${action}".`);
        }
        const sub = action === 'delete_confirm' ? 'confirm' : 'status';
        const args = ['node', 'delete', sub];
        pushFlag(args, 'project-id', project_id);
        pushFlag(args, 'node-id', node_ids);
        pushFlag(args, 'update-id', update_id);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'delete') {
        const args = ['node', 'delete'];
        pushFlag(args, 'project-id', project_id);
        pushFlag(args, 'node-id', node_ids);
        pushFlag(args, 'update-id', update_id);
        pushFlag(args, 'delete-token', delete_token);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      return canvasValidationError(`Unsupported action: ${action}`);
    }
  );

  // 8. Recoverable Operation Status & Wait
  server.registerTool(
    'jimeng_canvas_operation',
    {
      title: 'Jimeng Canvas Async Operation Status & Wait',
      description:
        'Check (`status`) or wait for completion (`wait`) of an asynchronous generation or post-edit operation using its `operationRef`. If `wait` returns `exitCode: 20` (`operationStillRunning`), call `wait` again with the exact same `operation_ref`.',
      inputSchema: z.object({
        ...COMMON_CONTEXT_FIELDS,
        action: z.enum(['status', 'wait']).describe('Inspect current status or wait for terminal state.'),
        operation_ref: z.string().min(1).describe('Operation reference (`operationRef`) returned by a node run.'),
        project_id: z.string().optional().describe('Optional canvas `projectId`.'),
        timeout: z.string().optional().describe('For `wait`: wait timeout duration (e.g. "60s", "5m").'),
        interval: z.string().optional().describe('For `wait`: poll interval duration (e.g. "3s").'),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ target, profile, region, action, operation_ref, project_id, timeout, interval }) => {
      const cli = resolveCanvasCli({ target, env });
      const args = ['operation', action, operation_ref];
      pushFlag(args, 'project-id', project_id);
      if (action === 'wait') {
        pushFlag(args, 'timeout', timeout);
        pushFlag(args, 'interval', interval);
      }
      return toMcpToolResult(
        await runner.runCanvas(cli, args, { profile, region, cliTimeoutStr: timeout })
      );
    }
  );

  // 9. Canvas Workflows
  server.registerTool(
    'jimeng_canvas_workflow',
    {
      title: 'Jimeng Canvas Workflow Engine',
      description:
        'Quote, confirm, execute, monitor, list, or cancel batch canvas workflows and reusable workflow templates (`capabilities`, `quote`, `confirm`, `run`, `get`, `wait`, `list`, `cancel`).',
      inputSchema: z.object({
        ...COMMON_CONTEXT_FIELDS,
        action: z
          .enum(['capabilities', 'quote', 'confirm', 'run', 'get', 'wait', 'list', 'cancel'])
          .describe('Workflow operation.'),
        project_id: z.string().optional().describe('Canvas `projectId` (required for `capabilities`, `quote`, `list`; auto-resolved from current canvas if omitted).'),
        run_id: z.string().optional().describe('Workflow `runId` (required for `get`, `wait`, `cancel`; optional for `quote`).'),
        quote_id: z.string().optional().describe('Workflow `quoteId` (required for `confirm` and `run`).'),
        source: z.string().optional().describe('For `quote`: workflow source identifier (required for `quote`).'),
        run_kind: z.string().optional().describe('For `quote`: workflow run kind.'),
        group_node_id: z.string().optional().describe('Group node ID (for `quote` or `list`).'),
        expected_draft_version: z.number().int().optional().describe('For `quote`: expected draft version.'),
        definition_revision: z.number().int().optional().describe('For `quote`: definition revision.'),
        template_id: z.string().optional().describe('For `quote`: workflow template ID.'),
        template_version: z.number().int().optional().describe('For `quote`: workflow template version.'),
        selected_combo_ids: z.array(z.string()).optional().describe('For `quote`: selected combo IDs.'),
        selected_step_ids: z.array(z.string()).optional().describe('For `quote`: selected step IDs.'),
        completed_trial_run_id: z.string().optional().describe('For `quote`: completed trial run ID.'),
        combos_file: z.string().optional().describe('For `quote`: path to workflow variable combos JSON file.'),
        from_node_ids: z.array(z.string()).optional().describe('For `quote`: upstream source node IDs.'),
        reuse_unchanged: z.boolean().optional().describe('For `quote`: reuse unchanged results.'),
        max_credits: z.number().int().min(0).optional().describe('For `confirm`: user-approved max credits.'),
        credit_confirmation_token: z.string().optional().describe('For `run`: credit confirmation token from `confirm`.'),
        submit_id: z.string().optional().describe('For `run`: idempotent submit ID (replay to resume).'),
        request_id: z.string().optional().describe('Optional idempotency request ID.'),
        cursor: z.string().optional().describe('For `list`: pagination cursor.'),
        limit: z.number().int().positive().optional().describe('For `list`: pagination limit.'),
        timeout: z.string().optional().describe('For `wait`: wait timeout duration (e.g. "120s").'),
        interval: z.string().optional().describe('For `wait`: poll interval duration (e.g. "3s").'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params) => {
      const {
        target,
        profile,
        region,
        action,
        project_id,
        run_id,
        quote_id,
        source,
        run_kind,
        group_node_id,
        expected_draft_version,
        definition_revision,
        template_id,
        template_version,
        selected_combo_ids,
        selected_step_ids,
        completed_trial_run_id,
        combos_file,
        from_node_ids,
        reuse_unchanged,
        max_credits,
        credit_confirmation_token,
        submit_id,
        request_id,
        cursor,
        limit,
        timeout,
        interval,
      } = params;

      const cli = resolveCanvasCli({ target, env });
      const caps = await runner.getCanvasCapabilities(cli);
      const runOpts = { profile, region, cliTimeoutStr: timeout };

      if (action === 'capabilities') {
        const pid = await resolveProjectIdOrCurrent(runner, cli, project_id, runOpts);
        if (!pid) return canvasValidationError('`project_id` is required for `workflow capabilities`.');
        const args = ['workflow', 'capabilities'];
        pushFlag(args, 'project-id', pid);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'quote') {
        if (!source) return canvasValidationError('`source` is required when `action` is "quote".');
        const pid = await resolveProjectIdOrCurrent(runner, cli, project_id, runOpts);
        if (!pid) return canvasValidationError('`project_id` is required for `workflow quote`.');
        const args = ['workflow', 'quote'];
        pushFlag(args, 'request-id', request_id);
        pushFlag(args, 'project-id', pid);
        pushFlag(args, 'source', source);
        pushFlag(args, 'run-kind', run_kind);
        pushFlag(args, 'group-node-id', group_node_id);
        pushFlag(args, 'expected-draft-version', expected_draft_version);
        pushFlag(args, 'definition-revision', definition_revision);
        pushFlag(args, 'template-id', template_id);
        pushFlag(args, 'template-version', template_version);
        pushFlag(args, 'run-id', run_id);
        pushFlag(args, 'selected-combo-ids', selected_combo_ids);
        pushFlag(args, 'selected-step-ids', selected_step_ids);
        pushFlag(args, 'completed-trial-run-id', completed_trial_run_id);
        if (combos_file) pushFlag(args, 'combos-file', expandHome(combos_file));
        pushFlag(args, 'from-node-ids', from_node_ids);
        pushFlag(args, 'reuse-unchanged', reuse_unchanged);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'confirm') {
        if (!quote_id || max_credits === undefined) {
          return canvasValidationError('Both `quote_id` and `max_credits` are required when `action` is "confirm".');
        }
        const args = ['workflow', 'confirm'];
        pushFlag(args, 'request-id', request_id);
        pushFlag(args, 'quote-id', quote_id);
        pushFlag(args, 'max-credits', max_credits);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'run') {
        if (!quote_id) return canvasValidationError('`quote_id` is required when `action` is "run".');
        const args = ['workflow', 'run'];
        pushFlag(args, 'submit-id', submit_id);
        pushFlag(args, 'quote-id', quote_id);
        pushFlag(args, 'credit-confirmation-token', credit_confirmation_token);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'get') {
        if (!run_id) return canvasValidationError('`run_id` is required when `action` is "get".');
        return toMcpToolResult(await runner.runCanvas(cli, ['workflow', 'get', run_id], runOpts));
      }

      if (action === 'wait') {
        if (!run_id) return canvasValidationError('`run_id` is required when `action` is "wait".');
        const args = ['workflow', 'wait', run_id];
        pushFlag(args, 'timeout', timeout);
        pushFlag(args, 'interval', interval);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'list') {
        const pid = await resolveProjectIdOrCurrent(runner, cli, project_id, runOpts);
        if (!pid) return canvasValidationError('`project_id` is required for `workflow list`.');
        const args = ['workflow', caps.workflowListSubcmd];
        pushFlag(args, 'project-id', pid);
        pushFlag(args, 'group-node-id', group_node_id);
        pushFlag(args, 'cursor', cursor);
        pushFlag(args, 'limit', limit);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      if (action === 'cancel') {
        if (!run_id) return canvasValidationError('`run_id` is required when `action` is "cancel".');
        const args = ['workflow', 'cancel', run_id];
        pushFlag(args, 'request-id', request_id);
        return toMcpToolResult(await runner.runCanvas(cli, args, runOpts));
      }

      return canvasValidationError(`Unsupported action: ${action}`);
    }
  );

  // 10. Director Stage (3D Scene / Camera / Pose / Storyboard)
  server.registerTool(
    'jimeng_canvas_director',
    {
      title: 'Jimeng Canvas Director Stage (导演台)',
      description:
        'Author, inspect, synchronize, preview, freeze, or export 3D Director Stage scenes (`show`, `catalog`, `create`, `apply`, `pull`, `push`, `preview`, `freeze`, `export`, `resume-export`) in `jimeng-canvas` / `dreamina-canvas`.',
      inputSchema: z.object({
        ...COMMON_CONTEXT_FIELDS,
        subcommand: z
          .enum([
            'show',
            'catalog',
            'create',
            'apply',
            'pull',
            'push',
            'preview',
            'freeze',
            'export',
            'resume-export',
          ])
          .describe('Director Stage subcommand.'),
        project_id: z.string().optional().describe('Canvas `projectId` UUID.'),
        node_id: z.string().optional().describe('Director Stage canvas `nodeId` (mutually exclusive with `file` on `show`).'),
        file: z.string().optional().describe('Local Director Stage `.json` working file path.'),
        extra_args: z
          .array(z.string())
          .optional()
          .describe('Additional subcommand-specific CLI arguments/flags (inspect `jimeng_canvas_catalog` with `action: "schema", query: "director"` for details).'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ target, profile, region, subcommand, project_id, node_id, file, extra_args = [] }) => {
      const cli = resolveCanvasCli({ target, env });
      const args = ['director', subcommand];
      pushFlag(args, 'project-id', project_id);
      pushFlag(args, 'node-id', node_id);
      if (file) pushFlag(args, 'file', expandHome(file));
      args.push(...extra_args);
      return toMcpToolResult(await runner.runCanvas(cli, args, { profile, region }));
    }
  );

  // 11. Forward-Compatible Guarded CLI Escape Hatch
  const disableRawExec = ['1', 'true', 'yes'].includes(
    String(env.JIMENG_MCP_DISABLE_RAW_EXEC || '').toLowerCase()
  );

  if (!disableRawExec) {
    server.registerTool(
      'jimeng_cli_exec',
      {
        title: 'Jimeng Official CLI Raw Command (Forward-Compatible Escape Hatch)',
        description:
          'Execute an argv array directly against one of the official Jimeng / Dreamina CLI binaries (`dreamina`, `jimeng-canvas`, or `dreamina-canvas`) without a shell. Use the dedicated typed `jimeng_*` tools for standard workflows, and use this tool only for newly released CLI subcommands or flags not yet covered by dedicated tools.',
        inputSchema: z.object({
          cli: z
            .enum(['dreamina', 'jimeng-canvas', 'dreamina-canvas'])
            .describe('Which official CLI binary to invoke.'),
          args: z
            .array(z.string())
            .min(1)
            .describe('Command arguments array (e.g. `["model", "ls", "--type", "video"]`). Never include the binary name itself.'),
          profile: z.string().optional().describe('Optional profile override for Canvas CLIs.'),
          region: z.string().optional().describe('Optional region override for Canvas CLIs.'),
          timeout_ms: z
            .number()
            .int()
            .min(1000)
            .max(900_000)
            .optional()
            .describe('Optional process timeout in milliseconds (default: 120000).'),
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ cli, args, profile, region, timeout_ms }) => {
        // Block private desktop stdio stream protocol or interactive blocking login without headless
        if (args.includes('--stdio') || (args[0] === 'auth' && args[1] === 'desktop')) {
          return canvasValidationError('`auth desktop --stdio` is an internal desktop pipe protocol and cannot be invoked over MCP.');
        }

        if (cli === 'dreamina') {
          if ((args[0] === 'login' || args[0] === 'relogin') && args[1] !== 'checklogin' && !args.includes('--headless') && !args.includes('-h') && !args.includes('--help')) {
            return canvasValidationError('Interactive `dreamina login` blocks without a TTY. Pass `"--headless"` or use `jimeng_direct_auth`.');
          }
          const direct = resolveDirectCli({ env });
          return toMcpToolResult(await runner.runDirect(direct, args, { timeoutMs: timeout_ms }));
        }

        const target = cli === 'jimeng-canvas' ? 'cn' : 'global';
        const canvas = resolveCanvasCli({ target, env });
        const filteredArgs = args.filter((a) => a !== '--format');
        return toMcpToolResult(
          await runner.runCanvas(canvas, filteredArgs, {
            profile,
            region,
            timeoutMs: timeout_ms,
          })
        );
      }
    );
  }
}
