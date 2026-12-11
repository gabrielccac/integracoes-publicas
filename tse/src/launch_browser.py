import contextlib
import json
import os
import sys
import traceback

driver = None
try:
    # stderr continua aberto: é por ele que a causa de uma falha de launch
    # chega ao chamador, em vez de virar "Certificate issuance failed" sem
    # diagnóstico. stdout fica mudo para não sujar a linha JSON do endpoint.
    with open(os.devnull, 'w') as sink, contextlib.redirect_stdout(sink):
        from seleniumbase import sb_cdp
        browser_args = []
        # Os flags de background cortam download, mas mudam o ambiente do
        # navegador: com eles o TSE recusou o login (401); sem eles a emissão
        # autenticou. Ficam disponíveis, desligados por padrão.
        if os.environ.get('TSE_CHROME_FLAGS') == '1':
            with open(os.path.join(os.path.dirname(__file__), 'chrome-args.json'), encoding='utf-8') as handle:
                browser_args = json.load(handle)
        # Janela e idioma iguais aos de um desktop comum: a tela do Xvfb é
        # 1920x1080 e o alvo é um serviço brasileiro. --enable-unsafe-swiftshader
        # devolve WebGL por software: sem GPU no container, o Chrome 137+ desliga
        # WebGL, e um navegador sem WebGL é pontuado como automação.
        # Estes três existem para o container (tela do Xvfb, locale, WebGL por
        # software). Ficam desligáveis para o A/B isolar o que muda o veredito.
        if os.environ.get('TSE_LAUNCH_ARGS') != '0':
            browser_args = ['--window-size=1920,1080', '--lang=pt-BR', '--enable-unsafe-swiftshader'] + browser_args
        driver = sb_cdp.Chrome(headless=False, browser_args=browser_args)
    print(json.dumps({'endpoint': driver.get_endpoint_url()}), flush=True)
    sys.stdin.readline()
except Exception:
    traceback.print_exc()
    sys.exit(1)
finally:
    if driver is not None:
        with open(os.devnull, 'w') as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink), contextlib.suppress(Exception):
            driver.quit()
