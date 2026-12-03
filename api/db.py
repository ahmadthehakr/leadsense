from pathlib import Path
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool
from .config import DATABASE_URL

def make_pool():
    if not DATABASE_URL:
        raise RuntimeError("DATABASE_URL is required")
    return ConnectionPool(DATABASE_URL, min_size=1, max_size=10, open=False,
                          kwargs={"row_factory": dict_row, "connect_timeout": 5})

def migrate(connection):
    connection.execute(Path(__file__).with_name("schema.sql").read_text(encoding="utf-8"))

