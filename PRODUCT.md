# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

The primary user is the project owner operating Google Flow generation from their own machine, sometimes from another trusted machine over Tailscale/LAN. The user wants direct control without typing repeated CLI commands.

## Product Purpose

gFlow Studio is a local creative workbench for managing gflow-cli profiles, reusable reference assets, image/video runs, and multi-scene storyboard pipelines. Success means the user can organize work into workspaces, upload references, generate images/videos, review scene images before spending video credits, assemble scene videos, and inspect every job/output from one browser page.

## Positioning

The product uses the installed, authenticated `gflow-cli` as the generation engine rather than reimplementing fragile Google Flow DOM automation. It is a personal control panel for a trusted local tool, not a multi-user SaaS.

## Operating Context

Default operation is on localhost. Tailscale/LAN access is allowed only behind a configured API token. Account sign-in is interactive and opens Chrome. Generation uses Google Flow accounts already configured in gflow-cli.

## Capabilities and Constraints

- Image generation uses image quota; video generation, edit, extend and 4K upscale may consume Veo/Flow credits and must be visibly warned.
- Generation jobs are serialized one at a time to reduce browser/profile lock contention and duplicate-submit risk.
- Studio metadata lives in SQLite at `D:\flow-cli\ui-output\studio\studio.db`; media lives under `D:\flow-cli\ui-output\studio`.
- Workspaces persist prompt templates and reference assets; runs and jobs persist across server restarts.
- Storyboard runs can pause for image review before video generation, or auto-continue to video and assembly.
- The backend must spawn `gflow.exe` with argument arrays, never shell-concatenated user input.
- Remote job cancellation after Flow accepts a submit is not guaranteed.

## Run Modes

### Localhost

Run `start_gflow_ui.bat` or `npm run ui`, then open `http://127.0.0.1:8788`.

### Tailscale

Run `start_gflow_ui_tailscale.bat`. It keeps the app on localhost port `8789`, exposes it inside the tailnet through Tailscale Serve at `https://admin-2.greyhound-denebola.ts.net`, and requires an API token. The separate port prevents the unauthenticated localhost UI on port `8788` from accidentally becoming tailnet-visible. This avoids opening a Windows Firewall inbound rule for `node.exe`. On first run it creates a persistent random token at `%LOCALAPPDATA%\gflow-studio-ui\ui-token.txt`; copy that token into the UI once on each trusted device. `FLOW_UI_TOKEN` can be set manually to override the stored token. Do not bind `0.0.0.0` unless the exposure is intentional and token-protected.
