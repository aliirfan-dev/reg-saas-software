import { createServer } from 'node:http';
import { createDatabase } from '@rag/database';
import { loadConfig } from './config.js';
import { AuthenticationService } from './auth.js';
import { DevelopmentMailAdapter, MembershipService } from './memberships.js';
import { handleApiRequest } from './routes.js';
import { PostgresRateLimiter } from './security.js';
import { LocalPrivateStorage } from './local-storage.js';
import { DocumentWorker } from './document-worker.js';
import { RagService } from './rag-service.js';

const config = loadConfig();
const database = createDatabase(config.DATABASE_URL);
const storage = new LocalPrivateStorage();
const services = {
  auth: new AuthenticationService(database),
  memberships: new MembershipService(database),
  limiter: new PostgresRateLimiter(database),
  mail: new DevelopmentMailAdapter(),
  config,
  database,
  storage,
  documentWorker: new DocumentWorker(database, storage),
  rag: new RagService(database)
};
createServer(async (req, res) => {
  const body: Buffer[] = [];
  for await (const part of req) body.push(part as Buffer);
  const init: RequestInit = {
    method: req.method ?? 'GET',
    headers: req.headers as HeadersInit
  };
  if (!['GET', 'HEAD'].includes(req.method ?? '')) init.body = Buffer.concat(body);
  const request = new Request(`${config.API_BASE_URL}${req.url}`, init);
  const response = await handleApiRequest(request, services);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(new URL(config.API_BASE_URL).port || 4000);
