from datetime import datetime, timezone
import hashlib
import hmac
from api.metrics import admin_report, overview, score, tier
from api.models import LeadInput
from api.workflows import find_meta_ids, find_whatsapp_messages, valid_signature

def test_priority_and_sop():
    lead = LeadInput(name="Record", source="Referral", email="person@example.com", phone="0300 1234567", value=250,
                     expectedClose="2026-12-17", stage="qualified")
    assert lead.phone == "923001234567"
    assert score(lead)[0] == 100
    assert score(lead, model_score=50)[0] == 85
    assert [tier(number) for number in (75, 74, 45, 44)] == ["High", "Medium", "Medium", "Low"]

def test_dashboard_calendar():
    now = datetime(2026, 12, 3, 0, 1, tzinfo=timezone.utc)
    lead = {"created_at": datetime(2026, 12, 2, 20, 1, tzinfo=timezone.utc), "stage": "qualified",
            "score": 80, "value": 100, "closed_at": None}
    assert overview([lead], "Daily", now)[0] == 1
    assert overview([lead], "Monthly", now)[2][-1]["pipeline"] == 100

def test_response_attribution():
    start = datetime(2026, 12, 1, 0, tzinfo=timezone.utc)
    reply = datetime(2026, 12, 2, 0, tzinfo=timezone.utc)
    report = admin_report([{"source": "Referral", "stage": "new", "value": 0, "expected_close": None,
                            "assignee": "owner", "first_response_by": "agent", "created_at": start,
                            "first_response_at": reply}], [{"id": "agent", "name": "Agent"}], reply)
    assert report["response"][0]["within24"] == 1
    assert report["sources"] == [("Referral", 1)]

def test_signed_events_scope_to_configured_provider():
    raw = b'{"object":"page"}'
    signature = "sha256=" + hmac.new(b"private-secret", raw, hashlib.sha256).hexdigest()
    assert valid_signature("private-secret", raw, signature)
    assert not valid_signature("private-secret", b"modified", signature)
    payload = {"object": "page", "entry": [{"id": "7", "changes": [
        {"field": "leadgen", "value": {"leadgen_id": "100"}},
        {"field": "leadgen", "value": {"leadgen_id": "../unsafe"}},
    ]}]}
    assert find_meta_ids(payload, "7") == {"100"}
    assert find_meta_ids(payload, "8") == set()
    assert find_whatsapp_messages(payload, "7", "20") == []

