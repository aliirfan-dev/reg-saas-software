# RAG Business Platform

Multi-tenant RAG chatbot SaaS platform. This repository is being built in phases; only Phase 1 architecture and planning artifacts currently exist.

See [Architecture](docs/architecture.md), [implementation plan](docs/implementation-plan.md), and [development guide](docs/development.md).

## Status

Phase 1 — repository structure and architecture documentation: complete.

No runtime, database schema, authentication flow, dashboard, widget, provider integration, or deployment configuration has been implemented yet.

### Strict token budgets

A tenant with a token limit reserves its remaining allowance in PostgreSQL before each provider call. Document indexing, playground requests and widget messages share the same allowance. Other calls can receive HTTP 429 while a reservation is outstanding. The service budgets UTF-8 input bytes (including the serialized chat prompt), then caps generated tokens. This conservative estimate can reject a prompt that a particular tokenizer could fit.

OpenAI uses `max_completion_tokens`, NVIDIA and generic compatible endpoints use `max_tokens`, and Gemini uses `generationConfig.maxOutputTokens`. Gemini embedding input counts come from the model's `countTokens` endpoint. The configured model must support the relevant API and parameters. Tokenization, hidden reasoning and third-party billing can differ. The application checks the actual returned usage before releasing a reply or publishing vectors. An upstream overrun is recorded in full and the result is withheld. A provider-side spending limit is needed for a contractual ceiling on external charges.

A timeout, missing usage receipt or process interruption leaves the allowance held for that accounting period. Operators should compare the provider's usage records with the tenant's `token_reservations`, reconcile the charge in `usage_records`, then release the corresponding reservation in the same transaction. Failed receipts carry `USAGE_UNCONFIRMED`; zero recorded tokens on that row means no confirmed amount. Do not automatically expire a current-period hold or count it as actual consumption.

For live acceptance, provide the same base64-encoded 32-byte `CREDENTIAL_ENCRYPTION_KEY` to the API and worker through the local ignored environment file or deployment secret manager. In the tenant dashboard at `/dashboard/providers`, save separate chat and embedding configurations with valid keys and model IDs. Keep this encryption key stable for existing encrypted records.

[Backup and isolated restore procedures](docs/recovery.md)

[Health probes, worker monitoring and HTTP limits](docs/monitoring.md)

[Production role configuration, release and rollback](docs/release.md)
