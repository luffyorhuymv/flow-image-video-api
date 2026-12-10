# gFlow Studio — all-in-one image: Node studio server + gflow-cli + real Chrome under Xvfb.
#
# Browser requirements follow the upstream gflow-cli container protocol
# (https://github.com/ffroliva/gflow-cli/tree/main/docker):
#   - REAL Google Chrome at /opt/google/chrome/chrome — Chromium does NOT work,
#     gflow's channel="chrome" detector accepts only that exact path.
#   - xvfb + xauth — headed UI commands run against a real X server with no monitor.
#     This is categorically different from Chrome --headless, which Google rejects.
#
# amd64 only — the google-chrome-stable .deb does not exist for arm64.

FROM python:3.13-slim-bookworm

ENV PYTHONUNBUFFERED=1 \
    GFLOW_CLI_UPDATE_CHECK=0 \
    GFLOW_CLI_HOME=/data/gflow \
    DISPLAY=:99

# --- System layer: Xvfb, xauth, x11vnc (remote login), ffmpeg, real Chrome ---
# ffmpeg is used by gflow's local video processing (assemble/captions) — the pip
# `av` wheel bundles its own, but the apt copy covers any direct CLI usage too.
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb xauth x11vnc ffmpeg ca-certificates curl gnupg \
 && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub \
      | gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg \
 && echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
      > /etc/apt/sources.list.d/google-chrome.list \
 && apt-get update && apt-get install -y --no-install-recommends google-chrome-stable \
 && rm -rf /var/lib/apt/lists/*

# --- Node.js 24 (node:sqlite works out of the box) ---
# Copied from the official image — both bases are debian bookworm, glibc-compatible,
# and libstdc++ comes in with the Chrome install below anyway. No version pinning here:
# rebuild the image to pick up the current node 24.
COPY --from=node:24-bookworm-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=node:24-bookworm-slim /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && node --version

# --- gflow-cli ---
# ARG declared AFTER the expensive apt layer on purpose: bumping the version must not
# invalidate the Chrome layer (~1.6 GB). Same cache contract as upstream's Dockerfile.
ARG GFLOW_VERSION=0.116.0
RUN pip install --no-cache-dir "gflow-cli[chain,tts]==${GFLOW_VERSION}"

# --- Studio server app ---
WORKDIR /app
COPY package.json package-lock.json ./
# playwright/nstbrowser are declared deps but unused by the studio server at runtime;
# skip playwright's browser download — real Chrome above is what gflow drives.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm ci --omit=dev

COPY gflow_ui_server.js ./
COPY server ./server
COPY client ./client
COPY cli ./cli
COPY public ./public

COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# --- Runtime configuration ---
# Everything stateful lives under /data so one volume carries identity + output:
#   /data/gflow   GFLOW_CLI_HOME — Google session, Chrome profiles, SQLite catalog
#   /data/output  GFLOW_CLI_OUTPUT_DIR — gflow's own media output
#   /data/studio  GFLOW_UI_OUTPUT_ROOT — studio.db, workspaces, assets, runs
ENV GFLOW_EXE=/usr/local/bin/gflow \
    GFLOW_CLI_OUTPUT_DIR=/data/output \
    GFLOW_UI_OUTPUT_ROOT=/data/studio \
    HOST=0.0.0.0 \
    PORT=8789

VOLUME ["/data"]
EXPOSE 8789

ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "gflow_ui_server.js"]
