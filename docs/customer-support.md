# Customer support and verified account access

The customer reference is the canonical workspace UUID in uppercase with the prefix `CUS-`. It also identifies workspaces created before these features. It is public routing information and carries no authority.

## Customer and operator workflows

Workspace owners can save business contact information. The profile revision protects concurrent edits. A contact phone starts unverified. Members can verify their own registered email using a six-digit code or a fragment link while signed in to the matching workspace. A new challenge supersedes the previous one. Codes and links share the same ten-minute expiry, five-attempt budget and single redemption. Mail delivery uses the configured application relay.

Workspace members open cases in **Support**. The case thread is shared with their workspace. Customers can reply, escalate or close. Platform staff open **Clients → Support tickets**, reply, take or release an assignment, assign to an active platform operator by exact email, route it to a department, change its priority or mark it resolved. Resolved and closed cases accept one satisfaction rating per workspace user. Staff can see submitted feedback. Case text, personal contact fields and widget conversation transcripts are excluded from the external account response.

## Server integration

Migration 040 extends the single-purpose credential model. Existing account grants still cover only the original summary. Use one credential per purpose. Workspace owners can inspect their pending grants in Support after a reload and revoke individual grants. The GET endpoint `/v1/tenants/{tenantId}/support-access/grants` returns up to 100 of the caller's live grants, earliest expiry first, with no secret material. Grant issuance and consumption are rate limited.

For each customer read, send a JSON body containing `verificationToken` from the approved integration channel. Billing, payment and ticket reads may also specify integer `page` from 1 through 10000. Each request consumes a new grant on success. Pages are newest first and may shift if records arrive between requests. The following suffixes are relative to `POST /v1/agents/customers/{customerId}/`.

| Purpose       | Suffix   | Returned data                                                                                                                                    |
| ------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| account:read  | account  | Workspace summary and setup indicators                                                                                                           |
| billing:read  | billing  | Up to 20 invoice balances with payment and credit totals. Currency can be null for legacy items. Never infer a currency.                         |
| tickets:read  | tickets  | Up to 20 ticket IDs, workflow status, routing and dates. No message text or user identifiers.                                                    |
| crm:read      | crm      | One pipeline summary. Counts by stage, scheduled follow-ups due by today UTC, and distinct leads with a converted demo. No lead-level data.      |
| health:read   | health   | Workspace aggregates including request trends, failures, ratings and subscription timing. PostgreSQL count and decimal strings retain precision. |
| payments:read | payments | Recorded amounts, invoice and payment IDs, currency and creation time. Excludes private references.                                              |
| usage:read    | usage    | Current headroom and entitlement status, including pending reservations. Null usage means no measured period.                                    |

The same server-side exchange applies to trusted chat and voice backends. Do not expose the bearer or grant to a model. Denied verification returns 403 without revealing which check failed. No support credential authorizes a financial change.

1. A Super Admin opens a client’s support page and issues a named account-read credential under **External support agent access**. Transfer it directly to the integration server's secret store. The UI displays it once. New credentials expire after one hour. Rotate credential revokes the predecessor and outstanding grants in the same transaction that issues a successor with the same permission. Update the secret store immediately and request fresh consent. If delivery is interrupted, rotate again from the directory. GET support-access/agents uses one-based pages of 100 entries.
2. An authenticated workspace owner grants that specific agent one account read. The grant expires after five minutes or when the credential expires, whichever comes first. Transfer it through a trusted support channel to server-side integration code. Keep both credentials out of prompts, chat logs, analytics and URLs.
3. From that server, POST to `/v1/agents/customers/{customerId}/account` over HTTPS with the agent credential in the Authorization bearer header and the verification token in the JSON request body. The [OpenAPI contract](agent-api.openapi.json) specifies the request and response.
4. Concurrent submissions consume the grant once. If the request outcome is unknown, obtain new consent. Retry after a rate-limit response only while the grant remains valid. A revoked agent, revoked grant, inactive owner, or suspended tenant cannot use the grant.
5. Workspace owners can revoke the most recently displayed grant during the session. The tenant API also accepts its ID at `POST /v1/tenants/{tenantId}/support-access/revoke-grant`. Super Admin agent revocation invalidates outstanding grants. Review the `support_agent.*` and `support_grant.*` audit records.

The customer summary contains registered workspace name, status, registration date, subscription name/status/period end, workspace counts and setup indicators. The setup indicators are recomputed from persisted records. A configured origin does not prove installation on an external site. The endpoint makes no AI or telephony requests. A one-time email challenge confirms the mailbox only. It cannot authorize an external account read.

## Operations

Apply forward migrations through 043 through the existing release job. Existing tenant IDs, invoice amounts, subscriptions, widget conversations and encrypted provider credentials are preserved. Roll back application binaries independently and retain the additive tables and their records. Support text can contain personal information. Deployment owners must set retention and deletion policies before enabling support for real customers.

## Published knowledge and referrals

Use **Product knowledge** to search the current published articles. Super Admins can save drafts, publish revisions and withdraw an article. Drafts leave the previously published revision available; withdrawal removes the article from reader search and direct retrieval. History remains available to authorized editors. Publish only reviewed product guidance and approved legal or financial policies.

For a product-only integration, issue a **Published product knowledge** credential. Send its bearer header to `GET /v1/agents/tenants/{tenantId}/product-knowledge` with optional search term `q`, page number `page`, or a single `slug`. A product-only credential cannot authorize customer data access.

A workspace owner can issue a referral code in **Workspace → Workspace referrals**. Another owner can explicitly attribute their workspace once. The referring workspace sees an aggregate count. Attribution does not issue credits or payments.

## Credential rollout

Migration 045 binds email confirmations to the issuing login. Existing verified records remain verified. Request a fresh code for any outstanding legacy challenge. Owners can consent to SMS verification on /dashboard/workspace after saving an international business number. POST phone-verification/request accepts the current profile revision and explicit consent. POST phone-verification/confirm takes one six-digit code in the same authenticated session. Both require CSRF protection. The code expires after five minutes or five unsuccessful attempts. Any business profile revision invalidates earlier verification. Control of a business phone does not grant account recovery, membership or permission to link workspaces.

The release API has no SMS adapter configured. Inject an approved MobileDelivery implementation through startApi only after configuring provider credentials, consent policy, sender verification, destination limits and spending safeguards. Keep codes and phone numbers out of logs. The disposable harness uses a loopback-only test capture channel. Drain verification traffic before upgrading. Avoid reverting to earlier binaries while any challenges are live.

Owners can page through GET /v1/tenants/{tenantId}/workspace-activity?page=1 in Workspace. The projection returns only event names and UTC timestamps, with 20 entries per page. Setup entries rely on retained records. Deleted documents are excluded and offsets may shift when new events arrive.

Run the migration job through 043 before enabling these endpoints. Existing credentials keep their scope and legacy lifetime. Inventory and rotate them before relying on expiry. During rollback, block external access and credential issuance on older API replicas because they ignore expiry. Keep the schema, audit trail and revocations intact. Never replay a consumed grant.

Run the disposable upgrade check from the repository root with SMOKE_UPGRADE=1 and python scripts/smoke-web-local.py. It seeds a 039 credential, grant and queued webhook in a fresh temporary cluster and compares them after migration.

## One-case escalation

Migration 046 adds the independent tickets:escalate permission. Existing credentials cannot escalate. In Support, select the ticket page, open External support agent access, choose an eligible case and confirm the displayed agent and ticket. The owner grant covers only that ticket revision for at most five minutes. Transfer it through the secure integration channel. The owner can revoke it under pending grants.

POST /v1/agents/customers/{customerId}/tickets/escalate with the dedicated bearer credential and only verificationToken in the JSON body. No ticket ID, status or message can be supplied by the caller. Success returns 201 with ticketId and status. The case records a fixed visible update on behalf of its approving owner. The agent and case each have an audit record. A changed ticket consumes the stale grant and returns 409. Replay, wrong scopes and unauthorized callers receive 403. After a lost response, inspect the case before requesting new consent. Never automatically issue a replacement. Drain pending grants before rolling back the API. Database constraints can stay in place.

## Case guidance and activity

Migration 047 adds tenant-scoped guide references. Staff can search published guides inside an open case and link an exact revision via POST /v1/tenants/{tenantId}/support-tickets/{id}/guide with slug and revision. A duplicate returns 200 without another audit record. An obsolete revision or closed ticket returns 409. The transaction uses the publication lock and invalidates outstanding escalation approvals when the case changes.

The case shows the latest 25 current references and 25 recent case events. Drafts do not displace a publication. Withdrawal or supersession hides the original link without removing evidence. Re-link a new revision explicitly. Historical metadata, operator addresses and article bodies are excluded from the member activity feed. Deploy migration before the API and web. Retain the table during rollback.

## Workspace activity measurements

Migration 048 records the first rendered dashboard overview or workspace page per tenant and authenticated session. The CSRF-protected workspace-entry POST checks active membership. It stores a separate one-way digest per workspace, without raw session tokens or user IDs. Sign-ins alone do not establish a visit. This best-effort measurement excludes deep links, failed requests and blocked scripts. It is unsuitable for financial or security accounting. No backfill. Define retention before production, as the 60-day reporting window does not purge older records.

Only the owner health-summary adds observations. External health grants do not acquire session or latency access. Daily median and 95th percentile use interpolated successful operations with known duration rounded to milliseconds, split by operation across seven UTC dates including today. A missing day means no samples.

## Lead follow-up

Migration 049 adds revision and UTC follow-up date. GET leads?page=1 returns items and hasNext with 20 rows. Optional q matches literal name or email, status matches the lead stage and follow selects due, scheduled or converted. Do not share search links containing personal information. The legacy unpaged endpoint remains array-shaped with a 100-row limit. PATCH accepts a date or null as followUp. Closing clears the date. Send revision from the latest read. Legacy callers omitting it retain last-write behavior. Concurrent dashboard updates return 409 when stale. Audit metadata records the new stage, revision and follow-up date, excluding free text and email. The ten most recent changes are shown. No automatic contact is sent.

## Commercial scoring

Migration 050 enables optional qualification signals on lead edits. Owners set integer points for need, budget, authority and timing via PATCH leads/scoring with the latest policy revision (zero for first configuration). The sum must be 100. Policies are append-only and changes are audited. Scores sum the weights of confirmed criteria at read time under the latest policy. No policy means no score. Absence of a signal adds zero. The score is a rubric, not a probability. Staff retain control over qualification and contact decisions. Deploy 049 and 050 in order before API and web updates.

### External workflow tools

Owners can authorize workflows:read for workflow_catalogue. This returns up to 100 definitions with the latest run state, revision and creation time, excluding task input and answers. The separate workflows:draft permission allows create_workflow_draft to save a new paused definition only. Use resources/read on rag://workflows/steps/v1 for the shared JSON Schema. Each graph needs 1–12 steps ending in finish. Branch targets are forward zero-based indexes. Use a distinct workflow-enabled assistant for each agent step. Use signal at most once. Only a manual, single assistant followed by finish may include an evaluation check.

Supply requestId as a new UUID per intended creation. Reuse the same ID and definition on transport retry. Receipts are scoped to the workspace and consenting user. Changed input returns WORKFLOW_CONFLICT. The receipt describes the original save, not the current revision. Legacy calls without a requestId do not deduplicate. The owner must explicitly enable a draft from Workflow studio. There is no remote publish or run permission.
