import argparse
import json
from datetime import datetime
from pathlib import Path
from uuid import UUID
from psycopg import connect
from psycopg.rows import dict_row
from pydantic import Field, ValidationError, field_validator
from .config import DATABASE_URL
from .leads import insert_lead
from .models import LeadInput

class ReviewedLead(LeadInput):
    externalId: str = Field(min_length=1, max_length=140)
    createdAt: datetime
    closedAt: datetime | None = None

    @field_validator("createdAt", "closedAt")
    @classmethod
    def time_zone_required(cls, value):
        if value and value.utcoffset() is None:
            raise ValueError("Include the UTC offset")
        return value

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("file", type=Path)
    parser.add_argument("--tenant", type=UUID, required=True)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    raw = json.loads(args.file.read_text(encoding="utf-8-sig"))
    if not isinstance(raw, list) or len(raw) > 10000:
        raise SystemExit("Provide a JSON array with up to 10,000 reviewed records")
    records, seen = [], set()
    for index, item in enumerate(raw, 1):
        try:
            row = ReviewedLead.model_validate(item)
        except ValidationError as error:
            fields = ", ".join(".".join(map(str, issue["loc"])) for issue in error.errors())
            raise SystemExit(f"Invalid fields on reviewed row {index}: {fields}") from None
        key = (row.source, row.externalId)
        if key in seen or (row.closedAt and row.closedAt < row.createdAt):
            raise SystemExit(f"Repeated identity or invalid close date on row {index}")
        seen.add(key)
        records.append(row)
    if not args.apply:
        print("Validated", len(records), "reviewed records")
        return
    with connect(DATABASE_URL, row_factory=dict_row, connect_timeout=5) as db:
        if not db.execute("SELECT 1 FROM tenants WHERE id=%s", (args.tenant,)).fetchone():
            raise SystemExit("Workspace not found")
        count = sum(bool(insert_lead(db, args.tenant, row, row.externalId, created_at=row.createdAt,
                                     closed_at=row.closedAt)) for row in records)
    print("Inserted", count, "records. Retained existing:", len(records) - count)

if __name__ == "__main__":
    main()

