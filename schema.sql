CREATE TABLE app.records (
  id text NOT NULL,
  kind text NOT NULL,
  revision bigint NOT NULL,
  payload jsonb NOT NULL,
  updated_at timestamptz NOT NULL,
  expires_at timestamptz,
  PRIMARY KEY (kind, id)
);

CREATE INDEX records_expiry_idx ON app.records (expires_at);
CREATE INDEX records_kind_updated_idx ON app.records (kind, updated_at);
