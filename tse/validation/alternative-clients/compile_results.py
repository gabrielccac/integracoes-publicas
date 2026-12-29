from datetime import datetime, timezone
import json
from pathlib import Path


root = Path('C:/Users/Gabriel/.capy/work/tse-exploration/alternative-clients')
destination = Path('C:/Users/Gabriel/.capy/work/tse-exploration/matrix/alternatives.json')
files = ['seleniumbase-standard.json', 'seleniumbase-cdp.json', 'cloakbrowser-default.json']
results = [json.loads((root / name).read_text(encoding='utf-8')) for name in files if (root / name).is_file()]
document = {
    'geradoEm': datetime.now(timezone.utc).isoformat(),
    'ambiente': {
        'sistema': 'Windows x86_64',
        'dispositivo': 'LAPTOP-NPQ37VB3',
        'rede': 'mesma rede local do workspace; sem proxy ou rotação de IP',
        'python': '3.12.11',
        'uv': '0.8.15',
        'dependenciasIsoladas': str(root),
    },
    'restricoes': {
        'solver': False,
        'chavesFornecidas': False,
        'envLido': False,
        'fingerprintPatchesManuais': False,
        'captchaClicado': False,
        'dadosPessoaisPersistidos': False,
        'respostasBrutasPersistidas': False,
    },
    'metodo': {
        'seleniumbase': 'Browser iniciado pela API Python indicada no registro. Playwright Node 1.65.1 conecta ao CDP para executar validation/probe.mjs, sem mudar configurações de fingerprint.',
        'cloakbrowser': 'launch(headless=False), defaults restantes. Equivalente Python do probe somente se o lançamento funcionar. Cache separado e variável CLOAKBROWSER_LICENSE_KEY removida do processo; nenhuma chave é lida do .env.',
        'payload': 'Campos autorizados extraídos em memória do POST certidao-quitacao-eleitoral no HAR fornecido. Não são copiados token, chave, cabeçalhos ou respostas do HAR.',
        'janelaAposEntrarSegundos': 12,
        'limites': 'Uma tentativa SeleniumBase padrão, uma Pure CDP; no máximo duas por cliente. Sem interação com o desafio.',
        'captchaVisual': 'iframe hcaptcha frame=challenge visível com .task-grid, canvas ou .challenge-container visível, conforme versão do helper disponível durante cada execução.',
        'tokenEnviado': 'Somente presença booleana de token_captcha no POST observado; nenhum valor é persistido.',
        'http': 'authHttp e pdfHttp são códigos observados, nunca inferidos. null significa que não foi observado código ou a etapa não foi alcançada.',
        'duracaoSegundos': 'Inclui importação, inicialização, eventual download de driver, probe e encerramento do browser próprio; não inclui instalação dos pacotes.',
    },
    'documentacao': [
        {
            'cliente': 'seleniumbase',
            'url': 'https://seleniumbase.io/help_docs/customizing_test_runs/',
            'evidencia': 'Chrome é o navegador padrão; headed é padrão no Windows. Driver permite uc=False. UC e CDP são modos distintos e não são ativados pelo teste padrão.',
        },
        {
            'cliente': 'seleniumbase',
            'url': 'https://github.com/seleniumbase/SeleniumBase/blob/master/setup.py',
            'evidencia': 'Declara platforms Windows, Linux, Mac OS-X e Operating System :: Microsoft :: Windows.',
        },
        {
            'cliente': 'seleniumbase',
            'url': 'https://github.com/seleniumbase/SeleniumBase/blob/master/examples/cdp_mode/playwright/ReadMe.md',
            'evidencia': 'Documenta sb_cdp.Chrome(), get_endpoint_url() e Playwright connect_over_cdp(endpoint_url), usando o Chrome do sistema sem instalar browser Playwright.',
        },
        {
            'cliente': 'cloakbrowser',
            'url': 'https://github.com/CloakHQ/cloakbrowser/blob/HEAD/README.md',
            'evidencia': 'Versão 0.7.3: Windows x86_64 suportado, Stable Chromium 156.0.8078.47.7. Toda inicialização requer licença, inclusive gratuita obtida por email.',
        },
        {
            'cliente': 'cloakbrowser',
            'url': 'https://github.com/CloakHQ/cloakbrowser/blob/HEAD/cloakbrowser/config.py',
            'evidencia': 'SUPPORTED_PLATFORMS contém Windows AMD64 e Windows x86_64 -> windows-x64; get_binary_path aponta para chrome.exe; CLOAKBROWSER_CACHE_DIR documentado para isolar cache.',
        },
        {
            'cliente': 'cloakbrowser',
            'url': 'https://github.com/CloakHQ/cloakbrowser/blob/HEAD/cloakbrowser/download.py',
            'evidencia': 'Sem licença e sem terminal interativo, o lançamento gera CloakBrowserLicenseError em vez de executar o browser.',
        },
    ],
    'tentativas': results,
}
destination.parent.mkdir(parents=True, exist_ok=True)
destination.write_text(json.dumps(document, ensure_ascii=False, indent=2), encoding='utf-8')
print(json.dumps({'resultado': str(destination), 'registros': len(results)}, ensure_ascii=True))
