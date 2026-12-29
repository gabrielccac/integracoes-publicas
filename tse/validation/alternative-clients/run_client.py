import argparse
import contextlib
import importlib.metadata
import json
import logging
import os
from pathlib import Path
import platform
import subprocess
import sys
import time
from datetime import datetime, timezone
from urllib.parse import parse_qs, urlparse


ROOT = Path('C:/Users/Gabriel/.capy/work/tse-exploration/alternative-clients')
HAR = Path('C:/Users/Gabriel/.capy/files/file_01M87GFMJ6AZV51D0E4VH8WEFM/www.tse.jus.br.har')
URL = 'https://www.tse.jus.br/servicos-eleitorais/autoatendimento-eleitoral#/certidoes-eleitor/certidao-quitacao-eleitoral'
SCRIPT_DIR = Path(__file__).resolve().parent


def probe_cloak(page):
    from playwright.sync_api import TimeoutError as PlaywrightTimeoutError

    har = json.loads(HAR.read_text(encoding='utf-8'))
    entry = next(e for e in har['log']['entries'] if e['request']['method'] == 'POST' and urlparse(e['request']['url']).path.endswith('/certidao-quitacao-eleitoral'))
    source = json.loads(entry['request']['postData']['text'])
    payload = {key: source.get(key) or '' for key in ['nome', 'cpf', 'dataNascimento', 'nomeMae', 'nomePai']}
    result = dict(portal=False, formulario=False, captchaVisual=False, captchaFormato=None, tokenEnviado=False, authHttp=None, pdfHttp=None, authRequestObserved=False, portalHttp=None)

    def request_metadata(request):
        url = urlparse(request.url)
        if request.method == 'POST' and url.netloc == 'cad-api.tse.jus.br' and url.path == '/eleitor-oauth/oauth/token':
            result['authRequestObserved'] = True
            result['tokenEnviado'] |= bool(parse_qs(request.post_data or '').get('token_captcha', [''])[0])

    def response_metadata(response):
        url = urlparse(response.url)
        if response.url == URL.split('#')[0]:
            result['portalHttp'] = response.status
        if response.request.method != 'POST' or url.netloc != 'cad-api.tse.jus.br':
            return
        if url.path == '/eleitor-oauth/oauth/token':
            result['authHttp'] = response.status
        if url.path.endswith('/certidao-quitacao-eleitoral'):
            result['pdfHttp'] = response.status

    page.on('request', request_metadata)
    page.on('response', response_metadata)
    try:
        page.goto(URL, wait_until='domcontentloaded', timeout=45000)
        nome = page.get_by_placeholder('Nome do eleitor', exact=True)
        try:
            nome.wait_for(state='visible', timeout=20000)
        except PlaywrightTimeoutError:
            text = page.locator('body').inner_text().lower()
            result['erro'] = 'portal_access_denied' if 'access denied' in text or 'não tem permissão' in text else 'formulario_indisponivel'
            return result
        result['portal'] = True
        nome.fill(payload['nome'])
        page.get_by_placeholder('Número do título eleitoral ou CPF', exact=True).fill(payload['cpf'])
        page.locator('#dataNascimento').fill('/'.join(reversed(payload['dataNascimento'].split('-'))))
        if not payload['nomePai']:
            page.locator('select').select_option(label='APENAS NOME DE MÃE')
        if not payload['nomeMae']:
            page.locator('select').select_option(label='APENAS NOME DE PAI')
        if payload['nomeMae']:
            page.locator('#nomeMae').fill(payload['nomeMae'])
        if payload['nomePai']:
            page.locator('#nomePai').fill(payload['nomePai'])
        result['formulario'] = True
        page.get_by_role('button', name='Entrar', exact=True).click()
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            for frame in page.frames:
                if 'hcaptcha.com/' in frame.url and 'frame=challenge' in frame.url:
                    try:
                        if not frame.frame_element().is_visible():
                            continue
                        if frame.locator('.task-grid').first.is_visible():
                            result['captchaVisual'] = True
                            result['captchaFormato'] = 'grade3x3'
                        elif frame.locator('.challenge-container canvas').first.is_visible():
                            result['captchaVisual'] = True
                            result['captchaFormato'] = 'pontos_canvas'
                        elif frame.locator('.challenge-container').first.is_visible():
                            result['captchaVisual'] = True
                            result['captchaFormato'] = 'visual_outro'
                    except Exception:
                        pass
            if result['captchaVisual'] or result['authHttp'] is not None:
                break
            page.wait_for_timeout(1000)
        if not result['captchaVisual'] and not result['tokenEnviado'] and result['authHttp'] is None:
            result['erro'] = 'sem_desfecho_na_janela_observada'
        return result
    except Exception:
        result['erro'] = 'falha_navegacao_ou_interacao'
        return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('client', choices=['seleniumbase', 'cloakbrowser'])
    parser.add_argument('mode', choices=['standard', 'cdp', 'default'])
    parser.add_argument('--attempt', type=int, default=1)
    args = parser.parse_args()
    os.environ['CLOAKBROWSER_CACHE_DIR'] = str(ROOT / 'cloakbrowser-cache')
    os.environ.pop('CLOAKBROWSER_LICENSE_KEY', None)
    os.environ['PLAYWRIGHT_BROWSERS_PATH'] = str(ROOT / 'playwright-browsers')
    os.chdir(ROOT)
    logging.disable(logging.CRITICAL)
    started = time.monotonic()
    result = dict(cliente=args.client, versao=importlib.metadata.version(args.client), modo=args.mode, tentativa=args.attempt,
                  iniciadoEm=datetime.now(timezone.utc).isoformat(), windows=platform.system() == 'Windows',
                  portal=None, formulario=None, captchaVisual=None, captchaFormato=None, tokenEnviado=None, authHttp=None, pdfHttp=None,
                  erro=None, duracaoSegundos=None)
    output = ROOT / f'{args.client}-{args.mode}.json'
    driver = None
    browser = None
    phase = 'inicializacao'
    try:
        with open(os.devnull, 'w') as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            if args.client == 'seleniumbase':
                if args.mode == 'standard':
                    from seleniumbase import Driver

                    result['configuracao'] = 'Driver(browser="chrome", headless=False, uc=False); Playwright connectOverCDP apenas para probe; não é UC nem SeleniumBase CDP Mode'
                    driver = Driver(browser='chrome', headless=False, uc=False)
                    endpoint = 'http://' + driver.capabilities['goog:chromeOptions']['debuggerAddress']
                    result['browserVersion'] = driver.capabilities.get('browserVersion')
                else:
                    from seleniumbase import sb_cdp

                    result['configuracao'] = 'sb_cdp.Chrome(headless=False); Pure CDP + Playwright connectOverCDP documentado; sem UC/patch manual/solver'
                    driver = sb_cdp.Chrome(headless=False)
                    endpoint = driver.get_endpoint_url()
                phase = 'probe_subprocess'
                completed = subprocess.run(['node', str(SCRIPT_DIR / 'probe-cdp.mjs'), endpoint], capture_output=True, text=True, timeout=110)
                if completed.returncode != 0:
                    result['erro'] = 'probe_subprocess_exit_nonzero'
                else:
                    result.update(json.loads(completed.stdout))
                result['playwrightVersion'] = '1.65.1'
            else:
                from cloakbrowser import launch
                from cloakbrowser.config import get_platform_tag

                result['plataformaSuportada'] = get_platform_tag()
                result['configuracao'] = 'cloakbrowser.launch(headless=False); demais defaults; sem proxy, humanize, argumentos extras ou solver'
                browser = launch(headless=False)
                result['browserVersion'] = browser.version
                phase = 'probe'
                result.update(probe_cloak(browser.new_page()))
    except Exception as exc:
        text = str(exc).lower()
        result['tipoExcecao'] = type(exc).__name__
        if args.client == 'cloakbrowser' and ('license' in text or 'licence' in text):
            result['erro'] = 'cloakbrowser_licenca_necessaria'
        elif isinstance(exc, subprocess.TimeoutExpired):
            result['erro'] = 'probe_subprocess_timeout'
        else:
            result['erro'] = f'{phase}_falhou'
    finally:
        with open(os.devnull, 'w') as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            if browser is not None:
                with contextlib.suppress(Exception):
                    browser.close()
            if driver is not None:
                with contextlib.suppress(Exception):
                    driver.quit()
        result['duracaoSegundos'] = round(time.monotonic() - started, 2)
        output.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
        print(json.dumps(result, ensure_ascii=True))


if __name__ == '__main__':
    main()
