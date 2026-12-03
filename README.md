# LeadSense CRM

This branch implements the architecture in the LeadSense FYP proposal PDF. Next.js and TypeScript serve the CRM. FastAPI handles authentication, workspace-scoped business endpoints, and signed lead intake. PostgreSQL stores CRM records and pgvector knowledge embeddings. Redis brokers Celery jobs and enforces login attempt limits. No data or credentials are seeded.

## CRM

- Overview includes Daily, Weekly, Monthly and Yearly lead totals, scored attention items, revenue, active leads, conversion and pipeline value.
- Staff can edit leads, record first responses, inspect duplicate groups, update profile pictures and change passwords.
- Admin reports cover 24- and 48-hour response times, lead sources and a stage-weighted 30-day forecast. Administrators also manage team accounts, scoring weights and approved knowledge articles.
- A standalone Pipeline view is intentionally absent. Current active values and conversion are grouped by intake month. Revenue uses the close month. Historical chart buckets show current deal state and are not point-in-time snapshots.
- Changing the scoring weights affects newly created and edited leads. An optional trusted scikit-learn model blends a trained intent score with workspace rules.

## Start the stack

Use Linux Docker and Compose on a private VPS or equivalent container host. The supplied Compose file starts Caddy, Next.js, FastAPI, PostgreSQL with pgvector, Redis, a Celery worker and a Celery scheduler. Only the HTTPS reverse proxy is published. The PostgreSQL runtime role has table access without database ownership or extension privileges. Migration runs separately.

1. Copy `.env.example` to `.env`. Put it in a restricted, untracked file on the host. Create different random passwords for the PostgreSQL owner and app user. Set `MIGRATION_DATABASE_URL` to the owner URL and `DATABASE_URL` to the app user URL. Use `postgres` as the internal host and URL-encode credentials in both URLs. Set `PUBLIC_DOMAIN` and `APP_ORIGIN` to the same staging hostname. Enable the provider integrations only after a separate smoke check with authorized test contacts.
2. Start services with `docker compose up -d --build`. Check `docker compose ps` and verify `GET /api/health` over HTTPS. Keep the current production DNS unchanged during staging.
3. Run `docker compose exec api python -m api.bootstrap --admin-email ADMIN_EMAIL --tenant WORKSPACE_NAME`. Set a unique password at the hidden prompts. Transfer it through a password manager. This creates an empty workspace and prints its identifier. Set `CRM_INGEST_TENANT` to that identifier only if enabling incoming integrations.
4. Configure a restricted firewall, encrypted off-host PostgreSQL backups and restore testing. Monitor API health, worker heartbeats, queue depth and jobs in review. Keep application secrets in server configuration. Only route production traffic after verifying HTTPS, backup recovery, credentials, live provider connections and data reconciliation. Set `PUBLIC_DOMAIN` and `APP_ORIGIN` to the production hostname at cutover.

For package-level checks run `npm ci && npm run build` and `python -m pip install -r requirements.txt pytest`, then `python -m pytest -q`. The integration test requires disposable PostgreSQL with pgvector and Redis instances. Set their URLs and `CRM_TEST_EPHEMERAL=1`. GitHub verification provisions both services.

## Lead intake and engagement

Meta subscribes to `https://HOST/api/integrations/meta`. Configure the app secret, verify token, subscribed Page ID, Page token and Graph API version. The handler accepts only signed events for the configured account. An outbox in PostgreSQL deduplicates events before the Celery worker retrieves lead details. Optional authenticated imports use `POST /api/ingest` and a stable source and external ID for safe repeat delivery.

Configure the LLM key and model names to index approved workspace knowledge and generate staff-review drafts. Only the current workspace's indexed articles are searched. Drafts do not deliver messages. A staff member records channel-specific consent and explicitly queues outreach. The worker tries an approved WhatsApp template first, then consented SMS or email when a channel is unavailable or definitively rejects the send. Uncertain outcomes require review before a manual retry. Signed WhatsApp inbound text is attached to an unambiguous matching contact. Recognized opt-out text revokes WhatsApp consent for that number. The SMS and email provider accounts need their own configured opt-out handling before those channels are enabled.

Optional CAPI delivery is explicitly queued by an administrator for a consented, confirmed sale and uses a stable event ID. The provider keys and settings in `.env.example` are intentionally blank. Respect platform-approved messaging templates, permissions and applicable consent policies. Configure Meta, WhatsApp, Twilio and Resend test credentials separately from live credentials. Real response-latency and qualification targets need provider measurements and labeled records before they can be reported.

Use `python scoring/model.py train LABELS.csv MODEL_OUTPUT` to create a model and holdout evaluation. Required binary CSV fields are `has_email,has_phone,has_value,has_close_date,is_qualified,is_genuine,has_intent`. Load only your own trusted model artifact via `CRM_MODEL_PATH` mounted read-only where needed. The baseline rules work without it.

## Cutover from the existing demo

The old app stores leads separately in each browser. Export real records from all the active browsers. Preserve the encrypted originals and remove seeded examples from each reviewed copy. Prepare a JSON array using a stable `externalId`, `name`, `source`, `stage` and offset-aware `createdAt`. Optional values include `email`, `phone`, `value`, `expectedClose`, `closedAt` and `notes`. Confirm dates and stages with the CRM owner. The import validates all records before writing, runs in a transaction and skips existing source/ID pairs.

- Validate with `python -m api.import_leads reviewed.json --tenant WORKSPACE_ID`.
- Add `--apply` on the staged PostgreSQL deployment, then reconcile counts.
- Keep the original site and data available for rollback while DNS propagates. Disable legacy data entry during the final export and cutover window.

Hostinger Business shared hosting runs Node.js applications, but this full stack needs a separate Linux VPS or independently hosted FastAPI, PostgreSQL, Redis and Celery services. No production provisioning, Domain Name System changes or paid plan purchases are performed by this branch.

