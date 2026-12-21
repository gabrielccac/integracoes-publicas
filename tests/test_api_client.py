"""Offline client-side direct request validation and token redaction tests."""
import time
from unittest.mock import MagicMock

import pytest
import requests
from test_hosted import bundle, jwt

from inss import api_client


@pytest.mark.parametrize('path,query', [
    ('https://example.com/',{}), ('//example.com/',{}), ('/../govbrservices/token/x',{}),
    ('/usuarioservices/info/99999999999',{}), ('/usuarioservices/info/{cpf}',{'refreshPedidos':'true'}),
    ('/calculoBeneficioServices/concalPdf/999',{}),
    ('/hiscreServices/historicocreditos/{cpf}/31-02-2026/01-03-2026',{}),
    ('/hiscreServices/historicocreditos/{cpf}/01-01-2020/01-01-2025',{}),
])
def test_catalog_rejects_arbitrary_urls_ids_dates_and_query(path,query):
    with pytest.raises(api_client.ApiError):
        api_client.resolve(path,query,bundle())


def test_catalog_supplies_own_cpf_and_redacts_nested_tokens():
    path, query, _ = api_client.resolve('/usuarioservices/info/{cpf}',{},bundle())
    assert path.endswith('/01234567890') and query=={'refreshPedidos':'false'}
    assert api_client.redact_tokens({'miToken':'secret','child':[{'access_token':'secret','name':'ok'}]}) == {
        'child':[{'name':'ok'}]}
    assert api_client.redact_tokens({'opaque':'prefix private-token'},('private-token',)) == {
        'opaque':'prefix [redacted]'}


def test_fetch_strips_tokens_and_does_not_follow_redirects(monkeypatch):
    response = MagicMock(status_code=200)
    response.__enter__.return_value = response
    response.iter_content.return_value = [b'{"miToken":"fixture-private","result":{"access_token":"hidden","ok":true}}']
    get = MagicMock(return_value=response)
    monkeypatch.setattr(requests.sessions.Session, 'get', get)
    result = api_client.fetch(bundle(),'/usuarioservices/info/{cpf}',{})
    assert result['data']=={'result':{'ok':True}}
    assert get.call_args.kwargs['allow_redirects'] is False
    assert get.call_args.args[0].endswith('/01234567890')


def test_fetch_accepts_exported_base_url_and_derives_cpf_from_token(monkeypatch):
    response = MagicMock(status_code=200)
    response.__enter__.return_value = response
    response.iter_content.return_value = [b'{"ok":true}']
    get = MagicMock(return_value=response)
    monkeypatch.setattr(requests.sessions.Session, 'get', get)
    credentials = {'base_url': 'https://vip-pmeuinss-api.inss.gov.br/apis/',
                   'headers': bundle()['headers']}
    result = api_client.fetch(credentials, '/usuarioservices/info/{cpf}', {})
    assert result['data']=={'ok':True}
    assert get.call_args.args[0].endswith('/01234567890')


def test_exchange_code_requests_tokens_directly_from_inss(monkeypatch):
    access = jwt(sub='01234567890', exp=time.time()+3600)
    responses = []
    for payload in ({'access_token': access}, {'miToken': 'mi-fixture'}, {'ok': True}):
        response = MagicMock(status_code=200)
        response.__enter__.return_value = response
        response.json.return_value = payload
        responses.append(response)
    calls = []
    def get(session, url, **kwargs):
        snapshot = dict(kwargs)
        if 'headers' in snapshot:
            snapshot['headers'] = dict(snapshot['headers'])
        calls.append((url, snapshot))
        return responses.pop(0)
    monkeypatch.setattr(requests.sessions.Session, 'get', get)
    credentials = api_client.exchange_code('fixture-code', '01234567890')
    assert credentials['base_url'] == api_client.API
    assert credentials['headers']['Authorization'] == 'Bearer ' + access
    assert credentials['headers']['miToken'] == 'mi-fixture'
    assert calls[0][0].startswith('https://vip-pmeuinss-api.inss.gov.br/apis/govbrservices/token/fixture-code/clientid/autorizar.meu.inss.gov.br')
    assert calls[1][0] == 'https://vip-pmeuinss-api.inss.gov.br/apis/usuarioservices/info/01234567890'
    assert calls[0][1]['params'] == {'redirectURL': 'https://meu.inss.gov.br/'}
    assert calls[1][1]['headers']['miToken'] == 'undefined'
    assert calls[2][1]['headers']['miToken'] == 'mi-fixture'


def test_exchange_code_rejects_invalid_code():
    with pytest.raises(api_client.ApiError, match='invalid_oauth_code'):
        api_client.exchange_code('bad code', '01234567890')


def test_fetch_rejects_non_official_base_url():
    credentials = {'base_url': 'https://evil.example/apis/', 'headers': bundle()['headers']}
    with pytest.raises(api_client.ApiError, match='invalid_base_url'):
        api_client.fetch(credentials, '/usuarioservices/info/{cpf}', {})


def test_fetch_bounds_response_size_and_rejects_non_pdf(monkeypatch):
    response = MagicMock(status_code=200)
    response.__enter__.return_value = response
    monkeypatch.setattr(requests.sessions.Session, 'get', lambda *args,**kwargs: response)
    response.iter_content.return_value = [b'x'*2_000_001]
    with pytest.raises(api_client.ApiError, match='upstream_response_limit'):
        api_client.fetch(bundle(),'/usuarioservices/info/{cpf}',{})
    response.iter_content.return_value = [b'<html>not a PDF</html>']
    with pytest.raises(api_client.ApiError, match='upstream_invalid_pdf'):
        api_client.fetch(bundle(),'/calculoBeneficioServices/concalPdf/123',{})
