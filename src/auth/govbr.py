"""Transporte HTTP do SSO gov.br; captcha e browser pertencem ao chamador."""
from __future__ import annotations

import re
import secrets
from dataclasses import dataclass, field
from urllib.parse import parse_qs, urlencode, urljoin, urlsplit, urlunsplit

from .captcha import CaptchaProvider
from .form import Form, find_form, parse_forms
from .page_diagnostics import classify_page, is_upstream_rejection_page

AUTHZ = "https://sso.acesso.gov.br/authorize"
SSO_ORIGIN = "https://sso.acesso.gov.br"
DEFAULT_SCOPE = "openid profile email phone govbr_confiabilidades"
REDIRECTS = (301, 302, 303, 307, 308)
START_HOPS = 4
INVALID_MSG = re.compile(r"Usu[aá]rio e/ou senha inv[aá]lidos|\bERL0003900\b", re.I)
INVALID_CAPTCHA = re.compile(r"\bcaptcha\s+inv[aá]lido\b", re.I)
TWO_FACTOR = re.compile(r'<input\b[^>]*\b(?:name|id)=["\']otpInput["\']', re.I)


def fragment_param(url: str, name: str) -> str:
    """Valor único de um parâmetro na fragmento da URL (o fragmento nunca vai ao servidor)."""
    fragment = urlsplit(url).fragment
    if "?" not in fragment:
        return ""
    values = parse_qs(fragment.split("?", 1)[1]).get(name, [])
    return values[0] if len(values) == 1 else ""


def safe_url(url: str) -> str:
    """Somente origem/caminho: queries e fragments podem conter credenciais SSO."""
    parts = urlsplit(url)
    return urlunsplit((parts.scheme, parts.hostname or "", parts.path, "", ""))


class AuthError(RuntimeError):
    def __init__(self, code: str, evidence: str = "", *, http_status: int | None = None):
        # Não guardar HTML, URLs, corpos ou mensagens arbitrárias do servidor.
        super().__init__(code)
        self.code = code
        self.http_status = http_status


class TwoFactorRequired(AuthError):
    def __init__(self, evidence: str = "", *, http_status: int | None = None):
        super().__init__("two_factor_required", http_status=http_status)


@dataclass
class LoginPage:
    url: str = field(repr=False)
    html: str = field(repr=False)

    @property
    def kind(self) -> str:
        if TWO_FACTOR.search(self.html):
            return "two_factor"
        if find_form(self.html, has_field="password"):
            return "password"
        if find_form(self.html, has_field="accountId"):
            return "account"
        return "unknown"


class GovBrAuth:
    def __init__(self, session, captcha: CaptchaProvider, *,
                 client_id="comprasnet.gov.br",
                 redirect_uri="https://www.comprasnet.gov.br/seguro/landing_sso.asp",
                 scope=DEFAULT_SCOPE, timeout=30, diagnostics=None, start_url=None,
                 token_fragment_param=None, auto_authorize=False):
        self.s = session
        self.captcha = captcha
        self.start_url = start_url
        # Alguns clientes recebem o token no fragmento do redirecionamento final, em
        # vez de um `code` para trocar: o gateway faz a troca e devolve `#/?token=...`.
        self.token_fragment_param = token_fragment_param
        self.application_token: str | None = None
        self.state_delegated = start_url is not None
        self.client_id = client_id
        self.redirect_uri = redirect_uri
        self.scope = scope
        self.timeout = timeout
        self.diagnostics = diagnostics
        self.auto_authorize = auto_authorize
        self.authorization_id: str | None = None
        self.authorization_code: str | None = None
        self.page: LoginPage | None = None
        self.state: str | None = None
        self._next_location = ""
        self._login_url = ""
        if self.s.headers.get("User-Agent", "").startswith("python-requests/"):
            del self.s.headers["User-Agent"]
        self.s.headers.setdefault("User-Agent", (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/131.0.0.0 Safari/537.36"))
        self.s.headers.setdefault("Accept-Language", "pt-BR,pt;q=0.9,en;q=0.8")
        self._check_url(self.redirect_uri, sso_only=False)

    def _check_url(self, url, *, sso_only=True):
        parts = urlsplit(url)
        allowed = {urlsplit(SSO_ORIGIN).netloc}
        if not sso_only:
            allowed.add(urlsplit(self.redirect_uri).netloc)
        if (parts.scheme != "https" or parts.netloc not in allowed
                or parts.username or parts.password):
            raise AuthError("untrusted_url")
        return url

    def _get(self, url):
        return self.s.get(url, timeout=self.timeout, allow_redirects=False)

    def _post_form(self, page, form, data):
        if form.method != "post":
            raise AuthError("unsupported_form_method")
        url = self._check_url(urljoin(page.url, form.action))
        return self.s.post(url, data=data, timeout=self.timeout, allow_redirects=False,
                           headers={"Content-Type": "application/x-www-form-urlencoded",
                                    "Origin": SSO_ORIGIN, "Referer": page.url})

    @staticmethod
    def _check_response(resp):
        status = resp.status_code
        if status != 200 and status not in REDIRECTS:
            code = {403: "http_forbidden", 429: "rate_limited"}.get(status, "http_error")
            raise AuthError(code, http_status=status)

    def _read_page(self, resp, fallback_url):
        self._check_response(resp)
        self.page = LoginPage(getattr(resp, "url", "") or fallback_url, resp.text or "")
        if INVALID_MSG.search(self.page.html):
            raise AuthError("invalid_credentials")
        if self.page.kind == "two_factor":
            raise TwoFactorRequired()
        return self.page

    def authorize_url(self) -> str:
        self.authorization_id = None
        self.authorization_code = None
        self.page = None
        self._next_location = ""
        self._login_url = ""
        self.state = secrets.token_urlsafe(32)
        return AUTHZ + "?" + urlencode({
            "response_type": "code", "client_id": self.client_id,
            "scope": self.scope.replace("+", " "), "redirect_uri": self.redirect_uri,
            "state": self.state, "nonce": secrets.token_urlsafe(32),
        })

    def start(self) -> str:
        if self.start_url is not None:
            return self.start_external()
        url = self.authorize_url()
        r = self._get(url)
        self._check_response(r)
        loc = r.headers.get("Location", "")
        ids = parse_qs(urlsplit(loc).query).get("authorization_id", [])
        if r.status_code not in REDIRECTS or len(ids) != 1 or not ids[0]:
            raise AuthError("authorize_failed")
        self._login_url = self._check_url(urljoin(url, loc))
        self.authorization_id = ids[0]
        return self.authorization_id

    def start_external(self) -> str:
        """Inicia no cliente OAuth2 da própria aplicação, que gera state, nonce e PKCE.

        Usado quando o portal é um cliente OAuth2 de servidor (ex.: gateway do
        CadÚnico). O `start_url` é do portal; seguimos o encadeamento até a página de
        login do SSO e lemos o `authorization_id` do `Location`. Nenhum parâmetro do
        pedido de autorização nasce aqui, então `state` permanece `None` e o callback
        é aceito sem comparação — quem revalida o state é a aplicação.
        """
        self.authorization_id = None
        self.authorization_code = None
        self.page = None
        self._next_location = ""
        self._login_url = ""
        self.state = None
        self.state_delegated = True
        url = self._check_url(self.start_url, sso_only=False)
        for _ in range(START_HOPS):
            response = self._get(url)
            self._check_response(response)
            location = response.headers.get("Location", "")
            if response.status_code not in REDIRECTS or not location:
                raise AuthError("gateway_start_failed", http_status=response.status_code)
            url = self._check_url(urljoin(url, location))
            ids = parse_qs(urlsplit(url).query).get("authorization_id", [])
            if not ids:
                continue
            if len(ids) != 1 or not ids[0]:
                raise AuthError("gateway_start_failed")
            self._login_url = url
            self.authorization_id = ids[0]
            return self.authorization_id
        raise AuthError("gateway_start_failed")

    def resume(self, max_hops: int = 8):
        """Obtain a fresh code using existing SSO cookies, without submitting forms."""
        url = self.authorize_url()
        response = self._get(url)
        self._check_response(response)
        location = response.headers.get("Location", "")
        if response.status_code not in REDIRECTS:
            self._read_page(response, url)
            diagnostic = classify_page(self.page.html, self.page.url, self.redirect_uri,
                known_kind=self.page.kind, status=response.status_code)
            if response.status_code == 200 and is_upstream_rejection_page(diagnostic):
                if self.diagnostics is not None:
                    self.diagnostics['oauth_terminal'] = diagnostic
                raise AuthError('upstream_request_rejected', http_status=response.status_code)
            raise AuthError("sso_login_required" if self.page.kind in ("account", "password")
                            else "sso_interaction_required")
        if not location:
            raise AuthError("redirect_missing")
        self._next_location = urljoin(url, location)
        try:
            return self.finish(max_hops=max_hops)
        except AuthError as error:
            if error.code == "login_not_completed":
                raise AuthError("sso_login_required" if self.page and self.page.kind in ("account", "password")
                                else "sso_interaction_required") from None
            raise

    def open_login(self) -> LoginPage:
        if not self.authorization_id:
            self.start()
        page = self._read_page(self._get(self._login_url), self._login_url)
        if page.kind == "unknown":
            raise AuthError("login_page_unrecognized")
        return page

    def submit_account(self, cpf: str) -> LoginPage:
        page = self.page or self.open_login()
        self._next_location = ""
        form = find_form(page.html, has_field="accountId")
        if form is None:
            raise AuthError("account_form_missing")
        r = self._post_form(page, form, form.payload(accountId=cpf))
        if r.status_code in REDIRECTS:
            loc = r.headers.get("Location", "")
            if not loc:
                raise AuthError("password_form_missing")
            url = self._check_url(urljoin(page.url, loc))
            r = self._get(url)
        else:
            url = page.url
        page = self._read_page(r, url)
        if page.kind != "password":
            raise AuthError("password_form_missing")
        return page

    def submit_password(self, password: str, cpf: str | None = None, *,
                        captcha_required: bool = True) -> LoginPage:
        self._next_location = ""
        page = self.page or self.open_login()
        if INVALID_MSG.search(page.html):
            raise AuthError("invalid_credentials")
        if page.kind == "two_factor":
            raise TwoFactorRequired()
        before_submit = classify_page(page.html, page.url, self.redirect_uri, known_kind=page.kind)
        if before_submit['kind'] in ('consent', 'account_update'):
            if self.diagnostics is not None:
                self.diagnostics['password_terminal'] = before_submit
            raise AuthError('govbr_interaction_required')
        form = find_form(page.html, has_field="password")
        if form is None:
            raise AuthError("password_form_missing")
        # Validar destino antes de consumir o token de uso único.
        self._check_url(urljoin(page.url, form.action))
        overrides = {"password": password}
        if captcha_required:
            token = self.captcha.solve(None, page.url, None)
            if not token:
                raise AuthError("captcha_token_missing")
            overrides["h-captcha-response"] = token
        if cpf:
            overrides["accountId"] = cpf
        r = self._post_form(page, form, form.payload(**overrides))
        if r.status_code == 400:
            html = r.text or ""
            if INVALID_MSG.search(html):
                raise AuthError("invalid_credentials", http_status=400)
            if TWO_FACTOR.search(html):
                raise TwoFactorRequired(http_status=400)
            if INVALID_CAPTCHA.search(html):
                raise AuthError("captcha_invalid", http_status=400)
        self._read_page(r, page.url)
        loc = r.headers.get("Location", "")
        if r.status_code not in REDIRECTS or not loc:
            diagnostic = classify_page(self.page.html, self.page.url, self.redirect_uri,
                known_kind=self.page.kind, status=r.status_code)
            if self.diagnostics is not None:
                self.diagnostics['password_terminal'] = diagnostic
            if diagnostic['kind'] == 'two_factor':
                raise TwoFactorRequired(http_status=r.status_code)
            if diagnostic['kind'] in ('consent', 'account_update'):
                raise AuthError('govbr_interaction_required', http_status=r.status_code)
            if diagnostic['kind'] == 'captcha_error':
                raise AuthError('captcha_invalid', http_status=r.status_code)
            if r.status_code == 200 and is_upstream_rejection_page(diagnostic):
                raise AuthError('upstream_request_rejected', http_status=r.status_code)
            raise AuthError("password_not_accepted")
        self._next_location = urljoin(self.page.url, loc)
        return self.page

    @staticmethod
    def _authorize_button(form: Form):
        for button in form.buttons:
            if (button.type == "submit" and button.name
                    and " ".join(button.text.split()).casefold() == "autorizar"):
                return button
        return None

    def _submit_consent(self, page) -> tuple[str, int] | None:
        if not self.auto_authorize or urlsplit(page.url).netloc != urlsplit(SSO_ORIGIN).netloc:
            return None
        for form in parse_forms(page.html):
            button = self._authorize_button(form)
            if button is None:
                continue
            response = self._post_form(page, form, form.payload(**{button.name: button.value}))
            if response.status_code in REDIRECTS:
                location = response.headers.get("Location", "")
                if not location:
                    raise AuthError("redirect_missing")
                if self.diagnostics is not None:
                    self.diagnostics["oauth_consent_authorized"] = True
                return urljoin(page.url, location), response.status_code
            self._check_response(response)
            raise AuthError("consent_not_accepted", http_status=response.status_code)
        return None

    def finish(self, max_hops: int = 8):
        """Exige callback OAuth com code/state e HTTP 200 no portal configurado.

        Isso valida o transporte SSO; não comprova sessão utilizável em APIs nem
        executa JavaScript de aplicações como Meu INSS.
        """
        self.authorization_code = None
        self.application_token = None
        loc, self._next_location = self._next_location, ""
        if self.state_delegated and self.diagnostics is not None:
            self.diagnostics["state_delegated"] = True
        hops = []
        callback_code = None
        target = urlsplit(self.redirect_uri)
        for _ in range(max_hops):
            if not loc:
                break
            self._check_url(loc, sso_only=False)
            if self.token_fragment_param:
                token = fragment_param(loc, self.token_fragment_param)
                if token:
                    self.application_token = token
                    if self.diagnostics is not None:
                        self.diagnostics["token_in_redirect"] = True
                    return hops
            parts = urlsplit(loc)
            query = parse_qs(parts.query)
            if parts.netloc == target.netloc and parts.path == target.path:
                if "error" in query:
                    raise AuthError("oauth_error")
                if query.get("code"):
                    if not self.state_delegated and query.get("state") != [self.state]:
                        raise AuthError("state_mismatch")
                    if len(query["code"]) != 1:
                        raise AuthError("oauth_callback_ambiguous")
                    callback_code = query["code"][0]
            r = self._get(loc)
            hops.append((safe_url(loc), r.status_code))
            page = self._read_page(r, loc)
            if r.status_code == 200:
                if callback_code and parts.netloc == target.netloc and page.kind == "unknown":
                    self.authorization_code = callback_code
                    return hops
                diagnostic = classify_page(page.html, page.url, self.redirect_uri,
                    known_kind=page.kind, status=r.status_code, hops=len(hops))
                if is_upstream_rejection_page(diagnostic):
                    if self.diagnostics is not None:
                        self.diagnostics['oauth_terminal'] = diagnostic
                    raise AuthError('upstream_request_rejected', http_status=r.status_code)
                if self.diagnostics is not None:
                    self.diagnostics['oauth_terminal'] = diagnostic
                if diagnostic['kind'] == 'two_factor':
                    raise TwoFactorRequired(http_status=r.status_code)
                consent = self._submit_consent(page) if diagnostic['kind'] == 'consent' else None
                if consent is not None:
                    hops.append((safe_url(consent[0]), consent[1]))
                    loc = consent[0]
                    continue
                raise AuthError("login_not_completed")
            next_loc = r.headers.get("Location", "")
            if not next_loc:
                raise AuthError("redirect_missing")
            loc = urljoin(loc, next_loc)
        raise AuthError("redirect_limit" if loc else "login_not_completed")

    def cookies(self) -> dict[str, str]:
        return self.s.cookies.get_dict()
