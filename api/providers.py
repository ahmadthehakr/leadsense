from hashlib import sha256
from uuid import uuid4
import httpx
from .config import env
from .security import utcnow
from .workflows import graph_url

# Retry or fall back only after a definitive rejection. A network timeout can follow delivery.
DEFINITIVE_REJECTIONS = {400, 404, 422}

def whatsapp(lead, text, template):
    token, phone_id = env("WHATSAPP_ACCESS_TOKEN"), env("WHATSAPP_PHONE_ID")
    if not token or not phone_id:
        return None
    message = ({"type": "template", "template": {"name": template, "language": {"code": env("WHATSAPP_TEMPLATE_LANGUAGE", "en")}}}
               if template else {"type": "text", "text": {"body": text}})
    return httpx.post(graph_url(phone_id) + "/messages", headers={"Authorization": "Bearer " + token},
                      json={"messaging_product": "whatsapp", "to": lead["phone"], **message}, timeout=10)

def sms(lead, text):
    account, secret, sender = env("TWILIO_ACCOUNT_SID"), env("TWILIO_AUTH_TOKEN"), env("TWILIO_FROM")
    if not account or not secret or not sender:
        return None
    import re
    if not re.fullmatch(r"AC[0-9a-fA-F]{32}", account):
        raise RuntimeError("Invalid SMS configuration")
    return httpx.post("https://api.twilio.com/2010-04-01/Accounts/" + account + "/Messages.json",
                      auth=(account, secret), data={"To": "+" + lead["phone"], "From": sender, "Body": text}, timeout=10)

def email(lead, text, job_id):
    token, sender = env("RESEND_API_KEY"), env("CRM_FROM_EMAIL")
    if not token or not sender:
        return None
    return httpx.post("https://api.resend.com/emails", headers={"Authorization": "Bearer " + token,
                      "Idempotency-Key": str(job_id)}, json={"from": sender, "to": [lead["email"]],
                      "subject": "Following up on your inquiry", "text": text}, timeout=10)

def outreach(db, job, lead):
    payload = job["payload"]
    consent = lead["consent"]
    if not consent.get("basis"):
        raise RuntimeError("No contact consent")
    channel = None
    text, template = payload["message"], env("WHATSAPP_TEMPLATE_NAME")
    # Provider templates are required for the initial WhatsApp message.
    for name, enabled, send in (
        ("whatsapp", consent.get("whatsapp") and lead["phone"] and template, lambda: whatsapp(lead, text, template)),
        ("sms", consent.get("sms") and lead["phone"], lambda: sms(lead, text)),
        ("email", consent.get("email") and lead["email"], lambda: email(lead, text, job["id"])),
    ):
        if not enabled:
            continue
        response = send()
        if response is None or response.status_code in DEFINITIVE_REJECTIONS:
            continue
        response.raise_for_status()
        channel = name
        break
    if not channel:
        raise RuntimeError("No authorized channel accepted the message")
    recorded = "Approved template: " + template if channel == "whatsapp" else text
    db.execute("INSERT INTO conversations(id,tenant_id,lead_id,channel,direction,body,provider_id) "
               "VALUES (%s,%s,%s,%s,'outbound',%s,%s)",
               (uuid4(), job["tenant_id"], lead["id"], channel, recorded, str(job["id"])))
    db.execute("UPDATE leads SET first_response_at=now(),first_response_by=%s "
               "WHERE tenant_id=%s AND id=%s AND first_response_at IS NULL",
               (payload["operator"], job["tenant_id"], lead["id"]))

def capi(job, lead):
    token, dataset = env("META_CAPI_TOKEN"), env("META_CAPI_DATASET_ID")
    if not token or not dataset or not lead["consent"].get("conversion") or not lead["consent"].get("basis"):
        raise RuntimeError("Conversion delivery is disabled or lacks consent")
    if not lead["closed_at"] or lead["stage"] != "won":
        raise RuntimeError("Lead is not a confirmed sale")
    user_data = {key: [sha256(value.encode()).hexdigest()]
                 for key, value in (("em", lead["email"]), ("ph", lead["phone"])) if value}
    if not user_data:
        raise RuntimeError("No supported identifier for conversion")
    event = {"event_name": "Purchase", "event_time": int(lead["closed_at"].timestamp()),
             "event_id": str(job["id"]), "action_source": "system_generated", "user_data": user_data,
             "custom_data": {"currency": "PKR", "value": float(lead["value"])}}
    response = httpx.post(graph_url(dataset) + "/events", headers={"Authorization": "Bearer " + token},
                          json={"data": [event]}, timeout=10)
    response.raise_for_status()

def dispatch(db, job):
    lead = db.execute("SELECT * FROM leads WHERE tenant_id=%s AND id=%s FOR SHARE",
                      (job["tenant_id"], job["payload"]["lead"])).fetchone()
    if not lead:
        raise RuntimeError("Lead unavailable")
    if job["kind"] == "outreach":
        outreach(db, job, lead)
    else:
        capi(job, lead)

