#!/usr/bin/env node
import fs from 'fs';
import StudioClient, { StudioApiError } from '../client/studio-client.js';

const HELP = `gflow-studio — CLI for agents to control a local gFlow Studio server.

USAGE
  node cli/gflow-studio.js <command> [args] [options]

GLOBAL OPTIONS
  --url <url>          Studio base URL   (env GFLOW_STUDIO_URL, default http://127.0.0.1:8789)
  --token <token>      API token         (env FLOW_UI_TOKEN, else file FLOW_UI_TOKEN_FILE,
                                          else %LOCALAPPDATA%/gflow-studio-ui/ui-token.txt)
  --compact            Print single-line JSON (default: pretty 2-space JSON)

  Use --key=value for values that start with "--" (e.g. --prompt="--style noir").

OUTPUT
  Every command prints a JSON object to stdout. Errors print {"error":{...}} to stderr
  and exit with code 1. wait commands exit 0 on success/partial, 3 on failed/stopped.

COMMANDS
  health                                    Server health + gflow version
  models                                    List gflow models (proxy of gflow models --json)
  profiles list                             List gflow auth profiles
  profiles login <name>                     Open Chrome login for a profile

  workspace list
  workspace create --name <n> [--description <d>] [--settings-json <json>]
  workspace get <id>
  workspace update <id> [--name <n>] [--description <d>] [--settings-json <json>]
  workspace archive <id>

  template list --workspace <id>
  template create --workspace <id> --name <n> --body <text>
  template update <id> [--name <n>] [--body <text>]
  template delete <id>

  asset list --workspace <id> [--kind image|video]
  asset upload --workspace <id> <file> [file...]     (png/jpg/jpeg/webp, <=15MB each)
  asset delete <id>
  asset download <id> --out <path>
  asset action <id> --action <name> --profile <p> [options]
        actions: upscale-image   (--scale 2k|4k)
                 upscale-video   (--scale 1080p|720p|270p|4k) [--ack-credits]
                 edit-video      --prompt <p> [--model omni-1.2|omni-1.2-flash|omni-flash]
                                 [--ref <assetId>...] [--max-credits <n>] [--ack-credits]
                 extend-video    --prompt <p> [--duration 3-10] [--ref <assetId>...]
                                 [--max-credits <n>] [--ack-credits]
                 captions        [--position bottom|top|middle] [--language <l>] [--srt <file>]
                 assemble        --asset-ids <id,id,...>

  storyboard parse (--script <text> | --script-file <path>) [--mode structured|ai]

  run create --workspace <id> --profile <p> --mode <mode> (--prompt <p> [--prompt <p2>...] | --prompts-file <path>)
        modes: image-t2i | image-i2i (--ref <assetId>...)
               video-t2v | video-i2v (--initial-frame <assetId> [--end-frame <assetId>])
               video-r2v (--ref <assetId>...)
        options: [--model <m>] [--aspect 16:9|9:16|1:1|4:3|3:4] [--count 1-4]
                 [--duration 3-15] [--resolution 360p|720p] [--max-credits <n>]
                 [--idempotency-key <k>]
  run storyboard --workspace <id> --profile <p> (--script <text> | --script-file <path>)
        options: [--parse-mode structured|ai] [--auto | --review]   (default review)
                 [--image-model <m>] [--video-model <m>] [--aspect 16:9|9:16]
                 [--image-count 1-4] [--video-duration 3-15] [--video-resolution 360p|720p]
                 [--max-credits <n>] [--no-submit] [--idempotency-key <k>]
  run list [--workspace <id>]
  run get <id>
  run submit <id>
  run continue <id>
  run stop <id>
  run assemble <id>
  run wait <id> [--timeout-ms <ms>] [--poll-ms <ms>] [--until awaiting_review|...]

  scene update <id> [--title <t>] [--script-text <t>] [--image-prompt <t>] [--video-prompt <t>]
                    [--duration 3-15] [--enabled true|false] [--refs <id,id,...>]
  scene select-image <id> --asset <assetId>

  job list
  job get <id>
  job wait <id> [--timeout-ms <ms>] [--poll-ms <ms>]
  job download <id> --name <filename> --out <path>

EXAMPLES
  # Generate an image (uses the workspace's Flow project mapping automatically)
  node cli/gflow-studio.js run create --workspace <ws> --profile main \\
      --mode image-t2i --prompt "a cat astronaut, cinematic" --model nano2 --aspect 16:9

  # Full storyboard: script -> images -> review pause -> videos -> assemble
  node cli/gflow-studio.js run storyboard --workspace <ws> --profile main \\
      --script-file script.txt --review
  node cli/gflow-studio.js run get <runId>          # inspect scenes + generated images
  node cli/gflow-studio.js scene select-image <sceneId> --asset <assetId>
  node cli/gflow-studio.js run continue <runId>
  node cli/gflow-studio.js run wait <runId>

  # Storyboard fully automatic
  node cli/gflow-studio.js run storyboard --workspace <ws> --profile main \\
      --script-file script.txt --auto && node cli/gflow-studio.js run wait <runId>
`;

const RUN_OK = new Set(['success', 'partial']);
const JOB_OK = new Set(['success', 'partial']);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      let value = true;
      if (eq !== -1) {
        value = arg.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        value = argv[i + 1];
        i += 1;
      }
      flags[key] = flags[key] === undefined || value === true ? value : [].concat(flags[key], value);
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function flag(flags, name) {
  return flags[name];
}

function requireValue(value, label) {
  if (value === undefined || value === true || value === '') throw new StudioApiError(`Missing required ${label}.`);
  return value;
}

function requireFlag(flags, name) {
  return requireValue(flags[name], `--${name} <value>`);
}

function flagList(flags, name) {
  const value = flags[name];
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function flagNum(flags, name) {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (value === true) throw new StudioApiError(`--${name} requires a value.`);
  const n = Number(value);
  if (!Number.isFinite(n)) throw new StudioApiError(`--${name} must be a number.`);
  return n;
}

function flagBool(flags, name) {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (value === true) return true;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new StudioApiError(`--${name} must be true or false.`);
}

function csvList(value) {
  return String(value || '').split(',').map((item) => item.trim()).filter(Boolean);
}

function readScript(flags) {
  if (flags['script-file']) return fs.readFileSync(String(flags['script-file']), 'utf8');
  if (flags.script !== undefined && flags.script !== true) return String(flags.script);
  throw new StudioApiError('Provide --script <text> or --script-file <path>.');
}

function readJsonFlag(flags, name) {
  const value = flags[name];
  if (value === undefined) return undefined;
  try {
    return JSON.parse(String(value));
  } catch {
    throw new StudioApiError(`--${name} must be valid JSON.`);
  }
}

function print(data, compact) {
  process.stdout.write(`${JSON.stringify(data, null, compact ? 0 : 2)}\n`);
}

function fail(error) {
  const payload = {
    error: {
      message: error.message || String(error),
      status: error.status ?? null,
      details: error.details ?? null
    }
  };
  process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exit(1);
}

function terminalExit(resultStatus, okSet) {
  return okSet.has(resultStatus) ? 0 : 3;
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const [group, command, ...rest] = positional;

  if (!group || group === 'help' || flags.help) {
    process.stdout.write(HELP);
    return;
  }

  const client = new StudioClient({ baseUrl: flag(flags, 'url'), token: flag(flags, 'token') });
  const compact = Boolean(flags.compact);
  let out;
  let exitCode = 0;
  const id = () => requireValue(rest[0], `<id> argument (usage: ${group} ${command} <id> ...)`);

  switch (`${group} ${command || ''}`.trim()) {
    case 'health': out = await client.health(); break;
    case 'models': out = await client.models(); break;
    case 'profiles list': out = await client.profiles(); break;
    case 'profiles login': {
      if (!rest[0]) throw new StudioApiError('Usage: profiles login <name>');
      out = await client.login(rest[0]);
      break;
    }

    case 'workspace list': out = await client.listWorkspaces(); break;
    case 'workspace create': {
      out = await client.createWorkspace({
        name: requireFlag(flags, 'name'),
        description: flag(flags, 'description') || '',
        defaultSettings: readJsonFlag(flags, 'settings-json') || {}
      });
      break;
    }
    case 'workspace get': out = await client.getWorkspace(id()); break;
    case 'workspace update': {
      const fields = {};
      if (flags.name !== undefined) fields.name = flag(flags, 'name');
      if (flags.description !== undefined) fields.description = flag(flags, 'description');
      const settings = readJsonFlag(flags, 'settings-json');
      if (settings !== undefined) fields.defaultSettings = settings;
      out = await client.updateWorkspace(id(), fields);
      break;
    }
    case 'workspace archive': out = await client.archiveWorkspace(id()); break;

    case 'template list': out = await client.listTemplates(requireFlag(flags, 'workspace')); break;
    case 'template create': {
      out = await client.createTemplate(requireFlag(flags, 'workspace'), { name: requireFlag(flags, 'name'), body: requireFlag(flags, 'body') });
      break;
    }
    case 'template update': {
      const fields = {};
      if (flags.name !== undefined) fields.name = flag(flags, 'name');
      if (flags.body !== undefined) fields.body = flag(flags, 'body');
      out = await client.updateTemplate(id(), fields);
      break;
    }
    case 'template delete': out = await client.deleteTemplate(id()); break;

    case 'asset list': out = await client.listAssets(requireFlag(flags, 'workspace'), { kind: flag(flags, 'kind') }); break;
    case 'asset upload': {
      if (!rest.length) throw new StudioApiError('Usage: asset upload --workspace <id> <file> [file...]');
      out = await client.uploadAssets(requireFlag(flags, 'workspace'), rest);
      break;
    }
    case 'asset delete': out = await client.deleteAsset(id()); break;
    case 'asset download': {
      out = await client.downloadAsset(id(), flag(flags, 'out') || `${id()}`);
      break;
    }
    case 'asset action': {
      const action = requireFlag(flags, 'action');
      requireFlag(flags, 'profile');
      const settings = {};
      if (flags.scale !== undefined) settings.scale = flag(flags, 'scale');
      if (flags.prompt !== undefined) settings.prompt = flag(flags, 'prompt');
      if (flags.model !== undefined) settings.model = flag(flags, 'model');
      if (flags.duration !== undefined) settings.duration = flagNum(flags, 'duration');
      if (flags.position !== undefined) settings.position = flag(flags, 'position');
      if (flags.language !== undefined) settings.language = flag(flags, 'language');
      if (flags.srt !== undefined) settings.srt = flag(flags, 'srt');
      if (flags['max-credits'] !== undefined) settings.maxCredits = flagNum(flags, 'max-credits');
      if (flags.refs !== undefined || flags.ref !== undefined) {
        settings.refs = [...flagList(flags, 'ref'), ...csvList(flags.refs)];
      }
      if (flags['asset-ids'] !== undefined) settings.assetIds = csvList(flags['asset-ids']);
      out = await client.assetAction(id(), action, {
        profile: flag(flags, 'profile'),
        settings,
        acknowledgeCredits: Boolean(flags['ack-credits'])
      });
      break;
    }

    case 'storyboard parse': {
      out = await client.parseStoryboard(readScript(flags), { mode: flag(flags, 'mode') || 'structured' });
      break;
    }

    case 'run create': {
      const promptList = flagList(flags, 'prompt');
      if (flags['prompts-file']) {
        promptList.push(...fs.readFileSync(String(flags['prompts-file']), 'utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
      }
      const input = {
        mode: requireFlag(flags, 'mode'),
        prompt: promptList.length === 1 ? promptList[0] : undefined,
        prompts: promptList.length > 1 ? promptList : undefined,
        model: flag(flags, 'model'),
        aspect: flag(flags, 'aspect'),
        count: flagNum(flags, 'count'),
        duration: flagNum(flags, 'duration'),
        resolution: flag(flags, 'resolution'),
        maxCredits: flagNum(flags, 'max-credits'),
        refs: flagList(flags, 'ref'),
        initialFrame: flag(flags, 'initial-frame'),
        endFrame: flag(flags, 'end-frame')
      };
      if (!promptList.length) throw new StudioApiError('At least one --prompt or --prompts-file is required.');
      if (promptList.some((p) => p === true)) throw new StudioApiError('--prompt requires a value (use --prompt="..." for values starting with "--").');
      out = await client.createRun({
        workspaceId: requireFlag(flags, 'workspace'),
        kind: 'generation',
        input,
        settings: { profile: requireFlag(flags, 'profile') },
        idempotencyKey: flag(flags, 'idempotency-key') || null
      });
      break;
    }
    case 'run storyboard': {
      out = await client.createStoryboardRun({
        workspaceId: requireFlag(flags, 'workspace'),
        profile: requireFlag(flags, 'profile'),
        script: readScript(flags),
        parseMode: flag(flags, 'parse-mode') || 'structured',
        storyboardMode: flags.auto ? 'auto' : 'review',
        imageModel: flag(flags, 'image-model') || 'nano2',
        videoModel: flag(flags, 'video-model') || 'omni-1.2-flash',
        aspect: flag(flags, 'aspect') || '16:9',
        imageCount: flagNum(flags, 'image-count') ?? 1,
        videoDuration: flagNum(flags, 'video-duration') ?? null,
        videoResolution: flag(flags, 'video-resolution') || null,
        maxCredits: flagNum(flags, 'max-credits') ?? null,
        submit: flags['no-submit'] ? false : true,
        idempotencyKey: flag(flags, 'idempotency-key') || null
      });
      break;
    }
    case 'run list': out = await client.listRuns({ workspaceId: flag(flags, 'workspace') }); break;
    case 'run get': out = await client.getRun(id()); break;
    case 'run submit': out = await client.submitRun(id()); break;
    case 'run continue': out = await client.continueRun(id()); break;
    case 'run stop': out = await client.stopRun(id()); break;
    case 'run assemble': out = await client.assembleRun(id()); break;
    case 'run wait': {
      const untilList = flags.until === undefined ? [] : csvList(requireValue(flags.until, '--until <status>'));
      const run = await client.waitForRun(id(), {
        timeoutMs: flagNum(flags, 'timeout-ms') ?? undefined,
        pollMs: flagNum(flags, 'poll-ms') ?? undefined,
        until: untilList.length ? untilList : null
      });
      out = { run };
      exitCode = RUN_OK.has(run.status) || untilList.includes(run.status) ? 0 : 3;
      break;
    }

    case 'scene update': {
      const fields = {};
      if (flags.title !== undefined) fields.title = flag(flags, 'title');
      if (flags['script-text'] !== undefined) fields.script_text = flag(flags, 'script-text');
      if (flags['image-prompt'] !== undefined) fields.image_prompt = flag(flags, 'image-prompt');
      if (flags['video-prompt'] !== undefined) fields.video_prompt = flag(flags, 'video-prompt');
      if (flags.duration !== undefined) fields.duration = flagNum(flags, 'duration');
      if (flags.enabled !== undefined) fields.enabled = flagBool(flags, 'enabled');
      if (flags.refs !== undefined) fields.references = csvList(flags.refs);
      out = await client.updateScene(id(), fields);
      break;
    }
    case 'scene select-image': out = await client.selectSceneImage(id(), requireFlag(flags, 'asset')); break;

    case 'job list': out = await client.listJobs(); break;
    case 'job get': out = await client.getJob(id()); break;
    case 'job wait': {
      const job = await client.waitForJob(id(), {
        timeoutMs: flagNum(flags, 'timeout-ms') ?? undefined,
        pollMs: flagNum(flags, 'poll-ms') ?? undefined
      });
      out = { job };
      exitCode = terminalExit(job.status, JOB_OK);
      break;
    }
    case 'job download': {
      if (!flags.name) throw new StudioApiError('Usage: job download <id> --name <filename> --out <path>');
      out = await client.downloadJobFile(id(), flag(flags, 'name'), flag(flags, 'out') || flag(flags, 'name'));
      break;
    }

    default:
      throw new StudioApiError(`Unknown command: ${positional.join(' ')}. Run with --help for usage.`);
  }

  print(out, compact);
  process.exit(exitCode);
}

main().catch(fail);
