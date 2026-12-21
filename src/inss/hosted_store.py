"""Encrypted login job storage and a single browser claim across local processes."""
from contextlib import contextmanager
import json
from pathlib import Path
import secrets
import sqlite3
import time

from cryptography.fernet import Fernet


class ServiceError(Exception):
    def __init__(self, code, status=400):
        super().__init__(code)
        self.code, self.status = code, status


class Store:
    def __init__(self, path, key, *, queue_limit=16):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.cipher = Fernet(key)
        self.queue_limit = queue_limit
        with self.db() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS jobs (
                    id TEXT PRIMARY KEY, owner TEXT NOT NULL, idem TEXT,
                    state TEXT NOT NULL, created REAL NOT NULL, deadline REAL NOT NULL,
                    payload BLOB, code TEXT, timing TEXT, oauth_code BLOB,
                    UNIQUE(owner, idem));
                CREATE UNIQUE INDEX IF NOT EXISTS one_browser ON jobs((1)) WHERE state='running';
            ''')
            columns = {row['name'] for row in db.execute('PRAGMA table_info(jobs)')}
            if 'oauth_code' not in columns:
                db.execute('ALTER TABLE jobs ADD COLUMN oauth_code BLOB')
            db.execute('DROP TABLE IF EXISTS sessions')
        self.path.chmod(0o600)

    @contextmanager
    def db(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    def seal(self, value):
        return self.cipher.encrypt(json.dumps(value).encode())

    def open(self, value):
        return json.loads(self.cipher.decrypt(value))

    @staticmethod
    def prune(db, now):
        db.execute("UPDATE jobs SET state='failed',code='job_expired',payload=NULL,oauth_code=NULL WHERE state='queued' AND deadline<?", (now,))
        db.execute("UPDATE jobs SET state='failed',code='worker_lost',payload=NULL,oauth_code=NULL WHERE state='running' AND deadline<?", (now,))
        db.execute("DELETE FROM jobs WHERE state IN ('succeeded','failed') AND created<?", (now-86400,))

    def enqueue(self, owner, credentials, idem=None):
        now = time.time()
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            self.prune(db, now)
            row = db.execute('SELECT id FROM jobs WHERE owner=? AND idem=?', (owner, idem)).fetchone() if idem else None
            if row:
                job_id = row['id']
            else:
                if db.execute("SELECT count(*) FROM jobs WHERE state IN ('queued','running')").fetchone()[0] >= self.queue_limit:
                    raise ServiceError('login_queue_full', 429)
                if db.execute("SELECT count(*) FROM jobs WHERE owner=? AND state IN ('queued','running')", (owner,)).fetchone()[0] >= 4:
                    raise ServiceError('client_queue_full', 429)
                job_id = secrets.token_urlsafe(24)
                db.execute("INSERT INTO jobs(id,owner,idem,state,created,deadline,payload) VALUES(?,?,?,'queued',?,?,?)",
                           (job_id, owner, idem, now, now+600, self.seal(credentials)))
        return self.job(owner, job_id)

    def job(self, owner, job_id):
        with self.db() as db:
            self.prune(db, time.time())
            row = db.execute('SELECT * FROM jobs WHERE id=? AND owner=?', (job_id, owner)).fetchone()
            if not row:
                raise ServiceError('job_not_found', 404)
            position = db.execute("SELECT count(*) FROM jobs WHERE state='queued' AND (created<? OR (created=? AND id<=?))",
                                  (row['created'], row['created'], row['id'])).fetchone()[0] if row['state']=='queued' else None
            oauth_code = self.open(row['oauth_code']) if row['oauth_code'] is not None else None
            return {'job_id': row['id'], 'status': row['state'], 'created_at': row['created'],
                    'queue_position': position, 'oauth_code': oauth_code, 'code': row['code'],
                    'timing': json.loads(row['timing']) if row['timing'] else None}

    def claim(self):
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            self.prune(db, time.time())
            if db.execute("SELECT 1 FROM jobs WHERE state='running'").fetchone():
                return None
            row = db.execute("SELECT * FROM jobs WHERE state='queued' ORDER BY created,id LIMIT 1").fetchone()
            if not row:
                return None
            # A lost worker fails the job; a password is never retained for automatic replay.
            db.execute("UPDATE jobs SET state='running',deadline=?,payload=NULL WHERE id=?", (time.time()+300, row['id']))
            return row['id'], row['owner'], self.open(row['payload'])

    def finish(self, job_id, owner, *, oauth_code=None, code='ok', timing=None):
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute("SELECT 1 FROM jobs WHERE id=? AND owner=? AND state='running'", (job_id, owner)).fetchone()
            if not row:
                return
            state = 'succeeded' if oauth_code is not None else 'failed'
            sealed_code = self.seal(oauth_code) if oauth_code is not None else None
            db.execute('UPDATE jobs SET state=?,oauth_code=?,code=?,timing=?,payload=NULL WHERE id=?',
                       (state, sealed_code, code, json.dumps(timing), job_id))
