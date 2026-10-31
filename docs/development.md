# Development guide

## Current state

This is a Phase 1 planning repository. Tooling and runnable services will be introduced in Phase 2, alongside a pinned Node.js/package-manager version and reproducible local service configuration.

## Planned environment variables

No variable has a value in this repository. Store real values in an untracked environment/secret manager, never in source control.

| Variable                           | Used by                    | Purpose                                                                               |
| ---------------------------------- | -------------------------- | ------------------------------------------------------------------------------------- |
| `DATABASE_URL`                     | API, worker, migrations    | PostgreSQL connection with pgvector enabled.                                          |
| `SESSION_SECRET`                   | API, web                   | High-entropy session signing/encryption secret.                                       |
| `APP_BASE_URL`                     | Web, API                   | Canonical dashboard URL.                                                              |
| `API_BASE_URL`                     | Web, widget                | Canonical API URL.                                                                    |
| `OBJECT_STORAGE_ENDPOINT`          | API, worker                | Private document object-storage endpoint.                                             |
| `OBJECT_STORAGE_BUCKET`            | API, worker                | Private document bucket/container.                                                    |
| `OBJECT_STORAGE_ACCESS_KEY`        | API, worker                | Storage access credential.                                                            |
| `OBJECT_STORAGE_SECRET_KEY`        | API, worker                | Storage secret credential.                                                            |
| `QUEUE_URL`                        | API, worker                | Durable job queue connection.                                                         |
| `KMS_KEY_ID`                       | API, worker                | Managed key identifier for envelope encryption.                                       |
| `KMS_REGION`                       | API, worker                | KMS region/configuration selector.                                                    |
| `RATE_LIMIT_STORE_URL`             | API                        | Shared rate-limit store connection.                                                   |
| `LOG_LEVEL`                        | All services               | Non-sensitive structured-log verbosity.                                               |
| `CONTROL_PLANE_URL`                | Dedicated deployment agent | Authenticated central management endpoint; used only by an outbound agent connection. |
| `DEPLOYMENT_ID`                    | Dedicated deployment agent | Non-secret immutable registration identifier for this dedicated environment.          |
| `DEPLOYMENT_AGENT_CERT_PATH`       | Dedicated deployment agent | Rotated client certificate for mutual TLS.                                            |
| `DEPLOYMENT_AGENT_KEY_PATH`        | Dedicated deployment agent | Private key path for the deployment agent workload identity.                          |
| `CONTROL_PLANE_CA_PATH`            | Dedicated deployment agent | Trust anchor for the central management service.                                      |
| `ARTIFACT_SIGNING_PUBLIC_KEY_PATH` | Dedicated deployment agent | Public key used to verify signed application artifacts and upgrade commands.          |

Chat-model and embedding-model provider credentials are independent tenant-managed encrypted records, not global deployment variables. A deployment may use a provider key only for controlled health checks if documented explicitly; it must never be embedded in the web app or widget. Usage storage will retain chat and embedding requests separately, including failed provider requests and estimated costs.

## Dedicated deployment management

Dedicated deployments run the same versioned application artifacts and compatible forward database migrations as shared managed deployments. Their outbound-only agent uses mutual TLS and a deployment-bound identity to obtain signed, allowlisted instructions from the central control plane. It can report authenticated health/deployment status, retrieve versioned configuration, and perform verified upgrades. It cannot accept arbitrary shell commands, transmit tenant data, or export plaintext secrets. Configuration values are schema-validated; local secret references are resolved in the dedicated environment. Every management action is audited.

## Planned verification commands

After workspace initialization, the root scripts will provide lint, type-check, unit, integration, migration, widget, and Playwright test commands. Exact commands are intentionally deferred until the package manager and test stack are committed in Phase 2.

## Operations documentation to add

- Shared managed deployment and dedicated deployment/upgrade/rollback runbooks using the same application codebase and compatible migration policy.
- Tenant deletion, data retention/hold, backup restoration, retention, and restoration-drill procedure.
- Secret rotation, incident response, and access-review procedures.
- Production monitoring, alerting, and release checklist.
