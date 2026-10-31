# Implementation plan

## Phase 1 — repository and architecture (complete)

Delivered: repository layout, architecture decisions, security boundaries, phased plan, and developer guidance.

Validation: documentation reviewed against the project requirements. There is no executable software or test suite yet.

## Phase 2 — persistence, authentication, and authorization (in progress)

1. Initialize workspace tooling, linting, type checking, unit/integration test runners, and local PostgreSQL/pgvector environment.
2. Build migrations and typed repositories for the required entities, including tenant deletion/retention states, document version/lifecycle records, separate chat and embedding provider configurations, and separate usage outcomes.
3. Enable and test RLS policies; establish a trusted transaction-local tenant context helper.
4. Build session authentication, password reset, account suspension, role permissions, and tenant membership checks.
5. Add API integration tests that prove cross-tenant reads/writes fail closed.

Exit criteria: migrations run from an empty database; authenticated roles work; tenant-isolation tests pass.

Implemented: PostgreSQL/pgvector migration and RLS baseline; Argon2id password verification; opaque hashed sessions with expiry, logout, and suspension checks; non-enumerating password-reset requests with hashed, single-use 30-minute tokens; and owner-authorized tenant membership listing, add, role update, and removal services. Live PostgreSQL tests verify cross-tenant read, update, and insert denial plus migration recording.

Available API routes: `POST /v1/auth/login`, `POST /v1/auth/logout`, `POST /v1/auth/password-reset/request`, `POST /v1/auth/password-reset/confirm`, `GET /v1/tenants/:tenantId/members`, and `POST /v1/tenants/:tenantId/members`. Routes resolve identity from the opaque session cookie and re-load memberships server-side; supplied tenant IDs and roles are never authorization evidence.

Completed HTTP security work: role update, membership suspension/removal, invitation creation/acceptance, CSRF checks for session-cookie mutations, PostgreSQL-backed per-minute rate limits, a development mail outbox, and audit entries for invitation/suspension. Invitation tokens are hashed, expire after seven days, and are consumed once. The production mail adapter remains an interface: a configured provider adapter and real HTTP server bootstrap/CORS allowlist deployment configuration are still required. Phase 2 is not complete until those production integrations and broader endpoint coverage are complete.

## Phase 3 — tenant management and dashboards

1. Implement super-admin tenant/client management APIs and audit logging.
2. Implement client overview, team, settings, and chatbot configuration using real APIs, including language, answer style, lead capture, optional human handoff, suggested prompts, and branding.
3. Add loading, empty, success, and error states; no fabricated metrics.

Exit criteria: authorized users can manage only their tenant and all dashboard actions persist.

## Phase 4 — document ingestion and retrieval

1. Implement the provider-neutral embedding interface and its first tested implementation before any indexing work. Keep chat-model and embedding-model configurations, credentials, model selection, and usage accounting independent.
2. Implement private upload workflow and durable worker queue.
3. Add extractors, normalization, configurable chunking, embedding generation, progress/status reporting, bounded failed-job retries, authorized manual retry, replacement, re-indexing, deletion, and object/vector cleanup.
4. Implement tenant- and bot-filtered retrieval with citation metadata.

Exit criteria: supported real files index successfully through the tested embedding adapter; replacements switch safely; deleted content and vectors are not retrievable; retries/progress work; RAG retrieval tests pass.

## Phase 5 — providers and encrypted credentials

1. Define the chat-completion provider interface and implement the OpenAI chat adapter, independent from the Phase 4 embedding adapter.
2. Add tested Anthropic chat adapter where API capabilities are supported.
3. Add KMS-backed credential encryption, connection validation, rotation/replacement, error normalization, and separate chat/embedding token and cost accounting, including failures.

Exit criteria: credentials never appear in client responses or logs; provider integration tests pass with controlled test credentials.

## Phase 6 — chatbot workflow and widget

1. Implement bot creation/configuration, instructions, language, answer style, lead capture/consent, optional human handoff, suggested prompts, branding, allowed domains, activation state, and installation snippet.
2. Create separately deployable widget with branding, welcome/suggested prompts, retry/error/loading states, and domain enforcement.
3. Implement public chat endpoint with rate limiting, grounded fallback, citations, and usage records.

Exit criteria: independent bots can be embedded, answer only while active, and cannot access private APIs.

## Phase 7 — usage, billing, and deployments

1. Build usage views and configurable limits, showing chat and embedding usage, costs, and failures separately.
2. Implement manual invoices and trial/active/past-due/grace/suspended/cancelled account states.
3. Add shared-managed and dedicated manifests using the same images and compatible database migrations; implement the authenticated dedicated-deployment control plane for health, status, versioned configuration updates, and signed version upgrades.
4. Document tenant deletion, data retention/holds, backup restoration, dedicated deployment upgrade/rollback, monitoring, and recovery runbooks.

Exit criteria: usage data is database-backed and separated by model capability; suspend/limit behavior is enforced; dedicated control-plane actions are authenticated and audited; both same-codebase deployment modes, compatible migrations, restores, and upgrade procedures are exercised in staging.

## Phase 8 — production hardening

1. Add end-to-end Playwright coverage for key dashboard and widget flows.
2. Run security review, dependency scanning, restore drill, load/rate-limit testing, and staging deployment validation.
3. Complete operational documentation and release checklist.

Exit criteria: all definition-of-done requirements pass in staging, including tenant isolation, real document/RAG flow, protected credentials, widget installation, usage tracking, and backup/restore.

## Phase gate policy

At each phase: run applicable tests, repair failures, update documentation, report delivered/remaining work, and list environment variables. A security blocker stops progression until remediated.
