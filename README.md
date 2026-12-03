# LeadSense CRM

A React and TypeScript frontend backed by Node.js, Express and MongoDB. Authentication, profiles, leads, and sessions are stored on the server. New databases begin empty. No credentials or demo records ship with this app.

## Run the app

Use Node.js 22.12 or newer, npm and a MongoDB deployment with TLS and backups. Copy `.env.example` into a local, ignored file for development and set the actual values using your process manager or secret store in production.

- Set `MONGODB_URI` with a database-scoped user and `APP_ORIGIN` to the public HTTPS origin. For local development use `http://localhost:3000`.
- Run `npm ci`, `npm test` and `npm run build`.
- Set `CRM_ADMIN_EMAIL` and a unique, generated `CRM_ADMIN_PASSWORD` in the environment for a single bootstrap invocation. Run `npm run bootstrap`, transfer the initial password using a password manager, and remove both bootstrap variables. Rerunning bootstrap keeps the existing account.
- Start the application with `npm start`. A successful `GET /api/health` verifies database connectivity. Confirm sign-in and persistence with the intended production database before switching traffic.

## Workflow and metrics

Total Leads uses the selected calendar period and the configured business time zone. Weeks begin on Monday. The overview shows the 15 highest-scored open leads. Charts cover six calendar months. Active leads, conversion and pipeline value are grouped by intake month using their current state. Revenue is the value of currently won deals grouped by close month. Conversion is won divided by closed. The sales forecast weights dated opportunities by stage over the next 30 days.

The team report attributes a recorded first response to the responding member. Outstanding leads are attributed to their current assignee. The 24-hour and 48-hour thresholds are cumulative and run from lead creation. Staff record first responses explicitly in the lead editor. Duplicate groups use matching normalized email addresses or phone numbers and preserve each record.

## Provider integrations

Point a trusted n8n workflow at `POST /api/ingest` and set the same high-entropy bearer token in n8n and `CRM_INGEST_KEY`. Set `CRM_INGEST_TENANT` to the target tenant ID from the bootstrap user's database record. The workflow must supply a stable source and external identifier. Repeat deliveries for the same tenant, source and identifier are idempotent.

The ingestion payload accepts `externalId`, `name`, `source`, and optional `email`, `phone`, `value`, `expectedClose`, `notes` and `modelScore` (0–100). Use provider-approved, authenticated workflows for Meta lead retrieval, the restricted Google Sheets audit, WhatsApp outreach and CAPI. Live provider connections require account credentials, permissions, applicable consent, and testing. Never copy lead records or secrets into Git.

The Python scoring tool trains scikit-learn models using an authorized labeled CSV. Install its dependencies with `python -m pip install -r scoring/requirements.txt`. The CSV must contain `has_email,has_phone,has_value,has_close_date,is_qualified,is_genuine,has_intent` as binary columns. Run `python scoring/model.py train LABELS.csv MODEL_OUTPUT` to create models, held-out metrics, confusion matrices and ROC curves. Score a JSON object carrying the five input features using `python scoring/model.py score MODEL_OUTPUT/scoring.joblib INPUT.json`. Load only a model produced by your own training run. A trusted workflow can pass `modelScore` into ingestion. Rule-based priority remains available without the model.

## Production cutover

The previous static deployment stores records in each browser. Export real records from each active browser before replacing the old deployment. Keep an encrypted backup, review the exports for seeded examples, and reconcile imported record counts on staging. The new app starts with an empty database to avoid mixing examples with production data. For an operator-reviewed import, prepare a JSON array with `externalId`, `name`, `source`, `stage` and an ISO 8601 `createdAt` including its UTC offset. Optional fields are `email`, `phone` (international digits), `value`, `notes`, `expectedClose` and `closedAt`. Map prior statuses to new, qualified, won or lost. Keep the original export for fields that have no direct equivalent. Set `CRM_IMPORT_TENANT` and run `node scripts/import-leads.mjs reviewed.json` for validation, then add `--apply` for the idempotent import. Review the import files privately.

Configure infrastructure backups, edge rate limiting, and error monitoring before accepting live traffic.

Further CRM improvements include reversible duplicate merges, an assignment and status audit trail, role-scoped exports, and SLA reminders before leads cross 24 or 48 hours.


### Direct Meta capture

For direct capture, configure the Meta variables in the example environment file and use the HTTPS callback path `/api/integrations/meta` with the Page leadgen subscription. The service verifies the subscription handshake and raw request signature, restricts the Page ID, retrieves the lead through Graph API, and writes it idempotently. Choose a supported Graph API version for your Meta app. Use one intake route per Page to avoid duplicate capture through both Meta and n8n.

See [Meta's Lead Ads retrieval guide](https://developers.facebook.com/documentation/ads-commerce/marketing-api/guides/lead-ads/retrieving) for permissions and Page access.

### n8n intake workflow

Import `integrations/n8n-intake.json` as a starting workflow. Assign a header credential to each node. The webhook credential is for trusted upstream callers. The outbound header must be `Authorization: Bearer <CRM_INGEST_KEY>`. Change the destination when testing on staging and activate it after verifying both credentials. Keep Google Sheets audit access restricted to authorized staff and configure it separately if required.
