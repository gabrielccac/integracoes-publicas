import { setTimeout } from 'node:timers/promises';

export const officialUrl = 'https://www.tse.jus.br/servicos-eleitorais/autoatendimento-eleitoral#/certidoes-eleitor/certidao-quitacao-eleitoral';

export async function probePage(page, payload, { waitMs = 12000 } = {}) {
  const result = { portal: false, formulario: false, captchaVisual: false, captchaFormato: null, tokenEnviado: false, authHttp: null, pdfHttp: null };
  const responseTasks = [];
  const listen = response => {
    const task = (async () => {
      const url = new URL(response.url());
      if (url.origin !== 'https://cad-api.tse.jus.br' || response.request().method() !== 'POST') return;
      if (url.pathname === '/eleitor-oauth/oauth/token') {
        result.authHttp = response.status();
        const body = new URLSearchParams(response.request().postData() || '');
        result.tokenEnviado = Boolean(body.get('token_captcha'));
      }
      if (url.pathname.endsWith('/certidao-quitacao-eleitoral')) result.pdfHttp = response.status();
    })().catch(() => {});
    responseTasks.push(task);
  };
  page.on('response', listen);
  try {
    await page.goto(officialUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const nome = page.getByPlaceholder('Nome do eleitor', { exact: true });
    try {
      await nome.waitFor({ state: 'visible', timeout: 20000 });
    } catch {
      const denied = /access denied|não tem permissão/i.test(await page.locator('body').innerText().catch(() => ''));
      return { ...result, erro: denied ? 'portal_access_denied' : 'formulario_indisponivel' };
    }
    result.portal = true;
    await nome.fill(payload.nome);
    await page.getByPlaceholder('Número do título eleitoral ou CPF', { exact: true }).fill(payload.cpf);
    await page.locator('#dataNascimento').fill(payload.dataNascimento.split('-').reverse().join('/'));
    if (!payload.nomePai) await page.locator('select').selectOption({ label: 'APENAS NOME DE MÃE' });
    if (!payload.nomeMae) await page.locator('select').selectOption({ label: 'APENAS NOME DE PAI' });
    if (payload.nomeMae) await page.locator('#nomeMae').fill(payload.nomeMae);
    if (payload.nomePai) await page.locator('#nomePai').fill(payload.nomePai);
    result.formulario = true;
    await page.getByRole('button', { name: 'Entrar', exact: true }).click();
    const polls = Math.ceil(waitMs / 1000);
    for (let i = 0; i < polls; i++) {
      for (const frame of page.frames()) {
        if (!frame.url().includes('hcaptcha.com/') || !frame.url().includes('frame=challenge')) continue;
        const iframeVisible = await frame.frameElement().then(element => element.isVisible()).catch(() => false);
        if (!iframeVisible) continue;
        const grid = frame.locator('.task-grid').first();
        const canvas = frame.locator('.challenge-container canvas').first();
        if (await grid.isVisible().catch(() => false)) {
          result.captchaVisual = true;
          result.captchaFormato = 'grade3x3';
        } else if (await canvas.isVisible().catch(() => false)) {
          result.captchaVisual = true;
          result.captchaFormato = 'pontos_canvas';
        } else if (await frame.locator('.challenge-container').first().isVisible().catch(() => false)) {
          result.captchaVisual = true;
          result.captchaFormato = 'visual_outro';
        }
      }
      if (result.authHttp !== null || result.captchaVisual) break;
      await setTimeout(1000);
    }
    await Promise.allSettled(responseTasks);
    if (!result.captchaVisual && !result.tokenEnviado && result.authHttp === null) result.erro = 'sem_desfecho_na_janela_observada';
    return result;
  } catch {
    return { ...result, erro: 'falha_navegacao_ou_interacao' };
  } finally {
    page.off('response', listen);
  }
}
