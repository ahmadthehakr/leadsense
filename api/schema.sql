CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS tenants (
  id uuid PRIMARY KEY, name text NOT NULL, sop jsonb NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id), name text NOT NULL,
  email text NOT NULL UNIQUE, password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('staff','admin','super-admin')),
  avatar bytea, avatar_type text, UNIQUE (tenant_id,id)
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash bytea PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS session_expiry ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
CREATE TABLE IF NOT EXISTS leads (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id), name text NOT NULL,
  email text NOT NULL DEFAULT '', phone text NOT NULL DEFAULT '', source text NOT NULL,
  value numeric(15,2) NOT NULL CHECK (value >= 0), stage text NOT NULL CHECK (stage IN ('new','qualified','won','lost')),
  expected_close date, assignee uuid, notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), closed_at timestamptz,
  version integer NOT NULL DEFAULT 0, first_response_at timestamptz, first_response_by uuid,
  external_id text, score integer NOT NULL CHECK (score BETWEEN 0 AND 100),
  reasons jsonb NOT NULL, model_score integer,
  FOREIGN KEY (tenant_id,assignee) REFERENCES users(tenant_id,id),
  FOREIGN KEY (tenant_id,first_response_by) REFERENCES users(tenant_id,id),
  UNIQUE (tenant_id, source, external_id), UNIQUE (tenant_id,id)
);
CREATE INDEX IF NOT EXISTS lead_intake ON leads(tenant_id,created_at DESC,id);
CREATE INDEX IF NOT EXISTS lead_email ON leads(tenant_id,email) WHERE email <> '';
CREATE INDEX IF NOT EXISTS lead_phone ON leads(tenant_id,phone) WHERE phone <> '';
CREATE TABLE IF NOT EXISTS knowledge (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id),
  title text NOT NULL, content text NOT NULL, embedding vector(1536) NOT NULL
);
CREATE INDEX IF NOT EXISTS knowledge_tenant ON knowledge(tenant_id);
CREATE TABLE IF NOT EXISTS jobs (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id), kind text NOT NULL,
  dedupe_key text NOT NULL, payload jsonb NOT NULL, status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0, run_after timestamptz NOT NULL DEFAULT now(),
  error text, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id,kind,dedupe_key)
);
CREATE INDEX IF NOT EXISTS pending_jobs ON jobs(run_after) WHERE status IN ('pending','processing');

CREATE TABLE IF NOT EXISTS conversations (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, lead_id uuid NOT NULL,
  channel text NOT NULL, direction text NOT NULL CHECK (direction IN ('inbound','outbound','draft')),
  body text NOT NULL, provider_id text, created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, lead_id) REFERENCES leads(tenant_id,id),
  UNIQUE(tenant_id,channel,provider_id)
);
CREATE INDEX IF NOT EXISTS conversation_lead ON conversations(tenant_id,lead_id,created_at);


ALTER TABLE leads ADD COLUMN IF NOT EXISTS consent jsonb NOT NULL DEFAULT '{}';
ALTER TABLE leads ADD COLUMN IF NOT EXISTS conversation_signal boolean NOT NULL DEFAULT false;
