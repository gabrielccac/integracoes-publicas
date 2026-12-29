"""Replay dos desafios reais do hCaptcha por configuração de modelo, medindo latência e escolhas."""
import base64, io, json, os, re, sys, time
from pathlib import Path

import requests
from PIL import Image
from captcha.solver import API, PROMPT, PROMPT_REF

CAPTURAS = Path(sys.argv[1])
SAIDA = Path(sys.argv[2])
CHAVE = os.environ["OPENROUTER_API_KEY"]

CONFIGURACOES = [
    {"nome": "A base (minimal, 4096)", "model": "meta/muse-spark-1.3-contributor",
     "effort": "minimal", "max_tokens": 4096, "provider": None},
    {"nome": "B sem raciocínio, 32", "model": "meta/muse-spark-1.3-contributor",
     "effort": None, "max_tokens": 32, "provider": None},
    {"nome": "C sem raciocínio, 64", "model": "meta/muse-spark-1.3-contributor",
     "effort": None, "max_tokens": 64, "provider": None},
    {"nome": "D minimal, 160", "model": "meta/muse-spark-1.3-contributor",
     "effort": "minimal", "max_tokens": 160, "provider": None},
    {"nome": "E base + provedor Meta", "model": "meta/muse-spark-1.3-contributor",
     "effort": "minimal", "max_tokens": 4096, "provider": ["Meta"]},
    {"nome": "F glimmer sem raciocínio, 32", "model": "meta/muse-glimmer-30b",
     "effort": None, "max_tokens": 32, "provider": None},
]


def b64(imagem):
    buffer = io.BytesIO()
    imagem.convert("RGB").save(buffer, format="JPEG", quality=85)
    return base64.b64encode(buffer.getvalue()).decode()


def montar(round_dir):
    header = Image.open(next(round_dir.glob("*-text.png")))
    tiles = [Image.open(round_dir / f"{prefixo}-tile{n}.png")
             for prefixo in {p.name.split("-tile")[0] for p in round_dir.glob("*-tile*.png")}
             for n in range(1, 10)]
    refs = list(round_dir.glob("*-ref.png"))
    ref = Image.open(refs[0]) if refs else None
    return header, tiles, ref


def chamar(sessao, config, header, tiles, ref):
    conteudo = [{"type": "text", "text": PROMPT_REF if ref is not None else PROMPT},
                {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + b64(header)}}]
    if ref is not None:
        conteudo.append({"type": "text", "text": "Reference item:"})
        conteudo.append({"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + b64(ref)}})
    for tile in tiles:
        conteudo.append({"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + b64(tile)}})
    corpo = {"model": config["model"], "messages": [{"role": "user", "content": conteudo}],
             "max_tokens": config["max_tokens"], "usage": {"include": True}}
    if config["effort"]:
        corpo["reasoning"] = {"effort": config["effort"]}
    if config["provider"]:
        corpo["provider"] = {"order": config["provider"], "allow_fallbacks": False}
    inicio = time.monotonic()
    resposta = sessao.post(API, headers={"Authorization": f"Bearer {CHAVE}",
                                         "Content-Type": "application/json"}, json=corpo, timeout=120)
    latencia = round(time.monotonic() - inicio, 2)
    try:
        dados = resposta.json()
    except ValueError:
        dados = {}
    finally:
        resposta.close()
    texto = ((dados.get("choices") or [{}])[0].get("message") or {}).get("content") or ""
    achado = re.search(r"\[[\d,\s]*\]", texto)
    escolhas = sorted({int(x) for x in json.loads(achado.group(0))}) if achado else None
    uso = dados.get("usage") or {}
    detalhes = uso.get("completion_tokens_details") or {}
    return {"latencia_s": latencia, "status": resposta.status_code, "escolhas": escolhas,
            "provider": dados.get("provider"), "completion_tokens": uso.get("completion_tokens"),
            "reasoning_tokens": detalhes.get("reasoning_tokens"), "custo": uso.get("cost"),
            "erro": (dados.get("error") or {}).get("message") if isinstance(dados.get("error"), dict) else None}


rodadas = sorted(CAPTURAS.glob("r*"))
with requests.Session() as sessao:
    for config in CONFIGURACOES:
        for rodada in rodadas:
            header, tiles, ref = montar(rodada)
            for repeticao in range(2):
                resultado = chamar(sessao, config, header, tiles, ref)
                linha = {"config": config["nome"], "rodada": str(rodada.relative_to(CAPTURAS)),
                         "repeticao": repeticao, **resultado}
                with SAIDA.open("a", encoding="utf-8") as arquivo:
                    arquivo.write(json.dumps(linha, ensure_ascii=False) + "\n")
                print(json.dumps({k: linha[k] for k in ("config", "rodada", "repeticao", "latencia_s",
                                                        "escolhas", "completion_tokens", "provider")},
                                 ensure_ascii=False), flush=True)
