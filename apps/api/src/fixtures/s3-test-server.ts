import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

// Wire-level double for Bucket owner enforced and failure responses. It checks
// signing headers; AWS IAM policy evaluation and signature verification are external.
export async function startS3TestServer() {
  const objects = new Map<string, Buffer>();
  const requests: { method: string; path: string; acl: boolean; signed: boolean }[] = [];
  const fault = { next: '' };
  const server = createServer(async (req, res) => {
    const path = new URL(req.url!, 'http://localhost').pathname;
    const signed = req.headers.authorization?.startsWith('AWS4-HMAC-SHA256 Credential=') ?? false;
    const acl = req.headers['x-amz-acl'] !== undefined;
    const method = req.method!;
    requests.push({ method, path, acl, signed });
    const error = (status: number, code: string) => {
      res.writeHead(status, { 'content-type': 'application/xml' });
      res.end('<Error><Code>' + code + '</Code><Message>' + code + '</Message></Error>');
    };
    if (!signed) return error(403, 'AccessDenied');
    if (acl) return error(400, 'AccessControlListNotSupported');
    if (method === 'PUT') {
      const parts: Buffer[] = [];
      for await (const part of req) parts.push(part);
      objects.set(path, Buffer.concat(parts));
    }
    if (fault.next === method) {
      fault.next = '';
      return error(403, 'AccessDenied');
    }
    if (method === 'PUT') {
      res.end();
      return;
    }
    if (method === 'DELETE') {
      objects.delete(path);
      res.writeHead(204);
      res.end();
      return;
    }
    const data = objects.get(path);
    if (!data) return error(404, 'NoSuchKey');
    res.writeHead(200, { 'content-length': data.length });
    res.end(data);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    endpoint: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    requests,
    fault,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((e) => (e ? reject(e) : resolve()));
        server.closeAllConnections();
      })
  };
}
