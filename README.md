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
