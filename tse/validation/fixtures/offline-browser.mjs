import { chromium } from 'playwright';

const launch = chromium.launch.bind(chromium);
chromium.launch = async options => {
  const browser = await launch({ ...options, timeout: 30000 });
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async () => {
    const context = await newContext({ serviceWorkers: 'block', offline: true });
    let rejectRequest = false;
    await context.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.hostname === 'www.tse.jus.br' && request.isNavigationRequest()) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<input id="name" placeholder="Nome do eleitor"><input placeholder="Número do título eleitoral ou CPF"><input id="dataNascimento"><input id="nomeMae"><input id="nomePai"><button>Entrar</button>
        <script>document.querySelector('button').onclick = async () => {
          const name = document.querySelector('#name').value;
          if (name === 'Pending') return;
          const post = path => fetch('https://cad-api.tse.jus.br' + path, { method:'POST', body:name });
          const auth = await post('/eleitor-oauth/oauth/token');
          if (auth.ok) await post('/eleitor-servico/services/eleitoral/v3/eleitores/certidao-quitacao-eleitoral');
        };</script>` });
      }
      if (request.method() === 'POST' && url.hostname === 'cad-api.tse.jus.br') {
        const headers = { 'Access-Control-Allow-Origin': 'https://www.tse.jus.br' };
        if (url.pathname.endsWith('/oauth/token')) {
          rejectRequest = request.postData() === 'Rejected';
          return route.fulfill({ headers, status: rejectRequest ? 401 : 200, json: rejectRequest ? {error:'unauthorized'} : {access_token:'synthetic'} });
        }
        if (url.pathname.endsWith('/certidao-quitacao-eleitoral') && !rejectRequest) {
          return route.fulfill({ headers, contentType: 'application/pdf', body: '%PDF-1.7\nOFFLINE TEST\n%%EOF' });
        }
      }
      return route.abort();
    });
    return context;
  };
  return browser;
};
