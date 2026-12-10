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
      const tcp = net.connect(vncPort, '127.0.0.1');
      let open = false;

      const closeBoth = () => {
        try { ws.close(); } catch {}
        try { tcp.destroy(); } catch {}
      };

      tcp.once('connect', () => { open = true; });
      tcp.on('data', (chunk) => {
        if (ws.readyState === ws.OPEN) ws.send(chunk, { binary: true });
      });
      tcp.on('error', closeBoth);
      tcp.on('close', closeBoth);

      ws.on('message', (data, isBinary) => {
        if (!open || !isBinary) return;
        tcp.write(data);
      });
      ws.on('close', closeBoth);
      ws.on('error', closeBoth);
    });
  });

  return wss;
}
