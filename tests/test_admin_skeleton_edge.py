"""Edge-case tests for T1.4 (admin app skeleton).

Each test names the AC line it covers. Tests that add a route do so on a
fresh app instance built inside the test, never on shared production state.
"""

import os
import re
import subprocess
import sys
import traceback
from pathlib import Path
from urllib.parse import unquote

import anyio
import pytest
from fastapi import Request
from fastapi.testclient import TestClient

from app.config import Settings, get_settings
from app.main import create_app, templates

ROOT = Path(__file__).resolve().parents[1]
APP_DIR = ROOT / "app"
STATIC_DIR = APP_DIR / "static"
TEMPLATE_DIR = APP_DIR / "templates"

REQUIRED = [
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "FIELD_ASSIST_DATA_KEY",
    "SESSION_SECRET",
]
NAV = [
    ("overview", "/", "Overview"),
    ("employees", "/employees", "Employees"),
    ("routes", "/routes", "Routes"),
    ("visits", "/visits", "Visits"),
    ("reports", "/reports", "Daily reports"),
    ("analytics", "/analytics", "Analytics"),
]
SERVICE_SENTINEL = "SRV-ROLE-SENTINEL-9f3a"


def make_settings(secure: bool = True, **over) -> Settings:
    values = dict(
        supabase_url="http://x",
        supabase_anon_key="anon-sentinel",
        supabase_service_role_key=SERVICE_SENTINEL,
        field_assist_data_key="data-key-sentinel",
        session_secret="session-sentinel",
        cookie_secure=secure,
    )
    values.update(over)
    return Settings(_env_file=None, **values)


@pytest.fixture
def clean_env(monkeypatch, tmp_path):
    """No required vars in os.environ and a cwd with no .env."""
    monkeypatch.chdir(tmp_path)
    for n in REQUIRED + ["COOKIE_SECURE"]:
        monkeypatch.delenv(n, raising=False)
    get_settings.cache_clear()
    yield tmp_path
    get_settings.cache_clear()


def _app_with_nav_probe(secure: bool = True):
    app = create_app(make_settings(secure))

    @app.get("/__nav_probe")
    async def nav_probe(request: Request, active: str | None = None, omit: int = 0):
        ctx = {} if omit else {"active": active}
        return templates.TemplateResponse(request, "overview.html", ctx)

    return app


def raw_get(app, raw_path: bytes):
    """Send a request with an un-normalised path (httpx collapses '..')."""
    msgs = []

    async def run():
        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "GET",
            "scheme": "http",
            "path": unquote(raw_path.decode("latin-1")),
            "raw_path": raw_path,
            "query_string": b"",
            "root_path": "",
            "headers": [(b"host", b"testserver")],
            "client": ("127.0.0.1", 1234),
            "server": ("testserver", 80),
        }

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            msgs.append(message)

        await app(scope, receive, send)

    anyio.run(run)
    start = next(m for m in msgs if m["type"] == "http.response.start")
    body = b"".join(m.get("body", b"") for m in msgs if m["type"] == "http.response.body")
    headers = {k.decode().lower(): v.decode() for k, v in start["headers"]}
    return start["status"], headers, body


def assert_security_headers(h, hsts: bool):
    assert h.get("x-content-type-options") == "nosniff"
    assert h.get("referrer-policy") == "same-origin"
    assert h.get("x-frame-options") == "DENY"
    if hsts:
        assert "max-age=" in h.get("strict-transport-security", "")
    else:
        assert "strict-transport-security" not in h


# --------------------------------------------------------------------------
# AC1: create_app(settings) without env at import; asgi holds module-level app
# --------------------------------------------------------------------------

def _run_clean_python(code: str, tmp_path: Path):
    env = {k: v for k, v in os.environ.items() if k not in REQUIRED + ["COOKIE_SECURE"]}
    env["PYTHONPATH"] = str(ROOT)
    return subprocess.run(
        [sys.executable, "-c", code],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )


def test_ac1_import_main_and_config_without_env_succeeds(tmp_path):
    r = _run_clean_python("import app.main, app.config; print('ok')", tmp_path)
    assert r.returncode == 0, r.stderr
    assert "ok" in r.stdout


def test_ac1_create_app_with_settings_does_not_touch_env(tmp_path):
    code = (
        "from app.config import Settings\n"
        "from app.main import create_app\n"
        "s = Settings(_env_file=None, supabase_url='u', supabase_anon_key='a',"
        " supabase_service_role_key='b', field_assist_data_key='c', session_secret='d')\n"
        "app = create_app(s)\n"
        "assert app.state.settings is s\n"
        "print('ok')\n"
    )
    r = _run_clean_python(code, tmp_path)
    assert r.returncode == 0, r.stderr


def test_ac1_import_asgi_without_env_fails_with_names_only(tmp_path):
    r = _run_clean_python("import app.asgi", tmp_path)
    assert r.returncode != 0
    assert "RuntimeError" in r.stderr
    for n in REQUIRED:
        assert n in r.stderr


def test_ac1_asgi_module_exposes_app_with_env(tmp_path):
    code = (
        "import os\n"
        "for n in %r: os.environ[n] = 'v-' + n\n"
        "import app.asgi\n"
        "from fastapi import FastAPI\n"
        "assert isinstance(app.asgi.app, FastAPI)\n"
        "print('ok')\n"
    ) % (REQUIRED,)
    r = _run_clean_python(code, tmp_path)
    assert r.returncode == 0, r.stderr


def test_ac1_each_create_app_call_is_independent():
    a = create_app(make_settings(True))
    b = create_app(make_settings(False))
    assert a is not b
    assert "strict-transport-security" in TestClient(a).get("/healthz").headers
    assert "strict-transport-security" not in TestClient(b).get("/healthz").headers


# --------------------------------------------------------------------------
# AC2: missing env -> RuntimeError naming every missing var, never a value
# --------------------------------------------------------------------------

def test_ac2_all_missing_names_all_five(clean_env):
    with pytest.raises(RuntimeError) as e:
        get_settings()
    msg = str(e.value)
    for n in REQUIRED:
        assert n in msg


@pytest.mark.parametrize("missing", REQUIRED)
def test_ac2_single_missing_names_only_that_var(clean_env, monkeypatch, missing):
    for n in REQUIRED:
        if n != missing:
            monkeypatch.setenv(n, "value-of-" + n)
    with pytest.raises(RuntimeError) as e:
        get_settings()
    msg = str(e.value)
    assert missing in msg
    for n in REQUIRED:
        if n != missing:
            assert n not in msg
            assert "value-of-" + n not in msg


def test_ac2_traceback_does_not_leak_present_values(clean_env, monkeypatch):
    # The chained pydantic ValidationError carries the input dict; it must not
    # be printed in the traceback.
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "LEAKY-SERVICE-ROLE")
    monkeypatch.setenv("SESSION_SECRET", "LEAKY-SESSION")
    with pytest.raises(RuntimeError) as e:
        get_settings()
    text = "".join(traceback.format_exception(e.value))
    assert "LEAKY-SERVICE-ROLE" not in text
    assert "LEAKY-SESSION" not in text
    assert e.value.__cause__ is None


def test_ac2_invalid_cookie_secure_names_var_not_value(clean_env, monkeypatch):
    for n in REQUIRED:
        monkeypatch.setenv(n, "v")
    monkeypatch.setenv("COOKIE_SECURE", "not-a-bool-SECRETISH")
    with pytest.raises(RuntimeError) as e:
        get_settings()
    msg = str(e.value)
    assert "COOKIE_SECURE" in msg
    assert "not-a-bool-SECRETISH" not in msg


@pytest.mark.parametrize("blank", ["", "   "])
def test_ac2_blank_required_values_count_as_missing(clean_env, monkeypatch, blank):
    # Copying .env.example to .env gives every var an empty value; the app must
    # refuse to start rather than run with an empty SESSION_SECRET / keys.
    for n in REQUIRED:
        monkeypatch.setenv(n, blank)
    with pytest.raises(RuntimeError) as e:
        get_settings()
    for n in REQUIRED:
        assert n in str(e.value)


def test_ac2_env_example_copied_as_dotenv_is_rejected(clean_env):
    (clean_env / ".env").write_text((ROOT / ".env.example").read_text())
    with pytest.raises(RuntimeError):
        get_settings()


def test_ac2_dotenv_in_cwd_does_not_leak_into_explicit_settings(clean_env):
    (clean_env / ".env").write_text(
        "".join(f"{n}=LEAKED-{n}\n" for n in REQUIRED) + "COOKIE_SECURE=false\n"
    )
    s = make_settings(True)
    assert s.supabase_service_role_key == SERVICE_SENTINEL
    assert s.cookie_secure is True
    for field in ("supabase_url", "supabase_anon_key", "field_assist_data_key", "session_secret"):
        assert not getattr(s, field).startswith("LEAKED-")


def test_ac2_env_file_none_ignores_dotenv_in_cwd(clean_env):
    (clean_env / ".env").write_text("".join(f"{n}=LEAKED\n" for n in REQUIRED))
    with pytest.raises(Exception):
        Settings(_env_file=None)


def test_ac2_get_settings_is_cached_until_cleared(clean_env, monkeypatch):
    for n in REQUIRED:
        monkeypatch.setenv(n, "first")
    s1 = get_settings()
    monkeypatch.setenv("SESSION_SECRET", "second")
    assert get_settings() is s1
    get_settings.cache_clear()
    assert get_settings().session_secret == "second"


# --------------------------------------------------------------------------
# AC3: /healthz; docs, openapi, redoc disabled
# --------------------------------------------------------------------------

@pytest.fixture
def client():
    return TestClient(create_app(make_settings(True)))


def test_ac3_healthz_exact_body(client):
    r = client.get("/healthz")
    assert r.status_code == 200
    assert r.json() == {"status": "ok"}
    assert r.headers["content-type"].startswith("application/json")


def test_ac3_healthz_trailing_slash_not_a_second_endpoint(client):
    r = client.get("/healthz/", follow_redirects=False)
    assert r.status_code in (307, 404)


def test_ac3_healthz_post_rejected_with_headers(client):
    r = client.post("/healthz")
    assert r.status_code == 405
    assert_security_headers(r.headers, hsts=True)


@pytest.mark.parametrize(
    "path", ["/docs", "/redoc", "/openapi.json", "/docs/oauth2-redirect"]
)
def test_ac3_docs_endpoints_disabled(client, path):
    assert client.get(path).status_code == 404


def test_ac3_openapi_url_is_none():
    app = create_app(make_settings(True))
    assert app.openapi_url is None
    assert app.docs_url is None
    assert app.redoc_url is None


# --------------------------------------------------------------------------
# AC4: security headers everywhere; HSTS only when COOKIE_SECURE
# --------------------------------------------------------------------------

@pytest.mark.parametrize("secure", [True, False])
@pytest.mark.parametrize(
    "method,path,status",
    [
        ("GET", "/", 200),
        ("GET", "/healthz", 200),
        ("GET", "/does-not-exist", 404),
        ("GET", "/static/app.css", 200),
        ("GET", "/static/missing.css", 404),
        ("GET", "/static/", 404),
        ("HEAD", "/static/app.css", 200),
        ("POST", "/", 405),
    ],
)
def test_ac4_headers_on_every_response(secure, method, path, status):
    c = TestClient(create_app(make_settings(secure)))
    r = c.request(method, path)
    assert r.status_code == status
    assert_security_headers(r.headers, hsts=secure)


@pytest.mark.parametrize("secure", [True, False])
def test_ac4_headers_on_unhandled_500(secure):
    app = create_app(make_settings(secure))

    @app.get("/__boom")
    async def boom():
        raise ValueError("boom")

    r = TestClient(app, raise_server_exceptions=False).get("/__boom")
    assert r.status_code == 500
    assert_security_headers(r.headers, hsts=secure)


def test_ac4_500_body_does_not_leak_exception_text():
    app = create_app(make_settings(True))

    @app.get("/__boom")
    async def boom():
        raise ValueError("internal-detail " + SERVICE_SENTINEL)

    r = TestClient(app, raise_server_exceptions=False).get("/__boom")
    assert r.status_code == 500
    assert SERVICE_SENTINEL not in r.text
    assert "internal-detail" not in r.text
    assert "Traceback" not in r.text


def test_ac4_500_headers_not_duplicated():
    app = create_app(make_settings(True))

    @app.get("/__boom")
    async def boom():
        raise RuntimeError("x")

    r = TestClient(app, raise_server_exceptions=False).get("/__boom")
    for name in ("x-content-type-options", "referrer-policy", "x-frame-options",
                 "strict-transport-security"):
        assert len(r.headers.get_list(name)) == 1


@pytest.mark.parametrize("path", ["/", "/healthz", "/static/app.css"])
def test_ac4_head_requests_carry_headers_and_no_body(path):
    r = TestClient(create_app(make_settings(True))).head(path)
    assert r.status_code == 200
    assert r.content == b""
    assert_security_headers(r.headers, hsts=True)


def test_ac4_headers_on_static_304_conditional():
    c = TestClient(create_app(make_settings(True)))
    first = c.get("/static/app.css")
    etag = first.headers.get("etag")
    assert etag
    r = c.get("/static/app.css", headers={"if-none-match": etag})
    assert r.status_code == 304
    assert_security_headers(r.headers, hsts=True)


def test_ac4_headers_not_duplicated(client):
    r = client.get("/")
    for name in ("x-content-type-options", "referrer-policy", "x-frame-options",
                 "strict-transport-security"):
        assert len(r.headers.get_list(name)) == 1


def test_ac4_hsts_follows_cookie_secure_env_string(clean_env, monkeypatch):
    for n in REQUIRED:
        monkeypatch.setenv(n, "v")
    monkeypatch.setenv("COOKIE_SECURE", "false")
    s = get_settings()
    assert s.cookie_secure is False
    h = TestClient(create_app(s)).get("/healthz").headers
    assert "strict-transport-security" not in h


def test_ac4_cookie_secure_defaults_true(clean_env, monkeypatch):
    for n in REQUIRED:
        monkeypatch.setenv(n, "v")
    assert get_settings().cookie_secure is True


# --------------------------------------------------------------------------
# AC5: nav links, aria-current, autoescape
# --------------------------------------------------------------------------

TAB_RE = re.compile(
    r'<a class="tab" href="([^"]+)"( aria-current="page")?>\s*<svg[^>]*>.*?</svg>\s*([^<]+?)\s*</a>',
    re.S,
)


def _nav_block(html: str) -> str:
    m = re.search(r"<nav\b[^>]*>(.*?)</nav>", html, re.S)
    assert m, "no <nav> element"
    return m.group(1)


def _tabs(html: str):
    return [(h, bool(cur), label) for h, cur, label in TAB_RE.findall(_nav_block(html))]


def test_ac5_overview_page_exact_six_links_in_order(client):
    html = client.get("/").text
    nav = _nav_block(html)
    assert len(re.findall(r"<a\b", nav)) == 6
    tabs = _tabs(html)
    assert [(h, label) for h, _, label in tabs] == [(h, lbl) for _, h, lbl in NAV]


def test_ac5_overview_route_marks_overview_active(client):
    tabs = _tabs(client.get("/").text)
    assert [cur for _, cur, _ in tabs] == [True, False, False, False, False, False]


@pytest.mark.parametrize("idx", range(6))
def test_ac5_each_active_key_marks_exactly_its_link(idx):
    key, href, _ = NAV[idx]
    c = TestClient(_app_with_nav_probe())
    html = c.get("/__nav_probe", params={"active": key}).text
    assert html.count('aria-current="page"') == 1
    tabs = _tabs(html)
    assert [h for h, cur, _ in tabs if cur] == [href]


@pytest.mark.parametrize(
    "active", ["", "unknown", "Overview", "OVERVIEW", " overview", "/", "Daily reports", "report"]
)
def test_ac5_unknown_active_marks_none(active):
    c = TestClient(_app_with_nav_probe())
    html = c.get("/__nav_probe", params={"active": active}).text
    assert 'aria-current="page"' not in html
    assert len(_tabs(html)) == 6


def test_ac5_missing_or_none_active_marks_none():
    c = TestClient(_app_with_nav_probe())
    for params in ({"omit": 1}, {}):
        r = c.get("/__nav_probe", params=params)
        assert r.status_code == 200
        assert 'aria-current="page"' not in r.text


def test_ac5_autoescape_on_for_html_templates():
    env = templates.env
    ae = env.autoescape
    for name in ("base.html", "overview.html", "future_page.html"):
        assert (ae(name) if callable(ae) else ae) is True
    assert env.from_string("{{ x }}").render(x="<script>") == "&lt;script&gt;"


def test_ac5_active_value_never_reflected(client):
    c = TestClient(_app_with_nav_probe())
    html = c.get("/__nav_probe", params={"active": '"><script>alert(1)</script>'}).text
    assert "<script>alert(1)</script>" not in html


def test_ac5_stylesheet_href_is_not_host_derived():
    # url_for() builds an absolute URL from the Host header: a spoofed Host is
    # reflected into the page (cache poisoning) and behind a TLS proxy the
    # link becomes http:// (mixed content, CSS blocked).
    c = TestClient(create_app(make_settings(True)))
    html = c.get("/", headers={"host": "evil.example"}).text
    assert "evil.example" not in html
    hrefs = re.findall(r'<link[^>]+href="([^"]+)"', html)
    assert hrefs and all(not h.startswith("http://") for h in hrefs)


def test_ac5_base_has_lang_viewport_and_title(client):
    html = client.get("/").text
    assert re.search(r'<html lang="[a-z]{2}', html)
    assert 'name="viewport"' in html
    assert re.search(r"<title>Overview\b", html)
    assert html.count("<main") == 1


# --------------------------------------------------------------------------
# AC6: static content types and traversal
# --------------------------------------------------------------------------

def test_ac6_css_content_type(client):
    r = client.get("/static/app.css")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/css")
    assert r.headers["x-content-type-options"] == "nosniff"
    assert r.text == (STATIC_DIR / "app.css").read_text(encoding="utf-8")


def test_ac6_html_and_health_content_types(client):
    assert client.get("/").headers["content-type"].startswith("text/html")
    assert client.get("/healthz").headers["content-type"].startswith("application/json")


TRAVERSALS = [
    b"/static/../main.py",
    b"/static/../config.py",
    b"/static/../templates/base.html",
    b"/static/../../pyproject.toml",
    b"/static/../../.env.example",
    b"/static/../../.env",
    b"/static/..%2fmain.py",
    b"/static/..%2Fmain.py",
    b"/static/%2e%2e/main.py",
    b"/static/%2e%2e%2fmain.py",
    b"/static/%252e%252e%252fmain.py",
    b"/static/..%5cmain.py",
    b"/static/..\\main.py",
    b"/static/..\\..\\pyproject.toml",
    b"/static/%2e%2e%5c%2e%2e%5cpyproject.toml",
    b"/static/....//main.py",
    b"/static/./../main.py",
    b"/static//../main.py",
    b"/static/C:/Windows/win.ini",
    b"/static/C:%5cWindows%5cwin.ini",
    b"/static/\\\\localhost\\c$\\Windows\\win.ini",
    b"/static/%00../main.py",
    b"/static/app.css%00.py",
    b"/static/..%c0%afmain.py",
    b"/static/" + b"a" * 5000 + b".css",  # over-long name: OSError on Windows
    b"/static/" + b"a/" * 400 + b"x.css",
    b"/static/app.css/..%2f..%2fmain.py",
    b"/static/CON",  # Windows reserved device names
    b"/static/aux.css",
    b"/static/NUL",
]


@pytest.mark.parametrize("raw", TRAVERSALS, ids=lambda b: b.decode("latin-1"))
def test_ac6_no_traversal_to_source(raw):
    app = create_app(make_settings(True))
    status, headers, body = raw_get(app, raw)
    assert status in (400, 404), (status, body[:200])
    for needle in (b"def create_app", b"BaseSettings", b"{% set nav", b"[project]",
                   b"SUPABASE_SERVICE_ROLE_KEY", b"[fonts]"):
        assert needle not in body
    assert headers.get("x-frame-options") == "DENY"


@pytest.mark.parametrize("raw", [b"/static/../main.py", b"/static/..%5cmain.py"])
def test_ac6_traversal_via_testclient_also_404(raw):
    c = TestClient(create_app(make_settings(True)))
    r = c.get(raw.decode())
    assert r.status_code == 404
    assert "def create_app" not in r.text


def test_ac6_static_directory_listing_disabled(client):
    for p in ("/static", "/static/", "/static/."):
        r = client.get(p, follow_redirects=False)
        assert r.status_code in (307, 404)
        assert "app.css" not in r.text


# --------------------------------------------------------------------------
# AC7: .env.example, .gitignore, no service_role in templates/static
# --------------------------------------------------------------------------

def _env_example_pairs():
    pairs = []
    for line in (ROOT / ".env.example").read_text().splitlines():
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        assert "=" in s, line
        k, v = s.split("=", 1)
        pairs.append((k.strip(), v.strip()))
    return pairs


def test_ac7_env_example_lists_every_required_name_once():
    keys = [k for k, _ in _env_example_pairs()]
    for n in REQUIRED:
        assert keys.count(n) == 1
    assert len(keys) == len(set(keys))


def test_ac7_env_example_has_no_secret_values():
    for k, v in _env_example_pairs():
        if k == "COOKIE_SECURE":
            assert v.lower() in ("", "true", "false")
        else:
            assert v == "", f"{k} has a value in .env.example"


def test_ac7_env_example_names_match_settings_fields():
    keys = {k.lower() for k, _ in _env_example_pairs()}
    assert keys == set(Settings.model_fields)


def _git(*args):
    return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True)


def test_ac7_gitignore_ignores_dotenv():
    if _git("rev-parse", "--git-dir").returncode != 0:
        pytest.skip("not a git checkout")
    assert _git("check-ignore", "-q", ".env").returncode == 0
    assert _git("check-ignore", "-q", "app/.env").returncode == 0


def test_ac7_gitignore_does_not_ignore_env_example():
    if _git("rev-parse", "--git-dir").returncode != 0:
        pytest.skip("not a git checkout")
    assert _git("check-ignore", "-q", ".env.example").returncode == 1


def _asset_files():
    return [p for d in (TEMPLATE_DIR, STATIC_DIR) for p in d.rglob("*") if p.is_file()]


def test_ac7_no_service_role_reference_in_templates_or_static():
    files = _asset_files()
    assert files
    for p in files:
        text = p.read_text(encoding="utf-8", errors="replace")
        low = text.lower()
        assert "service_role" not in low, p
        assert "service-role" not in low, p
        assert "servicerole" not in low, p
        assert not re.search(r"eyJ[A-Za-z0-9_-]{10,}\.", text), p  # JWT
        assert "settings" not in low, p


def test_ac7_rendered_pages_never_contain_secrets(client):
    s = make_settings(True)
    for path in ("/", "/healthz", "/static/app.css", "/nope"):
        body = client.get(path).text
        for secret in (s.supabase_service_role_key, s.session_secret,
                       s.field_assist_data_key, s.supabase_anon_key):
            assert secret not in body


def test_ac7_template_globals_do_not_expose_settings():
    for v in templates.env.globals.values():
        assert not isinstance(v, Settings)


# --------------------------------------------------------------------------
# AC8: CSS layout rules
# --------------------------------------------------------------------------

def _css() -> str:
    raw = (STATIC_DIR / "app.css").read_text(encoding="utf-8")
    return re.sub(r"/\*.*?\*/", "", raw, flags=re.S)


def _media_blocks(css: str):
    """Yield (condition, body) for each top-level @media block."""
    out = []
    for m in re.finditer(r"@media\s*([^{]+)\{", css):
        depth, i = 1, m.end()
        while depth and i < len(css):
            depth += {"{": 1, "}": -1}.get(css[i], 0)
            i += 1
        out.append((m.group(1).strip(), css[m.end(): i - 1]))
    return out


def _rules(css: str):
    """(selector, declarations) pairs for top-level rules outside @media."""
    flat = css
    for cond, body in _media_blocks(css):
        flat = flat.replace(body, "")
    return [(s.strip(), d) for s, d in re.findall(r"([^{}@]+)\{([^{}]*)\}", flat)]


def _decl(decls: str, prop: str):
    m = re.search(rf"(?:^|;)\s*{re.escape(prop)}\s*:\s*([^;]+)", decls)
    return m.group(1).strip() if m else None


def _px(v):
    m = re.match(r"([\d.]+)px", v or "")
    return float(m.group(1)) if m else None


def test_ac8_light_only_no_dark_scheme():
    css = _css().lower()
    assert "prefers-color-scheme" not in css
    assert "dark" not in css
    assert re.search(r"color-scheme\s*:\s*light\b", css)


def test_ac8_brand_tokens_present():
    css = _css().lower()
    assert "#ec131e" in css
    assert "#1da94a" in css


def test_ac8_templates_have_no_dark_mode_either():
    for p in TEMPLATE_DIR.rglob("*.html"):
        t = p.read_text(encoding="utf-8").lower()
        assert "prefers-color-scheme" not in t
        assert not re.search(r'name="color-scheme"[^>]*dark', t)


def test_ac8_sidebar_becomes_horizontal_tabs_at_900():
    blocks = [b for c, b in _media_blocks(_css()) if re.search(r"max-width\s*:\s*900px", c)]
    assert len(blocks) == 1
    body = blocks[0]
    side = re.search(r"(?:^|})\s*\.side\s*\{([^}]*)\}", body)
    assert side, "no .side rule under 900px"
    assert _decl(side.group(1), "flex-direction") == "row"
    assert _decl(side.group(1), "overflow-x") in ("auto", "scroll")
    adm = re.search(r"\.adm\s*\{([^}]*)\}", body)
    assert adm and "1fr" in _decl(adm.group(1), "grid-template-columns")
    assert "210px" not in _decl(adm.group(1), "grid-template-columns")


def test_ac8_tables_stack_below_about_700():
    blocks = [
        (c, b) for c, b in _media_blocks(_css())
        if (m := re.search(r"max-width\s*:\s*(\d+)px", c)) and 600 <= int(m.group(1)) <= 760
    ]
    assert blocks
    body = " ".join(b for _, b in blocks)
    assert re.search(r"thead\s*\{[^}]*display\s*:\s*none", body)
    assert re.search(r"\btr\b[^{]*\{[^}]*display\s*:\s*block", body)
    assert "attr(data-label)" in body


def test_ac8_inputs_at_least_16px_everywhere():
    css = _css()
    found = False
    for c, body in [("", css)] + _media_blocks(css):
        for sel, decls in re.findall(r"([^{}@]+)\{([^{}]*)\}", body):
            if not re.search(r"(^|[\s,>+~])(input|select|textarea)\b", sel):
                continue
            fs = _decl(decls, "font-size")
            if fs is None:
                continue
            found = True
            assert _px(fs) is not None and _px(fs) >= 16, (sel, fs)
    assert found


def test_ac8_buttons_and_tabs_at_least_44px():
    seen = set()
    css = _css()
    for c, body in [("", css)] + _media_blocks(css):
        for sel, decls in re.findall(r"([^{}@]+)\{([^{}]*)\}", body):
            for part in sel.split(","):
                part = part.strip()
                if not re.search(r"(\.btn|\.tab|\bbutton)\b", part) or ":" in part:
                    continue
                for prop in ("min-height", "height"):
                    v = _decl(decls, prop)
                    if v is not None:
                        seen.add(part)
                        assert _px(v) is not None and _px(v) >= 44, (part, prop, v)
    assert ".btn" in seen and ".tab" in seen and ".btn.sm" in seen


def test_ac8_box_sizing_and_body_background():
    rules = _rules(_css())
    star = [d for s, d in rules if s == "*" or "*" in [p.strip() for p in s.split(",")]]
    assert any(_decl(d, "box-sizing") == "border-box" for d in star)
    body = [d for s, d in rules if s == "body"]
    assert body and (_decl(body[0], "background") or _decl(body[0], "background-color"))


def test_ac8_active_tab_has_visible_style():
    assert re.search(r"\.tab\[aria-current=\"?page\"?\]\s*\{[^}]*background", _css())


def test_ac8_media_queries_use_max_width_px_only():
    for cond, _ in _media_blocks(_css()):
        assert "min-width" not in cond or "max-width" in cond
        assert "print" not in cond
