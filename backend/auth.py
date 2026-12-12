"""Password hashing (PBKDF2-HMAC-SHA256) and SQLite session token helpers."""

from __future__ import annotations

import hashlib
import hmac
import secrets
import sqlite3
from datetime import datetime, timedelta, timezone

from fastapi import Request, Response

PBKDF2_ALGORITHM = "sha256"
PBKDF2_ITERATIONS = 100_000
SESSION_COOKIE_NAME = "stocx_session"
SESSION_TTL_DAYS = 7


def hash_password(password: str) -> str:
    """Hash a plaintext password using PBKDF2-HMAC-SHA256 with a random 16-byte salt."""
    salt = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac(
        PBKDF2_ALGORITHM,
        password.encode("utf-8"),
        salt.encode("utf-8"),
        PBKDF2_ITERATIONS,
    ).hex()
    return f"{salt}${digest}"


def verify_password(password: str, stored_hash: str) -> bool:
    """Verify a plaintext password against a stored 'salt$hash' digest in constant time."""
    if not stored_hash or "$" not in stored_hash:
        return False
    salt, expected_hex = stored_hash.split("$", 1)
    if not salt or not expected_hex:
        return False
    computed_hex = hashlib.pbkdf2_hmac(
        PBKDF2_ALGORITHM,
        password.encode("utf-8"),
        salt.encode("utf-8"),
        PBKDF2_ITERATIONS,
    ).hex()
    return hmac.compare_digest(computed_hex, expected_hex)


def generate_session_token() -> str:
    """Generate a cryptographically secure URL-safe session token."""
    return secrets.token_urlsafe(32)


def session_expiry_iso(days: int = SESSION_TTL_DAYS) -> str:
    """Return a UTC ISO-8601 expiry timestamp `days` from now."""
    return (datetime.now(timezone.utc) + timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ")


def is_session_expired(expires_at: str) -> bool:
    """Return True if an ISO-8601 UTC expiry timestamp is in the past or invalid."""
    if not expires_at:
        return True
    try:
        parsed = datetime.fromisoformat(expires_at.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
    except ValueError:
        return True
    return parsed <= datetime.now(timezone.utc)


def create_session_row(
    conn: sqlite3.Connection,
    user_id: int,
    now_iso: str,
) -> tuple[str, str]:
    """Insert a new session row for `user_id` and return (token, expires_at)."""
    token = generate_session_token()
    expires_at = session_expiry_iso()
    conn.execute(
        """
        INSERT INTO sessions (token, user_id, expires_at, created_at)
        VALUES (?, ?, ?, ?)
        """,
        (token, user_id, expires_at, now_iso),
    )
    return token, expires_at


def is_https_request(request: Request | None) -> bool:
    """Return True when the incoming request arrived over HTTPS (direct or proxied)."""
    if request is None:
        return False
    forwarded_proto = request.headers.get("x-forwarded-proto", "")
    if forwarded_proto.split(",")[0].strip().lower() == "https":
        return True
    return request.url.scheme == "https"


def set_session_cookie(response: Response, token: str, secure: bool = False) -> None:
    """Attach the HttpOnly SameSite=Lax session cookie to an HTTP response."""
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        httponly=True,
        samesite="lax",
        secure=secure,
        max_age=SESSION_TTL_DAYS * 86400,
        path="/",
    )


def clear_session_cookie(response: Response, secure: bool = False) -> None:
    """Clear the session cookie on logout."""
    response.delete_cookie(
        key=SESSION_COOKIE_NAME,
        path="/",
        samesite="lax",
        httponly=True,
        secure=secure,
    )
