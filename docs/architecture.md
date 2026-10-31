# Architecture

## Purpose

The platform lets a service operator and its client organizations create branded chatbots grounded in private documents. It supports a shared managed SaaS deployment and single-client dedicated deployments from the same codebase.

## Principles and decisions

| Decision                                     | Rationale                                                                                                                                                  |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript monorepo                          | Shared domain types and validation prevent dashboard, API, worker, and widget drift.                                                                       |
| Next.js web app and a separate API service   | The web app owns the authenticated dashboard/public pages; the API service is the sole authority for business operations and public chat.                  |
| PostgreSQL + pgvector                        | Transactional tenant data and vector retrieval live in one durable system, enabling consistent tenant-scoped access.                                       |
| Background worker                            | File extraction, chunking, embeddings, retries, and deletion cleanup must not run in request handlers.                                                     |
| Private object storage                       | Original files are never publicly addressable; the worker receives only authorized object references.                                                      |
| Independent model-provider adapters          | Chat completion and embedding providers use separate provider-neutral interfaces, configurations, credentials, models, usage records, and cost accounting. |
| Database-enforced tenant isolation           | Application authorization is required, but PostgreSQL RLS and explicit tenant predicates provide defense in depth.                                         |
| Envelope encryption for provider credentials | Credentials are encrypted at rest with a KMS-managed key; plaintext exists only in the API/worker process during provider calls.                           |

## Repository layout

```text
apps/
  web/                 Next.js dashboard and public pages
  api/                 HTTP API, authentication, authorization, public chat endpoint
  worker/              durable document-processing jobs
  widget/              independently deployable embeddable chat client
packages/
  database/            PostgreSQL schema, migrations, repositories, RLS helpers
  shared/              domain types, validation schemas, API contracts
  ai/                  chat and embedding provider adapters, validation, usage normalization
  rag/                 extraction, normalization, chunking, retrieval, citations
  security/            session, RBAC, tenancy, encryption, rate-limit primitives
infrastructure/        local, staging, shared-managed, and dedicated deployment definitions
docs/                  architecture, operations, security, and developer documentation
```

The directories are placeholders in Phase 1. Runtime packages will be added with their manifests and tests in Phase 2 onward.

## Trust boundaries and request flow

```text
Browser dashboard ── secure session ──> API ──> PostgreSQL / private object storage
                                             └─> job queue ──> worker ──> AI providers

Public site ── public chatbot ID + allowed Origin ──> widget ──> public chat API
                                                               └─> tenant-scoped retrieval
```

Dashboard requests derive tenant context from the authenticated session and validated membership. A client-supplied tenant ID is treated only as a requested scope and is rejected unless the caller can access it. Public widget requests identify a bot only by its opaque public ID; they receive no dashboard privilege.

## Identity and authorization

Roles: `super_admin`, `client_owner`, and `client_member`. A user may hold memberships in more than one tenant. Super admins operate from an explicit audited administrative context; tenant actions still use a resolved tenant scope.

Private routes require a secure, server-side session, account-status check, role permission check, and tenant-membership check. Passwords use Argon2id. Password-reset tokens are single-use, short-lived, hashed before storage, and invalidate sessions after completion. Suspended accounts and tenants cannot create sessions or invoke protected operations.

## Data model and isolation

The initial migration set will include users, tenants, memberships, roles, chatbots, documents, knowledge sources, document chunks, embeddings, conversations, messages, provider credentials, usage records, subscriptions, invoices, deployments, integration configurations, and audit logs.

Every tenant-owned table includes `tenant_id`, an index beginning with `tenant_id`, and RLS policies based on a transaction-local authorized tenant setting established only by trusted server code. Repositories must still include `tenant_id` in every query. Vector search filters by tenant and chatbot before ordering by embedding distance; no cross-tenant candidate set may be created.

## RAG pipeline

1. A chatbot independently selects a chat-model configuration and an embedding-model configuration. Each has an encrypted credential reference and validated model capabilities; either may use a different provider.
2. An authorized dashboard user requests a private upload URL after file size/type validation. The API creates the document and knowledge-source records and queues processing.
3. The worker retrieves the private file, extracts PDF/DOCX/TXT/Markdown/CSV text, normalizes it, chunks it, invokes the configured embedding adapter, and writes chunks/embeddings in a tenant-scoped transaction.
4. Processing records expose queued, extracting, chunking, embedding, indexed, failed, deleting, and deleted status plus safe progress/error details. Failed jobs retry under bounded policy and can be manually retried by an authorized user.
5. Replacing a document creates a new version, atomically switches its active retrieval content only after indexing succeeds, and queues safe cleanup of superseded objects/chunks/vectors. Deletion removes the source object, chunks, vectors, and retrieval eligibility through idempotent cleanup work; re-indexing replaces the current indexed material.
6. Public chat validates bot state, domain allowlist, rate limits, and public identifier; then retrieves only active chunks for that bot's tenant.
7. The configured chat adapter receives chatbot instructions and retrieved context. The chatbot configuration includes language, answer style, lead-capture fields/consent, optional human-handoff rules, suggested prompts, and branding. The answer returns citations when available, and explicitly reports insufficient knowledge when retrieval cannot support an answer.

## Provider credentials

Provider configurations are tenant-scoped and typed as either `chat` or `embedding`; a chatbot binds one validated configuration of each type independently. The provider-neutral embedding interface is implemented and tested before document indexing is introduced; its first production adapter is tested with controlled provider responses. Chat providers follow the same adapter contract separately. The browser submits a credential only over an authenticated TLS request. The API validates it, encrypts it with a KMS-backed data-encryption key, stores ciphertext plus key metadata, and returns only non-secret metadata. Secret values are redacted from logs, errors, audit entries, and API responses. The worker/API decrypt only immediately before a provider call.

## Deployment modes

Shared managed mode runs a single application stack with one database and storage boundary, tenant RLS, separate per-tenant encrypted provider credentials, and tenant-scoped objects/queues. Dedicated mode uses the exact same application images, configuration schema, and forward-compatible database migrations with a separate database, storage namespace, encryption configuration, credentials, and backups. No code fork is permitted.

Dedicated environments use a centrally managed control plane with an outbound-only, mutually authenticated deployment agent. The agent authenticates to the control plane using a tenant/deployment-bound workload identity and certificate rotation; the control plane never receives database, object-store, or provider plaintext credentials. It supports signed, audited, allowlisted commands only: health/status reporting, desired configuration revision retrieval, and version-upgrade orchestration. Configuration updates are versioned, schema-validated, encrypted in transit, and applied atomically with secret references resolved locally. Health reports contain no document or customer message content. Upgrade commands name an immutable artifact version and migration plan; the agent verifies signatures, performs compatibility/preflight checks, applies migrations under a lock, reports status, and supports documented rollback only when schema compatibility permits. Deployment and upgrade runbooks will be maintained in `docs/operations/`.

## Observability and billing

Structured logs include request/job IDs and non-sensitive tenant/bot identifiers. Audit logs record authorization-relevant changes. Usage records distinguish chat-completion and embedding calls and record request outcome (including failed requests), input/output or embedding token count as applicable, provider, model, estimated provider cost, tenant, chatbot/document/job association, and timestamp. Billing begins with manual invoices and admin-controlled account states; no simulated payment success flow is allowed.

## Data lifecycle, retention, and recovery

Tenant deletion is an authorized, audited lifecycle operation: it suspends access, prevents new work, enters a configurable retention window, and then performs idempotent deletion of tenant records, private objects, vectors, credentials, queues, and dedicated-control registrations. Legal/contractual retention holds prevent purge and are auditable. Retention schedules cover documents, conversations, audit logs, usage, backups, and deleted-object tombstones. Backups are encrypted, access-controlled, and restoration is tested to an isolated environment; restore procedures verify migration compatibility and prevent an accidental overwrite of a live tenant or production database.

## Security controls

- TLS in deployed environments; secure, HTTP-only, same-site session cookies.
- Argon2id password hashing, CSRF protection for cookie-authenticated mutations, and rate limits for authentication, upload, and public chat.
- Schema validation at every API boundary; file signature/type and size checks before storage and processing.
- Least-privilege database roles, RLS, private object storage, encrypted provider credentials, safe errors, and secrets supplied through environment/secret managers only.
- Automated negative tests for cross-tenant access, public/private boundary violations, disabled bots, invalid credentials, and deleted-document retrieval.

## Non-goals for the first billing release

Automated payment processing, unsupported file formats, and untested AI providers are intentionally out of scope. The product must not display fabricated analytics when a metric has no recorded data.
