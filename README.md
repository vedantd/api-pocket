# ClearCheck

A multi-tenant, synthetic-data-only clinic eligibility workspace. Independent portfolio project, not affiliated with Pocket or Stedi. It covers one vertical slice: patient insurance eligibility before an appointment. No claims, billing, EHR integration, or prior authorization submission.

## Quick start (Docker Desktop)

```bash
cp .env.example .env
docker compose up --build
```

Open http://localhost:3000. API reference: http://localhost:3000/docs. Use the demo account buttons or sign in with the following credentials. All use `DemoAccess!2026`.

| Account | Harbor Rehab | Summit Rehab |
|---|---|---|
| alex@demo.clearcheck.local | OWNER | VIEWER |
| sam@demo.clearcheck.local | STAFF | none |
| jordan@demo.clearcheck.local | none | OWNER |

You can also create an isolated synthetic clinic, invite a member by one-time code, accept the invitation, change a non-owner's role, or remove their membership. No email service is configured. Existing invitees must supply their own account password to redeem an invitation; an invitation cannot reset an existing account's credentials.

### Stedi integration (test only)

1. Generate a **test** key using the Stedi portal's Test mode. Do not use a production key or paste it into chat.
2. Set `STEDI_MODE=stedi-test` and `STEDI_TEST_API_KEY=...` in `.env` (gitignored).
3. Run `docker compose up -d --force-recreate api worker`.
4. Sign in as Alex, select Harbor Rehab, open the seeded **Jane Doe / Humana** appointment and choose the active scenario. This adapter is intentionally allowlisted to the exact published Humana sample identifiers and STC 30; other patients/scenarios are rejected locally. The example is based on the API reference; verify the fixture in your Stedi test account. The live call has not been exercised by this authoring environment.

The worker alone receives the key. The rest of the UI and API work without credentials in default mock mode. To return to mock mode, edit `.env` and recreate both services. Do not use real PHI even in local mock mode.

Stedi references: [API reference](https://www.stedi.com/docs/healthcare/api-reference/post-eligibility-check), [test requests](https://www.stedi.com/docs/healthcare/api-reference/mock-requests-eligibility-checks), [response interpretation](https://www.stedi.com/docs/healthcare/eligibility-active-coverage-benefits).

## Product walkthrough (5–7 minutes)

1. Alex logs in to Harbor. Open the appointment worklist and run an active check. Show the result, scoped benefits, provider reference, audit timeline and the persistent history.
2. Run the temporary failure scenario on another appointment. Show retry and the attempt count. Run the uncertain-outcome scenario to show manual review instead of blind replay. Record a review note; it never overrides the payer's coverage response.
3. Switch to Summit. Alex can view but not submit a verification. Sign in as Sam and demonstrate that Summit is not available at all, including by crafted API requests.
4. Add a synthetic patient and policy, then schedule a visit. Show automatic worklist visibility.
5. Invite a user as a viewer, redeem in a private browser, then change the role or remove access. Show the clinic activity log.

## Architecture

```mermaid
flowchart TD
  Browser -->|HttpOnly session cookie + organization header| API[NestJS API]
  API --> Guard[Session lookup + membership + RBAC]
  Guard --> DB[(PostgreSQL: RLS / foreign keys / durable queue)]
  Worker[Independent worker process] -->|claim with SKIP LOCKED| DB
  Worker --> Adapter[Eligibility provider interface]
  Adapter --> Mock[Local mock]
  Adapter --> Stedi[Stedi test API]
  Worker -->|fenced completion + audit transaction| DB
  Browser -->|poll result| API
```

NestJS controllers use DTO validation and separate identity, workspace and eligibility services. The provider adapter has no dependency on Nest or PostgreSQL. The UI uses a dependency-free same-origin HTML/CSS/JavaScript client to keep deployment and local review small; no React/Next build is required. `src/main.ts` is a compact composition root; as features expand, extract identity, workspace and eligibility into distinct Nest modules.

### Data model

- `users` ↔ `organizations` through `memberships` (per-organization role).
- `sessions` stores only hashes of opaque, random session tokens with 8-hour expiration; `invitations` stores one-time token hashes.
- `patients` → `policies` → `appointments` use composite tenant-aware foreign keys. An appointment references a policy belonging to that same patient and clinic.
- `verifications` stores immutable request snapshot, request key/hash, status, attempts, lease, normalized result and provider reference. An in-flight verification is its own durable job; no separate dual-write queue problem.
- `audit_events`, `workspace_events` and `verification_reviews` record changes separately from payer outcomes.

### Authorization and isolation

| Action | Owner | Admin | Staff | Viewer |
|---|---|---|---|---|
| Read patients/appointments/results | yes | yes | yes | yes |
| Create patients/appointments/checks and review | yes | yes | yes | no |
| Read team / activity | yes | yes | no | no |
| Invite staff/viewer | yes | yes | no | no |
| Invite admin / modify non-owner membership | yes | no | no | no |

The tenant is resolved on every request by verifying the authenticated user's membership, never trusting the organization header alone. The API connects as a non-owner role subject to row-level security on clinical tables. `set_config(..., true)` applies a tenant context only within the transaction, which avoids leaking tenant state across pooled connections. Auth/membership tables are deliberately accessed via explicit membership queries instead of tenant RLS. The worker uses a separate cross-tenant role with grants limited to the queue and its audit events. No superuser runtime connection. Parameterized SQL, scrypt hashes, hashed session tokens, SameSite=Strict and HttpOnly cookies, login throttling, anti-CSRF custom header (no cross-origin CORS) and no request-body logs. Local HTTP only; production requires TLS and secure cookies.

### Reliability

- HTTP 202 acknowledges durable persistence; an external call does not hold a database transaction open.
- `UNIQUE(organization_id,idempotency_key)` and request hash ensure concurrent identical requests return the same verification ID; conflicting bodies produce 409. A partial unique index limits in-flight work per appointment, even with different keys.
- `FOR UPDATE SKIP LOCKED` supports multiple workers. A lease token and expiration fence completion. Expired jobs move to manual review because an external call may already have happened.
- Known synthetic retryable errors back off; unknown external outcomes do not automatically replay. This is **not exactly-once execution** against Stedi. Reconciliation or vendor-supported idempotency is needed before safely replaying ambiguous requests.
- Result + status + event commit atomically. Coverage ACTIVE/INACTIVE/UNKNOWN is distinct from execution status. Benefit amounts retain plan, service, period and network scope; do not infer provider participation, therapy coverage or exact patient liability.

## API examples

```bash
curl -c cookies.txt -X POST http://localhost:3000/api/v1/auth/login \
  -H 'Content-Type: application/json' -H 'X-ClearCheck-Client: 1' \
  -d '{"email":"alex@demo.clearcheck.local","password":"DemoAccess!2026"}'

curl -b cookies.txt http://localhost:3000/api/v1/appointments \
  -H 'X-Organization-Id: 10000000-0000-4000-8000-000000000001'

curl -b cookies.txt -X POST http://localhost:3000/api/v1/verifications \
  -H 'Content-Type: application/json' -H 'X-ClearCheck-Client: 1' \
  -H 'X-Organization-Id: 10000000-0000-4000-8000-000000000001' \
  -H 'Idempotency-Key: demo-check-001' \
  -d '{"appointmentId":"40000000-0000-4000-8000-000000000001","scenario":"active"}'
```

Use the returned ID for `GET /api/v1/verifications/:id`. Swagger documents the API; for write operations, curl or the UI is simplest because Swagger's try-it-out may not set the anti-CSRF header automatically. Delete local `cookies.txt` after use.

## Verification / test instructions

```bash
npm install
npm test
# With Docker stack running in default mock mode:
npm run test:e2e
# Optional concurrent workers:
docker compose up -d --scale worker=2
```

Unit suite covers normalization, uncertain vs retryable errors and benefit scope. E2E checks authentication, unauthorized tenant selection, read-only access, CSRF, patient and appointment creation, simultaneous idempotency keys, cross-tenant object IDs, retry completion, manual review and session revocation. It creates synthetic test rows. Use a fresh database if rerunning a clean demo (`docker compose down -v` permanently deletes local demo data; only do this when intended).

### Database fault tests

The CI workflow stops the background worker after HTTP integration tests and runs the database fault suite against a disposable local PostgreSQL instance using the actual restricted API and worker roles. It checks fail-closed RLS, connection reuse after rollback, cross-tenant writes and references, the partial unique index, concurrent job claims, and stale-worker completion after lease recovery. Run only in a fresh synthetic mock-mode environment with an empty in-flight queue:

```bash
npm test
docker compose stop worker
TEST_API_DATABASE_URL=postgres://clearcheck_api:local_api_only@127.0.0.1:5432/clearcheck \
TEST_WORKER_DATABASE_URL=postgres://clearcheck_worker:local_worker_only@127.0.0.1:5432/clearcheck \
npm run test:db
docker compose start worker
```

The fault suite deliberately mutates synthetic verification state; do not run it against a shared or production database.

**Initial CI validation:** The first feature commit passed the full NestJS build, Docker/PostgreSQL startup and HTTP integration tests in GitHub Actions. Live Stedi and browser smoke tests remain outstanding.

**Authoring validation:** TypeScript files were transpiled using the available compiler, frontend JS and test scripts passed syntax checks, and five provider unit tests passed. Full dependency installation was blocked by npm registry access, and Docker/Postgres were unavailable here. These checks were initially unverified locally; see CI validation above for the subsequently verified build and integration checks. There is no generated package lock yet; generate and commit it before switching Docker/CI to `npm ci`.

## Production boundaries and deliberate scope

This is a substantial prototype, not a production healthcare system or HIPAA-compliant deployment. Demo credentials, local database passwords and unrestricted synthetic registration are only for loopback use. Before processing real data: replace local account onboarding with verified identity/SSO/MFA and password recovery; add email verification, invite revocation, account/session management and abuse controls; implement TLS, secret management, encryption at rest, PHI-safe observability, access audit for reads, retention/deletion, backup/restore, disaster recovery and incident response; execute appropriate BAAs, provider permission and security review. Add migration runner, locked dependencies and dependency scans, automated browser tests and real vendor contract tests. The current application uses bounded list queries, not full server-side pagination. The test adapter only checks STC 30; real rehabilitation workflows require date-of-service and service-specific benefits, patient/dependent relationships, authorization/referral checks and network confirmation. The worklist is appointment-based but the outbound check is general plan coverage at query time, not a future-date coverage guarantee. The worker readiness is not yet exposed to the API health endpoint. No claim of deployment or production certification is made.
