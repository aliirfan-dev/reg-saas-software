import { assertRuntimeRole } from './release-check.js';
import { createMailAdapter } from './mail.js';
import { apiServer } from './http-server.js';
import {
  webhookMetrics,
  providerUsage,
  documentMetrics,
  loadOperations,
  logEvent,
  readiness
} from './operations.js';
import { createDatabase } from '@rag/database';
import { loadConfig } from './config.js';
import { AuthenticationService } from './auth.js';
import { MembershipService } from './memberships.js';
import { handleApiRequest } from './routes.js';
import { PostgresRateLimiter } from './security.js';
import { createPrivateStorage } from './storage.js';
import { BullDocumentQueue } from './document-queue.js';
import { RagService } from './rag-service.js';
import { ProviderRegistry } from '@rag/rag';

import type { HostedGateway } from './billing/checkout.js';
import type { MobileDelivery } from './phone-verification.js';
export async function startApi(
  checkout?: HostedGateway,
  mobile?: MobileDelivery,
  readPublicPage?: typeof import('./demo-website.js').fetchPublicPage
) {
  const config = loadConfig();
  const mail = createMailAdapter(config.NODE_ENV, config.APP_BASE_URL);
  const ops = loadOperations();
  const database = createDatabase(
    config.DATABASE_URL,
    {
      connectionTimeoutMillis: Math.max(5000, ops.HEALTH_TIMEOUT_MS),
      statement_timeout: ops.HTTP_PROCESS_MS,
      idle_in_transaction_session_timeout: ops.HTTP_PROCESS_MS
    },
    (error) => logEvent('error', 'database.error', { error })
  );
  if (config.NODE_ENV === 'production') await assertRuntimeRole(database);
  const storage = createPrivateStorage(config);
  const providers = new ProviderRegistry();
  const documentQueue = config.QUEUE_URL ? new BullDocumentQueue(config.QUEUE_URL) : undefined;
  const services = {
    ...(readPublicPage ? { readPublicPage } : {}),
    ...(mobile ? { mobile } : {}),
    ...(checkout ? { checkout } : {}),
    auth: new AuthenticationService(database),
    memberships: new MembershipService(database),
    limiter: new PostgresRateLimiter(database),
    mail,
    config,
    database,
    storage,
    documentQueue,
    providers,
    monitor: async (scope: { tenantId: string; userId: string }) => {
      if (!documentQueue) return null;
      const [queue, documents, providers, webhooks] = await Promise.all([
        documentQueue.metrics(ops.QUEUE_WAIT_ALERT_MS),
        documentMetrics(database, scope, ops.DOCUMENT_STALE_MS),
        providerUsage(database, scope, ops),
        webhookMetrics(database, scope, ops.WEBHOOK_OVERDUE_MS)
      ]);
      return { queue, documents, providers, webhooks };
    },
    rag: new RagService(database, providers)
  };
  const ready = readiness(
    database,
    async () => documentQueue?.ping() ?? 'UNAVAILABLE',
    ops.HEALTH_TIMEOUT_MS
  );
  const host = config.API_BIND_HOST ?? (config.NODE_ENV === 'production' ? '127.0.0.1' : undefined);
  apiServer(
    config.API_BASE_URL,
    ops,
    (r) => handleApiRequest(r, services),
    ready,
    config.TRUSTED_PROXY_IPS
  ).listen({
    port:
      config.API_PORT ??
      (config.NODE_ENV === 'production' ? 4000 : Number(new URL(config.API_BASE_URL).port) || 4000),
    ...(host ? { host } : {})
  });
}
