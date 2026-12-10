import net from 'net';
import { WebSocketServer } from 'ws';

// WebSocket -> TCP bridge so the browser-hosted noVNC client can reach the
// loopback-only x11vnc server. Authentication happens here (the VNC server
// itself has no password), so this bridge is the security boundary.
export function attachVncBridge(server, { validateRequest, isActive, vncPort }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== '/ws/vnc') {
      socket.destroy();
      return;
    }
    if (!isActive() || !validateRequest(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      let tcp = null;
      let open = false;
      let closed = false;
      let attempts = 0;
      const pending = [];

      const closeBoth = () => {
        if (closed) return;
        closed = true;
        try { ws.close(); } catch {}
        try { tcp?.destroy(); } catch {}
      };

      // x11vnc needs a few seconds to bind its port after the session starts.
      // Clients connecting in that window must not be dropped — retry the TCP
      // connect and buffer their input instead.
      const connect = () => {
        if (closed) return;
        attempts++;
        tcp = net.connect(vncPort, '127.0.0.1');
        tcp.once('connect', () => {
          open = true;
          for (const data of pending) tcp.write(data);
          pending.length = 0;
        });
        tcp.on('data', (chunk) => {
          if (ws.readyState === ws.OPEN) ws.send(chunk, { binary: true });
        });
        tcp.once('error', () => {
          if (!open && attempts < 40 && !closed) {
            setTimeout(connect, 500);
          } else {
            closeBoth();
          }
        });
        tcp.on('close', () => {
          if (open) closeBoth();
        });
      };
      connect();

      ws.on('message', (data, isBinary) => {
        if (!isBinary) return;
        if (open) tcp.write(data);
        else if (pending.length < 512) pending.push(Buffer.from(data));
      });
      ws.on('close', closeBoth);
      ws.on('error', closeBoth);
    });
  });

  return wss;
}
