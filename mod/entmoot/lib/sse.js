'use strict';

/**
 * Lightweight Server-Sent Events (SSE) broadcaster for real-time map updates.
 * Chosen over custom WebSocket paths because Saito's server.ts destroys WS
 * upgrades outside /wsopen.
 */
class SseHub {
  constructor({ maxClients = 500, heartbeatMs = 25_000 } = {}) {
    this.maxClients = maxClients;
    this.clients = new Set();
    this.heartbeatTimer = setInterval(() => {
      for (const client of this.clients) {
        try {
          client.res.write(': ping\n\n');
        } catch {
          this.clients.delete(client);
        }
      }
    }, heartbeatMs);
    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref();
    }
  }

  subscribe(req, res, { list = 'public' } = {}) {
    if (this.clients.size >= this.maxClients) {
      res.status(503).json({ ok: false, error: 'event stream capacity reached' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    const client = { res, list };
    this.clients.add(client);

    res.write(`event: connected\ndata: ${JSON.stringify({ list, ts: Date.now() })}\n\n`);

    req.on('close', () => {
      this.clients.delete(client);
    });
  }

  publish(eventName, payload, listId = 'public') {
    const serialized = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.clients) {
      if (client.list !== 'all' && client.list !== listId) {
        continue;
      }
      try {
        client.res.write(serialized);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  close() {
    clearInterval(this.heartbeatTimer);
    for (const client of this.clients) {
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
  }
}

module.exports = SseHub;
