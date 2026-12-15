# Workspace event contract

Owners select one event per HTTPS subscription under Webhooks. The workspace limit is 16 subscriptions. The authenticated GET at `/v1/tenants/{tenantId}/webhooks` returns the supported names in `events`. Subscribing does not backfill old events. Enabling delivery to a third party shares the tenant and target identifiers.

Version 1 contains only `eventId`, `tenantId`, `action`, nullable `targetId` and `occurredAt`. New deliveries carry the advisory header `x-rag-schema: 1`. The consumer accepts a missing schema header for legacy deliveries and rejects any explicit schema other than 1. Validate the signed body independently. The key version in `x-rag-version` is separate. Compare the lowercase hex HMAC-SHA256 over the exact dot-joined subscription ID, delivery ID, key version, Unix timestamp in seconds and raw JSON string against `x-rag-signature`. See `consumeEvent` for the five-minute window, expected subscription and tenant checks, atomic delivery deduplication and conflicting payload rejection.

An audit insertion queues the delivery in the originating transaction. Run `pnpm run events:tick` on a single scheduler with the worker environment. Each pass attempts one eligible delivery per active or trial tenant. Five attempts lead to a dead letter. Owners can rotate the signing key, pause delivery and manually replay dead letters. Investigate receiver authorization and delivery history before replaying. A payment event reports a local ledger change and cannot confirm an external card settlement.

## Subscribable actions

- `support.opened`
- `support.replied`
- `support.in_progress`
- `support.waiting_for_customer`
- `support.escalated`
- `support.resolved`
- `support.closed`
- `support.triaged`
- `support.feedback`
- `demo.created`
- `demo.renew`
- `demo.revoke`
- `demo.purge`
- `demo.converted`
- `demo.accepted`
- `workflow.saved`
- `workflow.submitted`
- `workflow.approve`
- `workflow.cancel`
- `workflow.archived`
- `workflow.active`
- `workflow.paused`
- `workflow.restore`
- `invoice.created`
- `invoice.zero_balance_settled`
- `invoice.credited`
- `payment.recorded`
- `payment.unconfirmed`
- `subscription.assigned`
- `subscription.settled`
- `subscription.renewed`
- `subscription.cancel-now`
- `subscription.cancel-at-end`
- `subscription.suspend`
- `subscription.resume`
- `subscription.enable-renewal-invoicing`
- `subscription.disable-renewal-invoicing`
- `customer.profile_updated`
- `support_agent.revoked`
- `lead.follow_up_due`
- `document.indexed`
- `document.failed`
- `run.awaiting_approval`
- `run.completed`
- `run.failed`
- `usage.rate_limited`
- `usage.unconfirmed`
- `quota.chatbots_reached`
- `quota.documents_reached`
- `quota.storage_reached`
- `quota.requests_reached`
- `quota.tokens_reached`
- `run.signal`

### Workflow notifications (056)

Add one signed notification step per workflow and explicitly subscribe in Event deliveries. The target ID is the run. All enabled workspace subscriptions for this action receive the same envelope without task input or model output. Place an approval before the step when appropriate. No subscribers causes NO_SIGNAL_SUBSCRIBER. Queuing does not guarantee delivery. Check delivery history and deduplicate retries by event ID. Cancellation cannot recall an already queued message.

### Capacity notifications (055)

Subscribe before the first observation. Each events:tick samples current capacity only for workspaces with eligible subscriptions. A positive configured limit at or above capacity produces at most one event per resource, subscription period and workspace. The target is the subscription ID. Reservations count toward occupied capacity and can be temporary. This is a point-in-time observation, not proof of invoiced usage. Recheck current headroom before acting. Short crossings between samples may be missed. No historical backfill or notification for zero or unlimited resources. Existing delivery retries retain the same event ID.

### Processing events

Apply 053 before enabling subscriptions. Document IDs identify processing attempts that reached indexing or failed during extraction, chunking or embedding. A real retry or reindex can emit a new outcome for the same document. Upload and deletion errors are excluded. Run IDs identify approval waits, completion and terminal failure, including unknown outcomes after interrupted calls. Check current state before acting on a delayed notification. Usage IDs identify upstream throttling or unconfirmed receipts. Neither is proof of a charge. Local quota rejections before dispatch do not emit provider failures. No filenames, prompts, error details or token totals are exported. Deduplicate by event ID and run events:tick for delivery.

### CRM follow-ups

Apply 052 before starting updated schedulers. Run workflows:tick to claim up to 100 due leads per active or trial tenant per tick. Run events:tick separately for delivery. Each UTC date assignment emits one audit event even without subscribers. Subscribe before the due tick. The target ID identifies the lead. No notes or contact details leave the workspace. A new date rearms scheduling. Closing or clearing the date invalidates the prior event. The dispatcher checks before each attempt and marks stale deliveries cancelled. A request already dispatched cannot be recalled. Consumers must deduplicate and reconfirm current permission before contacting anyone. Drain old senders before enabling subscriptions.

### Standalone Node receiver

Copy both TypeScript source files `verify-delivery.ts` and `inbox.ts` from `packages/webhook-receiver` into a Node 24 ESM project with Zod 4. Compile with NodeNext. No platform database, platform API token, or credential encryption key is needed. The optional example inbox uses Node 24's experimental built-in SQLite API. Place its persistent file on private local storage outside your web root. Use one consumer per inbox. For multiple consumers replace the inbox with a transactional store using `acceptDelivery` and atomic receipt plus work insertion.

```ts
import { DatabaseSync } from 'node:sqlite';
import { createInbox } from './inbox.js';

// Provision these values outside the request using the owner-approved subscription.
const inbox = createInbox(new DatabaseSync(privatePath), {
  tenantId,
  subscription,
  key,
  version,
  action: 'run.signal'
});
```

At your HTTPS edge accept POST only. Reject duplicate signature headers, compressed bodies, invalid UTF-8 and bodies larger than 8192 bytes before buffering. Pass the unmodified UTF-8 body and Fetch Headers to `await inbox.receive(headers, raw)`. Return 2xx only for applied or duplicate. Map invalid signatures, bodies and conflicts to a generic 400. Return 503 for storage failures. Do not log headers or payloads. Rotate the configured version and key together.

Call `inbox.next()` for the oldest pending item. Apply only authorized local work, using the event ID as an idempotency key. Call `inbox.acknowledge(item.deliveryId)` only after success. A crash between work and acknowledgement can repeat the work. Receipts remain for deduplication. Keep the same subscription and tenant binding across key rotation. Monitor storage growth and protect backups. This helper does not open a network listener or grant permission to query the originating workspace.

## Python receiver

Use Python 3.11 or newer with the standard library. The cross-language test requires python on Windows or python3 on Linux. Import Inbox from packages/webhook-receiver/rag_inbox.py on the private receiving service.

Open a dedicated sqlite3.connect(path, isolation_level=None) connection with private file permissions per handler. Construct Inbox(db, tenant_id=tenant, subscription=sub, action=action, key=secret, version=version) using trusted subscription settings from the secret manager. Match the action exactly to the subscription. Never read these settings from an incoming request. Use distinct stores for unrelated consumers.

Enforce an 8192-byte limit before reading the body and reject duplicate signature headers at ingress. Supply inbox.receive(header_pairs, raw_bytes) with unmodified body bytes and string header pairs preserving duplicates. Return 204 for applied or duplicate only after it returns. Reject ValueError with a generic 400 and retry transient storage failures via 503. Never log the request or exception locals.

Use one consumer per subscription. inbox.pending() yields (delivery_id, event) or None. Use the delivery identifier to deduplicate downstream effects before inbox.acknowledge(delivery_id). Reopen the same file when rotating keys. Do not delete receipts during replay. This verifies the local protocol, not public HTTPS routing or downstream delivery.
