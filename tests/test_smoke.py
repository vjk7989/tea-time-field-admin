import re

import pytest
from fastapi.testclient import TestClient

from app.config import Settings, get_settings
from app.main import create_app

REQUIRED = [
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "FIELD_ASSIST_DATA_KEY",
    "SESSION_SECRET",
]


def make_settings(secure: bool) -> Settings:
    return Settings(
        _env_file=None,
        supabase_url="http://x",
        supabase_anon_key="a",
        supabase_service_role_key="b",
        field_assist_data_key="c",
        session_secret="d",
        cookie_secure=secure,
    )


@pytest.fixture
def client():
    return TestClient(create_app(make_settings(True)))


def test_healthz(client):
    r = client.get("/healthz")
    assert r.status_code == 200
    assert r.json() == {"status": "ok"}


def test_security_headers(client):
    h = client.get("/healthz").headers
    assert "max-age" in h["strict-transport-security"]
    assert h["x-content-type-options"] == "nosniff"
    assert h["referrer-policy"] == "same-origin"
    assert h["x-frame-options"] == "DENY"


def test_no_hsts_when_insecure():
    h = TestClient(create_app(make_settings(False))).get("/healthz").headers
    assert "strict-transport-security" not in h


def test_missing_env_lists_names(monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)  # no .env here
    for n in REQUIRED:
        monkeypatch.delenv(n, raising=False)
    monkeypatch.setenv("SESSION_SECRET", "topsecretvalue")
    get_settings.cache_clear()
    with pytest.raises(RuntimeError) as e:
        get_settings()
    msg = str(e.value)
    for n in REQUIRED[:4]:
        assert n in msg
    assert "SESSION_SECRET" not in msg
    assert "topsecretvalue" not in msg
    get_settings.cache_clear()


def test_nav_links_in_order(client):
    r = client.get("/")
    assert r.status_code == 200
    hrefs = re.findall(r'<a class="tab" href="([^"]+)"', r.text)
    assert hrefs == ["/", "/employees", "/routes", "/visits", "/reports", "/analytics"]
    assert 'aria-current="page"' in r.text
    assert "/static/app.css" in r.text
