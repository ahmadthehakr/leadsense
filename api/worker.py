import logging
from celery import Celery
from psycopg import connect
from psycopg.rows import dict_row
from .config import DATABASE_URL, REDIS_URL
from .workflows import process

logger = logging.getLogger(__name__)
celery = Celery("leadsense", broker=REDIS_URL)
celery.conf.update(
    task_serializer="json", accept_content=["json"], task_ignore_result=True,
    broker_connection_retry_on_startup=True, broker_connection_timeout=3,
    broker_transport_options={"socket_connect_timeout": 3, "socket_timeout": 3}, task_time_limit=110, worker_prefetch_multiplier=1,
    beat_schedule={"process-pending": {"task": "leadsense.consume", "schedule": 5.0},
                   "expire-sessions": {"task": "leadsense.expire", "schedule": 3600.0}},
)

@celery.task(name="leadsense.expire")
def expire():
    with connect(DATABASE_URL, connect_timeout=5) as db:
        db.execute("DELETE FROM sessions WHERE expires_at <= now()")
        db.execute("UPDATE jobs SET status='review',error='Delivery outcome unknown' "
                   "WHERE kind='outreach' AND status='processing' AND run_after<=now()")

@celery.task(name="leadsense.consume")
def consume():
    with connect(DATABASE_URL, row_factory=dict_row, connect_timeout=5) as db:
        job = db.execute("SELECT * FROM jobs WHERE status='pending' AND run_after<=now() "
                         "ORDER BY run_after,id LIMIT 1 FOR UPDATE SKIP LOCKED").fetchone()
        if not job:
            return
        if job["kind"] == "outreach":
            db.execute("UPDATE jobs SET status='processing',run_after=now()+interval '5 minutes' WHERE id=%s", (job["id"],))
            db.commit()
        try:
            with db.transaction():
                process(db, job)
                db.execute("UPDATE jobs SET status='done',error=NULL WHERE id=%s", (job["id"],))
        except Exception as error:
            name = type(error).__name__
            logger.warning("LeadSense job %s (%s) failed: %s", job["id"], job["kind"], name)
            attempts = job["attempts"] + 1
            if job["kind"] == "outreach" or attempts >= 5:
                db.execute("UPDATE jobs SET status='review',attempts=%s,error=%s WHERE id=%s",
                           (attempts, name, job["id"]))
            else:
                db.execute("UPDATE jobs SET attempts=%s,error=%s,run_after=now()+(%s * interval '1 second') WHERE id=%s",
                           (attempts, name, 2 ** attempts * 15, job["id"]))

