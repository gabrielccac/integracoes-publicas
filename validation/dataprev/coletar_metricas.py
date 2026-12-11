"""Agrega execuções reais do Dataprev em métricas comparáveis, sem dado pessoal.

Lê uma pasta onde cada execução gravou o seu `receipt.json` e escreve um JSON com
uma linha por execução e um resumo por lote. Só copia campos que não identificam
ninguém: nunca o número familiar, o CPF mascarado, o município nem os integrantes.

Uso:
    python validation/dataprev/coletar_metricas.py C:/caminho/das/execucoes saida.json
"""
import json
import statistics
import sys
from pathlib import Path

FASES = ("browser_start", "gateway", "cpf", "captcha", "password", "token", "identity")


def linha(execucao):
    receipt = json.loads((execucao / "receipt.json").read_text(encoding="utf-8"))
    credenciamento = receipt.get("credenciamento") or {}
    documento = (receipt.get("documents") or {}).get("comprovante") or {}
    rodadas = credenciamento.get("rounds") or []
    return {
        "lote": execucao.name.rsplit("-", 1)[0],
        "execucao": execucao.name,
        "sucesso": bool(receipt.get("success")),
        "codigo": credenciamento.get("code"),
        "total_ms": receipt.get("total_ms"),
        "fases_ms": {fase: (credenciamento.get("phase_ms") or {}).get(fase) for fase in FASES},
        "modelo": credenciamento.get("model"),
        "navegador": credenciamento.get("browser_source"),
        "navegador_versao": credenciamento.get("browser_version"),
        "captcha_rodadas": len(rodadas),
        "captcha_solve_s": [rodada.get("solve_s") for rodada in rodadas],
        "captcha_click_s": [rodada.get("click_s") for rodada in rodadas],
        "tentativas": len(receipt.get("attempts") or []),
        "codigos_por_tentativa": [
            (tentativa.get("code"), tentativa.get("total_ms"))
            for tentativa in receipt.get("attempts") or []
        ],
        "documento_ms": documento.get("elapsed_ms"),
        "documento_bytes": documento.get("size_bytes"),
        "token_apos_documento_ms": credenciamento.get("token_after_document_ms"),
    }


def resumo(linhas, lotes):
    blocos = []
    for lote in lotes:
        do_lote = [linha for linha in linhas if linha["lote"] == lote]
        ok = [linha for linha in do_lote if linha["sucesso"]]
        tempos = [linha["total_ms"] for linha in ok if linha["total_ms"]]
        fases = {}
        for fase in FASES:
            valores = [
                linha["fases_ms"][fase]
                for linha in ok
                if linha["fases_ms"][fase] is not None
            ]
            if valores:
                fases[fase] = round(statistics.median(valores))
        blocos.append(
            {
                "lote": lote,
                "execucoes": len(do_lote),
                "sucessos": len(ok),
                "total_mediano_s": round(statistics.median(tempos) / 1000, 1) if tempos else None,
                "fases_medianas_s": {fase: round(ms / 1000, 1) for fase, ms in fases.items()},
                "codigos_de_falha": sorted(
                    {linha["codigo"] for linha in do_lote if not linha["sucesso"] if linha["codigo"]}
                ),
            }
        )
    return blocos


def main(argv):
    raiz = Path(argv[1])
    destino = Path(argv[2])
    execucoes = sorted(
        caminho for caminho in raiz.iterdir() if (caminho / "receipt.json").is_file()
    )
    linhas = [linha(execucao) for execucao in execucoes]
    lotes = sorted({linha["lote"] for linha in linhas})
    dados = {
        "origem": "execuções reais contra o portal do CadÚnico",
        "execucoes": len(linhas),
        "sucessos": sum(1 for linha in linhas if linha["sucesso"]),
        "lotes": resumo(linhas, lotes),
        "linhas": linhas,
    }
    destino.parent.mkdir(parents=True, exist_ok=True)
    destino.write_text(
        json.dumps(dados, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"{dados['sucessos']}/{dados['execucoes']} execuções entregaram o comprovante")
    for bloco in dados["lotes"]:
        print(
            f"{bloco['lote']:14} {bloco['sucessos']}/{bloco['execucoes']}"
            f"  mediana {bloco['total_mediano_s']}s  {bloco['fases_medianas_s']}"
        )


if __name__ == "__main__":
    main(sys.argv)
