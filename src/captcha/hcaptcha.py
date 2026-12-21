"""Capture and solve one 3x3 hCaptcha image challenge on a Playwright page."""
import io
import os
import random
import sys
import time

from PIL import Image, ImageChops, ImageStat

from . import dom
from .extractor import clamp_clip, find_grid, split_header, split_tiles, tile_centers_page
from .solver import solve


IFRAME_JS = """() => {
  const out = [];
  document.querySelectorAll('iframe').forEach((f) => {
    const r = f.getBoundingClientRect();
    if ((f.src || '').includes('hcaptcha') && r.width > 50)
      out.push({x: r.x, y: r.y, w: r.width, h: r.height});
  });
  return out;
}"""
STATE_JS = """(successSelector) => ({
  tok: ((document.querySelector('[name="h-captcha-response"]') || {value: ''}).value || '').length,
  done: !!(successSelector && document.querySelector(successSelector)),
  frames: document.querySelectorAll('iframe[src*="hcaptcha"]').length
})"""
VIEWPORT_JS = "() => ({width: innerWidth, height: innerHeight})"
RESET_JS = r"""() => {
  const words = [/tente\s+novamente/i, /tentar\s+novamente/i, /try\s+again/i,
                 /please\s+try\s+again/i, /algo\s+deu\s+errado/i, /something\s+went\s+wrong/i];
  const hit = (text) => words.some((r) => r.test(text || ''));
  let found = false;
  document.querySelectorAll('iframe[src*="hcaptcha"]').forEach((frame) => {
    try {
      const doc = frame.contentDocument;
      if (doc && hit(doc.body && doc.body.innerText)) found = true;
    } catch (error) { /* cross-origin: the frame's own text is not readable */ }
  });
  const body = document.body ? document.body.innerText : '';
  return found || hit(body);
}"""


def reset_notice(page):
    """True when the widget says the challenge restarted (a wrong answer resets it)."""
    try:
        return bool(page.evaluate(RESET_JS))
    except Exception:
        return False


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", file=sys.stderr, flush=True)


def page_state(page, success_selector=None):
    try:
        return page.evaluate(STATE_JS, success_selector)
    except Exception:
        return {"tok": 0, "done": False, "frames": -1, "ctx_dead": True}


def vis_modal(page):
    return [x for x in page.evaluate(IFRAME_JS) if 250 < x["w"] < 450
            and 400 < x["h"] < 700 and -50 < x["y"] < 300]


def modal_clip(page, box):
    viewport = page.evaluate(VIEWPORT_JS)
    return clamp_clip(box, viewport["width"], viewport["height"])


# Em 6 desafios reais o veredito chegou em 0,5 a 2,9 s; perguntar de 250 em 250 ms
# em vez de 500 em 500 ms detecta o fim no dobro da resolução sem custo de rede.
VERDICT_POLL_MS = 250


def missing_marks(expected, observed):
    """Escolhas que o widget não marcou: só elas precisam de um novo clique."""
    return sorted(set(expected) - set(observed))


def click(page, x, y):
    page.mouse.move(x + random.uniform(-3, 3), y + random.uniform(-3, 3), steps=12)
    page.wait_for_timeout(random.randint(150, 250))
    page.mouse.click(x, y)
    page.wait_for_timeout(random.randint(250, 400))


def wait_modal(page, timeout_s=5):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        m = vis_modal(page)
        if m:
            return m
        page.wait_for_timeout(500)
    return []


def shot(page, path, clip, tries=2):
    """Screenshot with a fresh iframe clip after a failed attempt."""
    last = None
    for attempt in range(tries):
        try:
            page.screenshot(path=path, clip=clip, timeout=8000)
            return clip
        except Exception as e:
            last = e
            if attempt + 1 < tries:
                page.wait_for_timeout(500)
                boxes = vis_modal(page)
                if not boxes:
                    break
                clip = modal_clip(page, boxes[0])
    log(f"screenshot failed: {str(last)[:120]}")
    return None


def grid_difference(before, after, grid):
    if before.size != after.size:
        return 0
    gx, gy, gw, gh = grid
    area = (gx, gy, gx + gw, gy + gh)
    diff = ImageChops.difference(before.crop(area).convert("RGB"),
                                 after.crop(area).convert("RGB"))
    return sum(ImageStat.Stat(diff).mean) / 3


def tiles_ready(crop, grid):
    # Loading placeholders are near-white and nearly uniform.
    stats = (ImageStat.Stat(tile.convert("RGB")) for tile in split_tiles(crop, grid))
    return all(not (min(stat.mean) > 240 and max(stat.stddev) < 2)
               for stat in stats)


def ready_budget(rnd):
    """Wait longer on later rounds: a distant egress delivers the challenge assets slowly."""
    try:
        base = float(os.environ.get("INSS_TILE_READY_S", 8))
        step = float(os.environ.get("INSS_TILE_READY_STEP_S", 4))
    except ValueError:
        base, step = 8.0, 4.0
    return base + step * max(0, rnd)


def capture_challenge(page, out_dir, rnd, interactions=None, vision_solver=None):
    """Espera o modal, tira o print e garante que os tiles carregaram.

    Devolve ``(crop, grid, clip, motivo)``: com ``crop`` nulo, ``motivo`` diz o que
    faltou (sem modal, print falhou ou tiles ainda carregando).
    """
    boxes = wait_modal(page)
    if not boxes:
        return None, None, None, "no-modal"
    clip = modal_clip(page, boxes[0])
    shot_path = os.path.join(out_dir, f"r{rnd}-modal.png")
    boxes = wait_modal(page)
    if not boxes:
        return None, None, None, "no-modal"
    clip = modal_clip(page, boxes[0])
    shot_path = os.path.join(out_dir, f"r{rnd}-modal.png")
    deadline = time.monotonic() + ready_budget(rnd)
    while True:
        clip = shot(page, shot_path, clip)
        if not clip:
            return None, None, None, "shot-fail"
        crop = Image.open(shot_path).copy()
        grid = find_grid(crop)
        if (tiles_ready(crop, grid)
                and (interactions is None or interactions.images_ready(crop, grid))
                and (vision_solver is None or vision_solver.images_ready(crop, grid))):
            return crop, grid, clip, None
        if time.monotonic() >= deadline:
            return None, None, None, "tiles-not-ready"
        page.wait_for_timeout(300)


def extract_prompt_images(crop, grid, out_dir, rnd):
    """Separa instrução, referência e os nove tiles, gravando cada um para auditoria."""
    text_img, ref_img = split_header(crop, grid[1])
    text_img.save(os.path.join(out_dir, f"r{rnd}-text.png"))
    if ref_img is not None:
        ref_img.save(os.path.join(out_dir, f"r{rnd}-ref.png"))
    tiles = split_tiles(crop, grid)
    for indice, tile in enumerate(tiles):
        tile.save(os.path.join(out_dir, f"r{rnd}-tile{indice + 1}.png"))
    return text_img, ref_img, tiles


def ask_model(text_img, tiles, ref_img, model, reasoning_effort, api_key,
              vision_solver=None, vision_session=None, prompt_text=None, composite=False):
    """Chamada ao modelo de visão, isolada para poder ser medida e testada."""
    usage = {}
    kwargs = {"api_key": api_key} if api_key is not None else {}
    if vision_solver is None and vision_session is not None:
        kwargs["session"] = vision_session
    if prompt_text is not None:
        kwargs["prompt_text"] = prompt_text
    if composite:
        kwargs["composite"] = True
    solve_images = vision_solver if vision_solver is not None else solve
    picks = solve_images(text_img, tiles, model, ref_img=ref_img,
                         reasoning_effort=reasoning_effort, usage=usage, **kwargs)
    return picks, usage


def click_choices(page, out_dir, rnd, crop, grid, choices, interactions=None):
    """Clica cada escolha, recalculando a geometria só quando o recorte muda."""
    for n in choices:
        boxes = wait_modal(page, timeout_s=10)
        if not boxes:
            return crop, grid, n, "interrupted-clicks"
        clip = modal_clip(page, boxes[0])
        if (clip["width"], clip["height"]) != crop.size:
            fresh = os.path.join(out_dir, f"r{rnd}-geometry.png")
            clip = shot(page, fresh, clip)
            if not clip:
                return crop, grid, n, "interrupted-clicks"
            crop = Image.open(fresh)
            grid = find_grid(crop)
        centers = tile_centers_page(boxes[0], clip, grid)
        x, y = centers[n - 1]
        if interactions is None:
            click(page, x, y)
        elif not interactions.click_tile(page, n, x, y):
            interactions.record_result()
            return crop, grid, n, "selection_not_confirmed"
    return crop, grid, None, None


def submit_selection(page, choices, crop, grid, interactions=None):
    """Confirma os marcadores e só então submete; reclicar é mais barato que desistir.

    O widget às vezes perde um clique quando os tiles se redesenham entre um toque e
    outro: medido em execução real, quatro escolhas viraram duas marcadas. Reclicar o
    que faltou custa ~1 s; desistir custa a tentativa inteira (~40 s) e a sessão nova.
    """
    boxes = vis_modal(page)
    if not boxes:
        return None, None, False, None
    clip = modal_clip(page, boxes[0])
    reclicked = None
    if interactions is None:
        page.wait_for_timeout(2500)
    elif not interactions.wait_ready(page, clip):
        faltando = missing_marks(choices, interactions.metrics[-1]["observed_selection"])
        if not faltando:
            return clip, reclicked, False, "selection_not_confirmed"
        for n in faltando:
            boxes = wait_modal(page, timeout_s=5)
            if not boxes:
                break
            clip = modal_clip(page, boxes[0])
            centers = tile_centers_page(boxes[0], clip, grid)
            interactions.click(page, *centers[n - 1])
        reclicked = faltando
        if not interactions.wait_ready(page, clip):
            return clip, reclicked, False, "selection_not_confirmed"
    alvo = interactions.click if interactions is not None else click
    alvo(page, clip["x"] + clip["width"] - 58, clip["y"] + clip["height"] - 38)
    return clip, reclicked, True, None


def await_verdict(page, crop, grid, success_selector=None):
    """Espera o veredito: token, campo de sucesso ou um desafio novo."""
    started = time.monotonic()
    state = page_state(page, success_selector)
    deadline = started + 15
    candidate = None
    next_round = False
    while time.monotonic() < deadline and not (state["tok"] > 0 or state["done"]):
        page.wait_for_timeout(VERDICT_POLL_MS)
        state = page_state(page, success_selector)
        if state["tok"] > 0 or state["done"]:
            next_round = True
            break
        try:
            boxes = vis_modal(page)
            if not boxes:
                continue
            fresh = Image.open(io.BytesIO(page.screenshot(
                clip=modal_clip(page, boxes[0]), timeout=2500)))
            # Um grid inteiro diferente marca desafio novo; frame a frame, o estado decide.
            if grid_difference(crop, fresh, grid) > 40:
                if candidate is not None and grid_difference(candidate, fresh, grid) < 10:
                    next_round = True
                    break
                candidate = fresh
            else:
                candidate = None
        except Exception as erro:
            state.setdefault("verdict_probe_error", str(erro)[:120])
    return state, next_round, round(time.monotonic() - started, 1)


def solve_round_dom(page, out_dir, rnd, model, reasoning_effort=None,
                    success_selector=None, *, api_key=None, interactions=None,
                    vision_solver=None, vision_session=None):
    """DOM path: read prompt/tiles from the hCaptcha iframe, confirm via aria-pressed.

    Returns None when the DOM grid is unavailable or its images cannot be
    loaded, so the caller can fall back to the screenshot extractor.
    """
    info = {"round": rnd, "extraction": "dom"}
    click_fn = interactions.click if interactions is not None else click
    t0 = time.monotonic()
    state = dom.read(page, timeout_s=6)
    info["modal_wait_s"] = round(time.monotonic() - t0, 1)
    if state is None:
        return None
    info["capture_s"] = round(time.monotonic() - t0, 1)
    t0 = time.monotonic()
    try:
        tiles, ref_img = dom.load_images(state, vision_session)
    except Exception:
        return None
    info["has_ref"] = ref_img is not None
    info["extract_s"] = round(time.monotonic() - t0, 1)
    t0 = time.monotonic()
    composite = os.environ.get("INSS_CAPTCHA_COMPOSITE") == "1"
    try:
        picks, usage = ask_model(None, tiles, ref_img, model, reasoning_effort, api_key,
                                 vision_solver, vision_session, prompt_text=state["prompt"],
                                 composite=composite)
    except Exception as erro:
        info["solve_s"] = round(time.monotonic() - t0, 1)
        info["solve_error"] = str(erro)[:200]
        return False, info
    info["solve_s"] = round(time.monotonic() - t0, 1)
    if usage:
        info["model_usage"] = usage
    info["model_picks"] = picks
    if not picks:
        return False, {**info, "why": "empty-picks"}
    t0 = time.monotonic()
    for n in picks:
        dom.click_tile(page, state, n, click_fn)
    confirmed, observed = dom.wait_selection(state["frame"], picks)
    if not confirmed:
        missing = sorted(set(picks) - observed)
        fresh = dom.read(page) or state
        for n in missing:
            dom.click_tile(page, fresh, n, click_fn)
        confirmed, observed = dom.wait_selection(fresh["frame"], picks)
    if not confirmed:
        info["click_s"] = round(time.monotonic() - t0, 1)
        info["observed_selection"] = sorted(observed)
        return False, {**info, "why": "selection_not_confirmed"}
    fresh = dom.read(page) or state
    if not dom.click_verify(page, fresh, click_fn):
        info["click_s"] = round(time.monotonic() - t0, 1)
        return False, {**info, "why": "verify_button_missing"}
    info["submitted"] = True
    info["click_s"] = round(time.monotonic() - t0, 1)
    state_after, next_round, verdict_s = dom.await_verdict(page, fresh, success_selector)
    if next_round:
        info["next_round_ready"] = True
    info["state_after"] = state_after
    info["verdict_s"] = verdict_s
    return bool(state_after["tok"] > 0 or state_after["done"]), info


def solve_round(page, out_dir, rnd, model, reasoning_effort=None,
                success_selector=None, *, api_key=None, interactions=None, vision_solver=None,
                vision_session=None, dom_captcha=False):
    """One extract->solve->click round. Returns (done_bool, info_dict)."""
    if dom_captcha:
        result = solve_round_dom(page, out_dir, rnd, model, reasoning_effort, success_selector,
                                 api_key=api_key, interactions=interactions,
                                 vision_solver=vision_solver, vision_session=vision_session)
        if result is not None:
            return result
    info = {"round": rnd}
    t0 = time.monotonic()
    crop, grid, clip, motivo = capture_challenge(page, out_dir, rnd, interactions, vision_solver)
    info["tile_budget_s"] = ready_budget(rnd)
    info["modal_wait_s"] = round(time.monotonic() - t0, 1)
    if crop is None:
        return False, {**info, "why": motivo}
    info["capture_s"] = round(time.monotonic() - t0, 1)
    if interactions is not None and not interactions.begin_round(page):
        interactions.record_result()
        return False, {**info, "why": "selection_not_confirmed"}
    t0 = time.monotonic()
    text_img, ref_img, tiles = extract_prompt_images(crop, grid, out_dir, rnd)
    info["has_ref"] = ref_img is not None
    info["extract_s"] = round(time.monotonic() - t0, 1)
    t0 = time.monotonic()
    try:
        picks, usage = ask_model(text_img, tiles, ref_img, model, reasoning_effort, api_key,
                                 vision_solver, vision_session)
    except Exception as erro:
        info["solve_s"] = round(time.monotonic() - t0, 1)
        info["solve_error"] = str(erro)[:200]
        return False, info
    info["solve_s"] = round(time.monotonic() - t0, 1)
    if usage:
        info["model_usage"] = usage
    info["model_picks"] = picks
    if not picks:
        return False, {**info, "why": "empty-picks"}
    if interactions is not None:
        interactions.prepare(crop, grid, picks)
    t0 = time.monotonic()
    crop, grid, parou_em, motivo = click_choices(page, out_dir, rnd, crop, grid, picks, interactions)
    if parou_em is not None:
        info["stopped_at"] = parou_em
    if motivo:
        return False, {**info, "why": motivo}
    clip, reclicked, submitted, motivo = submit_selection(page, picks, crop, grid, interactions)
    if reclicked:
        info["reclicked"] = reclicked
    if motivo:
        return False, {**info, "why": motivo}
    info["submitted"] = submitted
    info["click_s"] = round(time.monotonic() - t0, 1)
    state, next_round, verdict_s = await_verdict(page, crop, grid, success_selector)
    if next_round:
        info["next_round_ready"] = True
    info["state_after"] = state
    info["verdict_s"] = verdict_s
    return bool(state["tok"] > 0 or state["done"]), info
