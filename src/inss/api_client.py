"""Client-side direct INSS requests from the OAuth code exchange onward."""
import base64
import binascii
import json
import re
import time
import uuid
from datetime import date, datetime
from io import BytesIO
from urllib.parse import quote

import requests

from .medical import list_medical_reports
from .session import API, UA, session_benefits, token_claims

ARQ = 'https://vip-pmeuinss-arq.inss.gov.br/apis'
CATALOG = [
    {'path': '/usuarioservices/info/{cpf}', 'query': {'refreshPedidos': 'false'}, 'response': 'json',
     'description': 'Dados do usuário; CPF preenchido pela sessão; tokens removidos do retorno.'},
    {'path': '/hiscreServices/historicocreditos/{cpf}/{start}/{end}', 'query': {'captcha': '<opcional>'},
     'response': 'json',
     'description': 'Histórico de créditos. Datas DD-MM-YYYY (máx. 366 dias); use captcha quando ativo.'},
    {'path': '/hiscreServices/historicocreditosPdf/{cpf}/{start}/{end}', 'query': {'captcha': '<opcional>'},
     'response': 'pdf',
     'description': 'Extrato PDF de créditos; o token de captcha é de uso único.'},
    {'path': '/calculoBeneficioServices/concalPdf/{nb}', 'query': {}, 'response': 'pdf',
     'description': 'Carta de concessão para um NB da sessão; ausente para benefício indeferido.'},
    {'path': '/laudomedicoservices/pdf/{nb}', 'query': {}, 'response': 'pdf',
     'description': 'Laudo médico para um NB elegível da sessão; disponibilidade depende do INSS.'},
    {'path': '/crerServices/declaracaoCrerPdf/{nb}', 'query': {}, 'response': 'pdf',
     'description': 'CRER para um NB da sessão; ausente quando não há decisão de perícia médica.'},
    {'path': '/declaracaoAtividadeServices/declaracaoAtividadePdf/{cpf}', 'query': {}, 'response': 'pdf',
     'description': 'Declaração de atividade; ausente quando o cidadão não tem períodos de atividade.'},
    {'path': '/extratocnisservices/v2/extrato/{nit}', 'query': {}, 'response': 'json',
     'description': 'CNIS — extrato em JSON; NIT preenchido pela sessão.'},
    {'path': '/extratocnisservices/v2/vinculosPdf/{nit}', 'query': {}, 'response': 'pdf',
     'description': 'CNIS — vínculos em PDF.'},
    {'path': '/extratocnisservices/v2/remuneracoesPdf/{nit}', 'query': {}, 'response': 'pdf',
     'description': 'CNIS — remunerações em PDF.'},
    {'path': '/extratocnisservices/anocivilPdf/{nit}', 'query': {}, 'response': 'pdf',
     'description': 'CNIS — ano civil em PDF.'},
    {'path': '/extratocnisservices/dadoscompletosPdf/{nit}', 'query': {}, 'response': 'pdf',
     'description': 'CNIS — dados completos em PDF.'},
    {'path': '/extratocnisservices/dadoscompletos/{nit}', 'query': {}, 'response': 'json',
     'description': 'CNIS — dados completos em JSON; o client adiciona timestamp.'},
    {'path': '/SagService/tarefa', 'query': {}, 'response': 'json',
     'description': 'Lista de tarefas/protocolos administrativos (PAP) na base ARQ.'},
    {'path': '/SagService/tarefa/{protocolo}', 'query': {}, 'response': 'json',
     'description': 'Detalhe da tarefa/PAP: andamento, comentários e metadados de anexos.'},
    {'path': '/consolidadorservices/pap/{protocolo}', 'query': {}, 'response': 'pdf',
     'description': 'PDF do PAP em base64 puro; protocolo precisa estar na lista do ARQ.'},
]

PDF_REASONS = (
    ('/calculoBeneficioServices/concalPdf/', 'carta_nao_concedida'),
    ('/laudomedicoservices/pdf/', 'laudo_nao_encontrado'),
    ('/crerServices/declaracaoCrerPdf/', 'crer_sem_decisao_pericia_medica'),
    ('/declaracaoAtividadeServices/declaracaoAtividadePdf/', 'declaracao_sem_periodos_atividade'),
    ('/hiscreServices/historicocreditosPdf/', 'hiscre_sem_documento'),
    ('/extratocnisservices/', 'cnis_documento_indisponivel'),
    ('/consolidadorservices/pap/', 'pap_documento_indisponivel'),
)
CNIS_JSON = {'/extratocnisservices/v2/extrato', '/extratocnisservices/dadoscompletos'}
CNIS_PDF = {
    '/extratocnisservices/v2/vinculosPdf', '/extratocnisservices/v2/remuneracoesPdf',
    '/extratocnisservices/anocivilPdf', '/extratocnisservices/dadoscompletosPdf',
}


class ApiError(Exception):
    def __init__(self, code, http_status=None):
        super().__init__(code)
        self.code = code
        self.http_status = http_status


def exchange_code(oauth_code, cpf):
    portal = 'https://meu.inss.gov.br/'
    client = 'autorizar.meu.inss.gov.br'
    if (not isinstance(oauth_code, str) or not 1 <= len(oauth_code) <= 4096
            or any(ord(char) < 33 for char in oauth_code)):
        raise ApiError('invalid_oauth_code')
    digits = re.sub(r'\D', '', cpf) if isinstance(cpf, str) else ''
    if not re.fullmatch(r'[0-9]{11}', digits):
        raise ApiError('invalid_cpf')
    cpf = digits
    base = API.rstrip('/')
    headers = {'User-Agent': UA, 'Accept': 'application/json', 'Origin': portal.rstrip('/'),
               'Referer': portal, 'userId': uuid.uuid4().hex[:25], 'sessionId': uuid.uuid4().hex[:25]}
    with requests.Session() as session:
        session.headers.update(headers)
        try:
            with session.get(base + f'/govbrservices/token/{quote(oauth_code, safe="")}/clientid/{client}',
                             params={'redirectURL': portal}, timeout=30, allow_redirects=False) as response:
                if response.status_code != 200:
                    raise ApiError('code_exchange_failed', response.status_code)
                try:
                    data = response.json()
                except ValueError:
                    raise ApiError('invalid_json') from None
        except requests.RequestException:
            raise ApiError('network_error') from None
        access = data.get('access_token') if isinstance(data, dict) else None
        if not isinstance(access, str) or not access:
            raise ApiError('access_token_missing')
        try:
            claims = token_claims(access)
        except Exception:
            raise ApiError('invalid_access_token') from None
        if str(claims.get('sub')) != cpf:
            raise ApiError('authenticated_identity_mismatch')
        headers['Authorization'] = 'Bearer ' + access
        headers['miToken'] = 'undefined'
        info_url = base + f'/usuarioservices/info/{cpf}'
        def get_info():
            try:
                with session.get(info_url, params={'refreshPedidos': 'false'}, headers=headers,
                                 timeout=30, allow_redirects=False) as response:
                    if response.status_code != 200:
                        raise ApiError('userinfo_bootstrap_failed' if headers['miToken']=='undefined'
                                       else 'authenticated_endpoint_failed', response.status_code)
                    try:
                        return response.json()
                    except ValueError:
                        raise ApiError('invalid_json') from None
            except requests.RequestException:
                raise ApiError('network_error') from None
        info = get_info()
        mi_token = info.get('miToken') if isinstance(info, dict) else None
        if not isinstance(mi_token, str) or not mi_token:
            raise ApiError('mi_token_missing')
        headers['miToken'] = mi_token
        get_info()
        return {'base_url': API, 'cpf': cpf, 'headers': headers}


def _context(credentials):
    if not isinstance(credentials, dict):
        raise ApiError('invalid_credentials')
    headers = credentials.get('headers')
    if not isinstance(headers, dict):
        raise ApiError('invalid_credentials')
    cpf = credentials.get('cpf')
    if not isinstance(cpf, str) or not re.fullmatch(r'[0-9]{11}', cpf):
        authorization = headers.get('Authorization')
        if not isinstance(authorization, str) or not authorization.startswith('Bearer '):
            raise ApiError('invalid_credentials')
        try:
            claims = token_claims(authorization.removeprefix('Bearer '))
        except Exception:
            raise ApiError('invalid_credentials') from None
        cpf = str(claims.get('sub') or '')
        if not re.fullmatch(r'[0-9]{11}', cpf):
            raise ApiError('invalid_credentials')
    return {'cpf': cpf, 'headers': headers}


def _base_url(credentials):
    base = credentials.get('base_url') if isinstance(credentials, dict) else None
    if base is None:
        base = API
    if not isinstance(base, str) or base.rstrip('/') != API.rstrip('/'):
        raise ApiError('invalid_base_url')
    return base.rstrip('/')


def _person(bundle):
    mi = bundle['headers'].get('miToken')
    if not isinstance(mi, str) or not mi:
        raise ApiError('invalid_credentials')
    try:
        claims = token_claims(mi)
    except Exception:
        raise ApiError('invalid_credentials') from None
    pessoa = claims.get('pessoa')
    if isinstance(pessoa, str):
        try:
            pessoa = json.loads(pessoa)
        except ValueError:
            pessoa = {}
    return pessoa if isinstance(pessoa, dict) else {}


def _nit(bundle):
    nit = re.sub(r'\D', '', str(_person(bundle).get('nitPrevalente') or ''))
    if re.fullmatch(r'[0-9]{1,15}', nit):
        return nit
    return bundle['cpf']


def _no_query(query):
    if query:
        raise ApiError('query_not_allowed')


def _captcha_query(query):
    if not query:
        return {}
    if set(query) != {'captcha'} or not isinstance(query.get('captcha'), str):
        raise ApiError('query_not_allowed')
    token = query['captcha']
    if not 1 <= len(token) <= 4096 or any(ord(char) < 33 for char in token):
        raise ApiError('invalid_captcha')
    return {'captcha': token}


def resolve(path, query, bundle):
    if not isinstance(path, str) or len(path)>250 or not isinstance(query, dict):
        raise ApiError('invalid_request')
    if path == CATALOG[0]['path']:
        if query not in ({}, {'refreshPedidos': False}, {'refreshPedidos': 'false'}):
            raise ApiError('query_not_allowed')
        return path.replace('{cpf}', bundle['cpf']), {'refreshPedidos': 'false'}, 'json'
    match = re.fullmatch(
        r'/hiscreServices/(historicocreditosPdf|historicocreditos)/\{cpf\}/(\d{2}-\d{2}-\d{4})/(\d{2}-\d{2}-\d{4})',
        path)
    if match:
        try:
            start, end = (datetime.strptime(value, '%d-%m-%Y').date() for value in match.groups()[1:])
        except ValueError:
            raise ApiError('invalid_dates') from None
        if start > end or end > date.today() or (end-start).days > 366:
            raise ApiError('invalid_dates')
        resolved_query = _captcha_query(query)
        kind = 'pdf' if match[1] == 'historicocreditosPdf' else 'json'
        return path.replace('{cpf}', bundle['cpf'].lstrip('0') or '0'), resolved_query, kind
    match = re.fullmatch(
        r'/(calculoBeneficioServices/concalPdf|laudomedicoservices/pdf|crerServices/declaracaoCrerPdf)/([0-9]{1,15})',
        path)
    if match:
        _no_query(query)
        mi = bundle['headers'].get('miToken')
        if not isinstance(mi, str) or not mi:
            raise ApiError('invalid_credentials')
        try:
            allowed = (list_medical_reports(mi) if match[1].startswith('laudomedico')
                       else session_benefits(mi))
        except ValueError:
            raise ApiError('invalid_session_token') from None
        if match[2] not in {benefit['benefit_number'] for benefit in allowed}:
            raise ApiError('benefit_outside_session')
        return path, {}, 'pdf'
    if path == '/declaracaoAtividadeServices/declaracaoAtividadePdf/{cpf}':
        _no_query(query)
        return path.replace('{cpf}', bundle['cpf']), {}, 'pdf'
    if path.startswith('/extratocnisservices/') and path.endswith('/{nit}'):
        base_path = path.removesuffix('/{nit}')
        if base_path not in CNIS_JSON | CNIS_PDF:
            raise ApiError('path_not_allowed')
        _no_query(query)
        resolved = path.replace('{nit}', _nit(bundle))
        if base_path == '/extratocnisservices/dadoscompletos':
            return resolved, {'timestamp': str(int(time.time() * 1000))}, 'json'
        return resolved, {}, 'json' if base_path in CNIS_JSON else 'pdf'
    if path == '/SagService/tarefa':
        _no_query(query)
        return path, {}, 'json'
    match = re.fullmatch(r'/SagService/tarefa/([0-9]{1,30})', path)
    if match:
        _no_query(query)
        return path, {'nome': str(_person(bundle).get('nome') or '')}, 'json'
    match = re.fullmatch(r'/consolidadorservices/pap/([0-9]{1,30})', path)
    if match:
        _no_query(query)
        return path, {}, 'pdf'
    raise ApiError('path_not_allowed')


def redact_tokens(value, tokens=()):
    private = {'accesstoken', 'refreshtoken', 'idtoken', 'mitoken', 'token', 'jwt',
               'authorization', 'cookie', 'cookies', 'setcookie', 'password'}
    if isinstance(value, dict):
        return {key: redact_tokens(item, tokens) for key, item in value.items()
                if re.sub(r'[^a-z]', '', key.lower()) not in private}
    if isinstance(value, list):
        return [redact_tokens(item, tokens) for item in value]
    if isinstance(value, str):
        for token in tokens:
            if token:
                value = value.replace(token, '[redacted]')
    return value


def benefits(credentials):
    bundle = _context(credentials)
    mi = bundle['headers'].get('miToken')
    if not isinstance(mi, str) or not mi:
        raise ApiError('invalid_credentials')
    try:
        return session_benefits(mi)
    except ValueError:
        raise ApiError('invalid_session_token') from None


def _read_body(response, limit):
    deadline = time.monotonic()+90
    with BytesIO() as buffer:
        for chunk in response.iter_content(65536):
            if buffer.tell() + len(chunk) > limit or time.monotonic() > deadline:
                raise ApiError('upstream_response_limit')
            buffer.write(chunk)
        return buffer.getvalue()


def _message(body):
    try:
        data = json.loads(body)
    except (ValueError, UnicodeError):
        data = None
    if isinstance(data, dict):
        for key in ('result', 'mensagem', 'message', 'error'):
            value = data.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()[:500]
        return None
    text = body.decode('utf-8', 'replace').strip()
    return text[:500] if text else None


def _pdf_reason(path):
    for prefix, reason in PDF_REASONS:
        if path.startswith(prefix):
            return reason
    return 'documento_indisponivel'


def _semantic_pdf(path, body, result, tokens):
    try:
        data = json.loads(body)
    except (ValueError, UnicodeError):
        return None
    if isinstance(data, dict):
        message = _message(body)
        error = 'documento_indisponivel'
        reason = _pdf_reason(path)
        if message and ('robô' in message.lower() or 'robo' in message.lower()):
            error, reason = 'captcha_required', 'hiscre_captcha'
        elif path.startswith('/hiscreServices/historicocreditosPdf/') and data.get('mensagem'):
            error, reason = 'documento_indisponivel', 'hiscre_sem_documento'
        return dict(result, error=error, reason=reason,
                    **({'message': redact_tokens(message, tokens)} if message else {}))
    return None


def _pap_protocols(session):
    with session.get(ARQ + '/SagService/tarefa', timeout=(5, 30), allow_redirects=False) as response:
        if response.status_code != 200:
            return None
        try:
            data = response.json()
        except ValueError:
            raise ApiError('protocol_lookup_failed') from None
    if not isinstance(data, list):
        raise ApiError('protocol_lookup_failed')
    protocols = set()
    for task in data:
        if not isinstance(task, dict):
            continue
        for key in ('protocolo', 'protocoloINSS', 'numeroProtocolo'):
            digits = re.sub(r'\D', '', str(task.get(key) or ''))
            if digits:
                protocols.add(digits)
    return protocols


def _decode_pap(body):
    text = body.decode('ascii', 'replace').strip()
    candidates = [text]
    try:
        parsed = json.loads(text)
        if isinstance(parsed, str):
            candidates.append(parsed)
    except (ValueError, UnicodeError):
        pass
    for candidate in candidates:
        try:
            return base64.b64decode(''.join(candidate.split()), validate=True)
        except (ValueError, binascii.Error):
            continue
    return None


def fetch(credentials, path, query=None):
    base = _base_url(credentials)
    bundle = _context(credentials)
    resolved_path, resolved_query, kind = resolve(path, {} if query is None else query, bundle)
    headers = bundle['headers']
    authorization = headers.get('Authorization')
    auth_token = authorization.removeprefix('Bearer ') if isinstance(authorization, str) else ''
    mi_token = headers.get('miToken') if isinstance(headers.get('miToken'), str) else ''
    tokens = (auth_token, mi_token)
    if isinstance(resolved_query.get('captcha'), str):
        tokens += (resolved_query['captcha'],)
    pap_pdf = resolved_path.startswith('/consolidadorservices/pap/')
    task_detail = resolved_path.startswith('/SagService/tarefa/')
    host = ARQ if resolved_path == '/SagService/tarefa' else base
    with requests.Session() as session:
        session.headers.update(headers)
        if pap_pdf or task_detail:
            protocols = _pap_protocols(session)
            if protocols is None:
                raise ApiError('protocol_lookup_failed')
            if resolved_path.rsplit('/', 1)[1] not in protocols:
                raise ApiError('protocol_outside_session')
        with session.get(host + resolved_path, params=resolved_query, timeout=(5, 30),
                         allow_redirects=False, stream=True) as response:
            result = {'upstream_status': response.status_code, 'content_type': kind}
            if kind == 'json':
                if response.status_code != 200:
                    return dict(result, error='upstream_http_error')
                body = _read_body(response, 2_000_000)
                try:
                    data = json.loads(body)
                except (ValueError, UnicodeError):
                    raise ApiError('upstream_invalid_json') from None
                return dict(result, data=redact_tokens(data, tokens))
            body = _read_body(response, 8_000_000)
            if response.status_code == 404:
                message = _message(body)
                reason = _pdf_reason(resolved_path)
                if message or path.startswith('/laudomedicoservices/pdf/'):
                    return dict(result, error='documento_indisponivel', reason=reason,
                                **({'message': redact_tokens(message, tokens)} if message else {}))
                return dict(result, error='upstream_http_error')
            if response.status_code != 200:
                return dict(result, error='upstream_http_error')
            if body.startswith(b'%PDF-'):
                return dict(result, body=body)
            if pap_pdf:
                decoded = _decode_pap(body)
                if decoded is not None:
                    if len(decoded) > 8_000_000:
                        raise ApiError('upstream_response_limit')
                    if decoded.startswith(b'%PDF-'):
                        return dict(result, body=decoded)
            semantic = _semantic_pdf(resolved_path, body, result, tokens)
            if semantic is not None:
                return semantic
            raise ApiError('upstream_invalid_pdf')
