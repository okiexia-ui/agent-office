// In-process SSE event bus for the local Agent Office server.
// Broadcasts office mutations and live chat deltas to same-origin local clients.
const encoder = new TextEncoder();
const pingBytes = encoder.encode(': ping\n\n');

const json = (data, status, headers = {}) =>
  Response.json(data, {
    status,
    headers: {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers}
  });

function formatEvent(id, type, data) {
  const safeType = String(type).replace(/[\r\n]+/g, ' ');
  return `id: ${id}\nevent: ${safeType}\ndata: ${JSON.stringify(data ?? null)}\n\n`;
}

function parseSince(request, url) {
  const raw = request.headers.get('last-event-id')?.trim() || url.searchParams.get('since')?.trim() || '';
  if (!raw || !/^\d+$/.test(raw)) return null;
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) ? value : null;
}

export function createLocalEventBus({maxHistory = 200, heartbeatMs = 15000} = {}) {
  const limit = Math.max(0, Math.floor(maxHistory));
  const history = [];
  const clients = new Set();
  const listeners = new Set();
  let nextId = 0;
  let closed = false;

  function publish(type, data) {
    if (closed) return null;
    const id = ++nextId;
    const entry = {id, type, data};
    if (limit > 0) {
      history.push(entry);
      if (history.length > limit) history.splice(0, history.length - limit);
    }
    if (clients.size > 0) {
      const frame = encoder.encode(formatEvent(id, type, data));
      for (const client of [...clients]) client.send(frame);
    }
    if (listeners.size > 0) {
      for (const listener of [...listeners]) {
        try {
          listener(entry);
        } catch {
          // Subscriber errors must not interrupt event delivery to other listeners.
        }
      }
    }
    return entry;
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    if (!closed) listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function response(request) {
    if (request.method !== 'GET') return json({error: 'Method not allowed.'}, 405, {Allow: 'GET'});
    const url = new URL(request.url);
    if (
      request.headers.get('sec-fetch-site') === 'cross-site' ||
      (request.headers.has('origin') && request.headers.get('origin') !== url.origin)
    )
      return json({error: 'Cross-origin requests are not allowed.'}, 403);

    const since = parseSince(request, url);
    let cleanup = () => {};

    const body = new ReadableStream({
      start(controller) {
        if (closed || request.signal?.aborted) {
          try {
            controller.close();
          } catch {}
          return;
        }
        let done = false;
        let timer = null;
        const onAbort = () => finish(true);
        const client = {
          send(bytes) {
            if (done) return;
            try {
              controller.enqueue(bytes);
            } catch {
              finish(true);
            }
          },
          close() {
            finish(true);
          }
        };
        function finish(closeStream) {
          if (done) return;
          done = true;
          clients.delete(client);
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          request.signal?.removeEventListener('abort', onAbort);
          if (closeStream) {
            try {
              controller.close();
            } catch {}
          }
        }
        cleanup = () => finish(false);
        clients.add(client);
        request.signal?.addEventListener('abort', onAbort, {once: true});

        if (since !== null) {
          for (const item of history) {
            if (item.id > since) client.send(encoder.encode(formatEvent(item.id, item.type, item.data)));
            if (done) return;
          }
        }
        client.send(encoder.encode(`event: ready\ndata: ${JSON.stringify({latestId: nextId})}\n\n`));
        if (done) return;

        if (heartbeatMs > 0) {
          timer = setInterval(() => {
            client.send(pingBytes);
          }, heartbeatMs);
          timer.unref?.();
        }
      },
      cancel() {
        cleanup();
      }
    });

    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff'
      }
    });
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const client of [...clients]) client.close();
    clients.clear();
    listeners.clear();
  }

  return {publish, subscribe, response, close};
}
