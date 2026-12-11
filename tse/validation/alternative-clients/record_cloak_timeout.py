import importlib.metadata
import json
import os
from pathlib import Path


root = Path('C:/Users/Gabriel/.capy/work/tse-exploration/alternative-clients')
os.environ['CLOAKBROWSER_CACHE_DIR'] = str(root / 'cloakbrowser-cache')
os.environ.pop('CLOAKBROWSER_LICENSE_KEY', None)
from cloakbrowser.config import get_platform_tag


cache = root / 'cloakbrowser-cache'
claim_created = (cache / '.free_claim').is_file()
license_file_exists = (cache / 'license.key').is_file()
result = {
    'cliente': 'cloakbrowser',
    'versao': importlib.metadata.version('cloakbrowser'),
    'modo': 'default',
    'tentativa': 1,
    'iniciadoEm': '2026-11-24T20:47:27.820Z',
    'finalizadoEm': '2026-11-24T20:49:30.769Z',
    'duracaoSegundos': 122.95,
    'duracaoOrigem': 'Diferença entre created_at e settled_at da operação local; o processo atingiu o timeout de 120 s antes de gerar resultado próprio.',
    'timeoutSegundos': 120,
    'windows': True,
    'plataformaSuportada': get_platform_tag(),
    'configuracao': 'cloakbrowser.launch(headless=False); demais defaults; sem chave fornecida, proxy, humanize, argumentos extras ou solver',
    'portal': None,
    'formulario': None,
    'captchaVisual': None,
    'captchaFormato': None,
    'tokenEnviado': None,
    'authHttp': None,
    'pdfHttp': None,
    'browserVersion': None,
    'erro': 'inicializacao_timeout_antes_do_probe',
    'evidenciaSanitizada': {
        'operacao': '01M87N0GJ5M0S9EJKV4PF1ZJGD',
        'estado': 'timed_out',
        'arquivoClaimCriadoPelaBiblioteca': claim_created,
        'arquivoLicencaNoCacheIsolado': license_file_exists,
        'processosPropriosResiduaisEncerrados': [41700, 34184],
        'limitacaoDocumentada': 'Versão 0.7.3 requer licença inclusive para uso gratuito. O fluxo local entrou na aquisição de licença (.free_claim), não no portal TSE. Sem chave, o teste do navegador não pôde ser realizado.',
        'causaExataDoTimeout': 'Não determinada; não foi emitida exceção antes do limite. A ausência de licença é comprovada no cache isolado, mas não se atribui todo o atraso a ela.',
    },
}
if claim_created:
    (cache / '.free_claim').unlink()
    result['evidenciaSanitizada']['claimAutogeradoRemovidoSemLerConteudo'] = True
(root / 'cloakbrowser-default.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
print(json.dumps(result, ensure_ascii=True))
