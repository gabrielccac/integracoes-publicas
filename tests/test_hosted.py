"""Offline trust-boundary, queue, ownership and OAuth-code login API tests."""
import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
import io
import json
import sqlite3
import sys
import time

from cryptography.fernet import Fernet
import pytest
import requests
from starlette.testclient import TestClient

from inss import hosted, hosted_worker
from inss.hosted_store import ServiceError, Store


def jwt(**claims):
    return 'fixture.'+base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip('=')+'.fixture'


def bundle(exp=None):
    expiry = time.time()+3600 if exp is None else exp
    return {'cpf':'01234567890', 'headers': {'Authorization':'Bearer '+jwt(sub='01234567890', exp=expiry, iat=expiry-3600),
        'miToken': jwt(exp=expiry, iat=expiry-3600, nbs=['123'], nbsJson={'listaBeneficios':[
            {'numero':'123','codigoEspecie':31}]}), 'User-Agent':'fixture-real-UA', 'sessionId':'fixture'}, 'cookies':[]}


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def denied(*args, **kwargs):
        pytest.fail('Offline hosted tests cannot use the network')
    monkeypatch.setattr(requests.sessions.Session, 'request', denied)


@pytest.fixture
def service(tmp_path):
    config = hosted.Config(str(tmp_path/'state.db'), Fernet.generate_key().decode(), 'fixture-vision-key',
        {'alpha': {'token':'a'*40}, 'bravo': {'token':'b'*40}})
    return hosted.Service(config)


def test_worker_returns_only_oauth_code(monkeypatch):
    seen = {}
    def fake_login(session, cpf, password, api_key, *, receipt=None, optimize_interactions=False,
                   batch_captcha=False, oauth_code_only=False):
        seen['oauth_code_only'] = oauth_code_only
        receipt['oauth_code'] = 'fixture-oauth-code'
        receipt['elapsed_ms'] = 10
    monkeypatch.setattr(hosted_worker, 'login', fake_login)
    monkeypatch.setattr(sys, 'stdin', io.StringIO('{"cpf":"01234567890","password":"fixture-password","api_key":"fixture-key"}\n'))
    out = io.StringIO()
    monkeypatch.setattr(sys, 'stdout', out)
    hosted_worker.main()
    assert seen == {'oauth_code_only': True}
    assert json.loads(out.getvalue()) == {
        'success': True, 'oauth_code': 'fixture-oauth-code', 'timing': {'elapsed_ms': 10}}


def test_encryption_and_single_global_browser_claim(service):
    first = service.enqueue('alpha','01234567890','fixture-password','fixture-key')
    assert service.enqueue('alpha','01234567890','fixture-password','fixture-key')['job_id']==first['job_id']
    service.enqueue('bravo','01234567890','fixture-password')
    peer = Store(service.config.database, service.config.encryption_key)
    with ThreadPoolExecutor(2) as pool:
        claims = list(pool.map(lambda store: store.claim(), [service.store, peer]))
    assert sum(claim is not None for claim in claims)==1
    assert b'fixture-password' not in service.store.path.read_bytes()
    with sqlite3.connect(service.store.path) as db:
        assert db.execute("SELECT payload FROM jobs WHERE state='running'").fetchone()[0] is None
    job_id, owner, _ = next(claim for claim in claims if claim)
    peer.finish(job_id, owner, code='two_factor_required')
    assert service.store.claim() is not None


def test_queue_limit_and_expired_jobs_clear_password_payload(service):
    service.store.queue_limit = 1
    queued = service.enqueue('alpha','01234567890','fixture-password')
    with pytest.raises(ServiceError, match='login_queue_full'):
        service.enqueue('bravo','01234567890','fixture-password')
    with service.store.db() as db:
        db.execute('UPDATE jobs SET deadline=0')
    assert service.store.claim() is None
    assert service.store.job('alpha',queued['job_id'])['code']=='job_expired'
    with service.store.db() as db:
        assert db.execute('SELECT payload FROM jobs').fetchone()[0] is None


def test_queued_worker_stores_encrypted_oauth_code_and_discards_password(service,monkeypatch):
    queued = service.enqueue('alpha','01234567890','fixture-password')
    seen = []
    async def worker(credentials):
        seen.append(dict(credentials))
        return {'success':True,'oauth_code':'fixture-oauth-code',
                'timing':{'elapsed_ms':10,'oauth_code':'should-not-leak'}}
    monkeypatch.setattr(service,'login_worker',worker)
    async def run():
        task = asyncio.create_task(service.work())
        for _ in range(100):
            await asyncio.sleep(.005)
            if service.store.job('alpha',queued['job_id'])['status']=='succeeded':
                break
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    asyncio.run(run())
    assert len(seen)==1 and seen[0]['password']=='fixture-password'
    result = service.store.job('alpha',queued['job_id'])
    assert result['status']=='succeeded' and result['oauth_code']=='fixture-oauth-code'
    assert result['timing']=={'elapsed_ms':10}
    assert 'session_id' not in result
    assert b'fixture-password' not in service.store.path.read_bytes()
    assert b'fixture-oauth-code' not in service.store.path.read_bytes()


def test_worker_rejects_invalid_oauth_code(service,monkeypatch):
    queued = service.enqueue('alpha','01234567890','fixture-password')
    async def worker(credentials):
        return {'success':True,'oauth_code':'bad code with spaces','timing':{'elapsed_ms':10}}
    monkeypatch.setattr(service,'login_worker',worker)
    async def run():
        task = asyncio.create_task(service.work())
        for _ in range(100):
            await asyncio.sleep(.005)
            if service.store.job('alpha',queued['job_id'])['status']=='failed':
                break
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    asyncio.run(run())
    result = service.store.job('alpha',queued['job_id'])
    assert result['status']=='failed' and result['code']=='oauth_code_invalid' and result['oauth_code'] is None


def test_failed_login_returns_no_oauth_code(service,monkeypatch):
    queued = service.enqueue('alpha','01234567890','fixture-password')
    async def worker(credentials):
        return {'success':False,'code':'invalid_credentials'}
    monkeypatch.setattr(service,'login_worker',worker)
    async def run():
        task = asyncio.create_task(service.work())
        for _ in range(100):
            await asyncio.sleep(.005)
            if service.store.job('alpha',queued['job_id'])['status']=='failed':
                break
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    asyncio.run(run())
    result = service.store.job('alpha',queued['job_id'])
    assert result['status']=='failed' and result['code']=='invalid_credentials'
    assert result['oauth_code'] is None


def test_failed_claim_is_not_retried_after_worker_loss(service):
    queued = service.enqueue('alpha','01234567890','fixture-password')
    service.store.claim()
    with service.store.db() as db:
        db.execute('UPDATE jobs SET deadline=0')
    assert service.store.claim() is None
    assert service.store.job('alpha',queued['job_id'])['code']=='worker_lost'


def test_rest_auth_ownership_idempotency_and_oauth_code(service):
    app = hosted.create_app(service.config,service=service,start_worker=False)
    auth = {'Authorization':'Bearer '+'a'*40}
    other = {'Authorization':'Bearer '+'b'*40}
    with TestClient(app) as client:
        assert client.get('/healthz').status_code==200
        assert client.post('/v1/auth/jobs',json={}).status_code==401
        started = client.post('/v1/auth/jobs',headers={**auth,'Idempotency-Key':'fixture-idem'},
                              json={'cpf':'01234567890','password':'fixture-password'})
        again = client.post('/v1/auth/jobs',headers={**auth,'Idempotency-Key':'fixture-idem'},
                            json={'cpf':'01234567890','password':'fixture-password'})
        assert started.status_code==202 and again.json()['job_id']==started.json()['job_id']
        job_id = started.json()['job_id']
        assert started.json()['oauth_code'] is None
        missing = client.get('/v1/auth/jobs/'+job_id,headers=other)
        assert missing.status_code==404
        claimed = service.store.claim()
        assert claimed[0]==job_id
        service.store.finish(job_id,'alpha',oauth_code='fixture-oauth-code',timing={'elapsed_ms':10})
        done = client.get('/v1/auth/jobs/'+job_id,headers=auth)
        assert done.status_code==200
        assert done.json()['status']=='succeeded' and done.json()['oauth_code']=='fixture-oauth-code'
        assert done.json()['timing']=={'elapsed_ms':10}
        assert done.headers['Cache-Control']=='no-store'
        assert done.headers['X-Content-Type-Options']=='nosniff'
        assert client.post('/v1/auth/jobs',headers=auth,content='x'*65537).status_code==413
        assert client.post('/v1/auth/jobs',headers=auth,json={'cpf':'bad','password':'fixture-password'}).json()=={'error':'invalid_credentials_input'}


def test_browser_only_surface_removes_sessions_and_remote_mcp(service):
    auth = {'Authorization': 'Bearer ' + 'a' * 40}
    assert not hasattr(hosted, 'fetch')
    assert not hasattr(service, 'request')
    assert not hasattr(service.store, 'session')
    with TestClient(hosted.create_app(service.config, service=service, start_worker=False)) as client:
        for path in ('/v1/sessions/x', '/v1/sessions/x/credentials', '/v1/sessions/x/renew',
                     '/v1/catalog', '/v1/sessions/x/request'):
            assert client.get(path, headers=auth).status_code == 404
            assert client.post(path, headers=auth, json={}).status_code == 404
        assert client.post('/mcp', headers=auth, json={}).status_code == 404


def test_rest_validation_preserves_errors(service):
    auth = {'Authorization': 'Bearer ' + 'a' * 40}
    with TestClient(hosted.create_app(service.config, service=service, start_worker=False)) as client:
        login = '/v1/auth/jobs'
        cases = [
            (login, [], auth, 400, 'invalid_fields'),
            (login, {'extra': True}, auth, 400, 'invalid_fields'),
            (login, {'cpf': 12345678901, 'password': 'sample'}, auth, 400, 'invalid_credentials_input'),
            (login, {'cpf': '01234567890\n', 'password': 'sample'}, auth, 400, 'invalid_credentials_input'),
            (login, {'cpf': '01234567890'}, auth, 400, 'invalid_credentials_input'),
        ]
        for path, payload, headers, status, code in cases:
            response = client.post(path, headers=headers, json=payload)
            assert response.status_code == status
            assert response.json() == {'error': code}
        assert client.get('/v1/auth/jobs/missing', headers=auth).status_code == 404
