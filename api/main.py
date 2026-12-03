from contextlib import asynccontextmanager
from io import BytesIO
from secrets import compare_digest
from typing import Annotated, Literal
from uuid import UUID, uuid4
from fastapi import BackgroundTasks, Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from PIL import Image, UnidentifiedImageError
from psycopg.errors import ForeignKeyViolation, UniqueViolation
from psycopg.types.json import Jsonb
from redis import Redis
from .config import ORIGIN, PRODUCTION, REDIS_URL, env
from .db import make_pool
from .leads import LIST_FIELDS, edit_lead, insert_lead, lead_view
from .metrics import admin_report, duplicate_groups, overview
from .models import ChangePassword, ConsentInput, DraftInput, InboundLead, KnowledgeInput, LeadEdit, LeadInput, Login, Member, SOPInput
from .security import clear_cookie, cookie_token, hash_password, issue_session, rate_limit, require_user, utcnow, verify_password
from .workflows import enqueue, find_meta_ids, valid_signature

@asynccontextmanager
async def lifespan(app):
    pool = make_pool()
    pool.open(wait=True, timeout=15)
    app.state.pool = pool
    try:
        yield
    finally:
        pool.close()

app = FastAPI(lifespan=lifespan, docs_url=None if PRODUCTION else "/api/docs",
              redoc_url=None, openapi_url=None if PRODUCTION else "/api/openapi.json")

@app.middleware("http")
async def protect(request, call_next):
    length = request.headers.get("content-length")
    if length and (not length.isdecimal() or len(length) > 10 or int(length) > 1048576):
        return JSONResponse({"error": "Request is too large"}, 413)
    if request.method not in {"GET", "HEAD", "OPTIONS"}:
        if request.url.path not in {"/api/integrations/meta", "/api/ingest"} and request.headers.get("origin") != ORIGIN:
            return JSONResponse({"error": "Request origin rejected"}, 403)
    response = await call_next(request)
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "same-origin"
    return response

@app.exception_handler(RequestValidationError)
async def invalid(_request, error):
    fields = sorted({".".join(map(str, item["loc"][1:])) for item in error.errors()})
    return JSONResponse({"error": "Invalid fields: " + ", ".join(filter(None, fields))}, 400)

@app.exception_handler(HTTPException)
async def failure(_request, error):
    return JSONResponse({"error": error.detail}, error.status_code)

@app.exception_handler(UniqueViolation)
async def duplicate(_request, _error):
    return JSONResponse({"error": "A record with that identifier already exists"}, 409)

@app.exception_handler(ForeignKeyViolation)
async def invalid_reference(_request, _error):
    return JSONResponse({"error": "Invalid linked record"}, 400)

def connection(request: Request):
    with request.app.state.pool.connection() as db:
        yield db

DB = Annotated[object, Depends(connection, scope="function")]

def current(request: Request, db: DB):
    return require_user(request, db)

User = Annotated[dict, Depends(current)]

def administrator(user: User):
    if user["role"] not in {"admin", "super-admin"}:
        raise HTTPException(403, "Administrator access required")
    return user

Admin = Annotated[dict, Depends(administrator)]

def user_view(row):
    return {key: row[key] for key in ("id", "name", "email", "role")}

@app.get("/api/health")
def health(db: DB):
    db.execute("SELECT 1")
    with Redis.from_url(REDIS_URL, socket_timeout=2, socket_connect_timeout=2) as redis:
        redis.ping()
    return {"status": "ok"}

@app.post("/api/login")
def login(payload: Login, request: Request, response: Response, db: DB):
    email = payload.email.lower()
    rate_limit(email)
    user = db.execute("SELECT * FROM users WHERE email=%s FOR SHARE", (email,)).fetchone()
    if not verify_password(payload.password, user["password_hash"] if user else None):
        raise HTTPException(401, "Invalid email or password")
    if token := cookie_token(request):
        db.execute("DELETE FROM sessions WHERE token_hash=%s", (token,))
    issue_session(db, response, user["id"])
    return user_view(user)

@app.post("/api/logout", status_code=204)
def logout(request: Request, response: Response, db: DB, user: User):
    db.execute("DELETE FROM sessions WHERE token_hash=%s AND user_id=%s", (cookie_token(request), user["id"]))
    clear_cookie(response)

@app.get("/api/me")
def me(db: DB, user: User):
    avatar = db.execute("SELECT avatar IS NOT NULL AS avatar FROM users WHERE id=%s", (user["id"],)).fetchone()
    return {**user_view(user), **avatar}

@app.get("/api/me/avatar")
def avatar(db: DB, user: User):
    row = db.execute("SELECT avatar,avatar_type FROM users WHERE id=%s", (user["id"],)).fetchone()
    if not row["avatar"]:
        raise HTTPException(404, "No picture uploaded")
    return Response(row["avatar"], media_type=row["avatar_type"])

async def raw_body(request, limit):
    buffer = bytearray()
    async for chunk in request.stream():
        buffer.extend(chunk)
        if len(buffer) > limit:
            raise HTTPException(413, "Request is too large")
    return bytes(buffer)

@app.put("/api/me/avatar", status_code=204)
async def upload_avatar(request: Request, db: DB, user: User):
    body = await raw_body(request, 1048576)
    media = ("image/png" if body.startswith(bytes.fromhex("89504e470d0a1a0a")) else
             "image/jpeg" if body.startswith(bytes.fromhex("ffd8ff")) else
             "image/webp" if body[:4] == b"RIFF" and body[8:12] == b"WEBP" else None)
    if not media or request.headers.get("content-type") != media:
        raise HTTPException(415, "Choose a valid PNG, JPEG or WebP image")
    try:
        with Image.open(BytesIO(body)) as picture:
            if picture.width * picture.height > 16_000_000:
                raise HTTPException(415, "Image dimensions exceed the limit")
            picture.verify()
    except (OSError, SyntaxError, ValueError, UnidentifiedImageError, Image.DecompressionBombError):
        raise HTTPException(415, "Image file is damaged or invalid") from None
    from starlette.concurrency import run_in_threadpool
    await run_in_threadpool(db.execute, "UPDATE users SET avatar=%s,avatar_type=%s WHERE id=%s", (body, media, user["id"]))

@app.put("/api/me/password", status_code=204)
def change_password(payload: ChangePassword, response: Response, db: DB, user: User):
    row = db.execute("SELECT password_hash FROM users WHERE id=%s FOR UPDATE", (user["id"],)).fetchone()
    if not verify_password(payload.current, row["password_hash"]):
        raise HTTPException(400, "Current password is incorrect")
    db.execute("UPDATE users SET password_hash=%s WHERE id=%s", (hash_password(payload.password), user["id"]))
    db.execute("DELETE FROM sessions WHERE user_id=%s", (user["id"],))
    clear_cookie(response)

@app.get("/api/team")
def team(db: DB, user: User):
    return db.execute("SELECT id,name,email,role FROM users WHERE tenant_id=%s ORDER BY name",
                      (user["tenant_id"],)).fetchall()

@app.post("/api/team", status_code=201)
def add_member(payload: Member, db: DB, user: Admin):
    return db.execute("INSERT INTO users(id,tenant_id,name,email,password_hash,role) VALUES (%s,%s,%s,%s,%s,%s) "
                      "RETURNING id,name,email,role",
                      (uuid4(), user["tenant_id"], payload.name, payload.email.lower(),
                       hash_password(payload.password), payload.role)).fetchone()

@app.get("/api/leads")
def leads(db: DB, user: User, page: Annotated[int, Query(ge=0, le=1000000)] = 0):
    rows = db.execute("SELECT " + LIST_FIELDS + " FROM leads WHERE tenant_id=%s ORDER BY created_at DESC,id LIMIT 51 OFFSET %s",
                      (user["tenant_id"], page * 50)).fetchall()
    return {"items": [lead_view(row) for row in rows[:50]], "next": len(rows) > 50}

@app.get("/api/leads/{lead_id}")
def get_lead(lead_id: UUID, db: DB, user: User):
    row = db.execute("SELECT * FROM leads WHERE tenant_id=%s AND id=%s", (user["tenant_id"], lead_id)).fetchone()
    if not row:
        raise HTTPException(404, "Lead not found")
    return lead_view(row)

@app.post("/api/leads", status_code=201)
def create(payload: LeadInput, db: DB, user: User):
    return lead_view(insert_lead(db, user["tenant_id"], payload,
                                closed_at=utcnow() if payload.stage in {"won", "lost"} else None))

@app.put("/api/leads/{lead_id}")
def update(lead_id: UUID, payload: LeadEdit, db: DB, user: User):
    if row := edit_lead(db, user["tenant_id"], lead_id, payload):
        return lead_view(row)
    if not db.execute("SELECT 1 FROM leads WHERE tenant_id=%s AND id=%s", (user["tenant_id"], lead_id)).fetchone():
        raise HTTPException(404, "Lead not found")
    raise HTTPException(409, "Lead was edited elsewhere. Reload and try again.")

@app.post("/api/leads/{lead_id}/response", status_code=204)
def first_response(lead_id: UUID, db: DB, user: User):
    count = db.execute("UPDATE leads SET first_response_at=now(),first_response_by=%s "
                       "WHERE tenant_id=%s AND id=%s AND first_response_at IS NULL",
                       (user["id"], user["tenant_id"], lead_id)).rowcount
    if not count:
        raise HTTPException(409, "Lead is unavailable or already has a first response")

@app.get("/api/duplicates")
def duplicates(db: DB, user: User):
    rows = db.execute("SELECT " + LIST_FIELDS + " FROM leads WHERE tenant_id=%s ORDER BY created_at DESC,id",
                      (user["tenant_id"],)).fetchall()
    return [(key, [lead_view(row) for row in group]) for key, group in duplicate_groups(rows)]

@app.get("/api/overview")
def dashboard(db: DB, user: User, period: Literal["Daily", "Weekly", "Monthly", "Yearly"] = "Daily"):
    rows = db.execute("SELECT " + LIST_FIELDS + " FROM leads WHERE tenant_id=%s", (user["tenant_id"],)).fetchall()
    total, attention, chart = overview(rows, period, utcnow())
    return {"total": total, "attention": [lead_view(row) for row in attention], "history": chart}

@app.get("/api/admin")
def admin(db: DB, user: Admin):
    rows = db.execute("SELECT stage,value,source,expected_close,assignee,first_response_by,first_response_at,created_at "
                      "FROM leads WHERE tenant_id=%s", (user["tenant_id"],)).fetchall()
    return admin_report(rows, team(db, user), utcnow())

@app.get("/api/admin/sop")
def get_sop(db: DB, user: Admin):
    from .leads import sop_for
    from .metrics import RULES
    return {**{key: default for key, _, default in RULES}, **sop_for(db, user["tenant_id"])}

@app.put("/api/admin/sop", status_code=204)
def set_sop(payload: SOPInput, db: DB, user: Admin):
    weights = payload.model_dump()
    if sum(weights.values()) != 100:
        raise HTTPException(400, "Scoring weights must add up to 100")
    db.execute("UPDATE tenants SET sop=%s WHERE id=%s", (Jsonb(weights), user["tenant_id"]))

@app.get("/api/admin/knowledge")
def list_knowledge(db: DB, user: Admin):
    return db.execute("SELECT id,title FROM knowledge WHERE tenant_id=%s ORDER BY title", (user["tenant_id"],)).fetchall()

@app.post("/api/admin/knowledge", status_code=202)
def add_knowledge(payload: KnowledgeInput, db: DB, user: Admin):
    from .workflows import ai_enabled
    if not ai_enabled():
        raise HTTPException(503, "Knowledge integration is disabled")
    job = enqueue(db, user["tenant_id"], "index", str(uuid4()), payload.model_dump())
    return {"id": job}

@app.delete("/api/admin/knowledge/{article_id}", status_code=204)
def delete_knowledge(article_id: UUID, db: DB, user: Admin):
    if not db.execute("DELETE FROM knowledge WHERE tenant_id=%s AND id=%s", (user["tenant_id"], article_id)).rowcount:
        raise HTTPException(404, "Knowledge article not found")

@app.post("/api/leads/{lead_id}/draft", status_code=202)
def draft(lead_id: UUID, payload: DraftInput, db: DB, user: User):
    from .workflows import ai_enabled
    if not ai_enabled():
        raise HTTPException(503, "AI engagement is disabled")
    get_lead(lead_id, db, user)
    job = enqueue(db, user["tenant_id"], "draft", str(uuid4()),
                  {"lead": str(lead_id), "message": payload.message})
    return {"id": job}

@app.get("/api/leads/{lead_id}/conversations")
def conversation(lead_id: UUID, db: DB, user: User):
    get_lead(lead_id, db, user)
    return db.execute("SELECT channel,direction,body,created_at FROM conversations WHERE tenant_id=%s AND lead_id=%s "
                      "ORDER BY created_at DESC LIMIT 100", (user["tenant_id"], lead_id)).fetchall()

@app.get("/api/jobs/{job_id}")
def job_status(job_id: UUID, db: DB, user: User):
    from .workflows import PUBLIC_JOB_TYPES
    job = db.execute("SELECT kind,status FROM jobs WHERE tenant_id=%s AND id=%s",
                     (user["tenant_id"], job_id)).fetchone()
    if not job or job["kind"] not in PUBLIC_JOB_TYPES:
        raise HTTPException(404, "Job not found")
    if job["kind"] in {"index", "capi"} and user["role"] == "staff":
        raise HTTPException(403, "Administrator access required")
    return {"status": job["status"]}

def integration_tenant():
    try:
        return UUID(env("CRM_INGEST_TENANT"))
    except ValueError:
        raise HTTPException(503, "Integration is disabled") from None

@app.post("/api/ingest")
def ingest(payload: InboundLead, request: Request, response: Response, db: DB):
    secret = env("CRM_INGEST_KEY")
    if len(secret) < 32:
        raise HTTPException(503, "Integration is disabled")
    if not compare_digest(request.headers.get("authorization", "").encode(), ("Bearer " + secret).encode()):
        raise HTTPException(401, "Invalid integration credentials")
    lead = payload.model_copy(update={"stage": "new", "assignee": None})
    created = bool(insert_lead(db, integration_tenant(), lead, payload.externalId, payload.modelScore))
    response.status_code = 201 if created else 200
    return {"created": created}

@app.get("/api/integrations/meta")
def meta_challenge(request: Request):
    integration_tenant()
    token = env("META_VERIFY_TOKEN")
    query = request.query_params
    if not token:
        raise HTTPException(503, "Integration is disabled")
    if query.get("hub.mode") != "subscribe" or not compare_digest(query.get("hub.verify_token", "").encode(), token.encode()):
        raise HTTPException(403, "Verification rejected")
    return Response(query.get("hub.challenge", ""), media_type="text/plain")

@app.post("/api/integrations/meta")
async def meta_callback(request: Request, db: DB, background: BackgroundTasks):
    import json
    from starlette.concurrency import run_in_threadpool
    secret, page = env("META_APP_SECRET"), env("META_PAGE_ID")
    if not secret or not ((page and env("META_PAGE_TOKEN")) or env("WHATSAPP_BUSINESS_ID")):
        raise HTTPException(503, "Integration is disabled")
    tenant = integration_tenant()
    raw = await raw_body(request, 96 * 1024)
    if not valid_signature(secret, raw, request.headers.get("x-hub-signature-256", "")):
        raise HTTPException(401, "Invalid webhook signature")
    try:
        event = json.loads(raw)
        ids = find_meta_ids(event, page)
        from .workflows import find_whatsapp_messages
        messages = find_whatsapp_messages(event, env("WHATSAPP_BUSINESS_ID"), env("WHATSAPP_PHONE_ID"))
    except (ValueError, UnicodeError):
        raise HTTPException(400, "Malformed webhook") from None
    if len(ids) + len(messages) > 50:
        raise HTTPException(413, "Webhook exceeds supported batch size")
    for lead_id in ids:
        await run_in_threadpool(enqueue, db, tenant, "meta", lead_id, {"externalId": lead_id})
    for message in messages:
        await run_in_threadpool(enqueue, db, tenant, "whatsapp-inbound", message["providerId"], message)
    if ids or messages:
        background.add_task(notify_worker, len(ids) + len(messages))
    return {"accepted": len(ids) + len(messages)}



@app.get("/api/leads/{lead_id}/consent")
def consent_state(lead_id: UUID, db: DB, user: User):
    row = db.execute("SELECT consent FROM leads WHERE tenant_id=%s AND id=%s",
                     (user["tenant_id"], lead_id)).fetchone()
    if not row:
        raise HTTPException(404, "Lead not found")
    return row["consent"]

@app.put("/api/leads/{lead_id}/consent", status_code=204)
def consent_update(lead_id: UUID, payload: ConsentInput, db: DB, user: User):
    if (payload.whatsapp or payload.sms or payload.email or payload.conversion) and not payload.basis.strip():
        raise HTTPException(400, "Record the consent basis")
    if not db.execute("UPDATE leads SET consent=%s WHERE tenant_id=%s AND id=%s",
                      (Jsonb(payload.model_dump()), user["tenant_id"], lead_id)).rowcount:
        raise HTTPException(404, "Lead not found")

@app.post("/api/leads/{lead_id}/outreach", status_code=202)
def send_outreach(lead_id: UUID, payload: DraftInput, db: DB, user: User):
    state = consent_state(lead_id, db, user)
    if not any(state.get(channel) for channel in ("whatsapp", "sms", "email")):
        raise HTTPException(400, "Record contact consent before sending")
    from hashlib import sha256
    message = payload.message.strip()
    if not message:
        raise HTTPException(400, "Enter a message")
    key = str(lead_id) + ":" + sha256(message.encode()).hexdigest()
    job = enqueue(db, user["tenant_id"], "outreach", key,
                  {"lead": str(lead_id), "operator": str(user["id"]), "message": message})
    if not job:
        raise HTTPException(409, "This message was already queued")
    return {"id": job}

@app.post("/api/leads/{lead_id}/conversion", status_code=202)
def queue_conversion(lead_id: UUID, db: DB, user: Admin):
    if not env("META_CAPI_TOKEN") or not env("META_CAPI_DATASET_ID"):
        raise HTTPException(503, "Conversion delivery is disabled")
    record = get_lead(lead_id, db, user)
    if record["stage"] != "won" or not consent_state(lead_id, db, user).get("conversion"):
        raise HTTPException(400, "A confirmed sale and conversion consent are required")
    job = enqueue(db, user["tenant_id"], "capi", str(lead_id), {"lead": str(lead_id)})
    if not job:
        raise HTTPException(409, "Conversion was already queued")
    return {"id": job}


def notify_worker(count):
    from kombu.exceptions import OperationalError
    from .worker import consume
    try:
        for _ in range(min(count, 10)):
            consume.apply_async(retry=False)
    except (OperationalError, OSError):
        # The durable outbox is still drained by the periodic scheduler.
        return
