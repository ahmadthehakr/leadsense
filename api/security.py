from datetime import datetime, timedelta, timezone
from hashlib import sha256
from secrets import token_hex
from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerifyMismatchError, VerificationError
from fastapi import HTTPException, Request, Response
from redis import Redis, RedisError
from .config import COOKIE, REDIS_URL, SECURE

hasher = PasswordHasher()
dummy = hasher.hash(token_hex(32))
SESSION_AGE = timedelta(hours=8)

def hash_password(password):
    return hasher.hash(password)

def verify_password(password, digest):
    try:
        valid = hasher.verify(digest or dummy, password)
    except (InvalidHashError, VerifyMismatchError, VerificationError):
        return False
    return bool(digest and valid)

def utcnow():
    return datetime.now(timezone.utc)

def token_digest(token):
    return sha256(token.encode("ascii")).digest()

def cookie_token(request: Request):
    token = request.cookies.get(COOKIE, "")
    if len(token) != 64 or any(char not in "0123456789abcdef" for char in token):
        return None
    return token_digest(token)

def require_user(request, connection):
    token = cookie_token(request)
    user = connection.execute(
        "SELECT u.id,u.tenant_id,u.name,u.email,u.role FROM sessions s JOIN users u ON u.id=s.user_id "
        "WHERE s.token_hash=%s AND s.expires_at>now()", (token,)
    ).fetchone() if token else None
    if not user:
        raise HTTPException(401, "Sign in to continue")
    return user

def issue_session(connection, response: Response, user_id):
    token = token_hex(32)
    connection.execute("INSERT INTO sessions VALUES (%s,%s,%s)",
                       (token_digest(token), user_id, utcnow() + SESSION_AGE))
    response.set_cookie(COOKIE, token, httponly=True, secure=SECURE, samesite="strict",
                        path="/", max_age=int(SESSION_AGE.total_seconds()))

def clear_cookie(response: Response):
    response.delete_cookie(COOKIE, httponly=True, secure=SECURE, samesite="strict", path="/")

def rate_limit(email):
    if not REDIS_URL:
        raise HTTPException(503, "Login is temporarily unavailable")
    try:
        with Redis.from_url(REDIS_URL, socket_timeout=3, socket_connect_timeout=3) as redis:
            bucket = int(utcnow().timestamp() // 900)
            for key, maximum in (("global", 250), (sha256(email.encode()).hexdigest(), 12)):
                key = f"leadsense:login:{bucket}:{key}"
                with redis.pipeline(transaction=True) as pipeline:
                    count, _ = pipeline.incr(key).expire(key, 1800).execute()
                if count > maximum:
                    raise HTTPException(429, "Try again in 15 minutes")
    except RedisError as error:
        raise HTTPException(503, "Login is temporarily unavailable") from error

