"""Client tests for validated Meu INSS document endpoints and absence mapping."""
import base64
import json
import time
from unittest.mock import MagicMock

import pytest
import requests
from test_hosted import bundle, jwt

from inss import api_client


def make_response(status, body=b'', json_data=None):
    response = MagicMock(status_code=status)
    response.__enter__.return_value = response
    response.iter_content.return_value = [body]
    if json_data is not None:
        response.json.return_value = json_data
    return response


def test_catalog_resolves_all_validated_document_endpoints():
    b = bundle()
    path, query, kind = api_client.resolve('/extratocnisservices/v2/extrato/{nit}', {}, b)
    assert path.endswith('/01234567890') and query == {} and kind == 'json'
    for name in ('v2/vinculosPdf', 'v2/remuneracoesPdf', 'anocivilPdf', 'dadoscompletosPdf'):
        path, query, kind = api_client.resolve(f'/extratocnisservices/{name}/{{nit}}', {}, b)
        assert path.endswith('/01234567890') and query == {} and kind == 'pdf'
    path, query, kind = api_client.resolve('/extratocnisservices/dadoscompletos/{nit}', {}, b)
    assert path.endswith('/01234567890') and query['timestamp'].isdigit() and kind == 'json'
    for endpoint in ('calculoBeneficioServices/concalPdf', 'laudomedicoservices/pdf',
                     'crerServices/declaracaoCrerPdf'):
        path, query, kind = api_client.resolve(f'/{endpoint}/123', {}, b)
        assert path.endswith('/123') and query == {} and kind == 'pdf'
    path, query, kind = api_client.resolve(
        '/declaracaoAtividadeServices/declaracaoAtividadePdf/{cpf}', {}, b)
    assert path.endswith('/01234567890') and query == {} and kind == 'pdf'
    path, query, kind = api_client.resolve('/SagService/tarefa', {}, b)
    assert path == '/SagService/tarefa' and query == {} and kind == 'json'
    path, query, kind = api_client.resolve('/consolidadorservices/pap/123456789', {}, b)
    assert path.endswith('/123456789') and query == {} and kind == 'pdf'


def test_catalog_uses_nit_from_session_token():
    expiry = time.time()+3600
    mi = jwt(exp=expiry, iat=expiry-3600, nbs=['123'],
             nbsJson={'listaBeneficios': [{'numero': '123', 'codigoEspecie': 31}]},
             pessoa={'nitPrevalente': '12345678901'})
    credentials = {'headers': {'Authorization': 'Bearer '+jwt(sub='01234567890', exp=expiry),
                               'miToken': mi}}
    path, query, kind = api_client.resolve('/extratocnisservices/v2/extrato/{nit}', {}, credentials)
    assert path.endswith('/12345678901') and query == {} and kind == 'json'


@pytest.mark.parametrize('path,query', [
    ('/crerServices/declaracaoCrerPdf/999', {}),
    ('/extratocnisservices/v2/extrato/12345678901', {}),
    ('/consolidadorservices/pap/abc', {}),
    ('/hiscreServices/historicocreditos/{cpf}/01-01-2025/31-12-2025', {'captcha': 'bad token'}),
    ('/hiscreServices/historicocreditos/{cpf}/01-01-2025/31-12-2025', {'captcha': 'x', 'other': 'y'}),
    ('/hiscreServices/historicocreditos/{cpf}/01-01-2025/31-12-2025', {'captcha': 'x'*4097}),
])
def test_catalog_rejects_unknown_documents_and_bad_captcha(path, query):
    with pytest.raises(api_client.ApiError):
        api_client.resolve(path, query, bundle())


@pytest.mark.parametrize('path,status,body,error,reason', [
    ('/calculoBeneficioServices/concalPdf/123', 200,
     json.dumps({'httpCode': 404, 'result': 'Nenhum documento encontrado para o benefício digitado.'}).encode(),
     'documento_indisponivel', 'carta_nao_concedida'),
    ('/laudomedicoservices/pdf/123', 404,
     'O Laudo Médico não foi encontrado para esse benefício'.encode(),
     'documento_indisponivel', 'laudo_nao_encontrado'),
    ('/crerServices/declaracaoCrerPdf/123', 200,
     json.dumps({'httpCode': 404, 'result': 'Até o presente momento este benefício não possui '
                                             'Comunicado de Decisão de Perícia Médica'}).encode(),
     'documento_indisponivel', 'crer_sem_decisao_pericia_medica'),
    ('/declaracaoAtividadeServices/declaracaoAtividadePdf/{cpf}', 200,
     json.dumps({'httpCode': 404, 'result': 'Não foram encontrados períodos de atividades para este cidadão'}).encode(),
     'documento_indisponivel', 'declaracao_sem_periodos_atividade'),
    ('/hiscreServices/historicocreditosPdf/{cpf}/01-01-2025/31-12-2025', 200,
     json.dumps({'mensagem': 'Confirme que você não é um robô.'}).encode(),
     'captcha_required', 'hiscre_captcha'),
])
def test_semantic_document_absence_is_classified(monkeypatch, path, status, body, error, reason):
    monkeypatch.setattr(requests.sessions.Session, 'get', lambda *a, **k: make_response(status, body))
    result = api_client.fetch(bundle(), path, {})
    assert result['upstream_status'] == status
    assert result['error'] == error and result['reason'] == reason
    assert result['message']


def test_hiscre_pdf_forwards_captcha_and_returns_pdf(monkeypatch):
    captured = {}
    response = make_response(200, b'%PDF-1.4 fixture')
    def get(session, url, **kwargs):
        captured['url'] = url
        captured['params'] = kwargs['params']
        return response
    monkeypatch.setattr(requests.sessions.Session, 'get', get)
    result = api_client.fetch(bundle(), '/hiscreServices/historicocreditosPdf/{cpf}/01-01-2025/31-12-2025',
                              {'captcha': 'captcha-token'})
    assert captured['params'] == {'captcha': 'captcha-token'}
    assert result['body'] == b'%PDF-1.4 fixture'


def test_pap_validates_protocol_and_decodes_raw_base64(monkeypatch):
    pdf = b'%PDF-1.4 fixture %%EOF'
    calls = []
    def get(session, url, **kwargs):
        calls.append(url)
        if url.endswith('/SagService/tarefa'):
            return make_response(200, json_data=[{'protocolo': '123.456.789'}])
        return make_response(200, base64.b64encode(pdf))
    monkeypatch.setattr(requests.sessions.Session, 'get', get)
    result = api_client.fetch(bundle(), '/consolidadorservices/pap/123456789', {})
    assert result['body'] == pdf
    assert calls == [api_client.ARQ + '/SagService/tarefa',
                     api_client.API + '/consolidadorservices/pap/123456789']


def test_pap_rejects_protocol_outside_session(monkeypatch):
    calls = []
    def get(session, url, **kwargs):
        calls.append(url)
        return make_response(200, json_data=[{'protocolo': '999'}])
    monkeypatch.setattr(requests.sessions.Session, 'get', get)
    with pytest.raises(api_client.ApiError, match='protocol_outside_session'):
        api_client.fetch(bundle(), '/consolidadorservices/pap/123456789', {})
    assert calls == [api_client.ARQ + '/SagService/tarefa']


def test_benefits_reads_session_benefits_from_mi_token():
    assert api_client.benefits(bundle())[0]['benefit_number'] == '123'


def session_credentials(name):
    expiry = time.time()+3600
    mi = jwt(exp=expiry, iat=expiry-3600, nbs=['123'],
             nbsJson={'listaBeneficios': [{'numero': '123', 'codigoEspecie': 31}]},
             pessoa={'nitPrevalente': '12345678901', 'nome': name})
    return {'headers': {'Authorization': 'Bearer '+jwt(sub='01234567890', exp=expiry), 'miToken': mi}}


def test_task_detail_uses_session_name_and_validates_protocol(monkeypatch):
    credentials = session_credentials('Fixture Name')
    path, query, kind = api_client.resolve('/SagService/tarefa/123456789', {}, credentials)
    assert path == '/SagService/tarefa/123456789' and query == {'nome': 'Fixture Name'} and kind == 'json'
    calls = []
    def get(session, url, **kwargs):
        calls.append((url, kwargs.get('params')))
        if url.endswith('/SagService/tarefa'):
            return make_response(200, json_data=[{'protocolo': '123.456.789'}])
        return make_response(200, json.dumps({'numeroProtocolo': '123456789', 'nomeServico': 'Fixture'}).encode())
    monkeypatch.setattr(requests.sessions.Session, 'get', get)
    result = api_client.fetch(credentials, '/SagService/tarefa/123456789', {})
    assert result['data']['nomeServico'] == 'Fixture'
    assert calls == [(api_client.ARQ + '/SagService/tarefa', None),
                     (api_client.API + '/SagService/tarefa/123456789', {'nome': 'Fixture Name'})]


def test_task_detail_rejects_protocol_outside_session(monkeypatch):
    calls = []
    def get(session, url, **kwargs):
        calls.append(url)
        return make_response(200, json_data=[{'protocolo': '999'}])
    monkeypatch.setattr(requests.sessions.Session, 'get', get)
    with pytest.raises(api_client.ApiError, match='protocol_outside_session'):
        api_client.fetch(session_credentials('Fixture Name'), '/SagService/tarefa/123456789', {})
    assert calls == [api_client.ARQ + '/SagService/tarefa']
