from collections import Counter
from datetime import datetime, timedelta
from .config import ZONE

RULES = (
    ("has_email", "Email supplied", 20),
    ("has_phone", "Phone supplied", 20),
    ("has_value", "Opportunity value recorded", 25),
    ("has_close_date", "Expected close date recorded", 15),
    ("is_qualified", "Qualified by staff", 20),
)
OPEN = {"new", "qualified"}
CLOSED = {"won", "lost"}

def features(lead):
    return dict(zip((rule[0] for rule in RULES), (
        bool(lead.email), bool(lead.phone), lead.value > 0, bool(lead.expectedClose), lead.stage == "qualified"
    ), strict=True))

def score(lead, sop=None, model_score=None, conversation_signal=False):
    flags = features(lead)
    sop = sop or {}
    factor = 0.7 if model_score is not None else 1
    weights = {key: sop.get(key, default) for key, _, default in RULES}
    denominator = sum(weights.values()) or 1
    reasons = [{"label": label, "weight": round(weights[key] / denominator * 100 * factor, 2)}
               for key, label, _ in RULES if flags[key]]
    if model_score is not None:
        reasons.append({"label": "Model intent score", "weight": round(0.3 * model_score, 2)})
    if conversation_signal:
        for reason in reasons:
            reason["weight"] = round(reason["weight"] * 0.9, 2)
        reasons.append({"label": "Lead replied in WhatsApp", "weight": 10})
    return min(100, round(sum(reason["weight"] for reason in reasons))), reasons

def tier(value):
    return "High" if value >= 75 else "Medium" if value >= 45 else "Low"

def overview(leads, period, now):
    today = now.astimezone(ZONE).date()
    start = {"Daily": today, "Weekly": today - timedelta(days=today.weekday()),
             "Monthly": today.replace(day=1), "Yearly": today.replace(month=1, day=1)}[period]
    intake = lambda row: row["created_at"].astimezone(ZONE).date()
    attention = sorted((row for row in leads if row["stage"] in OPEN),
                       key=lambda row: (-row["score"], row["created_at"]))[:15]
    months = []
    for offset in range(-5, 1):
        year, month = divmod(today.year * 12 + today.month - 1 + offset, 12)
        label = f"{year:04d}-{month + 1:02d}"
        cohort = [row for row in leads if intake(row).strftime("%Y-%m") == label]
        active = [row for row in cohort if row["stage"] in OPEN]
        closed = [row for row in cohort if row["stage"] in CLOSED]
        revenue = sum(float(row["value"]) for row in leads if row["stage"] == "won" and row["closed_at"]
                      and row["closed_at"].astimezone(ZONE).strftime("%Y-%m") == label)
        months.append({"label": label, "revenue": revenue, "active": len(active),
                       "pipeline": sum(float(row["value"]) for row in active),
                       "conversion": round(100 * sum(row["stage"] == "won" for row in closed) / len(closed), 1) if closed else 0})
    return sum(start <= intake(row) <= today for row in leads), attention, months

def admin_report(leads, users, now):
    today = now.astimezone(ZONE).date()
    forecast = sum(float(row["value"]) * (0.55 if row["stage"] == "qualified" else 0.15) for row in leads
                   if row["stage"] in OPEN and row["expected_close"] and today <= row["expected_close"] < today + timedelta(days=30))
    rows = []
    for user in users:
        workload = [row for row in leads if (row["first_response_by"] or row["assignee"]) == user["id"]]
        received = [(row["first_response_at"] - row["created_at"]).total_seconds() / 3600 for row in workload if row["first_response_at"]]
        waiting = [(now - row["created_at"]).total_seconds() / 3600 for row in workload if not row["first_response_at"]]
        rows.append({"name": user["name"], "total": len(workload), "responded": len(received),
                     "within24": sum(x <= 24 for x in received), "within48": sum(x <= 48 for x in received),
                     "overdue24": sum(x > 24 for x in waiting), "overdue48": sum(x > 48 for x in waiting)})
    return {"forecast": round(forecast, 2), "sources": Counter(row["source"] for row in leads).most_common(), "response": rows}

def duplicate_groups(leads):
    keys = {}
    for row in leads:
        for kind, value in (("Email", row["email"]), ("Phone", row["phone"])):
            if value:
                keys.setdefault(f"{kind}: {value}", []).append(row)
    return [(key, rows) for key, rows in keys.items() if len(rows) > 1]

