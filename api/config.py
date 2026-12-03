import os
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

def env(name: str, default: str = "") -> str:
    return os.environ.get(name, default)

ORIGIN = env("APP_ORIGIN", "http://localhost:8080").rstrip("/")
SITE = urlsplit(ORIGIN)
SECURE = SITE.scheme == "https"
PRODUCTION = env("APP_ENV") == "production"
if not SITE.hostname or SITE.path or SITE.query or SITE.fragment or SITE.username:
    raise RuntimeError("APP_ORIGIN must be a bare site origin")
if not SECURE and (PRODUCTION or SITE.hostname not in {"localhost", "127.0.0.1"}):
    raise RuntimeError("Production APP_ORIGIN must use HTTPS")
COOKIE = "__Host-leadsense" if SECURE else "leadsense"
ZONE = ZoneInfo(env("CRM_TIME_ZONE", "Asia/Karachi"))
DATABASE_URL = env("DATABASE_URL")
REDIS_URL = env("REDIS_URL")

