from fastapi import HTTPException
from fastapi.staticfiles import StaticFiles


class SafeStaticFiles(StaticFiles):
    """Turn lookup errors (e.g. over-long names on Windows) into 404."""

    async def get_response(self, path, scope):
        try:
            return await super().get_response(path, scope)
        except (OSError, ValueError):
            raise HTTPException(status_code=404) from None
