import { z } from 'zod';
import { expandHome, resolveDirectCli } from '../cli-resolver.mjs';
import { pushFlag, toMcpToolResult } from '../runner.mjs';

const IMAGE_RATIOS = ['21:9', '16:9', '3:2', '4:3', '1:1', '3:4', '2:3', '9:16'];
const VIDEO_RATIOS = ['1:1', '3:4', '16:9', '4:3', '9:16', '21:9'];

function validationError(message) {
  return toMcpToolResult({
    isError: true,
    payload: {
      ok: false,
      engine: 'dreamina',
      error: 'INVALID_PARAMETERS',
      message,
    },
  });
}

export function registerDirectTools(server, { runner, env = process.env }) {
  // 1. Auth & Credit
  server.registerTool(
    'jimeng_direct_auth',
    {
      title: 'Jimeng Direct CLI Auth & Credits',
      description:
        'Manage OAuth Device Flow authentication and check account credit balance for the official `dreamina` direct AIGC CLI. In MCP / non-TTY environments, always use `login_headless` to obtain `verification_uri` + `user_code` + `device_code`, share the link with the user, then call `check_login` with `device_code`.',
      inputSchema: z.object({
        action: z
          .enum(['status', 'credit', 'login_headless', 'check_login', 'relogin_headless', 'logout'])
          .describe('Auth or account credit action to execute.'),
        device_code: z
          .string()
          .optional()
          .describe('Device code returned by `login_headless` or `relogin_headless` (required for `check_login`).'),
        poll: z
          .number()
          .int()
          .min(0)
          .max(600)
          .optional()
          .describe('Seconds for `check_login` to poll while waiting for the user to finish browser authorization (default: 30; 0 checks once).'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ action, device_code, poll }) => {
      const cli = resolveDirectCli({ env });

      if (action === 'status' || action === 'credit') {
        const res = await runner.runDirect(cli, ['user_credit']);
        return toMcpToolResult(res);
      }

      if (action === 'login_headless') {
        const res = await runner.runDirect(cli, ['login', '--headless']);
        return toMcpToolResult(res);
      }

      if (action === 'relogin_headless') {
        const res = await runner.runDirect(cli, ['relogin', '--headless']);
        return toMcpToolResult(res);
      }

      if (action === 'check_login') {
        if (!device_code) {
          return validationError('`device_code` is required when `action` is "check_login".');
        }
        const pollSec = poll ?? 30;
        const args = ['login', 'checklogin', `--device_code=${device_code}`, `--poll=${pollSec}`];
        const res = await runner.runDirect(cli, args, { pollSeconds: pollSec });
        return toMcpToolResult(res);
      }

      if (action === 'logout') {
        const res = await runner.runDirect(cli, ['logout']);
        return toMcpToolResult(res);
      }

      return validationError(`Unsupported action: ${action}`);
    }
  );

  // 2. Session Management
  server.registerTool(
    'jimeng_direct_session',
    {
      title: 'Jimeng Direct CLI Session Manager',
      description:
        'Organize `dreamina` direct generation history into named sessions (`list`, `create`, `search`, `rename`, `delete`). Generator tools accept the returned numeric `session` ID.',
      inputSchema: z.object({
        action: z
          .enum(['list', 'create', 'search', 'rename', 'delete'])
          .describe('Session management operation.'),
        name: z
          .string()
          .optional()
          .describe('Session name for `create` (optional) or `rename` (required).'),
        query: z
          .string()
          .optional()
          .describe('Search keyword for `search` (required when action="search").'),
        session_id: z
          .union([z.number().int(), z.string()])
          .optional()
          .describe('Target session ID for `rename` or `delete` (session 0 is the default session and cannot be modified).'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Max sessions to return for `list` (1-100, default: 30).'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ action, name, query, session_id, limit }) => {
      const cli = resolveDirectCli({ env });

      if (action === 'list') {
        const args = ['session', 'list'];
        if (limit !== undefined) args.push('-n', String(limit));
        return toMcpToolResult(await runner.runDirect(cli, args));
      }

      if (action === 'create') {
        const args = ['session', 'create'];
        if (name) args.push(name);
        return toMcpToolResult(await runner.runDirect(cli, args));
      }

      if (action === 'search') {
        if (!query) return validationError('`query` is required when `action` is "search".');
        return toMcpToolResult(await runner.runDirect(cli, ['session', 'search', query]));
      }

      if (action === 'rename') {
        if (session_id === undefined || !name) {
          return validationError('Both `session_id` and `name` are required when `action` is "rename".');
        }
        return toMcpToolResult(await runner.runDirect(cli, ['session', 'rename', String(session_id), name]));
      }

      if (action === 'delete') {
        if (session_id === undefined) {
          return validationError('`session_id` is required when `action` is "delete".');
        }
        return toMcpToolResult(await runner.runDirect(cli, ['session', 'delete', String(session_id)]));
      }

      return validationError(`Unsupported action: ${action}`);
    }
  );

  // 3. Text-to-Image
  server.registerTool(
    'jimeng_direct_text2image',
    {
      title: 'Jimeng Direct Text-to-Image',
      description:
        'Submit a text-to-image generation task via official `dreamina text2image` (supports models 3.0 through 5.0 / 5.0Pro, resolutions 1k/1.5k/2k/4k, aspect ratios or custom pixel dimensions). Note: generation consumes account credits.',
      inputSchema: z.object({
        prompt: z.string().min(1).describe('Text prompt describing the image to generate.'),
        resolution_type: z
          .enum(['1k', '1.5k', '2k', '4k'])
          .default('2k')
          .describe('Target resolution tier: 3.0/3.1 -> 1k|2k; 4.x/5.0 -> 2k|4k; 5.0Pro -> 1.5k|2k|4k (default: 2k).'),
        model_version: z
          .string()
          .optional()
          .describe('Image model version: 3.0, 3.1, 4.0, 4.1, 4.5, 4.6, 4.7, 5.0, or 5.0Pro (CLI default: 5.0).'),
        ratio: z
          .enum(IMAGE_RATIOS)
          .optional()
          .describe('Aspect ratio (21:9, 16:9, 3:2, 4:3, 1:1, 3:4, 2:3, 9:16). Mutually exclusive with `width`/`height`.'),
        width: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Custom output width in pixels. Must be paired with `height` and mutually exclusive with `ratio`.'),
        height: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Custom output height in pixels. Must be paired with `width` and mutually exclusive with `ratio`.'),
        generate_num: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .describe('Number of candidate images to generate (1-10, default: 1).'),
        session: z.number().int().min(0).optional().describe('Target session ID (default: 0).'),
        poll: z
          .number()
          .int()
          .min(0)
          .max(600)
          .optional()
          .describe('Optional seconds to wait/poll synchronously before returning `submit_id` (0 submits immediately).'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ prompt, resolution_type, model_version, ratio, width, height, generate_num, session, poll }) => {
      if ((width !== undefined) !== (height !== undefined)) {
        return validationError('`width` and `height` must be provided together.');
      }
      if (width !== undefined && ratio !== undefined) {
        return validationError('`ratio` is mutually exclusive with custom `width` and `height`.');
      }

      const cli = resolveDirectCli({ env });
      const args = ['text2image'];
      pushFlag(args, 'prompt', prompt);
      pushFlag(args, 'resolution_type', resolution_type);
      pushFlag(args, 'model_version', model_version);
      pushFlag(args, 'ratio', ratio);
      pushFlag(args, 'width', width);
      pushFlag(args, 'height', height);
      pushFlag(args, 'generate_num', generate_num);
      pushFlag(args, 'session', session);
      pushFlag(args, 'poll', poll);

      return toMcpToolResult(await runner.runDirect(cli, args, { pollSeconds: poll }));
    }
  );

  // 4. Image-to-Image
  server.registerTool(
    'jimeng_direct_image2image',
    {
      title: 'Jimeng Direct Image-to-Image',
      description:
        'Upload 1-10 local reference images and submit an image-to-image / image editing task via official `dreamina image2image` (models 4.0 through 5.0 / 5.0Pro). Consumes account credits.',
      inputSchema: z.object({
        images: z
          .array(z.string().min(1))
          .min(1)
          .max(10)
          .describe('1 to 10 local input image file paths.'),
        prompt: z.string().min(1).describe('Edit / generation instruction prompt.'),
        resolution_type: z
          .enum(['1k', '1.5k', '2k', '4k'])
          .default('2k')
          .describe('Target resolution tier: 4.x/5.0 -> 2k|4k; 5.0Pro -> 1.5k|2k|4k (default: 2k).'),
        model_version: z
          .string()
          .optional()
          .describe('Image model version: 4.0, 4.1, 4.5, 4.6, 4.7, 5.0, or 5.0Pro (CLI default: 5.0).'),
        ratio: z.enum(IMAGE_RATIOS).optional().describe('Aspect ratio. Mutually exclusive with `width`/`height`.'),
        width: z.number().int().positive().optional().describe('Custom width in pixels (requires `height`).'),
        height: z.number().int().positive().optional().describe('Custom height in pixels (requires `width`).'),
        generate_num: z.number().int().min(1).max(10).optional().describe('Number of images to generate (1-10).'),
        session: z.number().int().min(0).optional().describe('Target session ID.'),
        poll: z.number().int().min(0).max(600).optional().describe('Optional poll duration in seconds.'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ images, prompt, resolution_type, model_version, ratio, width, height, generate_num, session, poll }) => {
      if ((width !== undefined) !== (height !== undefined)) {
        return validationError('`width` and `height` must be provided together.');
      }
      if (width !== undefined && ratio !== undefined) {
        return validationError('`ratio` is mutually exclusive with custom `width` and `height`.');
      }

      const cli = resolveDirectCli({ env });
      const args = ['image2image'];
      pushFlag(args, 'images', images.map((p) => expandHome(p)));
      pushFlag(args, 'prompt', prompt);
      pushFlag(args, 'resolution_type', resolution_type);
      pushFlag(args, 'model_version', model_version);
      pushFlag(args, 'ratio', ratio);
      pushFlag(args, 'width', width);
      pushFlag(args, 'height', height);
      pushFlag(args, 'generate_num', generate_num);
      pushFlag(args, 'session', session);
      pushFlag(args, 'poll', poll);

      return toMcpToolResult(await runner.runDirect(cli, args, { pollSeconds: poll }));
    }
  );

  // 5. Image Upscale
  server.registerTool(
    'jimeng_direct_image_upscale',
    {
      title: 'Jimeng Direct Image Upscale',
      description:
        'Upscale a local image to 2k, 4k, or 8k resolution via official `dreamina image_upscale`. Consumes account credits.',
      inputSchema: z.object({
        image: z.string().min(1).describe('Local input image file path.'),
        resolution_type: z
          .enum(['2k', '4k', '8k'])
          .default('4k')
          .describe('Target upscale resolution: 2k, 4k, or 8k (default: 4k).'),
        session: z.number().int().min(0).optional().describe('Target session ID.'),
        poll: z.number().int().min(0).max(600).optional().describe('Optional poll duration in seconds.'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ image, resolution_type, session, poll }) => {
      const cli = resolveDirectCli({ env });
      const args = ['image_upscale'];
      pushFlag(args, 'image', expandHome(image));
      pushFlag(args, 'resolution_type', resolution_type);
      pushFlag(args, 'session', session);
      pushFlag(args, 'poll', poll);

      return toMcpToolResult(await runner.runDirect(cli, args, { pollSeconds: poll }));
    }
  );

  // 6. Standard Video Generation (text2video, image2video, frames2video, multiframe2video)
  server.registerTool(
    'jimeng_direct_video_generate',
    {
      title: 'Jimeng Direct Video Generation',
      description:
        'Submit a video generation task via official `dreamina` CLI across four standard modes: `text2video` (text prompt), `image2video` (animate 1 first-frame image), `frames2video` (first + last frame interpolation), or `multiframe2video` (multi-image story transitions). For multi-asset Seedance Omni-Reference (@image/@video/@audio), use `jimeng_direct_omni_video` instead.',
      inputSchema: z.object({
        mode: z
          .enum(['text2video', 'image2video', 'frames2video', 'multiframe2video'])
          .describe('Video generation command mode.'),
        prompt: z
          .string()
          .optional()
          .describe('Generation prompt (required for text2video; optional or shorthand for image/frame modes).'),
        video_resolution: z
          .enum(['480p', '720p', '1080p', '4k'])
          .default('720p')
          .describe('Video resolution: seedance2.5 -> 480p|720p|1080p; seedance2.0_vip -> 720p|1080p|4k; multiframe2video -> 720p|1080p; others -> 720p.'),
        model_version: z
          .string()
          .optional()
          .describe('Seedance model version (e.g., seedance1.0fast, seedance1.5pro, seedance2.0, seedance2.0fast, seedance2.0_vip, seedance2.0fast_vip, seedance2.0mini, seedance2.5). Not configurable on multiframe2video.'),
        duration: z
          .number()
          .positive()
          .optional()
          .describe('Duration in seconds (seedance2.5: 4-30s; seedance2.0 family: 4-15s; multiframe2video 2-image shorthand: 1-8s).'),
        ratio: z
          .enum(VIDEO_RATIOS)
          .optional()
          .describe('Aspect ratio (1:1, 3:4, 16:9, 4:3, 9:16, 21:9). Note: omit when using seedance2.5 with image2video/frames2video.'),
        image: z
          .string()
          .optional()
          .describe('Local first-frame image path (required when mode="image2video").'),
        first_frame: z
          .string()
          .optional()
          .describe('Local first-frame image path (required when mode="frames2video").'),
        last_frame: z
          .string()
          .optional()
          .describe('Local last-frame image path (required when mode="frames2video").'),
        images: z
          .array(z.string().min(1))
          .min(2)
          .optional()
          .describe('2 or more local image paths in story order (required when mode="multiframe2video").'),
        transition_prompts: z
          .array(z.string())
          .optional()
          .describe('For multiframe2video with N images: N-1 transition prompts describing each segment.'),
        transition_durations: z
          .array(z.number().min(1).max(8))
          .optional()
          .describe('For multiframe2video with N images: N-1 segment durations in seconds (1-8s each, total >= 2s).'),
        session: z.number().int().min(0).optional().describe('Target session ID.'),
        poll: z.number().int().min(0).max(600).optional().describe('Optional poll duration in seconds.'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({
      mode,
      prompt,
      video_resolution,
      model_version,
      duration,
      ratio,
      image,
      first_frame,
      last_frame,
      images,
      transition_prompts,
      transition_durations,
      session,
      poll,
    }) => {
      const cli = resolveDirectCli({ env });
      const args = [mode];

      if (mode === 'text2video') {
        if (!prompt) return validationError('`prompt` is required when `mode` is "text2video".');
        pushFlag(args, 'prompt', prompt);
        pushFlag(args, 'video_resolution', video_resolution);
        pushFlag(args, 'model_version', model_version);
        pushFlag(args, 'duration', duration);
        pushFlag(args, 'ratio', ratio);
      } else if (mode === 'image2video') {
        if (!image) return validationError('`image` is required when `mode` is "image2video".');
        if (model_version === 'seedance2.5' && ratio !== undefined) {
          return validationError('`ratio` is rejected by `dreamina image2video` when `model_version` is "seedance2.5" (aspect ratio is inferred from the image).');
        }
        pushFlag(args, 'image', expandHome(image));
        pushFlag(args, 'prompt', prompt);
        pushFlag(args, 'video_resolution', video_resolution);
        pushFlag(args, 'model_version', model_version);
        pushFlag(args, 'duration', duration);
        pushFlag(args, 'ratio', ratio);
      } else if (mode === 'frames2video') {
        if (!first_frame || !last_frame) {
          return validationError('Both `first_frame` and `last_frame` are required when `mode` is "frames2video".');
        }
        if (model_version === 'seedance2.5' && ratio !== undefined) {
          return validationError('`ratio` is rejected by `dreamina frames2video` when `model_version` is "seedance2.5" (aspect ratio follows `first_frame`).');
        }
        pushFlag(args, 'first', expandHome(first_frame));
        pushFlag(args, 'last', expandHome(last_frame));
        pushFlag(args, 'prompt', prompt);
        pushFlag(args, 'video_resolution', video_resolution);
        pushFlag(args, 'model_version', model_version);
        pushFlag(args, 'duration', duration);
        pushFlag(args, 'ratio', ratio);
      } else if (mode === 'multiframe2video') {
        if (!images || images.length < 2) {
          return validationError('`images` must contain at least 2 local image paths when `mode` is "multiframe2video".');
        }
        pushFlag(args, 'images', images.map((p) => expandHome(p)));
        pushFlag(args, 'video_resolution', video_resolution);
        pushFlag(args, 'prompt', prompt);
        pushFlag(args, 'duration', duration);
        pushFlag(args, 'transition-prompt', transition_prompts);
        pushFlag(args, 'transition-duration', transition_durations);
      }

      pushFlag(args, 'session', session);
      pushFlag(args, 'poll', poll);

      return toMcpToolResult(await runner.runDirect(cli, args, { pollSeconds: poll }));
    }
  );

  // 7. Flagship Seedance Omni-Reference Video (multimodal2video)
  server.registerTool(
    'jimeng_direct_omni_video',
    {
      title: 'Jimeng Direct Seedance Omni-Reference Video (全能参考)',
      description:
        'Submit Dreamina / Jimeng flagship multimodal all-around reference video generation (`dreamina multimodal2video` / 全能参考) powered by Seedance 2.0 & Seedance 2.5. Combines local reference images, videos, and audio (e.g. character cards, scene plates, props, voiceprint audio). Consumes account credits.',
      inputSchema: z.object({
        images: z
          .array(z.string().min(1))
          .max(30)
          .optional()
          .describe('Local reference image paths in slot order (seedance2.5: <=30; seedance2.0 family: <=9).'),
        videos: z
          .array(z.string().min(1))
          .max(10)
          .optional()
          .describe('Local reference video paths in slot order (seedance2.5: <=10; seedance2.0 family: <=3).'),
        audios: z
          .array(z.string().min(1))
          .max(10)
          .optional()
          .describe('Local reference audio paths in slot order (seedance2.5: <=10; seedance2.0 family: <=3).'),
        prompt: z
          .string()
          .optional()
          .describe('Multimodal video generation / editing prompt referencing the uploaded assets.'),
        video_resolution: z
          .enum(['480p', '720p', '1080p', '4k'])
          .default('720p')
          .describe('Video resolution: seedance2.5 -> 480p|720p|1080p; seedance2.0_vip -> 720p|1080p|4k; others -> 720p.'),
        model_version: z
          .enum([
            'seedance2.0',
            'seedance2.0fast',
            'seedance2.0_vip',
            'seedance2.0fast_vip',
            'seedance2.0mini',
            'seedance2.5',
          ])
          .optional()
          .describe('Seedance multimodal model version (CLI default: seedance2.0_vip).'),
        duration: z
          .number()
          .int()
          .min(4)
          .max(30)
          .optional()
          .describe('Output video duration in seconds (seedance2.5: 4-30s; seedance2.0 family: 4-15s; default: 5).'),
        ratio: z
          .enum(VIDEO_RATIOS)
          .optional()
          .describe('Aspect ratio (1:1, 3:4, 16:9, 4:3, 9:16, 21:9; default: 16:9).'),
        session: z.number().int().min(0).optional().describe('Target session ID.'),
        poll: z.number().int().min(0).max(600).optional().describe('Optional poll duration in seconds.'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ images = [], videos = [], audios = [], prompt, video_resolution, model_version, duration, ratio, session, poll }) => {
      const totalInputs = images.length + videos.length + audios.length;
      if (totalInputs === 0) {
        return validationError('At least one reference input (`images`, `videos`, or `audios`) is required for `multimodal2video`.');
      }
      if (model_version !== 'seedance2.5' && images.length === 0 && videos.length === 0) {
        return validationError('Seedance 2.0 models require at least one image or video reference (audio-only requires `model_version: "seedance2.5"`).');
      }

      const cli = resolveDirectCli({ env });
      const args = ['multimodal2video'];
      pushFlag(args, 'image', images.map((p) => expandHome(p)));
      pushFlag(args, 'video', videos.map((p) => expandHome(p)));
      pushFlag(args, 'audio', audios.map((p) => expandHome(p)));
      pushFlag(args, 'prompt', prompt);
      pushFlag(args, 'video_resolution', video_resolution);
      pushFlag(args, 'model_version', model_version);
      pushFlag(args, 'duration', duration);
      pushFlag(args, 'ratio', ratio);
      pushFlag(args, 'session', session);
      pushFlag(args, 'poll', poll);

      return toMcpToolResult(await runner.runDirect(cli, args, { pollSeconds: poll }));
    }
  );

  // 8. Async Task Query, Media Download & History List
  server.registerTool(
    'jimeng_direct_task',
    {
      title: 'Jimeng Direct Task Query & Download',
      description:
        'Query the status/result of an asynchronous `dreamina` task by `submit_id` (and optionally download finished images/videos into `download_dir`), or list saved generation tasks.',
      inputSchema: z.object({
        action: z.enum(['query', 'list']).describe('`query` a specific task (with optional download) or `list` task history.'),
        submit_id: z
          .string()
          .optional()
          .describe('Task `submit_id` (required for `query`, optional filter for `list`).'),
        download_dir: z
          .string()
          .optional()
          .describe('For `query`: local directory path to download generated media files into.'),
        gen_status: z
          .string()
          .optional()
          .describe('For `list`: filter by generation status (e.g., "success", "processing", "fail").'),
        gen_task_type: z
          .string()
          .optional()
          .describe('For `list`: filter by task type.'),
        limit: z.number().int().min(1).max(100).optional().describe('For `list`: max tasks to return (default: 20).'),
        offset: z.number().int().min(0).optional().describe('For `list`: pagination offset.'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ action, submit_id, download_dir, gen_status, gen_task_type, limit, offset }) => {
      const cli = resolveDirectCli({ env });

      if (action === 'query') {
        if (!submit_id) return validationError('`submit_id` is required when `action` is "query".');
        const args = ['query_result', `--submit_id=${submit_id}`];
        if (download_dir) {
          args.push(`--download_dir=${expandHome(download_dir)}`);
        }
        return toMcpToolResult(await runner.runDirect(cli, args));
      }

      if (action === 'list') {
        const args = ['list_task'];
        pushFlag(args, 'gen_status', gen_status);
        pushFlag(args, 'gen_task_type', gen_task_type);
        pushFlag(args, 'submit_id', submit_id);
        pushFlag(args, 'limit', limit);
        pushFlag(args, 'offset', offset);
        return toMcpToolResult(await runner.runDirect(cli, args));
      }

      return validationError(`Unsupported action: ${action}`);
    }
  );
}
