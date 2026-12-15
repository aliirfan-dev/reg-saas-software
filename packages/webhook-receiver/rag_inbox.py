"""Python 3.11+ receiver for RAG+ workspace events. Use a private SQLite connection."""
import hashlib
import hmac
import json
import re
import time
from datetime import datetime


def _uuid(value):
    return isinstance(value, str) and re.fullmatch(
        r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}",
        value, re.I | re.ASCII,
    )


def _unique(pairs):
    values = dict(pairs)
    if len(values) != len(pairs):
        raise ValueError("duplicate field")
    return values


class Inbox:
    def __init__(self, db, *, tenant_id, subscription, action, key, version):
        if not (
            _uuid(tenant_id) and _uuid(subscription)
            and isinstance(action, str) and re.fullmatch(r"[a-z_]+\.[a-z_-]+", action)
            and isinstance(key, str) and re.fullmatch(r"[A-Za-z0-9_-]{43}", key)
            and type(version) is int and 1 <= version <= 2**53 - 1
        ):
            raise ValueError("INVALID_EVENT_BINDING")
        self._db = db
        self._scope = (tenant_id, subscription)
        self._key = key.encode("ascii")
        self._version = str(version)
        self._action = action
        self._idle()
        db.execute("""CREATE TABLE IF NOT EXISTS rag_inbox (
            tenant TEXT NOT NULL, subscription TEXT NOT NULL, delivery TEXT NOT NULL,
            event_id TEXT NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL,
            received INTEGER NOT NULL, processed INTEGER,
            PRIMARY KEY(tenant,subscription,delivery), UNIQUE(tenant,subscription,event_id))""")

    def _idle(self):
        if self._db.in_transaction or self._db.isolation_level is not None:
            raise RuntimeError("INBOX_REQUIRES_AUTOCOMMIT")

    def receive(self, headers, raw):
        """Pass header pairs with duplicates preserved and the original body bytes."""
        self._idle()
        tenant, sub = self._scope
        fields = {}
        for name, value in headers:
            name = name.lower()
            if name.startswith("x-rag-"):
                if name in fields or not isinstance(value, str):
                    raise ValueError("INVALID_EVENT_SIGNATURE")
                fields[name] = value
        delivery = fields.get("x-rag-delivery")
        stamp = fields.get("x-rag-time", "")
        signature = fields.get("x-rag-signature", "")
        if not (
            isinstance(raw, bytes) and len(raw) <= 8192 and _uuid(delivery)
            and fields.get("x-rag-subscription") == sub
            and fields.get("x-rag-version") == self._version
            and fields.get("x-rag-schema", "1") == "1"
            and re.fullmatch("[0-9]{10}", stamp) and abs(int(time.time()) - int(stamp)) <= 300
            and re.fullmatch("[0-9a-f]{64}", signature)
        ):
            raise ValueError("INVALID_EVENT_SIGNATURE")
        prefix = ".".join((sub, delivery, self._version, stamp, "")).encode("ascii")
        if not hmac.compare_digest(hmac.new(self._key, prefix + raw, "sha256").hexdigest(), signature):
            raise ValueError("INVALID_EVENT_SIGNATURE")
        try:
            text = raw.decode("utf-8")
            event = json.loads(text, object_pairs_hook=_unique)
            if not (
                isinstance(event, dict)
                and set(event) == {"tenantId", "eventId", "targetId", "action", "occurredAt"}
                and _uuid(event["eventId"])
                and (event["targetId"] is None or _uuid(event["targetId"]))
                and re.fullmatch(
                    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})",
                    event["occurredAt"],
                )
            ):
                raise ValueError()
            datetime.fromisoformat(event["occurredAt"])
        except (TypeError, ValueError, RecursionError):
            raise ValueError("INVALID_EVENT_BODY") from None
        if event["tenantId"] != tenant or event["action"] != self._action:
            raise ValueError("EVENT_CONFLICT")
        digest = hashlib.sha256(raw).hexdigest()
        saved = self._db.execute(
            """INSERT INTO rag_inbox(tenant,subscription,delivery,event_id,digest,body,received)
            VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING""",
            (*self._scope, delivery, event["eventId"], digest, text, time.time_ns() // 1000000),
        )
        if saved.rowcount == 1:
            return "applied"
        prior = self._db.execute(
            "SELECT delivery,digest FROM rag_inbox WHERE tenant=? AND subscription=? AND event_id=?",
            (*self._scope, event["eventId"]),
        ).fetchone()
        if prior and tuple(prior) == (delivery, digest):
            return "duplicate"
        raise ValueError("EVENT_CONFLICT")

    def pending(self):
        self._idle()
        row = self._db.execute(
            """SELECT delivery,body FROM rag_inbox WHERE tenant=? AND subscription=?
            AND processed IS NULL ORDER BY received,delivery LIMIT 1""", self._scope,
        ).fetchone()
        return (row[0], json.loads(row[1])) if row else None

    def acknowledge(self, delivery):
        self._idle()
        return self._db.execute(
            """UPDATE rag_inbox SET processed=? WHERE tenant=? AND subscription=?
            AND delivery=? AND processed IS NULL""",
            (time.time_ns() // 1000000, *self._scope, delivery),
        ).rowcount == 1
