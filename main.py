"""Root ASGI entrypoint for Render/uvicorn (`uvicorn main:app`)."""

from backend.main import app

__all__ = ["app"]
