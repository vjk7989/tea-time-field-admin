import logging
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse
from fastapi.templating import Jinja2Templates

from app.config import Settings, get_settings
from app.static_files import SafeStaticFiles

BASE = Path(__file__).parent
templates = Jinja2Templates(directory=BASE / "templates")
log = logging.getLogger("app")


class SecurityHeaders:
    """Pure ASGI middleware: headers on every response, including 500s."""

    def __init__(self, app, hsts: bool):
        self.app = app
        self.extra = [
            (b"x-content-type-options", b"nosniff"),
            (b"referrer-policy", b"same-origin"),
            (b"x-frame-options", b"DENY"),
        ]
        if hsts:
            self.extra.append(
                (b"strict-transport-security", b"max-age=31536000; includeSubDomains")
            )

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        started = False

        async def send_wrap(message):
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
                message = dict(message)
                message["headers"] = list(message.get("headers", [])) + self.extra
            await send(message)

        try:
            await self.app(scope, receive, send_wrap)
        except Exception:
            log.exception("unhandled error")
            if started:
                raise
            await send_wrap(
                {
                    "type": "http.response.start",
                    "status": 500,
                    "headers": [
                        (b"content-type", b"text/plain; charset=utf-8"),
                        (b"content-length", b"21"),
                    ],
                }
            )
            await send_wrap(
                {"type": "http.response.body", "body": b"Internal Server Error"}
            )


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or get_settings()
    app = FastAPI(title="Tea Time Field Assist admin", docs_url=None, redoc_url=None, openapi_url=None)
    app.state.settings = settings
    app.mount("/static", SafeStaticFiles(directory=BASE / "static"), name="static")

    app.add_middleware(SecurityHeaders, hsts=settings.cookie_secure)

    @app.api_route("/healthz", methods=["GET", "HEAD"])
    async def healthz():
        return {"status": "ok"}

    @app.api_route("/", methods=["GET", "HEAD"], response_class=HTMLResponse)
    async def overview(request: Request):
        return templates.TemplateResponse(
            request, "overview.html", {"active": "overview"}
        )

    return app
