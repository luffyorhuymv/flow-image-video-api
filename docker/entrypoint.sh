#!/bin/sh
set -e

# Xvfb is a real X server with no monitor — Chrome runs genuinely HEADED against it.
# That is what Google's auth/reCAPTCHA stack accepts, unlike --headless mode.
# Direct-HTTP commands (image t2i etc.) launch their browser headless anyway and
# simply ignore the display.
Xvfb "$DISPLAY" -screen 0 1920x1080x24 -nolisten tcp &
# Give the X server a moment to create its socket before Chrome can launch.
sleep 1

# Optional x11vnc — only for the one-time interactive Google sign-in on headless
# servers (service `login` in docker-compose.yml). Docker port publishing cannot
# reach a server bound to the container's loopback, so x11vnc listens on all
# interfaces; exposure is restricted by compose publishing host loopback only.
if [ "$START_X11VNC" = "1" ]; then
  if [ -n "$VNC_PASSWORD" ]; then
    x11vnc -storepasswd "$VNC_PASSWORD" /tmp/vncpass
    x11vnc -display "$DISPLAY" -forever -shared -rfbauth /tmp/vncpass -rfbport 5900 -quiet &
  else
    x11vnc -display "$DISPLAY" -forever -shared -nopw -rfbport 5900 -quiet &
  fi
fi

exec "$@"
