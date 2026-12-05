# Tea Time Field Assist: admin app

Next.js 15 (App Router, React 19, strict TypeScript) admin dashboard for Tea Time Field Assist (employees, routes, visits, daily reports, analytics). This repo also owns `supabase/`. The officer-facing app lives in the separate field repo.

## Setup

1. Use Node 22 and pnpm 9, then run `pnpm install --frozen-lockfile`.
2. Copy `.env.example` to `.env.local` and fill in the values (never commit it). `GEMINI_API_KEY` and `GEMINI_MODEL` are optional.
3. Run `pnpm dev`.
4. Checks: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm e2e`.

## SQL checks

The SQL checks (`tests/sql`, `tests/test_schema_sql.py`, `tests/test_schema_edge.py`) stay in Python: pytest plus pglast parse the real Postgres grammar, and nothing in the JavaScript ecosystem does that as well (ADR N-10). Install them with `pip install -r requirements-sql.txt` in a virtualenv, then run `pnpm sql:test` (or `python -m pytest -q`). Tests marked `live` need a Supabase project and are skipped by default.

## Database

Migrations live in `supabase/migrations/`. Apply them with the Supabase SQL editor or the Supabase CLI.

## Local demo

Fake data (South Indian names, 60 shops, 30 days of visits, pings and reports) against the in-memory fake Supabase, no cloud account needed. In the admin repo, in one PowerShell window:

```
node --conditions=react-server scripts/demo.ts
```

It prints one line to paste into a second PowerShell window (it sets the `$env:` variables and runs `pnpm dev -p 3800`), plus the login: username `meenakshi.iyer`, password `demo-admin-2026` (a fake account that exists only in the local in-memory demo; never reuse it anywhere real). Pages with data: Employees, Visits, Reports, Analytics, Routes. The data is regenerated on every start and dates are relative to today. `--port` and `--app-port` change the defaults (54399 and 3800). The keys it uses are throwaway constants for local use only.

### Loading the demo data into the dev Supabase project (DEV ONLY)

Never run this in production. The demo login above is fake and local only: it exists in the in-memory fake, never in a real project; give real dev users real passwords.

`supabase/seed/demo.sql` is not committed (it embeds phone ciphertext made with your keys and is gitignored). Generate it right before loading, from the same dataset:

1. Create the 9 users first (SQL does not create auth users): the admin with `scripts/create-admin.mjs --username meenakshi.iyer --full-name "Meenakshi Iyer"`, and the 8 officers from the Employees page with their full names. Usernames: `karthik.subramanian`, `lakshmi.narayanan`, `arjun.reddy`, `priya.venkatesh`, `suresh.nair`, `divya.krishnan`, `ravi.kumar`, `ravi.shankar`. The script looks profiles up by username and stops if one is missing; it also sets each officer's HQ and Suresh Nair to inactive.
2. With the dev project's `$env:FIELD_ASSIST_DATA_KEY` and `$env:FIELD_ASSIST_HASH_KEY` set (so the phone numbers decrypt in the dev app), run `node --conditions=react-server scripts/demo-sql.ts`. It writes `supabase/seed/demo.sql`; dates are relative to the day it is generated.
3. Paste it into the Supabase SQL editor. It is safe to re-run (`on conflict do nothing`). Photo and voice-note rows point at storage paths, but the objects are only uploaded in the local demo, so the dev pages show those as missing.

`tests/pg/test_demo_seed_live.py` generates the file in a temp dir and applies it twice to a throwaway Postgres database (`pytest tests/pg -m pglive`).

## Deploy to Cloud Run

Region `asia-south1`, scale-to-zero (`--min-instances=0`) with one instance at most (`--max-instances=1`). Replace `$PROJECT` and `$REPO` (`owner/name`).

One-time setup:

```
gcloud services enable run.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com iamcredentials.googleapis.com --project $PROJECT
gcloud artifacts repositories create fa --repository-format=docker --location=asia-south1 --project $PROJECT

# secrets (create, then add the value from stdin, never on the command line)
for s in fa-admin-supabase-url fa-admin-supabase-anon-key fa-admin-csrf-secret fa-admin-data-key fa-admin-hash-key fa-admin-supabase-service-role-key fa-admin-gemini-api-key fa-admin-gemini-model; do
  gcloud secrets create $s --replication-policy=automatic --project $PROJECT
done
printf '%s' "$VALUE" | gcloud secrets versions add fa-admin-supabase-url --data-file=- --project $PROJECT   # repeat per secret
# FIELD_ASSIST_DATA_KEY and FIELD_ASSIST_HASH_KEY must hold the SAME values as the field app (field encrypts and hashes phones; admin decrypts and matches). CSRF_SECRET must be its own random value, never shared with the field app.
# generate new keys with: openssl rand -base64 32

# runtime service account: secretAccessor on its own secrets only
gcloud iam service-accounts create fa-admin-run --project $PROJECT
for s in fa-admin-supabase-url fa-admin-supabase-anon-key fa-admin-csrf-secret fa-admin-data-key fa-admin-hash-key fa-admin-supabase-service-role-key fa-admin-gemini-api-key fa-admin-gemini-model; do
  gcloud secrets add-iam-policy-binding $s --member=serviceAccount:fa-admin-run@$PROJECT.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor --project $PROJECT
done

# Workload Identity pool and provider, restricted to this repo
gcloud iam workload-identity-pools create gh --location=global --project $PROJECT
gcloud iam workload-identity-pools providers create-oidc gh-admin --location=global --workload-identity-pool=gh \
  --issuer-uri=https://token.actions.githubusercontent.com \
  --attribute-mapping=google.subject=assertion.sub,attribute.repository=assertion.repository \
  --attribute-condition="assertion.repository=='$REPO'" --project $PROJECT
```

Create a deploy service account (`run.admin`, `artifactregistry.writer`, and `iam.serviceAccountUser` on `fa-admin-run`) and grant it `roles/iam.workloadIdentityUser` for `principalSet://iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/gh/attribute.repository/$REPO`. Set the repository variables `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_DEPLOY_SERVICE_ACCOUNT`, `GCP_PROJECT_ID`, `ADMIN_PUBLIC_ORIGIN`. No JSON key files.

Deploy: run the `deploy-admin` workflow, or push a tag `admin-v*`. Manual alternative:

```
gcloud run deploy fa-admin --source . --region asia-south1 --allow-unauthenticated \
  --min-instances=0 --max-instances=1 --memory=512Mi --cpu=1 --concurrency=80 \
  --service-account=fa-admin-run@$PROJECT.iam.gserviceaccount.com \
  --set-env-vars=PUBLIC_ORIGIN=https://admin.example.com \
  --set-secrets=SUPABASE_URL=fa-admin-supabase-url:latest,SUPABASE_ANON_KEY=fa-admin-supabase-anon-key:latest,CSRF_SECRET=fa-admin-csrf-secret:latest,FIELD_ASSIST_DATA_KEY=fa-admin-data-key:latest,FIELD_ASSIST_HASH_KEY=fa-admin-hash-key:latest,SUPABASE_SERVICE_ROLE_KEY=fa-admin-supabase-service-role-key:latest,GEMINI_API_KEY=fa-admin-gemini-api-key:latest,GEMINI_MODEL=fa-admin-gemini-model:latest
```

Custom domain (optional): `gcloud beta run domain-mappings create --service fa-admin --domain admin.example.com --region asia-south1`. If mappings are unavailable in asia-south1, use a global external HTTPS load balancer with a serverless NEG. Set `PUBLIC_ORIGIN` to the final origin.

Smoke test after deploy: `curl -sI $URL/login` returns 200 with the security headers (`Strict-Transport-Security`, `Cache-Control: no-store`); log in as an admin account and open the dashboard.

Operator notes:

- The deploy job uses the GitHub environment `production`. In the repo settings (Environments > production) add required reviewers, or the gate does nothing. Manual runs are limited to `main`.
- Never raise Cloud Run `--max-instances` above 1 without first moving the in-memory rate limits (`lib/security.ts`) to a shared store; with more instances each one keeps its own counters.
- After applying the migrations, check that pg_cron has the `fa-auto-reports` job: `select jobname, schedule from cron.job;`. Without pg_cron the migration only raises a notice and the 9 PM auto reports never run.

## Live setup

The assistant is off when `GEMINI_API_KEY` or `GEMINI_MODEL` is unset or blank. Both secrets are mapped, so both must exist in Secret Manager before the first deploy. To leave the assistant off, store a single space as the value of each (blank values are treated as unset). Never set `E2E` or `GEMINI_FAKE_URL` in production. Creating the first admin user, the database migrations and the real Gemini key are covered in T6.1 (live setup).

