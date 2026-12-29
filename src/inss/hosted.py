"""Authenticated browser-login API: queued logins and encrypted OAuth code delivery."""
import asyncio
from contextlib import asynccontextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
import hmac
import json
import os
import re
import signal
import sys

from cryptography.fernet import Fernet
from pydantic import ValidationError
from starlette.applications import Starlette
from starlette.responses import JSONResponse
from starlette.routing import Route

from contracts.hosted import AuthJobRequest
from .hosted_store import ServiceError, Store
from .http_login import load_env_file

OWNER = ContextVar('inss_owner')
MAX_BODY = 65536


@dataclass(repr=False)
class Config:
    database: str
    encryption_key: str = field(repr=False)
    api_key: str = field(repr=False)
    clients: dict = field(repr=False)

    @classmethod
    def from_file(cls):
        values = load_env_file(os.environ.get('INSS_CONFIG_FILE', '/run/secrets/service.env'))
        config = cls(values['INSS_DATABASE'], values['INSS_ENCRYPTION_KEY'],
                     values['OPENROUTER_API_KEY'], json.loads(values['INSS_CLIENTS']))
        Fernet(config.encryption_key)
        if not isinstance(config.clients, dict) or not config.clients or any(
                not isinstance(name, str) or not re.fullmatch(r'[a-zA-Z0-9_-]{1,64}', name)
                or not isinstance(entry, dict) or not isinstance(entry.get('token'), str)
                or len(entry['token'])<32
                for name, entry in config.clients.items()):
            raise ValueError('invalid_service_config')
        if len({entry['token'] for entry in config.clients.values()})!=len(config.clients):
            raise ValueError('duplicate_client_keys')
        return config


class Service:
    def __init__(self, config, *, store=None):
        self.config = config
        self.store = store or Store(config.database, config.encryption_key)

    def enqueue(self, owner, cpf, password, idem=None):
        try:
            credentials = AuthJobRequest(cpf=cpf, password=password)
        except ValidationError:
            raise ServiceError('invalid_credentials_input') from None
        if idem is not None and (not isinstance(idem, str) or not re.fullmatch(r'[A-Za-z0-9_-]{8,128}', idem)):
            raise ServiceError('invalid_idempotency_key')
        return self.store.enqueue(owner, {'cpf': re.sub(r'\D', '', credentials.cpf),
                                          'password': credentials.password}, idem)

    async def login_worker(self, credentials):
        credentials['api_key'] = self.config.api_key
        process = await asyncio.create_subprocess_exec(sys.executable, '-m', 'inss.hosted_worker',
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, start_new_session=os.name!='nt')
        try:
            body = (json.dumps(credentials)+'\n').encode()
            credentials.clear()
            stdout, _ = await asyncio.wait_for(process.communicate(body), timeout=240)
            if process.returncode or len(stdout)>500_000:
                return {'success': False, 'code': 'login_worker_error'}
            return json.loads(stdout)
        except asyncio.TimeoutError:
            return {'success': False, 'code': 'login_timeout'}
        finally:
            credentials.clear()
            # Reap the worker's whole group, including browser descendants, on every exit.
            if os.name!='nt':
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            elif process.returncode is None:
                process.kill()
            await process.wait()

    async def work(self):
        while True:
            job = self.store.claim()
            if job is None:
                await asyncio.sleep(.5)
                continue
            job_id, owner, credentials = job
            try:
                result = await self.login_worker(credentials)
                timing = result.get('timing')
                if isinstance(timing, dict):
                    timing.pop('oauth_code', None)
                if result.get('success'):
                    oauth_code = result.get('oauth_code')
                    if (not isinstance(oauth_code, str) or not 1 <= len(oauth_code) <= 4096
                            or any(ord(char) < 33 for char in oauth_code)):
                        self.store.finish(job_id, owner, code='oauth_code_invalid', timing=timing)
                    else:
                        self.store.finish(job_id, owner, oauth_code=oauth_code, code='ok', timing=timing)
                else:
                    self.store.finish(job_id, owner, code=result.get('code') or 'login_worker_error', timing=timing)
            except asyncio.CancelledError:
                self.store.finish(job_id, owner, code='worker_stopped')
                raise
            except Exception:
                self.store.finish(job_id, owner, code='login_worker_error')
            finally:
                credentials.clear()


class AccessControl:
    def __init__(self, app, config):
        self.app, self.config = app, config

    async def __call__(self, scope, receive, send):
        if scope['type']!='http':
            return await self.app(scope, receive, send)
        if scope['path']=='/healthz':
            return await self.app(scope, receive, send)
        headers = dict(scope.get('headers', []))
        value = headers.get(b'authorization', b'').decode('latin-1')
        token = value[7:] if value.startswith('Bearer ') else ''
        owner = None
        for name, entry in self.config.clients.items():
            if hmac.compare_digest(token.encode('utf-8'), entry['token'].encode('utf-8')):
                owner = name
        if owner is None:
            return await JSONResponse({'error': 'unauthorized'}, 401,
                headers={'WWW-Authenticate': 'Bearer', 'Cache-Control': 'no-store'})(scope, receive, send)
        marker = OWNER.set(owner)
        try:
            # Bound and buffer inputs before invoking the REST surface.
            body = bytearray()
            if scope['method'] in ('POST','PUT','PATCH'):
                while True:
                    message = await receive()
                    if message['type']=='http.disconnect':
                        return
                    body.extend(message.get('body', b''))
                    if len(body)>MAX_BODY:
                        return await JSONResponse({'error': 'request_too_large'}, 413)(scope, receive, send)
                    if not message.get('more_body', False):
                        break
            consumed = False
            async def replay():
                nonlocal consumed
                if not consumed and scope['method'] in ('POST','PUT','PATCH'):
                    consumed = True
                    return {'type': 'http.request', 'body': bytes(body), 'more_body': False}
                return await receive()
            async def private_send(message):
                if message['type']=='http.response.start':
                    message['headers'] = list(message.get('headers', []))+[(b'cache-control',b'no-store'),
                        (b'x-content-type-options',b'nosniff')]
                await send(message)
            await self.app(scope, replay, private_send)
        finally:
            OWNER.reset(marker)


def create_app(config, *, service=None, start_worker=True):
    service = service or Service(config)

    @asynccontextmanager
    async def lifespan(app):
        worker = asyncio.create_task(service.work()) if start_worker else None
        app.state.worker = worker
        try:
            yield
        finally:
            if worker:
                worker.cancel()
                try:
                    await worker
                except asyncio.CancelledError:
                    pass

    async def body(request, model):
        try:
            value = await request.json()
        except (ValueError, UnicodeError):
            raise ServiceError('invalid_json') from None
        if not isinstance(value, dict) or value.keys() - model.model_fields.keys():
            raise ServiceError('invalid_fields')
        return value

    async def endpoint(request, name):
        try:
            owner, params = OWNER.get(), request.path_params
            if name=='start':
                values = await body(request, AuthJobRequest)
                result = service.enqueue(owner, values.get('cpf'), values.get('password'), request.headers.get('Idempotency-Key'))
                return JSONResponse(result, 202)
            if name=='job':
                result = service.store.job(owner, params['job_id'])
            else:
                raise ServiceError('not_found', 404)
            return JSONResponse(result)
        except ServiceError as error:
            return JSONResponse({'error': error.code}, error.status)
        except Exception:
            return JSONResponse({'error': 'service_error'}, 500)

    async def health(request):
        if start_worker and app.state.worker.done():
            return JSONResponse({'status':'worker_unavailable'}, 503)
        return JSONResponse({'status':'ok', 'service':'meu-inss', 'version':'1.0.0'})

    def routed(name):
        async def handle(request):
            return await endpoint(request, name)
        return handle

    app = Starlette(lifespan=lifespan, routes=[Route('/healthz', health),
        Route('/v1/auth/jobs', routed('start'), methods=['POST']),
        Route('/v1/auth/jobs/{job_id}', routed('job'))])
    app.state.service = service
    return AccessControl(app, config)


def main():
    import uvicorn
    os.umask(0o077)
    config = Config.from_file()
    uvicorn.run(create_app(config), host='0.0.0.0', port=8091, access_log=False, log_level='warning')


if __name__=='__main__':
    main()
