CREATE TYPE "PaymentStatus" AS ENUM ('PENDING','QUEUED','PROCESSING','SUCCEEDED','FAILED');
CREATE TYPE "TransactionType" AS ENUM ('CREDIT','DEBIT');
CREATE TABLE users (
 id uuid PRIMARY KEY, name text NOT NULL, token_hash text NOT NULL UNIQUE,
 balance bigint NOT NULL DEFAULT 0 CHECK (balance BETWEEN 0 AND 1000000000000),
 created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE payment_requests (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON UPDATE CASCADE,
 amount bigint NOT NULL CHECK (amount BETWEEN 1 AND 1000000000000), reference text NOT NULL,
 description text NOT NULL, idempotency_key text NOT NULL, request_hash text NOT NULL,
 status "PaymentStatus" NOT NULL DEFAULT 'PENDING', attempt integer NOT NULL DEFAULT 1 CHECK (attempt BETWEEN 1 AND 4),
 failure_reason text, created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at timestamptz(3) NOT NULL, UNIQUE(user_id,idempotency_key),
 CHECK ((status = 'FAILED') = (failure_reason IS NOT NULL))
);
CREATE INDEX payment_requests_user_id_created_at_id_idx ON payment_requests(user_id,created_at,id);
CREATE INDEX payment_requests_status_updated_at_idx ON payment_requests(status,updated_at);
CREATE TABLE transactions (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON UPDATE CASCADE,
 payment_id uuid UNIQUE REFERENCES payment_requests(id) ON UPDATE CASCADE, credit_key text,
 amount bigint NOT NULL CHECK (amount BETWEEN 1 AND 1000000000000), type "TransactionType" NOT NULL,
 reference text NOT NULL, created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(user_id,credit_key),
 CHECK ((type='DEBIT' AND payment_id IS NOT NULL AND credit_key IS NULL) OR
        (type='CREDIT' AND payment_id IS NULL AND credit_key IS NOT NULL))
);
CREATE INDEX transactions_user_id_created_at_id_idx ON transactions(user_id,created_at,id);
CREATE INDEX transactions_created_at_type_idx ON transactions(created_at,type);
CREATE TABLE payment_events (
 id bigserial PRIMARY KEY, payment_id uuid NOT NULL REFERENCES payment_requests(id) ON UPDATE CASCADE,
 type text NOT NULL, attempt integer NOT NULL CHECK (attempt BETWEEN 1 AND 4), reason text,
 created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX payment_events_payment_id_id_idx ON payment_events(payment_id,id);
CREATE TABLE outbox (
 id uuid PRIMARY KEY, payment_id uuid NOT NULL REFERENCES payment_requests(id) ON UPDATE CASCADE,
 attempt integer NOT NULL CHECK (attempt BETWEEN 1 AND 4), available_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 published_at timestamptz(3), UNIQUE(payment_id,attempt)
);
CREATE INDEX outbox_published_at_available_at_idx ON outbox(published_at,available_at);
