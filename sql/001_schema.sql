BEGIN;
CREATE TABLE organizations(id uuid PRIMARY KEY, name text NOT NULL, npi text NOT NULL CHECK(npi ~ '^[0-9]{10}$'));
CREATE TABLE patients(organization_id uuid REFERENCES organizations(id), id uuid NOT NULL, first_name text NOT NULL, last_name text NOT NULL, dob date NOT NULL, PRIMARY KEY(organization_id,id));
CREATE TABLE policies(organization_id uuid NOT NULL, id uuid NOT NULL, patient_id uuid NOT NULL, payer_id text NOT NULL, member_id text NOT NULL, PRIMARY KEY(organization_id,id), UNIQUE(organization_id,id,patient_id), FOREIGN KEY(organization_id,patient_id) REFERENCES patients(organization_id,id));
CREATE TABLE appointments(organization_id uuid NOT NULL, id uuid NOT NULL, patient_id uuid NOT NULL, policy_id uuid NOT NULL, starts_at timestamptz NOT NULL, PRIMARY KEY(organization_id,id), FOREIGN KEY(organization_id,policy_id,patient_id) REFERENCES policies(organization_id,id,patient_id));
CREATE TYPE verification_status AS ENUM ('QUEUED','PROCESSING','COMPLETED','FAILED','NEEDS_REVIEW');
CREATE TABLE verifications(
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, appointment_id uuid NOT NULL,
 idempotency_key text NOT NULL, request_hash text NOT NULL, request_snapshot jsonb NOT NULL,
 status verification_status NOT NULL DEFAULT 'QUEUED', result jsonb, provider_id text, error_code text,
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts >= 0), available_at timestamptz NOT NULL DEFAULT now(),
 lease_token uuid, lease_until timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(organization_id,idempotency_key), UNIQUE(organization_id,id),
 FOREIGN KEY(organization_id,appointment_id) REFERENCES appointments(organization_id,id),
 CHECK ((status='PROCESSING') = (lease_token IS NOT NULL AND lease_until IS NOT NULL)),
 CHECK ((status='COMPLETED') = (result IS NOT NULL)));
CREATE INDEX verification_queue ON verifications(available_at,created_at) WHERE status='QUEUED';
CREATE INDEX verification_lease ON verifications(lease_until) WHERE status='PROCESSING';
CREATE INDEX verification_history ON verifications(organization_id,appointment_id,created_at DESC);
CREATE TABLE audit_events(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, organization_id uuid NOT NULL, verification_id uuid NOT NULL, event text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(organization_id,verification_id) REFERENCES verifications(organization_id,id));
CREATE INDEX audit_history ON audit_events(organization_id,verification_id,id);
COMMIT;
