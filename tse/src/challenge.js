import { createHash } from 'node:crypto';
import { mapPointsToViewport } from './coordinates.js';
import { locateSceneAction as defaultLocateSceneAction, locateGridTiles } from './vision.js';
import { captureGridChallenge } from './grid.js';
import { performance } from 'node:perf_hooks';
import sharp from 'sharp';
import { validateChallengeAction, mapChallengeAction, snapshotChallengeBox, sameChallengeBox, dragPointer } from './pointer.js';

const digest = image => createHash('sha256').update(image).digest('hex');
// O canvas do desafio nasce vazio e só depois recebe a imagem. Capturar nesse
// intervalo manda um quadro em branco ao modelo, que responde no chute e queima
// uma rodada: no container isso aconteceu na primeira captura de toda emissão.
const blankChallenge = async image => {
  try {
    const { data, info } = await sharp(image).resize({ width: 128 }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    let white = 0;
    for (let index = 0; index < data.length; index += info.channels) {
      if ((data[index] + data[index + 1] + data[index + 2]) / 3 >= 245) white++;
    }
    return white / (info.width * info.height) > 0.5;
  } catch {
    return false;
  }
};
const failure = code => Object.assign(new Error(code), { code });

const selectedGridStates = frame => frame.locator('.task-grid .task').evaluateAll(nodes => nodes.map(node => {
  const marker = node.matches('[aria-checked], [aria-pressed], [aria-selected]') ? node : node.querySelector('[aria-checked], [aria-pressed], [aria-selected]');
  const value = marker?.getAttribute('aria-checked') ?? marker?.getAttribute('aria-pressed') ?? marker?.getAttribute('aria-selected');
  return value === 'true' ? true : value === 'false' ? false : null;
})).catch(() => undefined);

export async function solveBrowserChallenge(page, {
  signal,
  locateAction,
  locateSceneAction = defaultLocateSceneAction,
  locatePoints,
  locateTiles = locateGridTiles,
  maxRounds = 4,
  repeatedWaitLimit = 40,
  onState = () => {},
  telemetry,
  record,
  captureRetryLimit = 8,
  gridOnly = false,
  challengeRefreshLimit = 3
} = {}) {
  if (!Number.isInteger(captureRetryLimit) || captureRetryLimit < 0 || captureRetryLimit > 8) throw new Error('Limite de recaptura inválido.');
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 4) throw new Error('Limite de rodadas inválido.');
  if (typeof gridOnly !== 'boolean' || !Number.isInteger(challengeRefreshLimit) || challengeRefreshLimit < 0 || challengeRefreshLimit > 3) throw new Error('Política de formato inválida.');
  let cdp;
  let modelCalls = 0;
  let rounds = 0;
  // Orçamento de tempo da etapa do desafio. Nas execuções que autenticaram, o
  // captcha inteiro coube em 8 a 16 s; as que falharam gastaram 60 a 160 s
  // repetindo rodadas. 30 s deixa o dobro da margem do pior sucesso e corta o
  // pior caso pela metade.
  const budgetMs = Number(process.env.TSE_CAPTCHA_BUDGET_MS ?? 30000);
  // O relógio começa quando o primeiro desafio aparece, não quando o solver é
  // chamado: entre um e outro o carregamento da página pode consumir 30 s, e
  // medir desde o início cortava rodadas boas antes da primeira tentativa.
  let challengeStarted;
  let previousSubmitted;
  let visionMs = 0;
  let operation = 'discover';
  let captureRetries = 0;
  let challengeRefreshes = 0;
  const transientCapture = new Set(['capture_grid_count', 'capture_grid_hidden', 'capture_grid_handles', 'capture_tile_hidden', 'capture_tile_box', 'capture_tile_moved', 'capture_grid_changed', 'capture_grid_replaced', 'capture_screenshot_timeout', 'capture_frame_detached', 'capture_geometry_changed']);
  try {
    let repeatedWaits = 0;
    while (!signal?.aborted && !page.isClosed()) {
      operation = 'discover';
      const frames = page.frames().filter(frame => {
        try {
          const url = new URL(frame.url());
          return url.hostname.endsWith('.hcaptcha.com') && url.hash.includes('frame=challenge');
        } catch {
          return false;
        }
      });
      let frame;
      let format;
      for (const candidate of frames) {
        const iframe = await candidate.frameElement();
        if (!await iframe.isVisible().catch(() => false)) continue;
        if (await candidate.locator('.task-grid').first().isVisible().catch(() => false)) {
          frame = candidate;
          format = 'grade3x3';
          break;
        }
        if (await candidate.locator('.challenge-container canvas').first().isVisible().catch(() => false)) {
          frame = candidate;
          format = 'pontos_canvas';
          break;
        }
      }
      if (!frame) {
        await page.waitForTimeout(150);
        continue;
      }
      const target = frame.locator(format === 'grade3x3' ? '.challenge-container' : '.challenge-container canvas').first();
      if (!await target.isVisible().catch(() => false)) {
        await page.waitForTimeout(150);
        continue;
      }
      // networkidle num iframe de desafio quase nunca acontece: esperar por ele
      // custava até 10 s por rodada antes de capturar.
      await frame.waitForLoadState?.('domcontentloaded', { timeout: 2000 }).catch(() => {});
      // A instrução está no DOM e o modelo a lê de dentro da imagem. Transcription
      // it gives the decision stage the count and the gesture in plain text, which
      // is exactly where the model was abstaining.
      // Sem timeout próprio, locator.textContent espera o timeout padrão da
      // página (30 s) quando o container muda entre rodadas e o fluxo fica
      // parado sem clicar. evaluate lê o que existe agora e devolve na hora.
      const instructionText = await Promise.resolve()
        .then(() => (typeof frame.evaluate === 'function'
          ? frame.evaluate(() => {
            const container = document.querySelector('.challenge-container');
            return (container?.innerText || document.body?.innerText || '').slice(0, 400);
          })
          : ''))
        .catch(() => '');
      if (gridOnly && format !== 'grade3x3') {
        operation = 'refresh';
        telemetry?.event('captcha.unsupported', { phase: 'captcha', format, attempt: challengeRefreshes + 1, model_calls: modelCalls });
        if (record) {
          const unsupported = await target.screenshot({ type: 'png', scale: 'css', timeout: 1500 }).catch(() => undefined);
          await record('format_retry', { format, attempt: challengeRefreshes + 1 }, unsupported ? { challenge: unsupported } : {});
        }
        if (signal?.aborted) return { status: 'interrompido', rodadas: modelCalls };
        if (challengeRefreshes >= challengeRefreshLimit) {
          telemetry?.event('captcha.manual', { phase: 'captcha', error_code: 'captcha_format_limit', operation, model_calls: modelCalls });
          return { status: 'manual', motivo: 'captcha_format_limit', rodadas: modelCalls };
        }
        const refresh = frame.getByRole('button', { name: /^(?:Get a new challenge|Obter um novo desafio|Recarregar(?: desafio)?|Atualizar(?: o)? desafio|Novo desafio|Reload(?: challenge)?|Refresh(?: challenge)?)$/i }).first();
        if (!await refresh.isVisible().catch(() => false)) {
          telemetry?.event('captcha.manual', { phase: 'captcha', error_code: 'captcha_refresh_unavailable', operation, model_calls: modelCalls });
          return { status: 'manual', motivo: 'captcha_refresh_unavailable', rodadas: modelCalls };
        }
        challengeRefreshes++;
        try {
          await refresh.click({ timeout: 5000 });
        } catch {
          if (signal?.aborted) return { status: 'interrompido', rodadas: modelCalls };
          telemetry?.event('captcha.manual', { phase: 'captcha', error_code: 'captcha_refresh_failed', operation, model_calls: modelCalls });
          return { status: 'manual', motivo: 'captcha_refresh_failed', rodadas: modelCalls };
        }
        telemetry?.event('captcha.refresh', { phase: 'captcha', attempt: challengeRefreshes, model_calls: modelCalls });
        for (let elapsed = 0; elapsed < 5000 && !signal?.aborted && !page.isClosed(); elapsed += 250) {
          await page.waitForTimeout(250);
          if (frame.isDetached?.() || await frame.locator('.task-grid').first().isVisible().catch(() => false)) break;
        }
        continue;
      }
      challengeStarted ??= performance.now();
      if (Number.isFinite(budgetMs) && budgetMs > 0 && performance.now() - challengeStarted > budgetMs) {
        telemetry?.event('captcha.manual', { phase: 'captcha', error_code: 'captcha_budget', model_calls: modelCalls });
        return { status: 'manual', motivo: 'captcha_budget', rodadas: modelCalls };
      }
      operation = 'capture';
      let grid;
      let image;
      let captureBox;
      try {
        if (format !== 'grade3x3' && (!locatePoints || typeof target.boundingBox === 'function')) captureBox = snapshotChallengeBox(await target.boundingBox());
        grid = format === 'grade3x3' ? await captureGridChallenge(frame) : undefined;
        image = grid?.image || await target.screenshot({ type: 'png', scale: 'css', timeout: 10000 });
        for (let attempt = 1; !grid && attempt <= 3 && !signal?.aborted && await blankChallenge(image); attempt++) {
          await page.waitForTimeout(200 * attempt);
          image = await target.screenshot({ type: 'png', scale: 'css', timeout: 10000 });
        }
        if (captureBox && !sameChallengeBox(captureBox, await target.boundingBox())) throw failure('capture_geometry_changed');
      } catch (error) {
        const code = transientCapture.has(error.code) || error.code === 'capture_browser_closed' ? error.code : error.name === 'TimeoutError' ? 'capture_screenshot_timeout' : 'capture_other';
        if (record) {
          const failed = await target.screenshot({ type: 'png', scale: 'css', timeout: 1500 }).catch(() => undefined);
          await record('capture_failed', { round: Math.min(rounds + 1, 4), format, attempt: Math.min(captureRetries + 1, 10), capture_code: code }, failed ? { after: failed } : {});
        }
        if (signal?.aborted) return { status: 'interrompido', rodadas: modelCalls };
        if (transientCapture.has(code) && captureRetries < captureRetryLimit && !page.isClosed()) {
          captureRetries++;
          telemetry?.event('captcha.capture_retry', { phase: 'captcha', capture_code: code, attempt: captureRetries, model_calls: modelCalls });
          await page.waitForTimeout(150);
          continue;
        }
        telemetry?.event('captcha.manual', { phase: 'captcha', error_code: 'capture_unstable', capture_code: code, operation });
        return { status: 'manual', motivo: 'capture_unstable', rodadas: modelCalls };
      }
      if (signal?.aborted) return { status: 'interrompido', rodadas: modelCalls };
      const fingerprint = digest(image);
      if (fingerprint === previousSubmitted) {
        // Depois de enviar, o widget troca a imagem em cerca de 1 s. Se ela
        // continuar idêntica, o desafio travou: seguir girando aqui sem prazo
        // prendia a sessão para sempre, porque nem a rodada nem a chamada ao
        // modelo avançavam.
        if (repeatedWaits++ >= repeatedWaitLimit) {
          telemetry?.event('captcha.manual', { phase: 'captcha', error_code: 'desafio_sem_troca', model_calls: modelCalls });
          return { status: 'manual', motivo: 'desafio_sem_troca', rodadas: modelCalls };
        }
        await page.waitForTimeout(150);
        continue;
      }
      repeatedWaits = 0;
      if (modelCalls >= maxRounds) {
        telemetry?.event('captcha.manual', { error_code: 'limite_de_rodadas', model_calls: modelCalls });
        return { status: 'manual', motivo: 'limite_de_rodadas', rodadas: modelCalls };
      }
      rounds++;
      telemetry?.event('captcha.detected', { phase: 'captcha', format });
      onState('resolvendo_captcha');
      if (record) await record('capture', { round: rounds, format, ...(instructionText ? { instrucao: instructionText } : {}), ...(captureBox ? { capture_box: captureBox } : {}), ...(grid ? { boxes: grid.boxes } : {}) }, { challenge: image, ...Object.fromEntries((grid?.tiles || []).map((tile, index) => [`tile${index + 1}`, tile])) });
      if (signal?.aborted) return { status: 'interrompido', rodadas: modelCalls };
      const reserveCall = () => {
        if (signal?.aborted) throw failure('captcha_action_aborted');
        if (modelCalls >= maxRounds) throw failure('limite_de_rodadas');
        modelCalls++;
        telemetry?.event('vision.started', { phase: 'vision', round: rounds, model_calls: modelCalls, format });
      };
      reserveCall();
      const visionStarted = performance.now();
      operation = 'infer';
      let selection;
      let phaseImage;
      try {
        selection = grid ? await locateTiles(grid, { signal, telemetry })
          : locatePoints ? await locatePoints(image, { signal, telemetry, instructionText })
          : locateAction ? await locateAction(image, { signal, telemetry, instructionText })
          : await locateSceneAction(image, { signal, telemetry, instructionText, reserveCall: async () => {
            if (signal?.aborted) throw failure('captcha_action_aborted');
            if (modelCalls >= maxRounds) throw failure('limite_de_rodadas');
            phaseImage = await target.screenshot({ type: 'png', scale: 'css', timeout: 10000 });
            if (signal?.aborted) throw failure('captcha_action_aborted');
            if (digest(phaseImage) !== fingerprint) throw failure('capture_grid_changed');
            if (captureBox && !sameChallengeBox(captureBox, await target.boundingBox())) throw failure('capture_geometry_changed');
            reserveCall();
          }, ...(record ? {
            onScene: (scene, crops) => record('localization', { round: rounds, scene_mode: scene.mode, objects: scene.objects },
              Object.fromEntries(crops.slice(0, 12).map((crop, index) => [`object${index + 1}`, crop]))),
            onDecision: decision => record('id_selection', { round: rounds, ...decision })
          } : {}) });
      } catch (error) {
        visionMs += performance.now() - visionStarted;
        telemetry?.event('vision.completed', { round: rounds, ...(signal?.aborted ? { outcome: 'cancelled' } : { outcome: 'error', error_code: error.code, vision_error_detail: error.detailCode }), vision_total_ms: Math.round(visionMs) });
        if (error.code === 'limite_de_rodadas') throw error;
        const phaseCaptureCode = ['capture_grid_changed', 'capture_geometry_changed'].includes(error.code) ? error.code : undefined;
        if (phaseCaptureCode) await record?.('capture_failed', { round: rounds, format, capture_code: phaseCaptureCode }, phaseImage ? { after: phaseImage } : {});
        if (!signal?.aborted && (phaseCaptureCode || digest(await target.screenshot({ type: 'png', scale: 'css', timeout: 10000 })) !== fingerprint)) {
          if (captureRetries >= captureRetryLimit) {
            telemetry?.event('captcha.manual', { phase: 'captcha', error_code: 'capture_unstable', operation, model_calls: modelCalls });
            return { status: 'manual', motivo: 'capture_unstable', rodadas: modelCalls };
          }
          captureRetries++;
          telemetry?.event('captcha.capture_retry', { phase: 'captcha', capture_code: phaseCaptureCode || 'capture_grid_changed', attempt: captureRetries, model_calls: modelCalls });
          continue;
        }
        throw error;
      }
      visionMs += performance.now() - visionStarted;
      telemetry?.event('vision.completed', { round: rounds, vision_total_ms: Math.round(visionMs) });
      if (signal?.aborted) return { status: 'interrompido', rodadas: modelCalls };
      if (!grid) {
        if (locatePoints) {
          if (!selection || Object.keys(selection).length !== 1 || !Object.hasOwn(selection, 'points')) throw failure('captcha_action_invalid');
          selection = { action: 'click', points: selection.points };
        }
        selection = validateChallengeAction(selection);
        telemetry?.event('captcha.action', { phase: 'captcha', action: selection.action, round: rounds, ...(selection.unsupported_reason ? { unsupported_reason: selection.unsupported_reason } : {}) });
        if (selection.action === 'unsupported') {
          await record?.('selection', { round: rounds, format, ...selection });
          throw failure('captcha_action_unsupported');
        }
      }
      await record?.('selection', { round: rounds, format, ...selection });
      operation = 'revalidate';
      const currentImage = await target.screenshot({ type: 'png', scale: 'css', timeout: 10000 });
      if (digest(currentImage) !== fingerprint) {
        await record?.('capture_failed', { round: rounds, format, capture_code: 'capture_grid_changed' }, { after: currentImage });
        if (captureRetries >= captureRetryLimit) {
          telemetry?.event('captcha.manual', { phase: 'captcha', error_code: 'capture_unstable', operation, model_calls: modelCalls });
          return { status: 'manual', motivo: 'capture_unstable', rodadas: modelCalls };
        }
        captureRetries++;
        telemetry?.event('captcha.capture_retry', { phase: 'captcha', capture_code: 'capture_grid_changed', attempt: captureRetries, model_calls: modelCalls });
        continue;
      }
      if (captureBox && !sameChallengeBox(captureBox, await target.boundingBox())) {
        await record?.('capture_failed', { round: rounds, format, capture_code: 'capture_geometry_changed' }, { after: currentImage });
        if (captureRetries >= captureRetryLimit) throw failure('capture_geometry_changed');
        captureRetries++;
        telemetry?.event('captcha.capture_retry', { phase: 'captcha', capture_code: 'capture_geometry_changed', attempt: captureRetries, model_calls: modelCalls });
        continue;
      }
      const coordinates = [];
      let canvasAction;
      if (grid) {
        for (const index of selection.tiles) {
          const box = await frame.locator('.task-grid .task').nth(index - 1).boundingBox();
          if (!box || Math.abs(box.width - grid.boxes[index - 1].width) > 0.1 || Math.abs(box.height - grid.boxes[index - 1].height) > 0.1) {
            telemetry?.event('captcha.manual', { error_code: 'geometria_alterada' });
            return { status: 'manual', motivo: 'geometria_alterada', rodadas: modelCalls };
          }
          coordinates.push(...mapPointsToViewport([{ x: 500, y: 500 }], box));
        }
      } else {
        canvasAction = mapChallengeAction(selection, captureBox);
        if (canvasAction.action === 'click') coordinates.push(...canvasAction.points);
      }
      if (record) {
        const beforeStates = grid ? await selectedGridStates(frame) : undefined;
        if (canvasAction?.action === 'drag') await record('pre_drag', { round: rounds, format, action: 'drag', drag: { from: canvasAction.from, to: canvasAction.to } }, { before: currentImage });
        else await record('pre_click', { round: rounds, format, clicks: coordinates.flatMap((point, index) => Array.from({ length: canvasAction?.counts?.[index] ?? 1 }, () => point)), ...(beforeStates?.length === 9 ? { selected_states: beforeStates } : {}) }, { before: currentImage });
      }
      if (signal?.aborted) return { status: 'interrompido', rodadas: modelCalls };
      const browser = page.context().browser?.();
      operation = canvasAction?.action === 'drag' ? 'drag' : 'click';
      const chromium = !browser || browser.browserType().name() === 'chromium';
      if (chromium) cdp ??= await page.context().newCDPSession(page);
      const clicked = [];
      if (signal?.aborted) return { status: 'interrompido', rodadas: modelCalls };
      if (captureBox) {
        if (!sameChallengeBox(captureBox, await target.boundingBox())) throw failure('capture_geometry_changed');
        canvasAction = mapChallengeAction(selection, captureBox);
        if (canvasAction.action === 'click') coordinates.splice(0, coordinates.length, ...canvasAction.points);
      }
      if (canvasAction?.action === 'drag') {
        await dragPointer(page, { from: canvasAction.from, to: canvasAction.to }, { cdp: chromium ? cdp : undefined, signal });
        await record?.('post_drag', { round: rounds, format, action: 'drag', drag: { from: canvasAction.from, to: canvasAction.to } });
      } else for (const [index, point] of coordinates.entries()) for (let repetition = 0; repetition < (canvasAction?.counts?.[index] ?? 1); repetition++) {
        if (signal?.aborted) return { status: 'interrompido', rodadas: modelCalls };
        if (captureBox && !sameChallengeBox(captureBox, await target.boundingBox())) throw failure('capture_geometry_changed');
        if (signal?.aborted) return { status: 'interrompido', rodadas: modelCalls };
        if (chromium) {
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
          if (signal?.aborted) return { status: 'interrompido', rodadas: modelCalls };
          try {
            await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
          } finally {
            await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
          }
        } else {
          await page.mouse.move(point.x, point.y);
          if (signal?.aborted) return { status: 'interrompido', rodadas: modelCalls };
          try {
            await page.mouse.down({ button: 'left', clickCount: 1 });
          } finally {
            await page.mouse.up({ button: 'left', clickCount: 1 });
          }
        }
        clicked.push(point);
        await record?.('post_click', { round: rounds, format, clicks: [...clicked] });
      }
      if (signal?.aborted) return { status: 'interrompido', rodadas: modelCalls };
      // A versão que autenticava esperava 500 ms entre o último clique e o envio;
      // a reescrita reduziu para 150 ms. Um envio apressado dá ao hCaptcha uma
      // sequência de ponteiro truncada, e é o tipo de coisa que muda o veredito
      // do provedor sem mudar nada do nosso lado visível.
      const submitDelay = Number(process.env.TSE_SUBMIT_DELAY_MS ?? 500);
      await page.waitForTimeout(Number.isFinite(submitDelay) && submitDelay >= 0 ? submitDelay : 500);
      operation = 'submit';
      const submit = frame.locator('.button-submit[role="button"]');
      const label = await submit.getAttribute('aria-label');
      if (/pular|skip/i.test(label || '')) {
        telemetry?.event('captcha.manual', { error_code: 'selecao_nao_confirmada' });
        return { status: 'manual', motivo: 'selecao_nao_confirmada', rodadas: modelCalls };
      }
      if (signal?.aborted) return { status: 'interrompido', rodadas: modelCalls };
      const selectedImage = await target.screenshot({ type: 'png', scale: 'css', timeout: 10000 });
      const selectedFingerprint = digest(selectedImage);
      if (record) {
        const selectedStates = grid ? await selectedGridStates(frame) : undefined;
        if (canvasAction?.action === 'drag') await record('post_drag', { round: rounds, format, action: 'drag', drag: { from: canvasAction.from, to: canvasAction.to } }, { after: selectedImage });
        else await record('post_click', { round: rounds, format, clicks: clicked, ...(selectedStates?.length === 9 ? { selected_states: selectedStates } : {}) }, { after: selectedImage });
      }
      if (signal?.aborted) return { status: 'interrompido', rodadas: modelCalls };
      // O iframe do hCaptcha traz um .error-text no DOM desde o início. Testar
      // presença (e até visibilidade, que o widget deixa passar) declarava erro
      // 29 ms depois do clique, antes de qualquer veredito do provedor: cada
      // rodada era abandonada sem esperar, o token era enviado sem validação e
      // o TSE respondia 401. Só conta erro que apareceu depois do clique.
      const errorText = () => Promise.resolve()
        .then(() => frame.evaluate(() => {
          const node = document.querySelector('.error-text');
          if (!node) return '';
          const visible = typeof node.checkVisibility === 'function'
            ? node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
            : Boolean(node.getClientRects().length);
          return visible ? (node.textContent || '').trim() : '';
        }))
        .catch(() => '');
      const errorBefore = await errorText();
      // O veredito do provedor chega em 0,3 a 5 s, quando chega; quando o desafio
      // já foi trocado ele não chega nunca. Esperar 15 s custava ~10 s mortos por
      // rodada.
      const verdictMs = Number(process.env.TSE_VERDICT_MS ?? 5000);
      const verification = page.waitForResponse?.(response => {
        try { const url = new URL(response.url()); return url.hostname.endsWith('.hcaptcha.com') && url.pathname.includes('/checkcaptcha/'); } catch { return false; }
      }, { timeout: Number.isFinite(verdictMs) && verdictMs > 0 ? verdictMs : 5000 }).then(response => response.json()).catch(() => undefined);
      await submit.click({ timeout: 5000 });
      telemetry?.event('captcha.submitted', { phase: 'captcha', round: rounds });
      previousSubmitted = selectedFingerprint;
      onState('autenticando');
      if (verification) {
        let abortVerification;
        try {
          // Esperar o veredito do provedor só vale enquanto não há sinal na tela.
          // Quando a resposta é recusada, o widget mostra o aviso e reabre outro
          // desafio em ~1 s; ficar preso nos 15 s do veredito atrasava a captura
          // da rodada seguinte, que é justamente o que precisa começar rápido.
          const change = (async () => {
            for (let waited = 0; waited < 8000 && !signal?.aborted; waited += 150) {
              const state = await errorText();
              if (state && state !== errorBefore) return { changed: true };
              await page.waitForTimeout(150);
            }
            return { changed: false };
          })();
          // Só um aviso realmente encontrado encerra a espera. Um laço que
          // terminou sem achar nada não é veredito: a disputa segue esperando a
          // resposta do provedor, que tem prazo próprio.
          const changeVerdict = change.then(({ changed }) => changed ? undefined : new Promise(() => {}));
          const checked = signal ? await Promise.race([verification, changeVerdict, new Promise(resolve => {
            abortVerification = () => resolve(undefined);
            if (signal.aborted) resolve(undefined);
            else signal.addEventListener('abort', abortVerification, { once: true });
          })]) : await Promise.race([verification, changeVerdict]);
          if (typeof checked?.pass === 'boolean') telemetry?.event('captcha.verification', { round: rounds, provider_pass: checked.pass });
          else if (!signal?.aborted) telemetry?.event('captcha.verification_timeout', { round: rounds });
          // Recusa do provedor custa a rodada, não a sessão: o fluxo que autenticou
          // em 24/11 nunca leu esse veredito, apenas tentou de novo. Encerrar na
          // primeira recusa desperdiçava as tentativas 2, 3 e 4, que são as que
          // mais acertam.
          if (checked?.pass === false && !signal?.aborted) {
            telemetry?.event('captcha.rejected', { phase: 'captcha', source: 'provider', round: rounds });
            previousSubmitted = undefined;
            if (rounds >= maxRounds) {
              telemetry?.event('captcha.manual', { phase: 'captcha', error_code: 'limite_de_rodadas', model_calls: modelCalls });
              return { status: 'manual', motivo: 'limite_de_rodadas', rodadas: modelCalls };
            }
            continue;
          }
        } finally {
          if (abortVerification) signal.removeEventListener('abort', abortVerification);
        }
      } else await page.waitForTimeout(1000);
      // O hCaptcha escreve "Por favor, tentar novamente" no iframe antes de
      // qualquer veredito do provedor, e às vezes troca só a imagem, mantendo
      // o mesmo formato e a mesma geometria. Sem ler esse texto, a rodada
      // seguinte podia agir sobre um desafio que já tinha sido substituído.
      const retryText = await errorText();
      if (!signal?.aborted && retryText && retryText !== errorBefore) {
        telemetry?.event('captcha.rejected', { phase: 'captcha', source: 'error_text', round: rounds });
        rounds++;
        if (rounds >= maxRounds) {
          telemetry?.event('captcha.manual', { phase: 'captcha', error_code: 'limite_de_rodadas', model_calls: modelCalls });
          return { status: 'manual', motivo: 'limite_de_rodadas', rodadas: modelCalls };
        }
        previousSubmitted = undefined;
        continue;
      }
      if (record) {
        const submitted = await target.screenshot({ type: 'png', scale: 'css', timeout: 1500 }).catch(() => undefined);
        await record('submitted', { round: rounds, format }, submitted ? { submitted } : {});
      }
    }
    return { status: 'interrompido', rodadas: modelCalls };
  } catch (error) {
    const description = `${error?.name || ''} ${error?.message || ''}`;
    const browserError = /timeout/i.test(description) ? 'timeout' : /detach|frame was removed/i.test(description) ? 'detached' : /closed|closing/i.test(description) ? 'closed' : 'other';
    const reason = ['diagnostic_write_failed', 'diagnostic_limit', 'captcha_action_invalid', 'captcha_action_unsupported', 'capture_geometry_changed', 'limite_de_rodadas'].includes(error.code) ? error.code : 'solver_indisponivel';
    if (!signal?.aborted) telemetry?.event('captcha.manual', { phase: 'captcha', error_code: reason, operation, browser_error: browserError });
    return { status: signal?.aborted ? 'interrompido' : 'manual', motivo: reason, rodadas: modelCalls };
  } finally {
    await cdp?.detach().catch(() => {});
  }
}
