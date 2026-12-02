# Tea Time Field Assist: admin app

FastAPI + Jinja2 admin dashboard for Tea Time Field Assist (employees, routes, visits, daily reports, analytics). The officer-facing app lives in the separate field-user repo.

## Setup

1. Create a virtualenv and install the dependencies listed in `pyproject.toml`.
2. Copy `.env.example` to `.env` and fill in every value (never commit `.env`). The app refuses to start and names each missing variable.
3. Run: `uvicorn app.asgi:app --reload`
4. Test: `pytest`

## Database

Migrations live in `supabase/migrations/`. Apply them with the Supabase SQL editor or the Supabase CLI.
