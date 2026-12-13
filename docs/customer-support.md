# Customer support and verified account access

The customer reference is the canonical workspace UUID in uppercase with the prefix `CUS-`. It also identifies workspaces created before these features. It is public routing information and carries no authority.

## Customer and operator workflows

Workspace owners can save business contact information. The profile revision protects concurrent edits. A contact phone is unverified. Members can verify their own registered email using a six-digit code or a fragment link while signed in to the matching workspace. A new challenge supersedes the previous one. Codes and links share the same ten-minute expiry, five-attempt budget and single redemption. Mail delivery uses the configured application relay.

Workspace members open cases in **Support**. The case thread is shared with their workspace. Customers can reply, escalate or close. Platform staff open **Clients → Support tickets**, reply, take or release an assignment, route it to a department, change its priority or mark it resolved. Resolved and closed cases accept one satisfaction rating per workspace user. Staff can see submitted feedback. Case text, personal contact fields and widget conversation transcripts are excluded from the external account response.

## Server integration

Migration 040 extends the single-purpose credential model. Existing account grants still cover only the original summary. Use one credential per purpose. Workspace owners can inspect their pending grants in Support after a reload and revoke individual grants. The GET endpoint `/v1/tenants/{tenantId}/support-access/grants` returns up to 100 of the caller's live grants, earliest expiry first, with no secret material. Grant issuance and consumption are rate limited.

For each customer read, send a JSON body containing `verificationToken` from the approved integration channel. Billing and ticket reads may also specify integer `page` from 1 through 10000. Each request consumes a new grant on success. Pages are newest first and may shift if records arrive between requests. The following suffixes are relative to `POST /v1/agents/customers/{customerId}/`.

| Purpose      | Suffix  | Returned data                                                                                                                                    |
| ------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| account:read | account | Workspace summary and setup indicators                                                                                                           |
| billing:read | billing | Up to 20 invoice balances with payment and credit totals. Currency can be null for legacy items. Never infer a currency.                         |
| tickets:read | tickets | Up to 20 ticket IDs, workflow status, routing and dates. No message text or user identifiers.                                                    |
| health:read  | health  | Workspace aggregates including request trends, failures, ratings and subscription timing. PostgreSQL count and decimal strings retain precision. |

The same server-side exchange applies to trusted chat and voice backends. Do not expose the bearer or grant to a model. Denied verification returns 403 without revealing which check failed. No support credential authorizes a financial change.

1. A Super Admin opens a client’s support page and issues a named account-read credential under **External support agent access**. Transfer it directly to the integration server's secret store. The UI displays it once. For rotation, provision the replacement, update the service, verify access and revoke the old agent.
2. An authenticated workspace owner grants that specific agent one account read. The grant expires after five minutes. Transfer it through a trusted support channel to server-side integration code. Keep both credentials out of prompts, chat logs, analytics and URLs.
3. From that server, POST to `/v1/agents/customers/{customerId}/account` over HTTPS with the agent credential in the Authorization bearer header and the verification token in the JSON request body. The [OpenAPI contract](agent-api.openapi.json) specifies the request and response.
4. Concurrent submissions consume the grant once. If the request outcome is unknown, obtain new consent. Retry after a rate-limit response only while the grant remains valid. A revoked agent, revoked grant, inactive owner, or suspended tenant cannot use the grant.
5. Workspace owners can revoke the most recently displayed grant during the session. The tenant API also accepts its ID at `POST /v1/tenants/{tenantId}/support-access/revoke-grant`. Super Admin agent revocation invalidates outstanding grants. Review the `support_agent.*` and `support_grant.*` audit records.

The customer summary contains registered workspace name, status, registration date, subscription name/status/period end, workspace counts and setup indicators. The setup indicators are recomputed from persisted records. A configured origin does not prove installation on an external site. The endpoint makes no AI or telephony requests. A one-time email challenge confirms the mailbox only. It cannot authorize an external account read.

## Operations

Apply forward migrations 019–025 through the existing release job. Existing tenant IDs, invoice amounts, subscriptions, widget conversations and encrypted provider credentials are preserved. Roll back application binaries independently and retain the additive tables and their records. Support text can contain personal information. Deployment owners must set retention and deletion policies before enabling support for real customers.

## Published knowledge and referrals

Use **Product knowledge** to search the current published articles. Super Admins can save drafts, publish revisions and withdraw an article. Drafts leave the previously published revision available; withdrawal removes the article from reader search and direct retrieval. History remains available to authorized editors. Publish only reviewed product guidance and approved legal or financial policies.

For a product-only integration, issue a **Published product knowledge** credential. Send its bearer header to `GET /v1/agents/tenants/{tenantId}/product-knowledge` with optional search term `q`, page number `page`, or a single `slug`. A product-only credential cannot authorize customer data access.

A workspace owner can issue a referral code in **Workspace → Workspace referrals**. Another owner can explicitly attribute their workspace once. The referring workspace sees an aggregate count. Attribution does not issue credits or payments.
