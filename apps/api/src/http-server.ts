import { createServer, type IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import { clientAddress } from './proxy-ip.js';
import { once } from 'node:events';
import { logEvent, requestContext, type Operations } from './operations.js';

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly publicCode: string
  ) {
    super(publicCode);
  }
}
function body(req: IncomingMessage, max: number, signal: AbortSignal) {
  return new Promise<Buffer<ArrayBuffer>>((resolve, reject) => {
    if (Number(req.headers['content-length']) > max)
      return reject(new HttpError(413, 'BODY_TOO_LARGE'));
    const chunks: Buffer[] = [];
    let size = 0;
    const cleanup = () => {
      req.off('data', data);
      req.off('end', end);
      req.off('error', failed);
      signal.removeEventListener('abort', abort);
    };
    const failed = (error: unknown) => {
      req.pause();
      cleanup();
      reject(error);
    };
    const abort = () => failed(signal.reason);
    const data = (part: Buffer) => {
      size += part.length;
      if (size > max) {
        failed(new HttpError(413, 'BODY_TOO_LARGE'));
        return;
      }
      chunks.push(part);
    };
    const end = () => {
      cleanup();
      resolve(Buffer.concat(chunks, size));
    };
    req.on('data', data).once('end', end).once('error', failed);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}
export function apiServer(
  base: string,
  config: Operations,
  dispatch: (request: Request) => Promise<Response>,
  ready: () => Promise<boolean>,
  trustedPeers: string[] = []
) {
  const server = createServer(
    {
      headersTimeout: Math.min(config.HTTP_RECEIVE_MS, 15000),
      requestTimeout: config.HTTP_RECEIVE_MS
    },
    (req, res) => {
      const id = randomUUID(),
        controller = new AbortController(),
        start = Date.now();
      const signal = controller.signal;
      const disconnected = () => controller.abort(new HttpError(499, 'CLIENT_DISCONNECTED'));
      req.once('aborted', disconnected);
      res.once('close', () => {
        if (!res.writableFinished) disconnected();
      });
      req.on('error', disconnected);
      res.on('error', disconnected);
      const group =
        req.url?.match(
          /^\/(?:v1\/)?(health|admin|auth|tenants|public|invitations|me)(?:[/?]|$)/
        )?.[1] ?? 'other';
      void requestContext.run({ id, signal, routeGroup: group }, async () => {
        res.setHeader('x-request-id', id);
        let timer = setTimeout(
          () => controller.abort(new HttpError(408, 'REQUEST_TIMEOUT')),
          config.HTTP_RECEIVE_MS
        );
        let status = 500;
        try {
          const bytes = await body(req, config.HTTP_BODY_BYTES, signal);
          clearTimeout(timer);
          timer = setTimeout(
            () => controller.abort(new HttpError(504, 'PROCESSING_TIMEOUT')),
            config.HTTP_PROCESS_MS
          );
          const headers = new Headers(req.headers as HeadersInit);
          headers.delete('forwarded');
          headers.delete('x-real-ip');
          headers.set(
            'x-forwarded-for',
            clientAddress(req.socket.remoteAddress, req.headers['x-forwarded-for'], trustedPeers)
          );
          const request = new Request(base + (req.url ?? '/'), {
            method: req.method ?? 'GET',
            headers,
            signal,
            ...(!['HEAD', 'GET'].includes(req.method ?? 'GET') ? { body: bytes } : {})
          });
          const path = new URL(request.url).pathname;
          const handle = async () => {
            if (request.method === 'GET' && (path === '/health/live' || path === '/health/ready')) {
              const ok = path === '/health/live' || (await ready());
              return Response.json(
                { status: ok ? 'ok' : 'unavailable' },
                { status: ok ? 200 : 503, headers: { 'cache-control': 'no-store' } }
              );
            }
            return dispatch(request);
          };
          const interrupted = new Promise<never>((_, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          );
          const handled = handle().then((response) => {
            if (signal.aborted) {
              void response.body?.cancel().catch(() => {});
              signal.throwIfAborted();
            }
            return response;
          });
          const response = await Promise.race([handled, interrupted]);
          for (const [name, value] of response.headers)
            if (name !== 'set-cookie' && name !== 'x-request-id') res.setHeader(name, value);
          const cookies = response.headers.getSetCookie();
          if (cookies.length) res.setHeader('set-cookie', cookies);
          status = response.status;
          res.statusCode = status;
          const reader = response.body?.getReader();
          if (reader) {
            const cancel = () => {
              void reader.cancel().catch(() => {});
            };
            signal.addEventListener('abort', cancel, { once: true });
            try {
              while (true) {
                const part = await reader.read();
                signal.throwIfAborted();
                if (part.done) break;
                if (!res.write(part.value)) await once(res, 'drain', { signal });
              }
            } finally {
              signal.removeEventListener('abort', cancel);
              reader.releaseLock();
            }
          }
          res.end();
        } catch (error) {
          status = error instanceof HttpError ? error.status : 500;
          if (status >= 500) logEvent('error', 'http.failure', { status, error });
          if (!res.headersSent && !res.destroyed) {
            for (const header of res.getHeaderNames())
              if (header !== 'x-request-id') res.removeHeader(header);
            res.writeHead(status, {
              'content-type': 'application/json',
              'cache-control': 'no-store',
              connection: 'close'
            });
            res.end(
              JSON.stringify({
                error: error instanceof HttpError ? error.publicCode : 'INTERNAL_ERROR',
                requestId: id
              })
            );
          } else if (!res.destroyed) res.destroy();
        } finally {
          clearTimeout(timer);
          logEvent(status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info', 'http.request', {
            status,
            durationMs: Date.now() - start
          });
        }
      });
    }
  );
  return server;
}
