BEGIN;
CREATE UNIQUE INDEX one_inflight_per_appointment ON verifications(organization_id,appointment_id) WHERE status IN ('QUEUED','PROCESSING');
CREATE TABLE verification_reviews(organization_id uuid NOT NULL, verification_id uuid NOT NULL, actor_id uuid NOT NULL REFERENCES users(id), decision text NOT NULL CHECK(decision IN ('ACKNOWLEDGED','FOLLOW_UP_REQUIRED')), note text NOT NULL CHECK(length(note) BETWEEN 1 AND 500), created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(organization_id,verification_id), FOREIGN KEY(organization_id,verification_id) REFERENCES verifications(organization_id,id));
ALTER TABLE verification_reviews ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON verification_reviews TO clearcheck_api USING (organization_id=nullif(current_setting('app.organization_id',true),'')::uuid) WITH CHECK (organization_id=nullif(current_setting('app.organization_id',true),'')::uuid);
GRANT SELECT,INSERT ON verification_reviews TO clearcheck_api;
COMMIT;
