# gFlow Studio Web UI — Design Spec

Date: 2026-12-01
Status: approved design, pending written-spec review

## Goal

Build a local/Tailscale-capable web dashboard named **gFlow Studio** that lets the user:

- open Chrome to add/sign in a Google Flow account profile through `gflow auth login`
- choose an existing gflow profile
- create images through `gflow image t2i`
- create videos through `gflow video t2v`
- monitor queued/running/finished jobs and preview generated media in the browser

The dashboard uses `gflow-cli` as the only generation engine. It does not use the older DOM/browser-automation servers in this repository.

## Context

`gflow-cli` was upgraded to `0.110.0` and verified with a real image generation. The verified response used:

```json
{
  "route": "direct",
  "visibility": "headless",
  "retried": false
}
```

The repository already uses Node.js and has `express` installed. The existing `server.cjs`, `flow_single_server.js`, and `flow_browse_api_server.js` are based on older browser automation and are not a good foundation for this UI.

## Architecture

```text
Browser UI
   ↓ HTTP JSON
gflow_ui_server.js
   ↓ child_process.spawn(args array, no shell)
gflow.exe 0.110.0
   ↓
Google Flow
```

Generated media is always written below:

```text
D:\flow-cli\ui-output\<job-id>\
```

Generation jobs run through a FIFO queue with one active generation at a time. This avoids concurrent browser/profile lock contention and reduces duplicate-submit risk. Account login processes are separate from generation jobs and may run independently because they require interactive user action in Chrome.

## Files to create or change

Create:

```text
gflow_ui_server.js
public/gflow/index.html
public/gflow/app.js
public/gflow/styles.css
start_gflow_ui.bat
```

Change:

```text
package.json
```

Add an npm script equivalent to:

```json
"ui": "node gflow_ui_server.js"
```

No new dependency is required because `express` is already present.

## UI/UX design

Visual direction: compact dark developer dashboard.

Use a dark slate background, card surfaces, green success/run accent, red destructive/error state, and Inter or equivalent system sans-serif. Do not use emojis as icons. Use text labels and simple inline SVG only if useful.

Desktop layout:

- Header
  - app name `gFlow Studio`
  - gflow version/status
  - host mode indicator
- Left column
  - **Profiles** card
    - existing profile list
    - selected profile for generation
    - input for a new profile name
    - button `Mở Chrome thêm account`
  - **Create** card
    - tabs: `Image` and `Video`
    - type-specific generation form
- Right/main column
  - job list
  - job status: `queued`, `running`, `success`, `partial`, `failed`, `timeout`
  - image/video previews inside completed job cards
  - stdout/stderr tail for failures

Mobile layout: one column, creation controls before job history.

Required UX behavior:

- every input has a visible label, not placeholder-only labeling
- buttons show loading/disabled state while actions are running
- video form always shows a warning that video generation may consume Veo credits
- errors appear near the relevant form or job card
- polling refreshes job state every 2 seconds without a full page reload
- keyboard focus remains visible
- contrast should meet normal accessibility expectations
- layout must work at mobile and desktop widths

## Backend API

```text
GET  /api/health
GET  /api/models
GET  /api/profiles
POST /api/profiles/login
POST /api/generate/image
POST /api/generate/video
GET  /api/jobs
GET  /api/jobs/:id
GET  /files/<job-id>/<filename>
```

### Profile discovery

Profiles are discovered from the local gflow configuration directory:

```text
C:\Users\ADMIN\AppData\Local\ffroliva\gflow-cli\profile_*
```

The default profile is read from `config.toml`. Account email hints may be read from `.gflow_account` when present. The UI must not depend on parsing the truncated table output of `gflow auth list`.

## gflow commands

Add/sign in a profile:

```bash
gflow auth login --profile <name> --browser chrome
```

Create an image:

```bash
gflow image t2i "<prompt>" \
  --model <model> \
  --aspect <aspect> \
  --count <count> \
  --profile <profile> \
  --out "D:\flow-cli\ui-output\<job-id>" \
  --output json
```

Create a video:

```bash
gflow video t2v "<prompt>" \
  --model <model> \
  --aspect <aspect> \
  --duration <duration> \
  --resolution <resolution> \
  --count <count> \
  --profile <profile> \
  --out-dir "D:\flow-cli\ui-output\<job-id>" \
  --output json
```

`--duration`, `--resolution`, and `--max-credits` are only passed when selected/provided by the user.

## Security model

Default bind:

```text
127.0.0.1:8788
```

Tailscale/LAN mode:

- enabled by setting `HOST=0.0.0.0` or another non-loopback host
- requires `FLOW_UI_TOKEN`
- server refuses to start on a non-loopback host if `FLOW_UI_TOKEN` is missing
- API requests must carry `Authorization: Bearer <token>` or `x-api-key: <token>`

Other security requirements:

- use `spawn` with an argument array; never concatenate user input into a shell command
- validate prompt length, model, aspect, count, duration, resolution, profile name, and numeric bounds before queueing
- output directory is fixed by the server and cannot be controlled by the client
- file serving is restricted to the configured output root and must reject path traversal
- do not log secrets or token values

## Error handling

- validation failure: HTTP 400 and a field-adjacent UI error where practical
- nonzero gflow exit: job marked `failed`, preserving stdout/stderr tail
- partial image result: if gflow reports partial output and at least one file exists, mark the job `partial`, display saved files, and warn that some requested images are missing
- image timeout: default 6 minutes
- video timeout: default 15 minutes
- on timeout, mark `timeout` and warn that Flow may still finish or charge if the submit was already accepted
- server must continue processing later queued jobs after a failed or timed-out job

## Verification plan

Implementation is complete when these checks pass:

1. `node --check gflow_ui_server.js`
2. server starts on localhost
3. `GET /api/health` succeeds
4. `GET /api/models` returns gflow model metadata
5. `GET /api/profiles` returns known local profiles
6. browser UI loads without console errors
7. UI interaction smoke test passes for tabs, forms, and job polling
8. one real small image generation through the UI succeeds if the user approves using image quota
9. no real video generation is run unless the user explicitly confirms spending Veo credits

## Explicit non-goals

- no rewrite of the legacy browser-automation servers
- no migration of existing queue formats
- no multi-user account system
- no remote job cancellation guarantee after Flow accepts a submit
- no video credit spending during implementation verification without explicit confirmation
