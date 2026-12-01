# gFlow Studio Full — Design Spec

Date: 2026-12-01
Status: approved design, pending written-spec review

## Goal

Evolve the existing gFlow web dashboard into **gFlow Studio**, a local/Tailscale creative production studio for Google Flow media generation.

The Studio must let the user:

- organize work into persistent workspaces
- store default settings, prompt templates, and reference assets
- generate images and videos in standalone modes
- upload/reference images for image-to-image, image-to-video, reference-to-video, and video edit workflows
- run a storyboard pipeline that turns a script into ordered scenes, generates images, turns those images into videos, and assembles the final video
- upscale, edit, extend, caption, and assemble media through post-processing actions
- preserve workspace/run/job/asset history across server restarts
- operate safely with explicit credit warnings and serialized generation jobs

The implementation uses `gflow-cli` as the only generation engine. It does not use the older DOM/browser-automation servers in this repository.

## Approved product decisions

The user approved these decisions during brainstorming:

1. Product direction: **Studio theo project**.
2. Project contents: outputs, default settings, prompt templates, and reference assets.
3. Scope: **full studio nâng cao**, implemented as one comprehensive version rather than split into multiple delivery phases.
4. Workflow model: **Workspace + auto runs**.
   - Workspaces persist long-lived reusable state.
   - Every generation batch creates a new run/output group automatically.
5. Storyboard input: **Hybrid**.
   - structured parser without LLM
   - optional AI-assisted parsing when an LLM endpoint is configured
6. Storyboard execution: **both review and auto modes**.
   - Review mode is the default.
   - Auto mode may proceed without manual image selection after clear credit warning.
7. Layout direction: **Project Workbench**.
8. Visual direction: **Creative Neon**, restrained enough for long production sessions.

## Current context

`gflow-cli` is installed at version `0.110.0` and verified working with direct/headless image generation. The current web UI at `public/gflow` is a basic dashboard with in-memory jobs. The full Studio must replace that UI architecturally while preserving the existing auth/Tailscale security model.

Relevant CLI capabilities verified from help output:

- `image t2i` text-to-image
- `image i2i` image-to-image with repeated `--ref`
- `image upscale`
- `video t2v` text-to-video
- `video i2v` image-to-video with initial/end frame
- `video r2v` reference-to-video with repeated `--ref`
- `video edit`
- `video extend`
- `video upscale`
- `video captions`
- `video assemble`

## Product model

### Workspace

A workspace is the persistent creative container. It stores:

- name and description
- default generation settings
- prompt templates
- uploaded reference assets
- generated and processed asset history
- mapping from gflow profile to remote Flow project id

On first launch the server creates a **Default Workspace** if none exists. The user can create additional workspaces but is not forced to manage one for quick generation because the current/default workspace is always selected automatically.

### Run

A run is created automatically for each generation batch, storyboard execution, or post-processing operation. It stores the input snapshot, settings snapshot, status, jobs, scenes, and output assets.

Run kinds:

- `generation`
- `storyboard`
- `postprocess`

Run statuses:

- `draft`
- `queued`
- `running`
- `awaiting_review`
- `assembling`
- `success`
- `partial`
- `failed`
- `timeout`
- `stopped`

### Job

A job is one invocation of `gflow.exe`. Jobs are persisted and serialized through a FIFO worker. One active generation job runs at a time to reduce browser/profile lock contention and duplicate-submit risk.

Job types include:

- `image_t2i`
- `image_i2i`
- `image_upscale`
- `video_t2v`
- `video_i2v`
- `video_r2v`
- `video_edit`
- `video_extend`
- `video_upscale`
- `video_captions`
- `video_assemble`

### Scene

A scene belongs to a storyboard run. It represents one ordered part of the script.

Scene fields include:

- index and title
- original script text
- image prompt
- video motion prompt
- duration
- enabled/disabled state
- status
- selected image asset
- generated video asset
- error details

Scene statuses:

- `draft`
- `image_queued`
- `image_running`
- `image_done`
- `awaiting_review`
- `video_queued`
- `video_running`
- `video_done`
- `failed`
- `skipped`

### Asset

Assets are immutable files stored inside the Studio data root. Assets can be:

- `upload` — user-uploaded reference image
- `generated` — generated image/video output
- `processed` — output from upscale/edit/extend/captions/assemble

Generated assets can be reused as reference inputs for later workflows. Asset records may include a Flow media UUID and Flow project id when those can be extracted from gflow JSON output.

## Feature scope

### Workspace management

The Studio supports:

- create, rename, archive workspaces
- default settings per workspace:
  - profile
  - image model
  - video model
  - image aspect
  - video aspect
  - image count
  - video duration
  - video resolution
  - max credits
- create/edit/delete prompt templates
- upload/list/delete image reference assets
- asset tags such as character, style, product, logo, or user-defined labels

Deleting a workspace archives it rather than deleting generated files. Deleting an asset removes its database record but does not delete files already used by completed jobs; uploaded files may be removed only when no active/queued job references them.

### Standalone generation modes

The composer supports these modes:

1. **Text → Image**
   - one or more prompts
   - model, aspect, count 1-4
   - image quota warning

2. **Image → Image**
   - prompt plus one or more reference images
   - reference assets can be uploads or generated assets

3. **Text → Video**
   - model, aspect, duration, resolution, count
   - explicit credit warning and optional max credits

4. **Image → Video**
   - initial frame required
   - optional end frame
   - frames can be uploads or generated assets

5. **Reference → Video**
   - prompt plus reference images
   - backend enforces model reference caps:
     - omni-flash / omni-1.2-flash: up to 7 refs
     - veo-lite / veo-fast / veo-lite-lp: up to 3 refs
     - veo-quality: rejected for R2V

6. **Video Edit**
   - source video asset, edit prompt, optional refs
   - Omni models only
   - explicit credit warning and optional max credits

### Batch behavior

A batch run creates **one job per prompt/scene** rather than relying on the CLI batch manifest.

Rationale:

- clearer per-item status and errors
- easier partial failure handling
- easier run/scene output mapping
- easier pause/resume/stop behavior
- preserves the ability to pass `--project` for workspace Flow project mapping

The queue worker applies a small jitter delay between generation jobs. The default jitter is 0.5-1.5 seconds unless configured otherwise.

Standalone batch runs are limited to 20 prompts. Storyboard runs are limited to 20 enabled scenes. These are application-level safety limits, not Flow cost estimates; the UI still requires credit acknowledgement for credit-capable work.

### Storyboard pipeline

Storyboard is a first-class workflow:

```text
script input
  → scene draft
  → user review/edit scene list
  → image stage
  → review or auto image selection
  → video stage
  → assemble final video
```

#### Input modes

1. **Structured parser**
   - always available locally
   - recognizes numbered lines, `Scene N:` headings, and blank-line-separated paragraphs
   - does not send user script text anywhere

2. **AI-assisted parse**
   - available only when server-side LLM environment variables are configured
   - uses server env configuration and never stores or exposes API keys to the browser
   - required env: `GFLOW_CLI_LLM_API_KEY`, `GFLOW_CLI_LLM_BASE_URL`, and either `STUDIO_LLM_MODEL` or `GFLOW_CLI_LLM_MODEL`
   - the UI warns that script text will leave the machine and go to the configured endpoint

If any required LLM env is missing, AI parse is disabled with a clear explanation; structured parse and manual editing remain available.

#### Scene editor

Before submit, the user can edit every generated scene draft:

- title
- original script text
- image prompt
- video motion prompt
- duration
- enabled/disabled
- reference assets used during image generation

Storyboard uses one shared aspect ratio for all scenes so final assembly does not fail because of incompatible dimensions. Per-scene aspect overrides are not supported in this version.

Image generation may use count 1-4 per scene. Video generation for a storyboard scene always uses count 1 because each scene needs one ordered video clip and higher counts would multiply credit cost without a clear selection workflow.

Scene reference assets are used in the image stage. If a scene has refs, the image stage uses `image i2i`; otherwise it uses `image t2i`. The video stage uses `video i2v` with the selected image as the initial frame. Standalone Reference → Video remains the correct mode for ingredient-style video references; storyboard v1 does not combine i2v initial frames with additional r2v ingredients in the same job.

#### Execution modes

1. **Review mode — default**
   - run image jobs for all enabled scenes
   - pause in `awaiting_review`
   - user selects the best image for each scene
   - user presses Continue
   - video jobs are queued

2. **Auto mode**
   - run image jobs
   - automatically select the first successful image for each scene
   - queue video jobs without pausing
   - UI requires explicit acknowledgement that credits may be spent on unreviewed images

#### Assembly

If all enabled scenes produce videos successfully, the run queues an assemble job automatically in scene order.

If some scenes fail:

- the run becomes `partial`
- automatic assembly does not hide the failure
- the user may explicitly choose **Assemble successful scenes**

Assembly is local and credit-free.

### Post-processing actions

The Inspector exposes actions on selected assets:

- use as reference
- upscale image: 2k or 4k
- upscale/export video: 1080p, 720p, 270p GIF, or 4k
- edit video
- extend video
- captions
- assemble selected clips

Image upscale and video upscale require a Flow media UUID. If the asset has no usable UUID, the action is disabled with an explanation. Captions and assemble can operate on local generated files without contacting Flow and are credit-free.

Video edit and extend may spend credits. Video upscale to 4k may spend credits and has no reliable `--max-credits` control, so it requires a separate explicit confirmation.

## Visual and UX design

### Layout

The approved layout is Project Workbench:

```text
┌────────────────────────────────────────────────────────────────┐
│ topbar: Studio / workspace / profile / CLI / token / cost state │
├───────────────┬─────────────────────────────────┬──────────────┤
│ workspaces    │ composer / storyboard           │ inspector    │
│ templates     │ queue strip                     │ actions      │
│ reference     │ outputs grouped by run/scene    │ logs/cost    │
└───────────────┴─────────────────────────────────┴──────────────┘
```

Left panel:

- workspaces
- prompt templates
- reference asset library

Center panel:

- generation composer
- storyboard composer/editor
- queue strip
- outputs grouped by run and scene

Right panel:

- selected asset inspector
- actions
- run/job logs
- credit warnings and cost guard state

### Creative Neon visual direction

Use a restrained neon creative-lab style:

- dark navy/near-black base
- cyan/magenta/violet neon accents
- sharp but not harsh surfaces
- subtle glow only for active/running/focused elements
- no scanline overlay and no heavy glitch effects
- status colors remain semantic:
  - green: success
  - cyan/blue: running/active
  - amber: queued/review/credit warning
  - red/pink: failed/destructive

Typography:

- Inter or equivalent system sans for UI
- JetBrains Mono or equivalent monospace for logs, media ids, run metadata

Accessibility and interaction requirements:

- no emojis as icons
- visible labels for all inputs
- visible focus states
- keyboard navigable controls
- body text contrast at least 4.5:1
- touch targets at least 44px
- credit warnings cannot rely on color alone
- respect `prefers-reduced-motion`
- loading states on all submit/action buttons
- responsive behavior at mobile, tablet, desktop widths
- desktop uses three columns; tablet may collapse the left sidebar; mobile uses one column with composer before outputs and inspector as a bottom panel/modal

## Architecture

```text
Browser static SPA
   ↓ HTTP JSON / multipart
Express backend
   ↓ SQLite metadata + filesystem assets
   ↓ child_process.spawn(args array)
gflow.exe 0.110.0
   ↓
Google Flow
```

### Backend modules

```text
gflow_ui_server.js           entrypoint/config/auth/static
server/db.js                 sqlite schema + migrations
server/gflow.js              spawn runner + JSON parsing
server/queue.js              FIFO worker + timeout/restart recovery
server/pipeline.js           storyboard state machine
server/storyboard.js         structured parser + optional AI parse
server/command-builders.js   gflow argument construction
server/uploads.js            multipart validation/copying
server/files.js              safe file serving/path validation
server/routes/workspaces.js
server/routes/assets.js
server/routes/runs.js
server/routes/jobs.js
server/routes/profiles.js
```

`multer` may be added as a dependency for multipart uploads. No React or build tooling is introduced.

### Frontend modules

```text
public/gflow/index.html
public/gflow/styles.css
public/gflow/js/app.js
public/gflow/js/api.js
public/gflow/js/store.js
public/gflow/js/ui/workspaces.js
public/gflow/js/ui/composer.js
public/gflow/js/ui/storyboard.js
public/gflow/js/ui/runs.js
public/gflow/js/ui/assets.js
public/gflow/js/ui/inspector.js
```

The frontend remains a static SPA using native ES modules.

## Data storage

Studio root:

```text
D:\flow-cli\ui-output\studio\
```

Database:

```text
D:\flow-cli\ui-output\studio\studio.db
```

Files:

```text
D:\flow-cli\ui-output\studio\
  workspaces\<workspace-id>\assets\
  runs\<run-id>\jobs\<job-id>\
  temp\
```

Database rows store relative paths only. Clients cannot choose output paths.

### Main tables

```text
workspaces
  id, name, description, default_settings_json,
  created_at, updated_at, archived_at

workspace_flow_projects
  workspace_id, profile, flow_project_id,
  created_at, updated_at

prompt_templates
  id, workspace_id, name, body,
  created_at, updated_at

assets
  id, workspace_id, origin, kind, name, tags_json,
  path, mime, size, width, height, duration,
  media_id, flow_project_id,
  run_id, job_id, scene_id,
  created_at

runs
  id, workspace_id, kind, status, mode,
  input_json, settings_json, idempotency_key,
  created_at, started_at, finished_at, error

scenes
  id, run_id, idx, title, script_text,
  image_prompt, video_prompt, duration,
  status, selected_image_asset_id, video_asset_id,
  error, created_at, updated_at

scene_assets
  scene_id, asset_id, role, position

jobs
  id, run_id, scene_id, type, status,
  payload_json, result_json, out_dir,
  exit_code, error, stdout_tail, stderr_tail,
  created_at, started_at, finished_at
```

## API design

General:

```text
GET  /api/health
GET  /api/models
GET  /api/profiles
POST /api/profiles/login
```

Workspaces/templates/assets:

```text
GET    /api/workspaces
POST   /api/workspaces
GET    /api/workspaces/:id
PATCH  /api/workspaces/:id
DELETE /api/workspaces/:id

GET    /api/workspaces/:id/templates
POST   /api/workspaces/:id/templates
PATCH  /api/templates/:id
DELETE /api/templates/:id

GET    /api/workspaces/:id/assets
POST   /api/workspaces/:id/assets
DELETE /api/assets/:id
```

Storyboard/runs/jobs:

```text
POST /api/storyboard/parse
POST /api/runs
GET  /api/runs
GET  /api/runs/:id
POST /api/runs/:id/submit
POST /api/runs/:id/continue
POST /api/runs/:id/stop
POST /api/runs/:id/assemble
PATCH /api/scenes/:id
POST /api/scenes/:id/select-image
GET  /api/jobs
GET  /api/jobs/:id
```

Media files:

```text
GET /api/assets/:id/file
```

Asset file responses are served only from paths stored in the database and confined to the Studio root. List endpoints accept reasonable limit/offset parameters so large workspaces do not require loading all rows at once.

Asset actions:

```text
POST /api/assets/:id/actions
```

Supported actions:

- `upscale-image`
- `upscale-video`
- `edit-video`
- `extend-video`
- `captions`
- `assemble`

`use-as-reference` is a client-side composer operation, not a backend job action; it only places the selected asset into the current composer draft.

`assemble` may include additional asset ids in the action payload. The primary asset is first in scene/order unless the client explicitly supplies ordering.

## gflow command mapping

All commands are built by `server/command-builders.js` and executed through `spawn` with argument arrays.

Representative mappings:

- text image: `gflow image t2i <prompt> --model ... --aspect ... --count ... --profile ... --out <job-dir> --json`
- image-to-image: `gflow image i2i <prompt> --ref <asset> --model ... --out <job-dir> --json`
- text video: `gflow video t2v <prompt> --model ... --aspect ... --duration ... --resolution ... --out-dir <job-dir> --json`
- image video: `gflow video i2v --initial-frame <asset> [--end-frame <asset>] <prompt> --out-dir <job-dir> --json`
- reference video: `gflow video r2v <prompt> --ref <asset> [--ref ...] --out-dir <job-dir> --json`
- video edit: `gflow video edit <source> <prompt> [--ref ...] --out-dir <job-dir> --json`
- extend: `gflow video extend <source> <prompt> --out-file <job-dir>/extended.mp4 --json`
- captions: `gflow video captions <file> --out-file <job-dir>/captioned.mp4 --json`
- assemble: `gflow video assemble <clips...> --out-file <job-dir>/assembled.mp4 --json`

When a workspace has a Flow project id for the selected profile, generation commands pass `--project <id>`. When missing, generation commands pass `--project-name` derived from the workspace/run name and the backend attempts to parse and store the returned project id. Mapping is per profile because Flow projects belong to individual accounts.

Credit-capable commands pass `--max-credits` only when the CLI supports it and the user supplied a value.

## Queue, pipeline, and recovery

Generation jobs remain serialized. Local post-processing jobs such as captions/assemble may share the same queue for simplicity and deterministic ordering.

Duplicate-submit protection:

- composer disables submit while a create request is in flight
- client sends an idempotency key for run creation
- backend reuses an existing run when the same idempotency key is repeated

Stop behavior:

- stopping a run prevents future queued jobs from starting
- the current running job may be killed locally
- UI clearly warns that Flow may already have accepted the submit and can still finish or charge remotely

Restart recovery:

- queued jobs are reloaded into the queue on server start
- interrupted running jobs are marked `interrupted` or `timeout` based on available output/result evidence
- runs derive updated status from their jobs/scenes
- no remote cancellation is promised

## Security model

The existing localhost/Tailscale model remains:

- localhost UI: port `8788`
- Tailscale Serve mode: localhost backend on port `8789`, exposed inside tailnet at the configured Tailscale HTTPS URL
- non-local exposure requires `FLOW_UI_TOKEN`
- API and media file routes require the token when auth is enabled
- token is never logged

Additional validation:

- prompts max 2000 characters
- profile names validated against the existing safe pattern
- model/aspect/duration/resolution/count validated against allowlists
- reference count validated per model
- media UUIDs validated with a UUID regex before use
- uploads limited to image references:
  - png/jpg/jpeg/webp
  - max 15MB per file
  - max 20 files per request
- file type is checked by extension and magic bytes where practical
- uploaded filenames are sanitized and stored under server-generated ids
- all file serving is confined to the Studio root
- no user-controlled absolute paths are passed to gflow
- no secrets, tokens, cookies, or LLM keys are written to logs or the database

## Error handling

- validation failures return HTTP 400 with field-specific messages where practical
- missing/disabled capabilities return explanatory errors rather than generic failure
- nonzero gflow exits mark jobs failed and preserve stdout/stderr tails
- partial image output marks the job/run partial while still displaying saved files
- image jobs default timeout: 6 minutes
- video jobs default timeout: 15 minutes
- post-process jobs default timeout: 10 minutes
- timeout warns that Flow may still finish or charge if submit was accepted
- later queued jobs continue after failure unless the user stops the run
- storyboard scenes can fail independently; run status becomes partial when some scenes complete

## Verification plan

Implementation is complete when these checks pass:

1. backend and frontend JS syntax checks pass
2. `node:test` unit tests pass for:
   - storyboard parser
   - command builders
   - validation helpers
   - safe path handling
3. API integration tests pass using a fake `gflow.exe` executable, with no real Google Flow calls
4. database restart recovery is tested with persisted queued/finished jobs
5. Playwright browser verification covers:
   - initial load
   - auth token flow
   - workspace creation/selection
   - reference upload validation
   - standalone composer validation
   - storyboard parse/edit/review flow using fake backend data
   - responsive mobile layout
   - no unexpected console errors
6. Impeccable detector runs against the finished UI and material findings are fixed or consciously documented
7. at most one real low-cost image generation may be run for end-to-end verification if the user approves
8. no real video generation, edit, extend, or upscale test is run unless the user explicitly accepts possible credit spend

## Explicit non-goals for this version

- no multi-user accounts or role system
- no public SaaS deployment
- no scene continuity system beyond ordered i2v clips and final assembly
- no `video chain` orchestration in v1
- no automatic exact cost estimate when gflow/Flow does not expose a quote
- no deletion of remote Flow projects or remote media management beyond what is required for the listed actions
- no uploading user videos as general library assets in v1; captions/assemble primarily use generated/processed videos
