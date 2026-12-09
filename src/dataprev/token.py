"""Espera do token do CadÚnico: o que a página e o callback dizem a cada volta.



O token chega no fragmento da URL que o redirect entrega, não por XHR: medido em

execução real, o sucesso não faz nenhuma chamada de API no navegador. Por isso a

espera lê a página e escuta as respostas do callback, em vez de adivinhar por tempo.

"""

from __future__ import annotations

import time
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import Error as PlaywrightError

from auth.browser_login import login_failure
from auth.govbr import AuthError, fragment_param

from . import callback

SSO_HOST = "sso.acesso.gov.br"

ACCOUNT_FIELD = 'input[name="accountId"], input#accountId'

PASSWORD_SELECTOR = 'input[type="password"]'

WAIT_SECONDS = 40

TOKEN_WAIT_SECONDS = 8

TOKEN_SLOW_SECONDS = 20

TOKEN_AFTER_DOCUMENT_SECONDS = 6

POLL_SECONDS = 0.25

TRANSIENT_RETRIES = 2

TRANSIENT_WAIT_SECONDS = 5



def fragment_params(fragment):
    """Nomes dos parâmetros do fragmento, sem valores: o token pode estar nele."""
    if "?" not in fragment:
        return []
    return sorted(parse_qs(fragment.split("?", 1)[1], keep_blank_values=True))

def storage_keys(page):
    """Chaves do localStorage da página final: nomes, nunca valores."""
    try:
        return sorted(page.evaluate("() => Object.keys(window.localStorage)") or [])
    except PlaywrightError:
        return []

def application_token(page):
    """Bearer que o SPA do CadÚnico guardou, ou `""` enquanto a página navega."""
    try:
        token = page.evaluate("() => window.localStorage.getItem('token')") or ""
        return token or fragment_param(page.url, "token")
    except PlaywrightError:
        return ""

def callback_outcome(page, watch=None):
    """Desfecho conclusivo do callback: o da resposta observada ou o da URL atual."""
    if watch is not None and watch.outcome is not None:
        return watch.outcome
    try:
        return callback.classify(page.url)
    except PlaywrightError:
        return None

def retry_transient(page, watch, outcome, deadline):
    """Espera uma resposta nova quando o gateway sinaliza falha passageira.

    A espera é curta e limitada: se o retorno não mudar, quem insiste é o
    ``--retry`` do fluxo, com nova autorização. Devolve o token que aparecer e o
    desfecho novo, quando houver.
    """
    if watch is not None:
        watch.outcome = None
    for _ in range(int(TRANSIENT_WAIT_SECONDS / POLL_SECONDS)):
        if time.monotonic() >= deadline:
            break
        time.sleep(POLL_SECONDS)
        token = application_token(page)
        if token:
            return token, None
        change = callback_outcome(page, watch)
        if change is not None and change != outcome and (
                change.http_status is not None or change.code != outcome.code):
            return "", change
    return "", None

def wait_for_token(page, receipt, timeout=TOKEN_WAIT_SECONDS, watch=None,
                   slow_timeout=TOKEN_SLOW_SECONDS):
    """Espera o desfecho autenticado, que pode chegar por SSO silencioso.

    Erro definitivo no callback encerra a espera na hora, sem gastar o timeout.
    Falha passageira sinalizada ganha uma espera curta por uma resposta nova e,
    se nada mudar, também encerra. No silêncio — nenhum callback, nenhuma
    resposta — vale a janela curta; ela só cresce enquanto a aplicação ainda não
    carregou, porque depois disso não há o que ler.
    """
    started = time.monotonic()
    fast_deadline = started + timeout
    slow_deadline = started + max(slow_timeout, timeout)
    deadline = fast_deadline
    retries = TRANSIENT_RETRIES
    events = receipt.setdefault("callback_events", [])
    while time.monotonic() < deadline:
        token = application_token(page)
        if token:
            if watch is not None and watch.document_at is not None:
                receipt["token_after_document_ms"] = round(
                    (time.monotonic() - watch.document_at) * 1000)
            return token
        try:
            failure = login_failure(page)
        except PlaywrightError:
            failure = None
        if failure:
            raise AuthError(failure.code, http_status=getattr(failure, "status", None))
        outcome = callback_outcome(page, watch)
        while outcome is not None:
            events.append(outcome.event((time.monotonic() - started) * 1000))
            if outcome.kind == "terminal" or not retries:
                raise AuthError(outcome.code, http_status=outcome.http_status)
            retries -= 1
            token, change = retry_transient(page, watch, outcome, slow_deadline)
            if token:
                return token
            if change is None:
                raise AuthError(outcome.code, http_status=outcome.http_status)
            outcome = change
        time.sleep(POLL_SECONDS)
        if watch is None or watch.document_at is None:
            deadline = slow_deadline
        else:
            deadline = min(slow_deadline,
                           max(fast_deadline, watch.document_at + TOKEN_AFTER_DOCUMENT_SECONDS))
    events.append(callback.Outcome("silent", "callback_silent").event(
        (time.monotonic() - started) * 1000))
    if watch is not None:
        receipt["callback_silence"] = {"redirect_seen": watch.redirect_seen,
                                      "last_document": watch.last_document,
                                      "errors": watch.errors,
                                      "empty_200s": watch.empty_200s}
    url = urlsplit(page.url)
    receipt["final_host"] = url.hostname or ""
    receipt["final_path"] = url.path
    receipt["final_has_hash"] = bool(url.fragment)
    receipt["final_fragment_params"] = fragment_params(url.fragment)
    receipt["final_storage_keys"] = storage_keys(page)
    return ""

def wait_outcome(page, receipt, timeout=WAIT_SECONDS):
    """Espera o primeiro desfecho útil: token do SSO silencioso ou formulário de CPF.

    Um único laço, de propósito: esperar o token com prazo fixo antes de olhar o
    formulário custa esse prazo inteiro em todo login frio.
    """
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        token = application_token(page)
        if token:
            return "token", token
        try:
            if urlsplit(page.url).hostname == SSO_HOST and page.query_selector(ACCOUNT_FIELD):
                return "account", ""
            failure = login_failure(page)
        except PlaywrightError:
            failure = None
        if failure:
            raise AuthError(failure.code, http_status=getattr(failure, "status", None))
        time.sleep(0.5)
    receipt["final_host"] = urlsplit(page.url).hostname or ""
    return "unknown", ""

def callback_watch(page):
    """Escuta as respostas do callback; sem eventos na página sobra a leitura da URL."""
    watch = callback.CallbackWatch()
    try:
        page.on("response", watch.observe)
    except PlaywrightError:
        return None
    return watch
