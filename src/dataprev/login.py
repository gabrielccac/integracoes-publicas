"""Credenciamento gov.br no gateway do CadÚnico, inteiro no navegador.



O CadÚnico é um cliente OAuth2 de servidor: state, nonce e PKCE nascem na aplicação e

a troca do `code` acontece no próprio gateway, então não existe troca para fazer em

Python. Depois do callback o SPA guarda o token em ``localStorage``; é esse Bearer —

nunca o cookie de sessão — que autentica o transacional-api.



A espera do token vive em :mod:`dataprev.token` e a resolução do hCaptcha em

mod:`dataprev.captcha`; os nomes seguem reexportados aqui para quem já importava daqui.

"""

from __future__ import annotations




import time

from contextlib import ExitStack

from tempfile import TemporaryDirectory




import requests

from playwright.sync_api import Error as PlaywrightError, sync_playwright

from auth.browser_login import login_failure, submit_cpf, submit_password
from auth.govbr import AuthError
from auth.http_errors import observe, request_failure
from captcha import hcaptcha

from captcha.browser import ManagedBrowser, _x11 as _x11_display

from .captcha import CAPTCHA_MODAL_SECONDS, MODEL, solve_captcha

from .client import DataprevClient, ServiceError, claims, prepare

from .token import (PASSWORD_SELECTOR, callback_watch, wait_for_token, wait_outcome)



PORTAL = "https://cadunico.dataprev.gov.br/"

APPLICATION_HOST = "cadunico.dataprev.gov.br"

START = PORTAL + "transacional/api/oauth2/authorization/gateway-transacional"

CLIENT = "meucadunico.dataprev.gov.br"



def browser_source_label(headless=False):
    """De onde vem o display: Xvfb no Linux, a tela do usuário no resto, nada no headless."""
    if headless:
        return "chrome_headless"
    return "xvfb_chrome" if _x11_display() else "chrome_display"

def browser_leg(cpf, password, api_key, receipt, phase, cdp_url="", headless=False):
    """Gateway, CPF, hCaptcha, senha no próprio formulário e captura do token."""
    with ExitStack() as resources:
        playwright = resources.enter_context(sync_playwright())
        if cdp_url:
            receipt["browser_source"] = "external_cdp"
            browser = playwright.chromium.connect_over_cdp(cdp_url)
        else:
            receipt["browser_source"] = browser_source_label(headless)
            profile = resources.enter_context(TemporaryDirectory(prefix="dataprev-govbr-"))
            manager = ManagedBrowser(profile, quiet=True, headless=headless)
            resources.callback(manager.stop)
            browser = playwright.chromium.connect_over_cdp(manager.start(wait_ready=True))
            receipt["cdp_port"] = manager.cdp_port
            resources.callback(browser.close)
        page = browser.contexts[0].pages[0]
        receipt["browser_version"] = browser.version
        phase("gateway")
        page.goto(START, wait_until="domcontentloaded", timeout=45000)
        kind, value = wait_outcome(page, receipt)
        if kind == "token":
            receipt["sso_reused"] = True
            return value
        if kind != "account":
            raise AuthError("login_page_unrecognized")
        masked = f"{cpf[:3]}.{cpf[3:6]}.{cpf[6:9]}-{cpf[9:]}"
        phase("cpf")
        submit_cpf(page, masked, short_pauses=True)
        phase("captcha")
        with TemporaryDirectory(prefix="dataprev-captcha-") as images:
            deadline = time.monotonic() + CAPTCHA_MODAL_SECONDS
            while not hcaptcha.vis_modal(page) and not hcaptcha.page_state(
                    page, PASSWORD_SELECTOR).get("done"):
                failure = login_failure(page)
                if failure:
                    raise AuthError(failure.code)
                if time.monotonic() > deadline:
                    raise AuthError("captcha_challenge_missing")
                page.wait_for_timeout(500)
            solve_captcha(page, images, receipt, api_key)
        phase("password")
        watch = callback_watch(page)
        submit_password(page, password, APPLICATION_HOST, short_pauses=True)

        try:
            authorize = page.get_by_role("button", name="Autorizar", exact=True)
            if authorize.count() and authorize.first.is_visible():
                receipt["consent_clicked"] = True
                authorize.first.click(timeout=10000)
        except PlaywrightError:
            pass
        phase("token")
        token = wait_for_token(page, receipt, watch=watch)
        if not token:
            raise AuthError("token_not_captured")
        return token

def verify_token(session, token, cpf, receipt) -> None:
    """O Bearer precisa ser deste CPF, deste cliente e estar no prazo."""
    values = claims(token)
    receipt["token_audience"] = values.get("aud")
    if values.get("aud") != CLIENT:
        raise AuthError("token_wrong_audience")
    if str(values.get("sub")) != cpf:
        raise AuthError("identity_mismatch")
    try:
        if float(values.get("exp", 0)) <= time.time():
            raise AuthError("token_expired")
    except (TypeError, ValueError):
        raise AuthError("token_claims_unreadable") from None
    session.headers["Authorization"] = "Bearer " + token
    try:
        client = DataprevClient(session=session)
    except ServiceError as error:
        raise AuthError(error.code) from None
    try:
        authenticated = client.identity()
    except ServiceError as error:
        receipt["identity_status"] = error.status
        raise AuthError("identity_failed", http_status=error.status) from None
    receipt["identity_status"] = 200
    if authenticated != cpf:
        raise AuthError("identity_mismatch")

def login(session, cpf, password, api_key, *, receipt=None, cdp_url="", progress=None,
          headless=False):
    """Autentica a `requests.Session` do chamador no cadunico.dataprev.gov.br.

    Um login por chamada. Ao final a sessão carrega ``Authorization: Bearer`` com o
    token gov.br do CadÚnico; o token nunca entra no recibo.
    """
    receipt = {} if receipt is None else receipt
    receipt.update(success=False, state_delegated=True, identity_status=None,
                   phase_events=[], model=MODEL, callback_events=[])
    receipt.pop("callback_silence", None)
    receipt.pop("token_after_document_ms", None)
    receipt.pop("failure_stage", None)
    receipt.pop("failure_http_status", None)
    started = time.monotonic()

    def phase(name):
        receipt["phase_events"].append({"phase": name,
            "elapsed_ms": round((time.monotonic() - started) * 1000)})
        if progress:
            progress(name)

    observer = observe(session, receipt)
    observer.__enter__()
    try:
        if len(cpf) != 11 or not cpf.isascii() or not cpf.isdigit():
            raise AuthError("invalid_cpf_format")
        if not password:
            raise AuthError("password_missing_in_env")
        if not api_key:
            raise AuthError("solver_key_missing")
        if session.headers.get("Authorization") or session.cookies:
            raise AuthError("fresh_http_session_required")
        prepare(session)
        phase("browser_start")
        token = browser_leg(cpf, password, api_key, receipt, phase, cdp_url,
                            headless=headless)
        phase("identity")
        verify_token(session, token, cpf, receipt)
        receipt.update(success=True, code="ok")
        return receipt
    except AuthError as error:
        if error.http_status is not None:
            receipt["failure_http_status"] = error.http_status
        receipt["code"] = error.code
        raise
    except requests.RequestException as error:
        receipt["code"] = request_failure(error, receipt)
        raise AuthError(receipt["code"]) from None
    except PlaywrightError as error:
        receipt["browser_error_type"] = type(error).__name__
        receipt["code"] = "browser_error"
        raise AuthError("browser_error") from None
    except Exception as error:
        receipt["runtime_error_type"] = type(error).__name__
        receipt["code"] = "dataprev_login_runtime_error"
        raise AuthError("dataprev_login_runtime_error") from None
    finally:
        observer.__exit__(None, None, None)
        receipt["elapsed_ms"] = round((time.monotonic() - started) * 1000)
        events = receipt["phase_events"]
        if receipt.get("code") != "ok" and events:
            receipt.setdefault("failure_stage", events[-1]["phase"])
        receipt["phase_ms"] = {event["phase"]: (events[i + 1]["elapsed_ms"] if i + 1 < len(events)
            else receipt["elapsed_ms"]) - event["elapsed_ms"] for i, event in enumerate(events)}
