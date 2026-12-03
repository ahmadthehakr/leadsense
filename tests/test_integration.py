from io import BytesIO
from PIL import Image
import hashlib
import hmac
import json
import os
from uuid import uuid4
import pytest
from fastapi.testclient import TestClient
from psycopg import connect
from api.config import DATABASE_URL, ORIGIN, REDIS_URL
from api.db import migrate
from api.main import app
from api.security import hash_password

pytestmark = pytest.mark.skipif(not os.getenv("CRM_TEST_EPHEMERAL") or not DATABASE_URL or not REDIS_URL,
                               reason="requires explicitly configured disposable services")

def test_ported_features_and_permissions(monkeypatch):
    tenant, outsider, admin_id, other_id = (uuid4() for _ in range(4))
    admin_email, outsider_email = f"{admin_id.hex}@example.com", f"{other_id.hex}@example.com"
    password = "local-test-password-" + uuid4().hex
    with connect(DATABASE_URL) as db:
        migrate(db)
        db.execute("INSERT INTO tenants(id,name) VALUES (%s,'Verify'),(%s,'Other test workspace')", (tenant, outsider))
        for user_id, workspace, email in ((admin_id, tenant, admin_email), (other_id, outsider, outsider_email)):
            db.execute("INSERT INTO users(id,tenant_id,name,email,password_hash,role) VALUES (%s,%s,'Test admin',%s,%s,'admin')",
                       (user_id, workspace, email, hash_password(password)))
    monkeypatch.setattr("api.main.notify_worker", lambda count: None)
    monkeypatch.setenv("CRM_INGEST_TENANT", str(tenant))
    monkeypatch.setenv("CRM_INGEST_KEY", "test-only-" + uuid4().hex)
    monkeypatch.setenv("META_APP_SECRET", "test-only-" + uuid4().hex)
    monkeypatch.setenv("META_PAGE_ID", "11")
    monkeypatch.setenv("META_PAGE_TOKEN", "unused-test-page-token")
    monkeypatch.setenv("META_VERIFY_TOKEN", "test-only")
    with TestClient(app, base_url=ORIGIN, headers={"Origin": ORIGIN}) as client:
        assert client.get("/api/health").json() == {"status": "ok"}
        assert client.get("/api/leads").status_code == 401
        result = client.post("/api/login", json={"email": admin_email, "password": password})
        assert result.status_code == 200, result.text
        assert "httponly" in result.headers["set-cookie"].lower()
        assert "samesite=strict" in result.headers["set-cookie"].lower()
        assert client.get("/api/overview").json()["total"] == 0
        member = client.post("/api/team", json={"name": "Agent", "email": f"{uuid4().hex}@example.com",
                             "password": password, "role": "staff"}).json()
        data = {"name": "Test lead", "source": "Referral", "email": "person@example.com", "stage": "qualified",
                "assignee": member["id"], "value": 250}
        result = client.post("/api/leads", json=data)
        assert result.status_code == 201, result.text
        lead = result.json()["id"]
        assert client.post("/api/leads", json=data, headers={"Origin": "https://outside.example"}).status_code == 403
        assert client.post("/api/leads", json=data).status_code == 201
        assert len(client.get("/api/duplicates").json()[0][1]) == 2
        for period in ("Daily", "Weekly", "Monthly", "Yearly"):
            overview = client.get("/api/overview", params={"period": period}).json()
            assert overview["total"] == 2
            assert overview["history"][-1]["pipeline"] == 500
        assert client.put("/api/leads/" + lead, json={**data, "version": 0}).status_code == 200
        assert client.put("/api/leads/" + lead, json={**data, "version": 0}).status_code == 409
        assert client.put("/api/me/avatar", content=b"bad", headers={"Content-Type": "image/png"}).status_code == 415
        buffer = BytesIO()
        Image.new("RGB", (1, 1)).save(buffer, format="PNG")
        image = buffer.getvalue()
        assert client.put("/api/me/avatar", content=image, headers={"Content-Type": "image/png"}).status_code == 204
        assert client.get("/api/me/avatar").content == image
        assert client.post("/api/leads/" + lead + "/outreach", json={"message": "Test"}).status_code == 400
        assert client.post("/api/login", json={"email": member["email"], "password": password}).status_code == 200
        assert client.get("/api/admin").status_code == 403
        assert client.post("/api/leads/" + lead + "/response").status_code == 204
        assert client.post("/api/leads/" + lead + "/response").status_code == 409
        assert client.post("/api/login", json={"email": outsider_email, "password": password}).status_code == 200
        assert client.get("/api/leads/" + lead).status_code == 404
        assert client.get("/api/leads").json()["items"] == []
        assert client.post("/api/login", json={"email": admin_email, "password": password}).status_code == 200
        assert any(row["within24"] == 1 for row in client.get("/api/admin").json()["response"])
        assert client.put("/api/admin/sop", json={key: 20 for key in
            ("has_email", "has_phone", "has_value", "has_close_date", "is_qualified")}).status_code == 204
        raw = json.dumps({"object":"page","entry":[{"id":"11","changes":[
            {"field":"leadgen","value":{"leadgen_id":"1234"}}]}]}).encode()
        sign = "sha256=" + hmac.new(os.environ["META_APP_SECRET"].encode(), raw, hashlib.sha256).hexdigest()
        assert client.post("/api/integrations/meta", content=raw).status_code == 401
        for _ in range(2):
            assert client.post("/api/integrations/meta", content=raw, headers={"X-Hub-Signature-256": sign}).status_code == 200
        with connect(DATABASE_URL) as db:
            assert db.execute("SELECT count(*) FROM jobs WHERE tenant_id=%s AND kind='meta'", (tenant,)).fetchone()[0] == 1
            assert db.execute("SELECT extname FROM pg_extension WHERE extname='vector'").fetchone() == ("vector",)
        assert client.put("/api/me/password", json={"current": password, "password": password + "!"}).status_code == 204
        assert client.get("/api/me").status_code == 401


def test_celery_processes_tenant_scoped_knowledge(monkeypatch):
    from time import monotonic, sleep
    from celery.contrib.testing.worker import start_worker
    from psycopg.rows import dict_row
    from api import workflows
    from api.leads import insert_lead
    from api.models import LeadInput
    from api.worker import celery, consume

    tenant, outsider = uuid4(), uuid4()
    embedding = [1.0] + [0.0] * 1535
    visible, hidden = "Approved workspace policy", "Unrelated workspace policy"

    def fake_ai(path, body):
        if path == "embeddings":
            return {"data": [{"embedding": embedding}]}
        context = body["messages"][1]["content"]
        assert visible in context and hidden not in context
        return {"choices": [{"message": {"content": "Approved draft for staff review."}}]}

    monkeypatch.setattr(workflows, "ai_request", fake_ai)
    with connect(DATABASE_URL, row_factory=dict_row) as db:
        db.execute("INSERT INTO tenants(id,name) VALUES (%s,'Verify'),(%s,'Other workspace')", (tenant, outsider))
        lead = insert_lead(db, tenant, LeadInput(name="Lead", source="Referral"))["id"]
        workflows.enqueue(db, tenant, "index", uuid4().hex, {"title": "Policy", "content": visible})
        workflows.enqueue(db, outsider, "index", uuid4().hex, {"title": "Policy", "content": hidden})

    def wait_count(sql, params, expected):
        deadline = monotonic() + 15
        with connect(DATABASE_URL, autocommit=True) as db:
            while monotonic() < deadline:
                if db.execute(sql, params).fetchone()[0] == expected:
                    return
                sleep(0.2)
        pytest.fail("The Redis-brokered Celery worker did not process the job")

    if os.getenv("CRM_TEST_FAKE_REDIS"):
        for _ in range(6):
            consume.run()
        with connect(DATABASE_URL, row_factory=dict_row) as db:
            workflows.enqueue(db, tenant, "draft", uuid4().hex,
                              {"lead": str(lead), "message": "What does the policy say?"})
        consume.run()
        wait_count("SELECT count(*) FROM conversations WHERE tenant_id=%s AND lead_id=%s", (tenant, lead), 1)
        return

    celery.conf.broker_connection_retry_on_startup = False
    with start_worker(celery, pool="solo", perform_ping_check=False, shutdown_timeout=12):
        for _ in range(5):
            consume.delay()
        wait_count("SELECT count(*) FROM knowledge WHERE tenant_id IN (%s,%s)", (tenant, outsider), 2)
        with connect(DATABASE_URL, row_factory=dict_row) as db:
            workflows.enqueue(db, tenant, "draft", uuid4().hex,
                              {"lead": str(lead), "message": "What does the policy say?"})
        consume.delay()
        wait_count("SELECT count(*) FROM conversations WHERE tenant_id=%s AND lead_id=%s", (tenant, lead), 1)
    with connect(DATABASE_URL) as db:
        assert db.execute("SELECT direction,body FROM conversations WHERE tenant_id=%s AND lead_id=%s",
                          (tenant, lead)).fetchone() == ("draft", "Approved draft for staff review.")
