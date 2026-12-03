from uuid import uuid4
from psycopg.types.json import Jsonb
from .metrics import score
from .security import utcnow

FIELDS = ("id","name","email","phone","source","value","stage","expected_close","assignee","notes",
          "created_at","closed_at","version","first_response_at","first_response_by","score","reasons")
LIST_FIELDS = ",".join(field for field in FIELDS if field != "notes")

def lead_view(row):
    from .metrics import tier
    return {"id": row["id"], "name": row["name"], "email": row["email"], "phone": row["phone"],
            "source": row["source"], "value": float(row["value"]), "stage": row["stage"],
            "expectedClose": row["expected_close"] or "", "assignee": row["assignee"] or "",
            "notes": row.get("notes", ""), "createdAt": row["created_at"], "version": row["version"],
            "firstResponseAt": row["first_response_at"], "score": row["score"], "tier": tier(row["score"]),
            "reasons": row["reasons"]}

def lead_values(lead):
    return (lead.name, lead.email.lower(), lead.phone, lead.source, lead.value, lead.stage,
            lead.expectedClose, lead.assignee, lead.notes)

def sop_for(connection, tenant):
    return connection.execute("SELECT sop FROM tenants WHERE id=%s", (tenant,)).fetchone()["sop"]

def insert_lead(connection, tenant, lead, external_id=None, model_score=None, created_at=None, closed_at=None):
    priority, reasons = score(lead, sop_for(connection, tenant), model_score)
    return connection.execute(
        "INSERT INTO leads (id,tenant_id,name,email,phone,source,value,stage,expected_close,assignee,notes,"
        "external_id,model_score,score,reasons,created_at,closed_at) VALUES "
        "(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) "
        "ON CONFLICT (tenant_id,source,external_id) DO NOTHING RETURNING *",
        (uuid4(), tenant, *lead_values(lead), external_id, model_score, priority, Jsonb(reasons),
         created_at or utcnow(), closed_at)
    ).fetchone()

def edit_lead(connection, tenant, lead_id, data):
    current = connection.execute(
        "SELECT stage,closed_at,model_score,conversation_signal FROM leads WHERE tenant_id=%s AND id=%s AND version=%s FOR UPDATE",
        (tenant, lead_id, data.version)
    ).fetchone()
    if not current:
        return None
    priority, reasons = score(data, sop_for(connection, tenant), current["model_score"], current["conversation_signal"])
    closed_at = None
    if data.stage in {"won", "lost"}:
        closed_at = current["closed_at"] if data.stage == current["stage"] else utcnow()
    return connection.execute(
        "UPDATE leads SET name=%s,email=%s,phone=%s,source=%s,value=%s,stage=%s,expected_close=%s,"
        "assignee=%s,notes=%s,score=%s,reasons=%s,closed_at=%s,version=version+1 "
        "WHERE tenant_id=%s AND id=%s RETURNING *",
        (*lead_values(data), priority, Jsonb(reasons), closed_at, tenant, lead_id)
    ).fetchone()

