# Operating the API and document workers

Probe the Node API origin directly. The Next.js dashboard and its tenant proxy are separate services. Use HTTPS for operational requests carrying a session. Scrape using an existing authenticated Super Admin session from a protected collector. Keep session material in a secret store and out of probe URLs, shell histories and logs.

| GET path                         | Expected result                                                                                                                    | Operational use                                                                                                                                     |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| /health/live                     | 200 with {"status":"ok"} while the process handles HTTP                                                                            | Process liveness. A database outage alone should not restart the API.                                                                               |
| /health/ready                    | 200 with {"status":"ok"} after PostgreSQL SELECT 1 and Redis PING succeed, otherwise 503 with {"status":"unavailable"}             | Traffic admission. Concurrent probes share dependency work. An absent queue URL makes the API unready.                                              |
| /v1/admin/operations?tenant=UUID | 200 with queue and documents aggregates, 403 without Super Admin authorization, 400 for an invalid UUID, 503 when collection fails | Poll once per monitored tenant. Queue metrics are shared across the queue; count them once. Document metrics use the supplied tenant scope and RLS. |

The public probes take no credentials and return no topology, document metadata, keys or error text. A healthy readiness result does not imply a worker is running. A collector must treat stale samples, timeouts, 403s and 503s as collection failures rather than zero counts. A tenant UUID should come from the admin tenant directory.

## Configuration and alerts

| Variable            |  Default | Meaning                                                                                                        |
| ------------------- | -------: | -------------------------------------------------------------------------------------------------------------- |
| HEALTH_TIMEOUT_MS   |     2000 | Dependency probe deadline                                                                                      |
| WORKER_HEARTBEAT_MS |     5000 | Interval between worker lease renewals                                                                         |
| WORKER_STALE_MS     |    20000 | Lease lifetime, at least twice the renewal interval                                                            |
| QUEUE_WAIT_ALERT_MS |   120000 | Alert threshold for the age of the job at the head of the FIFO waiting queue                                   |
| DOCUMENT_STALE_MS   |   900000 | Time since the last recorded document transition                                                               |
| HTTP_BODY_BYTES     | 11534336 | Maximum complete HTTP body, including multipart framing. Allows the existing 10 MiB document limit.            |
| HTTP_RECEIVE_MS     |    60000 | Request-body deadline. Header timeout is capped at 15 seconds.                                                 |
| HTTP_PROCESS_MS     |    90000 | Handler and response-stream deadline; also the API pool's PostgreSQL statement and idle-in-transaction timeout |

Use the same heartbeat settings on all workers. Configure the API thresholds according to normal upload speeds, provider latency and processing times. All durations are positive integer milliseconds.

- Poll liveness and readiness approximately every 10 seconds. Alert on sustained failure across multiple polls. Check service reachability, pool exhaustion and Redis latency before considering restarts.
- Alert when `queue.workers` falls below the intended replica count beyond the stale window. Each running, connected worker owns a unique lease timed by Redis. Graceful shutdown withdraws the lease as draining begins. A crash, partition, or event-loop stall expires it. Redis must be reachable to observe removal. A live lease measures worker availability, not the progress of a particular job.
- Alert on sustained `waitingOverThreshold`, growing `waiting`, or increases in `failedJobsTotal`. `oldestWaitingMs` uses the waiting head's original enqueue timestamp, including time spent on prior attempts. Delayed backoffs and active jobs are outside this FIFO sample. Producers and the API need synchronized clocks. BullMQ records terminal failure counts even for removed failed jobs; history starts when instrumented workers run and can reset if queue metadata is lost.
- Alert on `documents.stuck` or `documents.overdue_queued` across consecutive polls. Inspect the tenant's authorized document view, worker capacity, storage reads and provider health. `documents.failed` counts currently failed documents. A long healthy embedding call can exceed the stale threshold. Confirm the failure before using the existing retry workflow. Scraping never schedules work or edits document state.
- Aggregate structured stdout/stderr by severity, event, route group, HTTP status and latency. Correlate an incident with the API-generated `X-Request-Id`. Keep request IDs out of metric labels. Investigate 413 (body limit), 408 (receive deadline), 504 (processing deadline) and repeated 5xx separately. A client disconnect is logged as 499 when detected. The API omits raw URLs, payloads, headers, exception messages and stacks. Only allowlisted diagnostic codes enter logs.
- A timeout or disconnect does not prove that a write failed. Check its persisted state before retrying. The API stops starting provider calls on an aborted request and lets an already-dispatched call reconcile its real receipt. An ambiguous upstream charge still follows the existing protected reservation procedure in the README. Never release that hold merely because an HTTP socket closed.
- Monitor the web origin separately using a public page such as /login. The web tenant proxy forwards multipart bodies and upstream responses as streams. Align ingress body and timeout settings with the API and enforce client IP/header trust at your existing edge. This change installs no proxy policy, metrics collector, log shipper, paging rule, or retention policy. Verify private collector access, alert routing, and incident ownership in each deployment.

### Webhook backlog

Poll the existing Super Admin operations endpoint for each tenant. Alert on webhooks.alert when a dead letter exists or an enabled subscription is past its scheduled attempt or lease deadline by WEBHOOK_OVERDUE_MS (default 300000). Paused subscriptions count separately. Counts cover the full unresolved backlog. Check the event scheduler, subscription ownership, receiver health and signing key version before replay. Delivery is at least once. No receiver URLs, keys, messages or tenant data are needed in alerts. Configure notification routing separately.

### Scheduled passes

Review infrastructure/scheduling/rag-events.service and rag-events.timer alongside the workflow units. Use only one supervisor per job. Provision /etc/rag/events.env as a root-only worker environment including the original encryption key. Verify the runtime user, pnpm path and working directory before enabling. The first event pass is scheduled 45 seconds after boot and subsequent passes 10 seconds after completion. Do not install both a timer and a second scheduler for the same task.

The events.tick and workflows.tick summaries count successful and failed tenant visits, including idle visits. A failed visit does not stop subsequent tenants. Alert on exit code 1, failed visits, missing summaries or timer overruns. A completed visit can still record a failed HTTP attempt or a failed workflow. Inspect delivery alerts and run history separately. Retry via the normal timer after resolving the cause. No automatic replay of ambiguous provider calls.
