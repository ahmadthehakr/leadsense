import argparse
import getpass
from uuid import uuid4
from psycopg import connect, sql
from .config import DATABASE_URL, env
from .db import migrate
from .models import Login
from .security import hash_password

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--migrate", action="store_true")
    parser.add_argument("--admin-email")
    parser.add_argument("--tenant", default="LeadSense")
    args = parser.parse_args()
    if not args.migrate and not args.admin_email:
        parser.error("Select --migrate or --admin-email")
    payload = None
    if args.admin_email:
        secret = getpass.getpass("Super-admin password (16–128 characters): ")
        if not 16 <= len(secret) <= 128 or secret != getpass.getpass("Repeat password: "):
            raise SystemExit("Password length or confirmation is invalid")
        payload = Login(email=args.admin_email, password=secret)
    with connect(DATABASE_URL, connect_timeout=5) as db:
        if args.migrate:
            migrate(db)
            if role_name := env("CRM_DB_ROLE"):
                role = sql.Identifier(role_name)
                db.execute(sql.SQL("GRANT USAGE ON SCHEMA public TO {}").format(role))
                db.execute(sql.SQL("GRANT SELECT, INSERT, UPDATE, DELETE ON tenants,users,sessions,leads,knowledge,jobs,conversations TO {}").format(role))
        if payload:
            db.execute("SELECT pg_advisory_xact_lock(891520932)")
            if db.execute("SELECT 1 FROM users WHERE email=%s", (payload.email.lower(),)).fetchone():
                raise SystemExit("This account already exists")
            tenant = uuid4()
            db.execute("INSERT INTO tenants(id,name) VALUES (%s,%s)", (tenant, args.tenant))
            db.execute("INSERT INTO users(id,tenant_id,name,email,password_hash,role) VALUES "
                       "(%s,%s,'Super Admin',%s,%s,'super-admin')",
                       (uuid4(), tenant, payload.email.lower(), hash_password(payload.password)))
            print("Workspace ID:", tenant)

if __name__ == "__main__":
    main()

