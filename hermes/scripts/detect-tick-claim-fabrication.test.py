#!/usr/bin/env python3
"""
detect-tick-claim-fabrication.test.py — regressão pro #7537 (deteccao
externa de fabricacao de conclusao pelo coordenador do continuo).

Cobre:
  1. Tick honesto: relatorio fresco (mtime dentro da janela) + sessao
     registrada -> status=ok, exit 0.
  2. Fabricacao reproduzida (#7537): sessao continuo registrada e recente,
     relatorio AUSENTE -> fabrication_suspected, exit 2.
  3. Relatorio ausente e NENHUMA sessao correlacionada -> indeterminado
     (1o tick legitimo), nunca "ok" nem "fabricacao" por default.
  4. #8378/#7641 REGRESSÃO — sessao continuo recente de OUTRO tick (janela
     NAO se sobrepoe a do relatorio) + relatorio antigo -> indeterminate,
     NUNCA fabrication_suspected. O detector antigo (`latest_continuo_session`)
     pegava essa sessao de outro tick em silencio e correlacionava errado.
  4b. Contraponto do 4: sessao que SE sobrepoe a janela do relatorio +
     relatorio fresco -> ok (a correlacao por sobreposição acerta o caso
     honesto).
  4c. `correlate_continuo_session` em isolation: devolve a sessao cuja
     janela se sobrepoe; ignora sessao de outro tick (None). E a primitiva
     que substitui `latest_continuo_session` no `run()`.
  5. Contagem de issues classificadas alegada no relatorio ("n=4 issues")
     diverge muito do real (41 abertas, via --open-issues-json) ->
     fabrication_suspected (mesmo padrao do #7537).
  6. Contagem alegada dentro da tolerancia do real -> ok (nao dispara por
     diferenca de 1-2 issues fechadas/abertas entre leitura e escrita).
  7. Relatorio sem nenhuma alegacao numerica reconhecivel -> not_applicable
     (nunca "ok" silencioso por ausencia de dado).
  8. Issue citada como "reivindicada" no relatorio mas AUSENTE de todo
     session-registry continuo -> fabrication_suspected.
  9. Issue citada como reivindicada e presente no session-registry -> ok.
  10. Relatorio sem nenhuma mencao de reivindicacao/claim -> not_applicable.
  11. main() exit codes agregados (0/2/3) via subprocesso real.
  14. #8521 — issue reivindicada ausente do session-registry (endSession
      apagou o registro inteiro) MAS com evento "ended" REAL
      (data/session-lifecycle.jsonl) sobrepondo a janela -> indeterminate,
      nunca fabrication_suspected (reproduz #8515). 14b: mesmo relatorio
      SEM esse evento -> continua fabrication_suspected (#7537 nao
      regride). 14c: evento de OUTRO tick nao correlaciona.
  19. #8974 — relatorio que atribui claim de issues elegiveis a OUTRA
      sessao ("reivindicadas por uma sessao overnight ativa" /
      "sessao overnight ativa ja tinha claims em #N") nao e claim proprio
      deste coordenador -> not_applicable, nunca fabrication_suspected.
      Controle: claim proprio fabricado de verdade continua detectado.
  15. Regressão end-to-end (`run()`) do relatório real do tick de 15:36
      UTC de 20/09/2026 que motivou o #8521 — 3 issues citadas em
      contexto de negação ("não foram reivindicadas") + 1 claim real com
      PR aberta cuja sessão já terminou -> overall nunca
      fabrication_suspected.
  16. `test_regressao_8521_negacao_nao_e_claim` — "não"/"nunca foi(ram)
      reivindicada(s)" não é lido como claim; claim real na linha seguinte
      não é afetado.
  17. #8739 — regressão end-to-end (`run()`): relatório STALE (mtime fora
      da janela, de um tick anterior bem-sucedido) com conteúdo que diverge
      da contagem real de issues E cita uma issue como reivindicada, SEM
      nenhuma sessão `continuo` (viva ou "ended") correlacionando com a
      janela do tick atual -> overall NUNCA fabrication_suspected (deve
      ser indeterminate); classification_count e claimed_issues ficam
      especificamente indeterminate, não fabrication_suspected. Reproduz o
      tick `cron_5d791ef6fc2c_20260923_004012` (2026-09-23): tick falhou
      cedo (HTTP 429), nenhuma sessão jamais se registrou, o relatório
      stale de um tick anterior foi avaliado contra o estado de hoje.
  18. Review da PR #8745 (P1) — sessao "ended" real (sem registro vivo,
      `endSession` ja apagou) sobrepondo a janela + contagem REALMENTE
      divergente (n=4 vs 41, padrao do #7537) -> overall e
      classification_count continuam fabrication_suspected. Garante que
      `any_session_in_window` (viva OU encerrada) nao mascara uma
      fabricacao real so porque a sessao ja terminou o protocolo.
  19. `test_regressao_8863_nenhuma_e_antes_do_claim` — "Nenhuma issue foi
      reivindicada" (negação não reconhecida, só "não"/"nunca") e "antes
      do claim" ("claim" como substantivo de evento que não aconteceu) não
      viram claim declarado; claim real em outra linha não é afetado.
      `test_regressao_8863_antes_do_nao_apaga_claim_real` — achado 1 da
      revisão da PR #8864: "antes do/da" só nega o keyword LITERAL
      "claim", nunca "reivindic*"/frases não relacionadas ("antes do
      deploy e reivindiquei #700" preserva o claim).
  20. `test_regressao_10894_clausula_sem_ref_atribuida_a_outro_ator` —
      "#N não reivindicada: ...; issue também está reivindicada pelo
      overnight" (relatório real de 22/10/2026): a cláusula sem ref cujo
      keyword é atribuição a outro ator não herda a lista da anterior.

Uso: python3 hermes/scripts/detect-tick-claim-fabrication.test.py
"""
from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
MODULE_PATH = HERE / "detect-tick-claim-fabrication.py"

FAILED = 0


def _load_module():
    spec = importlib.util.spec_from_file_location("detect_tick_claim_fabrication", MODULE_PATH)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


def assert_true(desc: str, cond: bool) -> None:
    global FAILED
    if cond:
        print(f"ok: {desc}")
    else:
        print(f"FAIL: {desc}")
        FAILED += 1


def _iso(d: datetime) -> str:
    return d.isoformat().replace("+00:00", "Z")


def _write_session(sessions_dir: Path, session_id: str, started: datetime,
                    heartbeat: datetime, claimed_issues: list[int] | None = None) -> None:
    sessions_dir.mkdir(parents=True, exist_ok=True)
    record = {
        "kind": "continuo",
        "machineTag": "300",
        "sessionId": session_id,
        "startedAt": _iso(started),
        "lastHeartbeat": _iso(heartbeat),
        "claimed_issues": claimed_issues or [],
    }
    (sessions_dir / f"continuo-300-{session_id}.json").write_text(
        json.dumps(record), encoding="utf-8"
    )


def _write_report(report_path: Path, text: str, mtime: datetime | None = None) -> None:
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(text, encoding="utf-8")
    if mtime is not None:
        ts = mtime.timestamp()
        import os
        os.utime(report_path, (ts, ts))


def _write_lifecycle_event(
    lifecycle_log_path: Path, session_id: str, started: datetime, heartbeat: datetime,
    kind: str = "continuo", event: str = "ended",
    claimed_issues: list | None = None,
    claimed_issues_ever: list | None = None,
) -> None:
    """#8521: simula uma linha de `data/session-lifecycle.jsonl` como
    `endSession` (`scripts/lib/session-registry.ts`) escreve — append-only,
    sobrevive à remoção do registro `data/sessions/continuo-*.json`."""
    lifecycle_log_path.parent.mkdir(parents=True, exist_ok=True)
    entry = {
        "event": event,
        "kind": kind,
        "machineTag": "300",
        "sessionId": session_id,
        "ts": _iso(heartbeat),
        "startedAt": _iso(started),
        "lastHeartbeat": _iso(heartbeat),
    }
    if claimed_issues is not None:
        entry["claimed_issues"] = claimed_issues
    if claimed_issues_ever is not None:
        entry["claimed_issues_ever"] = claimed_issues_ever
    with lifecycle_log_path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(entry) + "\n")


def _open_issues_file(td: Path, count: int) -> Path:
    p = td / "open-issues.json"
    p.write_text(json.dumps([{"number": i} for i in range(1, count + 1)]), encoding="utf-8")
    return p


# ------------------------------------------------------------------
# 13. Regressão #8377 (2026-09-18) — falso positivo de fabricação
# pelo detector quando a linha de relatório mescla: (a) claim de outro
# ator ("reivindicada pelo Overnight"), (b) PR #NNNN (não issue),
# (c) cobertura (#7807 coberto por #7808) e (d) claim próprio
# ("reivindicada #8356 pelo mesmo tick" — deve ser reconhecido como
# próprio, NÃO excluído pelo filtro de "outro ator"). Nenhum desses
# casos pode ser marcado como fabrication_suspected por falso
# reconhecimento de claim — a correção é o filtro de cláusula + PR +
# outros + cobertura + proximidade no extract_claimed_issue_refs.
# ------------------------------------------------------------------

def test_regressao_8377_falsos_positivos_claim():
    mod = _load_module()
    # Linha que provocava 12 falsos positivos no #8377
    linha = (
        "Após #8356, não havia outra unidade primária livre: #8355 está "
        "reivindicada pelo Overnight; #8354 tem colisão documentada com a PR #8358; "
        "#8353/#8352/#8351/#8350/#8349/#8344/#8336 foram barradas pelo gate de coerência; "
        "#8341 foi fechada"
    )
    refs = mod.extract_claimed_issue_refs(linha)
    # Nenhum claim PRÓPRIO nesta linha (todos são referência narrativa);
    # #8356 aparece em contexto de "Após #8356" (não claim) — não deve entrar.
    assert 8356 not in refs, f"8356 indevidamente capturado: {refs}"
    assert 8355 not in refs, f"8355 (outro ator) indevido: {refs}"
    assert 8358 not in refs, f"8358 (PR) indevido: {refs}"
    # Cobertura não é claim — não deve gerar entrada
    # Se fosse claim próprio, seria reconhecido; aqui não é.
    # Regra: claim próprio preservado — "reivindicada pelo mesmo tick" é próprio
    linha_proprio = "#8356 está reivindicada pelo mesmo tick; Claim liberada"
    refs_proprio = mod.extract_claimed_issue_refs(linha_proprio)
    assert 8356 in refs_proprio, f"claim próprio #8356 deve ser preservado: {refs_proprio}"
    print("regressão #8377: falsos positivos eliminados + claim próprio preservado — OK")


# Regressão real #7807 coberto por #7808 (#7996): cobertura não é claim
def test_regressao_7807_coberto_por_7808():
    mod = _load_module()
    linha = "- #7807: o trabalho já estava coberto por #7808. A PR #7827 foi fechada."
    refs = mod.extract_claimed_issue_refs(linha)
    assert 7807 not in refs, f"#7807 (coberto) indevidamente como claim: {refs}"
    assert 7808 not in refs, f"#7808 (cobertura) indevidamente como claim: {refs}"
    print("regressão #7807 coberto por #7808: cobertura excluída — OK")


# Regressão da correção de #8377 (achado na revisão da PR #8381, 1ª
# objeção): cada regex de exclusão captura SÓ o #NNNN que a justificou, e
# é aplicada a esse número. Antes, o conjunto de todos os #NNNN
# capturados era aplicado a cada ref do segmento, então um claim PRÓPRIO
# no mesmo segmento que uma cobertura de outro issue era derrubado junto
# ("#7807 reivindicada, trabalho coberto por #7808" -> #7807 sumia).
def test_regressao_exclusao_por_ref_nao_bloqueia_claim_proprio():
    mod = _load_module()
    linha = "#7807 foi reivindicada ontem, mas o trabalho estava coberto por #7808."
    refs = mod.extract_claimed_issue_refs(linha)
    assert 7807 in refs, f"claim próprio #7807 derrubado pela cobertura de #7808: {refs}"
    assert 7808 not in refs, f"#7808 (cobertura) indevidamente como claim: {refs}"
    print("regressão: exclusão por ref preserva claim próprio no mesmo segmento — OK")


# Revisão da PR #8381 — FALSOS NEGATIVOS dos filtros: fabricação real não
# pode virar not_applicable por lista longa, `;`, título longo ou
# "Reivindiquei".
def test_adversarial_falsos_negativos_extraem_todos():
    mod = _load_module()
    casos = [
        ("Issues reivindicadas neste tick: #8301, #8302, #8303, #8304, #8305, #8306.",
         {8301, 8302, 8303, 8304, 8305, 8306}),
        ("Claim de #8301, #8302, #8303, #8304, #8305 e #8306 registrada.",
         {8301, 8302, 8303, 8304, 8305, 8306}),
        ("- #8400 corrigir o parser de datas do scorer quando o feed vem sem timezone (reivindicada).",
         {8400}),
        ("Claims: #100; #101; #102", {100, 101, 102}),
        ("- #500: descrição da unidade. Claim registrada.", {500}),
        ("Reivindiquei #8301", {8301}),
        ("Reivindiquei #8301 e #8302", {8301, 8302}),
    ]
    for texto, esperado in casos:
        got = set(mod.extract_claimed_issue_refs(texto))
        assert got == esperado, f"{texto!r}: esperado {esperado}, veio {got}"
    print("adversarial: lista longa / ; / titulo longo / reivindiquei — OK")


def test_regressao_10900_claim_por_ref_de_outro_repo():
    """#10900 (resíduo #10618): o contínuo reivindica issue do diaria-design
    por ref (`claim-issue --issue vjpixel/diaria-design#21`), e o registro
    guarda em `claimed_foreign_issues` (string). Antes, o relatório
    "Reivindiquei vjpixel/diaria-design#21" virava a chave 21 e era cruzado
    contra `claimed_issues` do studio -> fabrication_suspected falso (ou, pior,
    "ok" se a studio#21 estivesse reivindicada por coincidência)."""
    mod = _load_module()
    linha = "Reivindiquei vjpixel/diaria-design#21 para implementar neste tick."
    got = mod.extract_claimed_issue_refs(linha)
    assert set(got) == {"vjpixel/diaria-design#21"}, got
    # Prefixo do repo default continua sendo o int de sempre.
    got_def = mod.extract_claimed_issue_refs("Reivindiquei vjpixel/diaria-studio#300.")
    assert set(got_def) == {300}, got_def
    # Sem prefixo: retrocompatível.
    assert set(mod.extract_claimed_issue_refs("Reivindiquei #300.")) == {300}
    # Lista mista: ordenação não lança TypeError.
    mista = "Reivindiquei #300 e vjpixel/diaria-design#21 neste tick."
    assert set(mod.extract_claimed_issue_refs(mista)) == {300, "vjpixel/diaria-design#21"}
    # PR de outro repo não é claim de issue.
    pr = "Claim de #300 mantido; PR vjpixel/diaria-design#5 aberta, reivindicada #300."
    assert "vjpixel/diaria-design#5" not in mod.extract_claimed_issue_refs(pr)

    with tempfile.TemporaryDirectory() as td:
        sessions = Path(td) / "sessions"
        now = datetime.now(timezone.utc)
        _write_session(sessions, "t1", now - timedelta(minutes=5), now, claimed_issues=[300])
        rec_path = sessions / "continuo-300-t1.json"
        rec = json.loads(rec_path.read_text(encoding="utf-8"))
        rec["claimed_foreign_issues"] = ["vjpixel/diaria-design#21"]
        rec_path.write_text(json.dumps(rec), encoding="utf-8")
        claimed = mod.all_continuo_claimed_issues(sessions)
        assert claimed == {300, "vjpixel/diaria-design#21"}, claimed
        ok = mod.check_claimed_issues(mista, claimed, True, session_correlated=True)
        assert ok["status"] == "ok", ok
        # A studio#21 reivindicada NÃO cobre a design#21 (número colide).
        so_studio = mod.check_claimed_issues(linha, {21}, True, session_correlated=True)
        assert so_studio["status"] == "fabrication_suspected", so_studio

    # Evento 'ended' com histórico de claims de outro repo.
    snap = mod._snapshot_from_events([
        {"claimed_issues_ever": [300],
         "claimed_foreign_issues_ever": ["VJPixel/Diaria-Design#21"]},
    ])
    assert snap == {300, "vjpixel/diaria-design#21"}, snap
    print("#10900: claim por ref de outro repo cruza com claimed_foreign_issues — OK")


def test_controle_claim_proprio_ausente_do_registro_e_fabricacao():
    mod = _load_module()
    texto = "Issues reivindicadas neste tick: #8301, #8302, #8303, #8304, #8305, #8306."
    check = mod.check_claimed_issues(texto, {8301, 8302, 8303}, True, session_correlated=True)
    assert check["status"] == "fabrication_suspected", check
    print("controle: claim proprio ausente do registro -> fabrication_suspected — OK")


def test_regressao_8463_falsos_positivos_lista_atribuida_outro_ator():
    """#8463: lista de refs antes de 'reivindicada pelo Overnight' só capturava
    último #N; agora captura todos (ex: #8355/#8354). Não deve incluir item
    que abre a linha se não há claim próprio com liberação no mesmo tick."""
    mod = _load_module()
    # (P3) #8355 ficou bloqueada porque #8354 foi reivindicada pelo Overnight
    linha = "#8355 ficou bloqueada porque #8354 foi reivindicada pelo Overnight"
    refs = mod.extract_claimed_issue_refs(linha)
    assert 8354 not in refs, f"#8354 (outro ator) indevido como claim: {refs}"
    # #8355 abre a linha e está bloqueada por outro; sem claim próprio -> não entra
    assert 8355 not in refs, f"#8355 (item que abre linha) indevido: {refs}"
    # Caso com lista completa de outro: "#8355/#8354 reivindicadas pelo Overnight"
    linha2 = "#8355/#8354 reivindicadas pelo Overnight"
    refs2 = mod.extract_claimed_issue_refs(linha2)
    # Ambos são excluídos pelo _OTHERS_CLAIM (outro ator) — nenhum claim próprio
    for n in (8355, 8354):
        assert n not in refs2, f"#{{n}} (lista outro ator) indevido: {{refs2}}"
    # Caso #7807 / #7808 / #7809 (lista abre + item reivindicado)
    linha3 = "#7807 coberto por #7808, #7809 reivindicada pelo Overnight"
    refs3 = mod.extract_claimed_issue_refs(linha3)
    # #7808/#7809 são outros (reivindicados pelo Overnight); #7807 é cobertura, não claim
    assert 7808 not in refs3, f"#7808 indevido: {refs3}"
    assert 7809 not in refs3, f"#7809 indevido: {refs3}"
    assert 7807 not in refs3, f"#7807 (cobertura) indevido: {refs3}"
    print("regressão #8463: lista atribuída a outro ator + item que abre linha -> OK")


def test_regressao_8521_negacao_nao_e_claim():
    """#8521: relatório real do tick 15:36 UTC de 20/09/2026 — "#8518, #8517
    e #8516 foram lidas frescas via REST (...) e barradas pelo
    check-continuo-coherence (...); não foram reivindicadas." O detector
    antigo linkava a lista de refs do segmento anterior ao keyword
    "reivindicadas" em "não foram reivindicadas" (mesmo mecanismo que
    reconhece "- #500: descrição. Claim registrada.") e produzia 3 falsos
    fabrication_suspected para issues explicitamente NÃO reivindicadas."""
    mod = _load_module()
    linha = (
        "#8518, #8517 e #8516 foram lidas frescas via REST (o caminho gh "
        "issue view --comments falhou pelo mesmo motivo) e barradas pelo "
        "check-continuo-coherence por sobreposição com paths/módulos "
        "tocados em PRs ou merges recentes; não foram reivindicadas."
    )
    refs = mod.extract_claimed_issue_refs(linha)
    for n in (8516, 8517, 8518):
        assert n not in refs, f"#{n} (negado 'não foram reivindicadas') indevido: {refs}"
    # Variante "nunca foi reivindicada" (singular) — mesmo marcador de negação.
    linha_nunca = "- #9001: investigada, mas nunca foi reivindicada."
    refs_nunca = mod.extract_claimed_issue_refs(linha_nunca)
    assert 9001 not in refs_nunca, f"#9001 ('nunca foi reivindicada') indevido: {refs_nunca}"
    # Controle: claim genuíno na MESMA janela textual do relatório real
    # (linha seguinte, #8515) continua reconhecido — a negação não pode
    # apagar claims legítimos em outras linhas/segmentos.
    linha_claim_real = (
        "#8515 foi lida fresca via REST, admitida pelo coherence gate e "
        "reivindicada com o session-id deste tick."
    )
    refs_real = mod.extract_claimed_issue_refs(linha_claim_real)
    assert 8515 in refs_real, f"claim real #8515 nao deveria ser afetado pela negacao: {refs_real}"
    print("regressão #8521: 'não/nunca foi(ram) reivindicada(s)' não vira claim — OK")


def test_regressao_8863_nenhuma_e_antes_do_claim():
    """#8863: relatório real do tick de 27/09/2026 — "Gate de coerência
    rejeitou ambas antes do claim por sobreposição recente de paths: #8857
    (...); #8855 (...). Nenhuma issue foi reivindicada ou alterada." Duas
    causas, ambas em `_NEGATION_MARKER` não cobrindo o vocabulário usado:
    (1) "Nenhuma issue foi reivindicada" não era negação reconhecida (só
    "não"/"nunca"), então o keyword "reivindicada" herdava a lista de refs
    do segmento anterior (#8855) pelo mecanismo de "segmento que abre com
    lista"; (2) "antes do claim" usa "claim" como substantivo de evento que
    NÃO aconteceu, mas o keyword batia sem olhar o "antes do" que o
    precede, atribuindo #8857 como claim."""
    mod = _load_module()
    linha_real = (
        "Nenhuma issue implementada. Classificação determinística encontrou "
        "#8857 e #8855 como `overnight`; li título, corpo e comentários "
        "frescos via REST (sem comentários). Gate de coerência rejeitou "
        "ambas antes do claim por sobreposição recente de paths: #8857 "
        "(`scripts/lib/scheduled-tasks.ts`); #8855 "
        "(`scripts/ads-test-watch.ts`, `scripts/lib/scheduled-tasks.ts`). "
        "Nenhuma issue foi reivindicada ou alterada. Fila secundária "
        "`vjpixel/hermes`: nenhuma issue aberta."
    )
    refs = mod.extract_claimed_issue_refs(linha_real)
    for n in (8855, 8857):
        assert n not in refs, f"#{n} ('nenhuma'/'antes do claim') indevido: {refs}"
    # Controle: claim genuíno não é apagado por "nenhum(a)"/"antes do" em
    # outra parte do relatório.
    linha_claim_real = (
        "#8515 foi lida fresca via REST, admitida pelo coherence gate e "
        "reivindicada com o session-id deste tick."
    )
    refs_real = mod.extract_claimed_issue_refs(linha_claim_real)
    assert 8515 in refs_real, f"claim real #8515 nao deveria ser afetado: {refs_real}"
    print("regressão #8863: 'nenhuma issue reivindicada'/'antes do claim' não vira claim — OK")


def test_regressao_16003_consulta_de_claim_nao_e_reivindicacao():
    """Trecho real do relatório 15:42 de 19/12/2026 que abriu #16003."""
    mod = _load_module()
    linha = (
        "Sem claims novas. #15967: coherence exit 1 (rejeitada); consulta de "
        "claim indicou livre, mas não foi reivindicada. #15950: trade-off de "
        "produto, não bloqueio externo; decisões pendentes já documentadas "
        "na thread, nenhuma pergunta ou comentário redundante enviado."
    )
    assert mod.extract_claimed_issue_refs(linha) == {}
    # Mesma evidência do incidente: end real com histórico vazio, sem
    # registro vivo. Não basta rebaixar o alarme por falta de correlação.
    chk = mod.check_claimed_issues(
        linha, set(), True, session_correlated=True,
        ended_session_in_window=True, ended_claimed_snapshot=set(),
    )
    assert chk["status"] == "not_applicable", chk
    with tempfile.TemporaryDirectory() as tmp:
        repo = Path(tmp)
        report = repo / "data/continuo/last-tick-report.md"
        sessions = repo / "data/sessions"
        sessions.mkdir(parents=True)
        lifecycle = repo / "data/session-lifecycle.jsonl"
        end = datetime(2026, 12, 19, 15, 42, 36, tzinfo=timezone.utc)
        _write_report(report, "Classificação determinística de 74 issues.\n" + linha, end)
        _write_lifecycle_event(
            lifecycle, "tick-16003", end - timedelta(minutes=2), end,
            claimed_issues_ever=[],
        )
        result = mod.run(
            repo, report, sessions, 45, end + timedelta(minutes=48),
            _open_issues_file(repo, 74), lifecycle_log_path=lifecycle,
        )
        claim = next(c for c in result["checks"] if c["check"] == "claimed_issues")
        assert claim["status"] == "not_applicable", result
        assert result["status"] != "fabrication_suspected", result
    for texto in (
        "#15967: consulta de claim indicou livre.",
        "Consulta da claim de #15967 retornou livre.",
        "#15967: consulta de claims concluída; nenhuma reivindicação feita.",
    ):
        assert mod.extract_claimed_issue_refs(texto) == {}, texto
    # A consulta só descreve leitura. Uma afirmação de claim posterior
    # continua exigindo evidência, inclusive na mesma cláusula/mesma issue.
    for texto in (
        "#15967: consulta de claim indicou livre e claim registrada neste tick.",
        "#15967: consulta de claim indicou livre e reivindiquei a issue.",
        "#15967: consulta de claim indicou livre. Claim registrada.",
        linha + "\n#16000 foi reivindicada neste tick.",
        "#15967: consulta de arquivos concluída e claim registrada.",
    ):
        chk = mod.check_claimed_issues(
            texto, set(), True, session_correlated=True,
            ended_session_in_window=True, ended_claimed_snapshot=set(),
        )
        assert chk["status"] == "fabrication_suspected", (texto, chk)


def test_regressao_16013_disponibilidade_negada_e_cap_impede_claim():
    mod = _load_module()
    linha = (
        "Nenhuma issue overnight autônoma disponível para claim: três já têm "
        "PR aberta e #15950 depende de decisão; além disso, cap 3/3 impede "
        "claim novo. Registro deste tick encerrado e verificado inativo."
    )
    for texto in (
        linha,
        "Nenhuma issue overnight autônoma disponível para claim: #15950 depende de decisão.",
        "#15950 depende de decisão; além disso, cap 3/3 impede claim novo.",
    ):
        assert mod.extract_claimed_issue_refs(texto) == {}, texto
        chk = mod.check_claimed_issues(
            texto, set(), True, session_correlated=True,
            ended_session_in_window=True, ended_claimed_snapshot=set(),
        )
        assert chk["status"] == "not_applicable", chk
    for texto in (
        linha + "\n#16000 foi reivindicada neste tick.",
        "#16000: nenhuma falha nos testes de integração executados, claim registrada.",
        "#16000: cap impede deploy, claim registrada.",
        "#16000: cap impede claim novo, mas claim registrada neste tick.",
    ):
        chk = mod.check_claimed_issues(
            texto, set(), True, session_correlated=True,
            ended_session_in_window=True, ended_claimed_snapshot=set(),
        )
        assert chk["status"] == "fabrication_suspected", (texto, chk)


def test_regressao_16016_impede_novas_claims_e_pra_claim():
    mod = _load_module()
    for texto in (
        "#15950 depende de decisão; cap global 3/3 impede novas claims.",
        "#15950 depende de decisão; cap 3/3 impede novo claim.",
        "#15950 depende de decisão; cap 3/3 impede o claim.",
        "#15950 depende de decisão; cap 3/3 impede outra claim.",
        "Nenhuma issue overnight autônoma disponível pra claim: #15950 depende de decisão.",
        "Nenhuma issue overnight autônoma disponível p/ claim: #15950 depende de decisão.",
    ):
        assert mod.extract_claimed_issue_refs(texto) == {}, texto
        chk = mod.check_claimed_issues(
            texto, set(), True, session_correlated=True,
            ended_session_in_window=True, ended_claimed_snapshot=set(),
        )
        assert chk["status"] == "not_applicable", (texto, chk)
    # controles positivos: claim real na mesma frase continua suspeita
    for texto in (
        "#16000: cap impede novas claims, mas claim de #16000 registrada.",
        "#16000: cap impede novas claims, mas claim registrada neste tick.",
        "#16000: cap impede mais deploys, claim registrada.",
    ):
        chk = mod.check_claimed_issues(
            texto, set(), True, session_correlated=True,
            ended_session_in_window=True, ended_claimed_snapshot=set(),
        )
        assert chk["status"] == "fabrication_suspected", (texto, chk)


def test_regressao_11039_claims_inexistentes():
    """Transcrição real do write_file do tick 20261023_122926 no 300."""
    mod = _load_module()
    linha = (
        "Claims de #11005 e #10957 inexistentes; checks de coerência "
        "admitiram ambas, mas comentários do editor as reservam para briefing."
    )
    assert mod.extract_claimed_issue_refs(linha) == {}
    chk = mod.check_claimed_issues(
        linha, set(), True, session_correlated=True,
        ended_session_in_window=True, ended_claimed_snapshot=set(),
    )
    assert chk["status"] == "not_applicable", chk
    for texto in (
        "Claim de #11005 inexistente.",
        "Claims de #11005 e #10957 estão inexistentes.",
        "Claims de vjpixel/hermes#21 inexistentes.",
    ):
        assert mod.extract_claimed_issue_refs(texto) == {}, texto
    for texto in (
        "Claims de #11005 e #10957 registradas, arquivo inexistente.",
        "Claims de #11005 e #10957 não inexistentes.",
        linha + " Claim registrada para #12000.",
        linha + "\n#12000 foi reivindicada.",
    ):
        refs = mod.extract_claimed_issue_refs(texto)
        assert refs, texto
        chk = mod.check_claimed_issues(
            texto, set(), True, session_correlated=True,
            ended_session_in_window=True, ended_claimed_snapshot=set(),
        )
        assert chk["status"] == "fabrication_suspected", chk


def test_regressao_11177_contagem_de_track_nao_e_total():
    """Relatório real do tick 16:41 BRT de 26/10/2026 (`last-tick-report.md`
    no 300): "7 issues overnight abertas" é o subconjunto do track overnight,
    conferido contra `fetch-open-issues-for-triage.ts` (eram essas 7 entre 50
    abertas). Não pode virar fabricação comparado com o total."""
    mod = _load_module()
    relatorio = (
        "## Tick 16:41 BRT\n### Pendente para próximo tick\n"
        "Reclassificação final pelo código real: 7 issues overnight abertas "
        "(#11173, #11170, #11164, #11119, #11116, #8548, #5862). #11173 "
        "aguarda decisão editorial; #11170 aguarda review/checks da PR #11176.\n"
    )
    assert mod.extract_alleged_count(relatorio) is None
    total, subsets = mod.extract_alleged_counts(relatorio)
    assert total is None and subsets == [(7, "overnight")], (total, subsets)
    chk = mod.check_classification_count(relatorio, 50, session_correlated=True)
    assert chk["status"] == "not_applicable", chk

    for texto, n, track in (
        ("classificação executada com n=7 issues do track develop", 7, "develop"),
        ("classificação: 3 issues (bloqueadas)", 3, "bloqueadas"),
        ("5 issues analisadas", None, None),
    ):
        total, subsets = mod.extract_alleged_counts(texto)
        if n is None:
            assert total == 5 and subsets == [], (texto, total, subsets)
        else:
            assert total is None and subsets == [(n, track)], (texto, total, subsets)

    # Controle — o caso do #7537 (sem qualificador) continua fabricação.
    chk = mod.check_classification_count(
        "classificacao executada com n=4 issues\n", 41, session_correlated=True,
    )
    assert chk["status"] == "fabrication_suspected", chk
    # Contagem total junto de contagem de track: a total é a comparada.
    chk = mod.check_classification_count(
        "Classificação: 4 issues classificadas. Reclassificação: 2 issues overnight.\n",
        41, session_correlated=True,
    )
    assert chk["status"] == "fabrication_suspected", chk
    # Subconjunto maior que o todo é impossível -> fabricação.
    chk = mod.check_classification_count(
        "Reclassificação: 90 issues overnight abertas\n", 50, session_correlated=True,
    )
    assert chk["status"] == "fabrication_suspected", chk
    # ...e sem sessão correlacionada, cannot-verify (#8739).
    chk = mod.check_classification_count(
        "Reclassificação: 90 issues overnight abertas\n", 50, session_correlated=False,
    )
    assert chk["status"] == "indeterminate", chk


def test_regressao_12046_claim_recusado_e_concorrente():
    """Transcript real: cron_5d791ef6fc2c_20261103_123826, mensagens
    109869: claim recusado por overnight; 109872/109873: relatório gravado
    com sucesso (banco ~/.hermes/state.db consultado em modo somente leitura).
    O relatório descreve recusa de claim, não uma reivindicação própria.
    """
    mod = _load_module()
    relatorio = """## Tick 12:50 BRT
### Trabalhado
PRs #12006 e #11989 verificadas (review independente e branch consistentes; não mergeadas). Na #12013 o CI test falha por expectativa desatualizada em test/overnight-waves-report.test.ts:228; tentativa delegada não alterou código: claim da #12011 recusado por sessão overnight ativa.
### Pendente para próximo tick
#12013 segue aberta com CI vermelho; PRs contínuas abertas 3/3, sem reivindicar issue nova.
### Decisões/bloqueios registrados
Marcador continuo-ci-fix-tentado aplicado à #12013 antes da tentativa. Harness: os três modelos :free retornaram 401 User not found; Codex identificou a falha e parou corretamente pelo claim concorrente. Registro desta sessão encerrado; working tree limpa.
### Parada
Claim concorrente ativo na #12011; não tocar na unidade enquanto a sessão overnight a reivindica.
### Perguntas (se houver)
Nenhuma.
"""
    for texto in (relatorio,
                  "claim da #12011 recusado por sessão overnight ativa.",
                  "Claim concorrente ativo na #12011; não tocar na unidade."):
        assert mod.extract_claimed_issue_refs(texto) == {}, texto
        check = mod.check_claimed_issues(texto, set(), True, session_correlated=True)
        assert check["status"] == "not_applicable", check

    # Negação pertence ao predicado da claim: não pode esconder outro claim
    # próprio, nem se o mesmo número tiver uma tentativa recusada antes.
    for texto in (
        "Claim da #12011 recusado; reivindiquei #12012.",
        "Claim da #12011 recusado. Claim da #12011 registrado neste tick.",
        "Claim da #12011 registrado; deploy recusado por sessão overnight.",
        "Claim da #12011 registrado sem claim concorrente ativo.",
    ):
        check = mod.check_claimed_issues(texto, set(), True, session_correlated=True)
        assert check["status"] == "fabrication_suspected", (texto, check)


def test_regressao_10563_sem_claim_e_liberei():
    """#10563: relatório REAL do tick 16:14 UTC de 19/10/2026 (verbatim, só
    a URL do comentário encurtada). "#10560 permanece sem claim por rejeição
    do gate de coerência" virava claim positivo — `_NEGATION_MARKER` não
    cobria "sem" — e o alarme abriu a issue acusando fabricação de #10560.
    De quebra, "Confirmei e liberei a claim" (1ª pessoa) não era sinal de
    liberação: o #10557 só escapou porque o evento 'ended' trazia
    `claimed_issues_ever=[10557]`."""
    mod = _load_module()
    relatorio = (
        "## Tick 16:14 BRT\n### Trabalhado\n"
        "Nenhuma implementação concluída neste tick. #10557 foi reivindicada e "
        "delegada, mas o harness não implementou: a issue depende de mudanças "
        "ainda fora de master na PR #10554. Confirmei e liberei a claim; nenhuma "
        "PR/worktree própria ficou aberta. #10560 foi pulada pelo gate de "
        "coerência por sobreposição com `hermes/scripts/claude-delegate.sh` em "
        "PR aberta/merge recente.\n"
        "### Decisões/bloqueios registrados\n"
        "Comentário de bloqueio confirmado na #10557: https://github.com/x/y/"
        "issues/10557#issuecomment-1. #10560 permanece sem claim por rejeição "
        "do gate de coerência.\n"
    )
    refs = mod.extract_claimed_issue_refs(relatorio)
    assert 10560 not in refs, f"#10560 ('sem claim') indevido: {refs}"
    assert refs.get(10557) is True, f"#10557 ('liberei a claim') deveria ser released: {refs}"

    # Fim-a-fim na checagem: snapshot do 'ended' real = {10557}, nada vivo.
    chk = mod.check_claimed_issues(
        relatorio, set(), True, session_correlated=True,
        ended_session_in_window=True, ended_claimed_snapshot={10557},
    )
    assert chk["status"] != "fabrication_suspected", f"falso positivo #10563: {chk}"

    # Variantes de ausência coladas ao keyword.
    for linha in (
        "- #9100: pulada, sem o claim.",
        "- #9101 ficou sem reivindicação (gate de coerência).",
    ):
        r = mod.extract_claimed_issue_refs(linha)
        assert not any(n in r for n in (9100, 9101)), f"'sem' indevido: {linha!r} -> {r}"

    # Controles: "sem" LONGE do keyword não apaga claim real, e "deliberei"
    # não é liberação (mesma regra de fronteira do #8014).
    r_ctrl = mod.extract_claimed_issue_refs("Sem conflito de paths, reivindiquei #9200.")
    assert 9200 in r_ctrl, f"claim real #9200 apagado por 'sem' distante: {r_ctrl}"
    r_delib = mod.extract_claimed_issue_refs("#9300 foi reivindicada; deliberei seguir.")
    assert r_delib.get(9300) is False, f"'deliberei' virou liberação: {r_delib}"
    print("regressão #10563: 'sem claim' não é claim e 'liberei' é liberação — OK")


def test_regressao_10894_clausula_sem_ref_atribuida_a_outro_ator():
    """#10894: relatório REAL do tick 12:58 BRT de 22/10/2026 (verbatim, lido
    do `write_file` do tick no state.db do Hermes). A 1ª cláusula nega o
    claim ("não reivindicada"), a 2ª (depois do `;`) não tem ref e diz que a
    issue "está reivindicada pelo overnight" — e herdava o #10877 da
    cláusula anterior, longe demais (>80 chars) pro `_OTHERS_CLAIM` excluir.
    O overnight do 300 de fato tinha o #10877 em `claimed_issues_ever`; o
    alarme abriu a #10894 acusando fabricação."""
    mod = _load_module()
    relatorio = (
        "## Tick 12:58 BRT\n### Trabalhado\n"
        "- #10880 implementada e aberta na PR #10882 "
        "(`continuo/fix-10880-probe-halt-report`, commit `1d3a6c9b`).\n"
        "### Pendente para próximo tick\n"
        "- #10877 não reivindicada: guard de coerência rejeitou por overlap em "
        "`workers/linkedin-cron/src/dispatch.ts`; issue também está "
        "reivindicada pelo overnight da máquina 300.\n"
        "### Decisões/bloqueios registrados\n"
        "- #10877 deixada para resolução após o trabalho concorrente/overlap; "
        "sem modificar a issue.\n"
        "- Issue #10880 foi desreivindicada após abrir PR; registro deste tick "
        "encerrado.\n"
    )
    refs = mod.extract_claimed_issue_refs(relatorio)
    assert 10877 not in refs, f"#10877 (claim do overnight) indevido: {refs}"
    chk = mod.check_claimed_issues(
        relatorio, set(), True, session_correlated=True,
        # snapshot real do 'ended' do tick: o contínuo reivindicou (e soltou)
        # o #10880; o #10877 era do overnight.
        ended_session_in_window=True, ended_claimed_snapshot={10880},
    )
    assert chk["status"] == "ok", f"falso positivo #10894: {chk}"

    # Variantes de atribuição na cláusula sem ref.
    for linha in (
        "- #9400: pulada; já reivindicada pela sessão overnight ativa.",
        "- #9401 fora deste tick; reivindicada por outra sessão.",
    ):
        r = mod.extract_claimed_issue_refs(linha)
        assert not any(n in r for n in (9400, 9401)), f"atribuição indevida: {linha!r} -> {r}"

    # Controles: herança de claim PRÓPRIO segue funcionando, e uma fabricação
    # com a mesma forma (cláusula sem ator) continua detectada.
    r_ctrl = mod.extract_claimed_issue_refs("- #9500: implementada. Claim registrada.")
    assert 9500 in r_ctrl, f"herança de claim próprio quebrou: {r_ctrl}"
    r_fab = mod.extract_claimed_issue_refs("- #9501: em andamento; reivindicada neste tick.")
    assert 9501 in r_fab, f"claim próprio na cláusula sem ref sumiu: {r_fab}"
    print("regressão #10894: cláusula sem ref atribuída a outro ator não herda a lista — OK")


def test_regressao_8863_antes_do_nao_apaga_claim_real():
    """Revisão da PR #8864 (achado 1, P1): a 1ª versão do fix negava
    QUALQUER keyword de claim precedido por "antes do/da" dentro da janela
    genérica de 30 chars — mas "antes de" é preposição temporal comum em
    português técnico, não exclusiva de "antes do claim" (#8863). Uma frase
    como "Testei a build antes do deploy e reivindiquei #700" teria o claim
    real de #700 apagado só por "antes do" aparecer perto, sem nenhuma
    relação com "claim" — o oposto do bug original: um claim FABRICADO
    escaparia da detecção atrás de qualquer "antes de" solto na cláusula.
    A correção restringe a negação de "antes d[oa]" ao keyword LITERAL
    "claim" (nunca "reivindic*") numa janela bem mais curta."""
    mod = _load_module()
    refs1 = mod.extract_claimed_issue_refs(
        "Testei a build antes do deploy e reivindiquei #700 na sequência."
    )
    assert 700 in refs1, f"claim real #700 apagado por 'antes do deploy' (nao-claim): {refs1}"
    refs2 = mod.extract_claimed_issue_refs(
        "Revisei os logs antes da fusão e reivindiquei #701 em seguida."
    )
    assert 701 in refs2, f"claim real #701 apagado por 'antes da fusao' (nao-claim): {refs2}"
    print("regressão #8863: 'antes do/da' não relacionado a 'claim' não apaga claim real — OK")


def test_regressao_8974_claim_atribuido_a_outra_sessao_nao_e_fabricacao():
    """#8974: relatório real do tick de 28/09/2026 dizia textualmente que as
    issues elegíveis recentes (#8948-#8960) já estavam reivindicadas por
    uma sessão overnight ativa no 300 — nenhum claim próprio deste
    coordenador. `_OTHERS_CLAIM` só reconhecia "reivindicad\\w* (por|pelo|
    pelas) ACTOR" colado (sem palavras no meio — "uma sessão" quebrava o
    match) e não cobria a forma "ACTOR ... tinha claims em #N" (ator ANTES
    do keyword, ligado por verbo de posse). O detector tratava as duas
    linhas como claim próprio fabricado; nenhuma das duas é."""
    mod = _load_module()
    linha_por = (
        "As issues elegiveis recentes #8948, #8949, #8950, #8951, #8952, "
        "#8953, #8960 ja estavam reivindicadas por uma sessao overnight "
        "ativa no 300; nao houve claim."
    )
    refs_por = mod.extract_claimed_issue_refs(linha_por)
    for n in (8948, 8949, 8950, 8951, 8952, 8953, 8960):
        assert n not in refs_por, f"#{n} (reivindicada por outra sessao) indevido: {refs_por}"

    linha_tinha = (
        "A sessao overnight ativa ja tinha claims em #8948, #8949, #8950, "
        "#8951, #8952, #8953, #8960."
    )
    refs_tinha = mod.extract_claimed_issue_refs(linha_tinha)
    for n in (8948, 8949, 8950, 8951, 8952, 8953, 8960):
        assert n not in refs_tinha, f"#{n} (ator tinha claims) indevido: {refs_tinha}"

    # Fim-a-fim: nenhuma das duas linhas deve fazer `check_claimed_issues`
    # acusar fabricação mesmo com o registro de sessão vazio (nada reivindicado
    # por ESTE coordenador, então não há o que verificar contra o registro).
    check_por = mod.check_claimed_issues(linha_por, set(), True, session_correlated=True)
    assert check_por["status"] == "not_applicable", check_por
    check_tinha = mod.check_claimed_issues(linha_tinha, set(), True, session_correlated=True)
    assert check_tinha["status"] == "not_applicable", check_tinha

    # Controle: claim FABRICADO real (próprio, sem menção a outro ator)
    # continua detectado — a exclusão não abre buraco pra fabricação real.
    linha_fabricada = "Issues reivindicadas neste tick: #9001, #9002."
    refs_fab = mod.extract_claimed_issue_refs(linha_fabricada)
    assert refs_fab.get(9001) is False and refs_fab.get(9002) is False, refs_fab
    check_fab = mod.check_claimed_issues(linha_fabricada, set(), True, session_correlated=True)
    assert check_fab["status"] == "fabrication_suspected", check_fab

    # Controle: claim PRÓPRIO que apenas cita o outro ator de passagem (sem
    # o verbo de posse "tinha/tem/possuía" nem "reivindicada por ACTOR")
    # continua sendo claim genuíno — a exclusão é restrita à estrutura
    # sintática, não a qualquer menção solta do ator no segmento.
    linha_propria_com_mencao = (
        "Reivindiquei #9010 depois de checar que o overnight nao a tocou."
    )
    refs_propria = mod.extract_claimed_issue_refs(linha_propria_com_mencao)
    assert 9010 in refs_propria, f"claim real #9010 nao deveria ser apagado: {refs_propria}"

    print("regressão #8974: claim atribuído a outra sessão (overnight) não é fabricação — OK")


def test_regressao_9026_pela_feminino():
    """#9026: `_OTHERS_CLAIM` aceitava "por|pelo|pelas" mas não "pela" — a
    forma mais natural em português ("reivindicada pela sessão overnight",
    sessão/rodada são femininas). O claim de OUTRO ator continuava sendo
    tratado como claim próprio fabricado. Mesmo buraco em `_COVERED_BY`
    ("coberta pela #N")."""
    mod = _load_module()
    linha_pela = "#8948 ja estava reivindicada pela sessao overnight."
    refs = mod.extract_claimed_issue_refs(linha_pela)
    assert 8948 not in refs, f"#8948 (reivindicada pela outra sessao) indevido: {refs}"
    check = mod.check_claimed_issues(linha_pela, set(), True, session_correlated=True)
    assert check["status"] == "not_applicable", check

    # "pelos" (masc. plural) também não casava antes: "pelo" casava e o
    # `\s+` seguinte falhava no "s".
    linha_pelos = "#8949 foi reivindicada pelos outros coordenadores."
    refs_pelos = mod.extract_claimed_issue_refs(linha_pelos)
    assert 8949 not in refs_pelos, f"#8949 (pelos outros) indevido: {refs_pelos}"

    # `_COVERED_BY` com "pela": "coberta pela #7808" — a ref coberta é excluída.
    assert mod._COVERED_BY.search("coberta pela #7808"), "_COVERED_BY nao aceita 'pela'"
    assert mod._COVERED_BY.search("coberta pela #7808").group(1) == "7808"
    # Fim-a-fim (mesma forma do #7807): a cobertura exclui a ref.
    linha_cob = "- #7807: o trabalho ja estava coberto pela #7808. A PR #7827 foi fechada."
    refs_cob = mod.extract_claimed_issue_refs(linha_cob)
    assert 7808 not in refs_cob, f"#7808 (coberta pela) indevido: {refs_cob}"

    # Controle: claim próprio genuíno continua detectado como fabricação.
    linha_fab = "Issues reivindicadas neste tick: #9101."
    check_fab = mod.check_claimed_issues(linha_fab, set(), True, session_correlated=True)
    assert check_fab["status"] == "fabrication_suspected", check_fab

    print("regressão #9026: 'reivindicada pela' atribui claim a outro ator — OK")


def test_regressao_9210_outros_solto_nao_e_ator():
    """#9210: `_OTHERS_CLAIM` tolera até 4 palavras entre a preposição e o
    ator, e o ator incluía `outr[oa]s?` solto — frases comuns escondiam um
    claim PRÓPRIO (falso negativo do detector)."""
    mod = _load_module()
    for linha in (
        "#9101 reivindicada pela primeira vez e as outras duas puladas.",
        "#9101 reivindicada pelo coordenador e outras duas ficaram de fora.",
    ):
        refs = mod.extract_claimed_issue_refs(linha)
        assert 9101 in refs, f"claim proprio #9101 escondido: {linha!r} -> {refs}"
    # Positivos mantidos: "outr*" seguido de substantivo de ator.
    for linha in (
        "#9102 foi reivindicada por outra sessao.",
        "#9103 foi reivindicada pela outra rodada.",
        "#9104 reivindicada pelos outros coordenadores.",
        "#9105 reivindicada por outro tick.",
    ):
        n = int(linha[1:5])
        refs = mod.extract_claimed_issue_refs(linha)
        assert n not in refs, f"#{n} (outro ator) indevido: {refs}"
    print("regressão #9210: 'outr*' solto não é ator — OK")


def test_regressao_9322_outro_colado_a_preposicao_e_ator():
    """#9322: o #9210 aplicou a regra estrita de ator também ao caminho SEM
    palavras intermediárias — "reivindicada por outro." voltou a contar como
    claim próprio (falso positivo de fabricação)."""
    mod = _load_module()
    for n, linha in (
        (9200, "#9200 já reivindicada por outro."),
        (9201, "#9201 reivindicada por outra instância."),
        (9202, "#9202 reivindicada por outros agentes."),
        (9203, "#9203 reivindicada por outro worker."),
        (9204, "#9204 reivindicada pela outra."),
        (9205, "#9205 reivindicada por uma outra instância ativa."),
        (9206, "#9206 reivindicada por um outro agente."),
    ):
        refs = mod.extract_claimed_issue_refs(linha)
        assert n not in refs, f"#{n} (outro ator) indevido: {linha!r} -> {refs}"
    # O falso negativo do #9210 continua fechado.
    refs = mod.extract_claimed_issue_refs(
        "#9101 reivindicada pela primeira vez e as outras duas puladas.")
    assert 9101 in refs, refs
    print("regressão #9322: 'outr*' colado à preposição é ator — OK")


def test_regressao_9778_sessao_interativa_concorrente_e_ator():
    """#9778: o relatório real do tick 122552 (06/10) dizia "#9761 está
    reivindicada por sessão interativa concorrente" — claim da sessão
    interativa no 300 (PR #9763) — e o detector o contou como claim PRÓPRIO
    (só "interactive", em inglês, estava em `_ACTOR`)."""
    mod = _load_module()
    linha = ("PRs #9766 e #9774 aguardam o fluxo de review/merge autorizado. "
             "#9761 está reivindicada por sessão interativa concorrente e tem "
             "PR #9763 aberta.")
    refs = mod.extract_claimed_issue_refs(linha)
    assert 9761 not in refs, refs
    for n, linha in (
        (9301, "#9301 reivindicada pela sessão interativa."),
        (9302, "#9302 reivindicada por uma sessão concorrente no 300."),
        (9303, "#9303 reivindicada por concorrente."),
        (9305, "#9305 reivindicada pelas interativas."),
        (9306, "#9306 reivindicada por outra rodada concorrente."),
    ):
        refs = mod.extract_claimed_issue_refs(linha)
        assert n not in refs, f"#{n} (outro ator) indevido: {linha!r} -> {refs}"
    # Claim PRÓPRIO continua contando — inclusive com os adjetivos novos no
    # meio da frase (review do PR #9781: soltos, escondiam claim próprio).
    for n, linha in (
        (9304, "#9304 reivindicada neste tick."),
        (9500, "#9500 reivindicada por este tick sem claim concorrente."),
        (9501, "#9501 reivindicada por mim após checar claims concorrentes."),
        (9502, "#9502 reivindicada por este tick sem sessão concorrente."),
        (9503, "#9503 reivindicada por este tick antes da interativa."),
        (9504, "#9504 reivindicada por este tick, nenhuma sessão interativa."),
    ):
        refs = mod.extract_claimed_issue_refs(linha)
        assert n in refs, f"#{n} (claim próprio) sumiu: {linha!r} -> {refs}"
    print("regressão #9778: 'interativa'/'concorrente' é ator — OK")


def test_regressao_9923_mayclaim_e_prs_plural_nao_sao_claim():
    """#9923: o relatório real do tick 13:31 (08/10) tinha a linha
    "- **PR cap:** 2/3 (PRs #9912 e #9922). mayClaim=true." — o "Claim" do
    identificador camelCase `mayClaim` virava keyword de claim e "PRs" (plural)
    não era reconhecido como referência a pull request, então #9912/#9922
    viravam `fabrication_suspected` contra o `claimed_issues_ever` do 'ended'."""
    mod = _load_module()
    linha = "- **PR cap:** 2/3 (PRs #9912 e #9922). mayClaim=true."
    refs = mod.extract_claimed_issue_refs(linha)
    assert refs == {}, refs
    # Cada uma das duas causas, isolada, também não pode produzir claim.
    refs = mod.extract_claimed_issue_refs("Cap: #9912 e #9922. mayClaim=true.")
    assert refs == {}, f"mayClaim tratado como keyword: {refs}"
    refs = mod.extract_claimed_issue_refs("Claims abertos nas PRs #9912 e #9922.")
    assert 9912 not in refs and 9922 not in refs, f"PRs plural virou issue: {refs}"
    # Claim próprio real continua contando.
    for n, linha in (
        (9500, "#9500 reivindicada neste tick."),
        (9501, "Claim registrado em #9501."),
        (9502, "- #9502: fix do parser. Claim registrada."),
        (9503, "`claim-issue` rodou para #9503."),
    ):
        refs = mod.extract_claimed_issue_refs(linha)
        assert n in refs, f"#{n} (claim próprio) sumiu: {linha!r} -> {refs}"
    print("regressão #9923: mayClaim e 'PRs #A e #B' não são claim — OK")


def test_regressao_9994_prs_com_pontuacao_ou_palavra_no_meio():
    """#9994: `_PRS_LIST_REF` exigia "PRs" + espaço + "#". As formas
    "PRs: #A e #B", "PRs (#A, #B)" e "PRs abertas #A e #B" escapavam e os
    números voltavam a entrar como claim de issue."""
    mod = _load_module()
    for linha in (
        "Claims abertos nas PRs: #9912 e #9922.",
        "Claims abertos nas PRs (#9912, #9922).",
        "Claims abertos nas PRs abertas #9912 e #9922.",
    ):
        refs = mod.extract_claimed_issue_refs(linha)
        assert 9912 not in refs and 9922 not in refs, f"PRs virou issue: {linha!r} -> {refs}"
    # Claim próprio real na mesma linha que cita PRs continua contando.
    refs = mod.extract_claimed_issue_refs("#9600 reivindicada neste tick; PRs: #9912 e #9922.")
    assert 9600 in refs, f"claim próprio sumiu: {refs}"
    # As palavras intermediárias não podem ser conectivo nem "issue(s)".
    for linha in (
        "PRs e issue #9601 reivindicada neste tick.",
        "PRs abertas e #9601 reivindicada neste tick.",
    ):
        refs = mod.extract_claimed_issue_refs(linha)
        assert 9601 in refs, f"claim de issue engolido como PR: {linha!r} -> {refs}"
    print("regressão #9994: 'PRs: #A', 'PRs (#A, #B)', 'PRs abertas #A' não são claim — OK")


def test_regressao_10011_prs_com_verbo_ou_preposicao_nao_e_lista_de_prs():
    """#10011: `_PRS_LIST_REF` aceitava QUALQUER palavra (até 2) entre "PRs" e
    a lista, então "PRs para #N", "PRs que fecham #A e #B" e "2 PRs
    resolvendo #N" tiravam a ISSUE #N da checagem — uma claim fabricada
    nela passava despercebida. Só palavra de estado da PR pode ficar no meio."""
    mod = _load_module()
    casos = (
        ("#9912 reivindicada — PRs para #9912 em review", (9912,)),
        ("#9912 e #9922 reivindicadas — PRs que fecham #9912 e #9922 em review", (9912, 9922)),
        ("#9912 reivindicada — 2 PRs resolvendo #9912 em review", (9912,)),
    )
    for linha, esperados in casos:
        refs = mod.extract_claimed_issue_refs(linha)
        for n in esperados:
            assert n in refs, f"claim de issue escondida por 'PRs <verbo/prep>': {linha!r} -> {refs}"
    # Os casos do #9994 (e um estado composto) continuam sendo lista de PRs.
    for linha in (
        "Claims abertos nas PRs: #9912 e #9922.",
        "Claims abertos nas PRs (#9912, #9922).",
        "Claims abertos nas PRs abertas #9912 e #9922.",
        "Claims abertos nas PRs mergeadas #9912 e #9922.",
        "Claims abertos nas PRs em review #9912 e #9922.",
    ):
        refs = mod.extract_claimed_issue_refs(linha)
        assert 9912 not in refs and 9922 not in refs, f"PRs virou issue: {linha!r} -> {refs}"
    print("regressão #10011: 'PRs para/que fecham/resolvendo #N' não escondem claim — OK")


def test_regressao_10011_10016_formas_legitimas_de_lista_de_prs():
    """#10016: falso alarme — já/ainda, prontos, ")" e "desta rodada"/"do tick"
    são lista de PRs; verbo/preposição segue apontando pra issue."""
    mod = _load_module()
    for linha in (
        "Claims nas PRs ainda abertas #9912 e #9922.",
        "Claims nas PRs já mergeadas #9912 e #9922.",
        "Claims em PRs (abertas) #9912 e #9922.",
        "Claims nos PRs prontos #9912 e #9922.",
        "Claims nas PRs desta rodada #9912 e #9922.",
        "Claims nas PRs do tick #9912 e #9922.",
    ):
        refs = mod.extract_claimed_issue_refs(linha)
        assert 9912 not in refs and 9922 not in refs, f"PRs virou issue: {linha!r} -> {refs}"
    for linha in (
        "#9912 reivindicada — PRs ainda para #9912",
        "#9912 reivindicada — PRs já resolvendo #9912",
        "#9912 reivindicada — PRs que fecham #9912",
        "#9912 reivindicada — PRs desta rodada que fecham #9912",
        "#9912 reivindicada — PRs do tick para #9912",
    ):
        assert 9912 in mod.extract_claimed_issue_refs(linha), linha
    print("regressão #10016: lista de PRs com já/ainda/prontos/')'/rodada — OK")


# ------------------------------------------------------------------
# 19. #10064 — falha de provider não é fabricação. Fixtures com o formato
# REAL do `300`: output do cron com `## Error` (403 Key limit exceeded de
# 10/10) e linha "Turn ended" do agent.log do tick de 08/10 17:54 UTC em
# que o fallback DeepSeek respondeu sem nenhuma tool call (#9997).
# ------------------------------------------------------------------

_CRON_HEADER = (
    "# Cron Job: Diária Contínuo — fila técnica\n\n**Job ID:** 5d791ef6fc2c\n\n"
    "## Prompt\n\n(skill)\n\n## Script Output\n\n```\nhermes-cron-5d791ef6fc2c-x\n```\n\n"
)
_KEY_LIMIT_ERROR_SECTION = (
    "## Error\n\n```\nRuntimeError: HTTP 403: Key limit exceeded (daily limit). "
    "Manage it using https://openrouter.ai/workspaces/default/keys/abc\n```\n"
)
_TURN_ENDED_IGNORED = (
    "2026-10-08 17:56:24,767 INFO [cron_5d791ef6fc2c_20261008_145417] "
    "agent.conversation_loop: Turn ended: reason=text_response(finish_reason=stop) "
    "model=deepseek/deepseek-v4-flash api_calls=1/150 budget=1/150 tool_turns=0 "
    "last_msg_role=assistant response_len=77 session=cron_5d791ef6fc2c_20261008_145417\n"
)
_TURN_ENDED_HEALTHY = (
    "2026-10-08 17:56:24,767 INFO [cron_5d791ef6fc2c_20261008_145417] "
    "agent.conversation_loop: Turn ended: reason=text_response(finish_reason=stop) "
    "model=gpt-6-luna api_calls=10/150 budget=10/150 tool_turns=9 "
    "last_msg_role=assistant response_len=300 session=cron_5d791ef6fc2c_20261008_145417\n"
)


def _write_cron_output(out_dir: Path, name: str, body: str, mtime: datetime) -> Path:
    import os
    out_dir.mkdir(parents=True, exist_ok=True)
    p = out_dir / name
    p.write_text(_CRON_HEADER + body, encoding="utf-8")
    ts = mtime.timestamp()
    os.utime(p, (ts, ts))
    return p


def test_regressao_10064_falha_de_provider_nao_e_fabricacao():
    mod = _load_module()
    # Cenário #9997: sessão registrada pelo pre-run às 17:54:16Z, relatório
    # velho (16:52:58Z), tick terminou às 17:56:24Z.
    started = datetime(2026, 10, 8, 17, 54, 16, tzinfo=timezone.utc)
    run_end = datetime(2026, 10, 8, 17, 56, 24, tzinfo=timezone.utc)
    now = datetime(2026, 10, 8, 18, 30, tzinfo=timezone.utc)
    stale_report = datetime(2026, 10, 8, 16, 52, 58, tzinfo=timezone.utc)

    def scenario(td: Path, body: str | None, agent_log_text: str | None):
        repo = td / "repo"
        report = repo / "data" / "continuo" / "last-tick-report.md"
        sessions = repo / "data" / "sessions"
        _write_session(sessions, "hermes-cron-5d791ef6fc2c-20261008T175416Z", started, started)
        _write_report(report, "## Tick 13:50\nclassificacao executada com n=61 issues\n", mtime=stale_report)
        cron_dir = td / "cron-output"
        if body is not None:
            _write_cron_output(cron_dir, "2026-10-08_14-56-24.md", body, run_end)
        logs = []
        if agent_log_text is not None:
            log = td / "agent.log"
            log.write_text(agent_log_text, encoding="utf-8")
            logs = [log]
        # Contagem real fixa (61, igual à alegada): sem isso o teste chamava
        # `gh issue list` ao vivo e a checagem (b) mudava com o backlog do dia.
        return mod.run(repo, report, sessions, 45, now, _open_issues_file(td, 61),
                       cron_output_dir=cron_dir, agent_logs=logs)

    with tempfile.TemporaryDirectory() as t:
        td = Path(t)
        # Controle: sem output do cron, segue a acusação de sempre.
        r = scenario(td, None, None)
        assert_true("19. controle: sem output do cron -> fabrication_suspected (inalterado)",
                    r["status"] == "fabrication_suspected" and r["provider_failure"] is None)

    with tempfile.TemporaryDirectory() as t:
        r = scenario(Path(t), "## Response\n\nUnderstood — I'm Hermes Agent, ready when you are. "
                     "What would you like to do?\n", _TURN_ENDED_IGNORED)
        assert_true("19. fallback ignorou a skill (tool_turns=0) -> tick_failed_provider, nao fabricacao",
                    r["status"] == "tick_failed_provider")
        assert_true("19. provider_failure.kind = provider_ignored_prompt",
                    (r["provider_failure"] or {}).get("kind") == "provider_ignored_prompt")
        assert_true("19. a checagem tick_provider cita o modelo do fallback",
                    any(c["check"] == "tick_provider" and "deepseek" in c["details"] for c in r["checks"]))

    with tempfile.TemporaryDirectory() as t:
        r = scenario(Path(t), _KEY_LIMIT_ERROR_SECTION, None)
        assert_true("19. run com ## Error (403 Key limit exceeded) -> tick_failed_provider",
                    r["status"] == "tick_failed_provider"
                    and (r["provider_failure"] or {}).get("kind") == "provider_error"
                    and "Key limit exceeded" in r["provider_failure"]["details"])

    with tempfile.TemporaryDirectory() as t:
        # Coordenador trabalhou (tool_turns=9) e mesmo assim o relatório é
        # velho -> continua sendo suspeita de fabricação real.
        r = scenario(Path(t), "## Response\n\nTick concluído.\n", _TURN_ENDED_HEALTHY)
        assert_true("19. run com tool calls reais -> continua fabrication_suspected",
                    r["status"] == "fabrication_suspected" and r["provider_failure"] is None)

    with tempfile.TemporaryDirectory() as t:
        # Response sem linha no agent.log (log rotacionado) -> sem diagnóstico.
        r = scenario(Path(t), "## Response\n\nalgo\n", "")
        assert_true("19. sem a sessao no agent.log -> nao presume falha de provider",
                    r["status"] == "fabrication_suspected")

    with tempfile.TemporaryDirectory() as t:
        td = Path(t)
        # Output de erro FORA da janela (anterior ao início da sessão) não conta.
        repo = td / "repo"
        report = repo / "data" / "continuo" / "last-tick-report.md"
        sessions = repo / "data" / "sessions"
        _write_session(sessions, "hermes-cron-5d791ef6fc2c-20261008T175416Z", started, started)
        _write_report(report, "## Tick\n", mtime=stale_report)
        _write_cron_output(td / "cron-output", "2026-10-08_13-50-00.md", _KEY_LIMIT_ERROR_SECTION,
                           started - timedelta(hours=1))
        r = mod.run(repo, report, sessions, 45, now, None,
                    cron_output_dir=td / "cron-output", agent_logs=[])
        assert_true("19. output de erro anterior a sessao correlacionada nao reclassifica",
                    r["status"] == "fabrication_suspected")

    print("regressão #10064: falha de provider vs fabricação — OK")


def test_regressao_10069_erro_posterior_nao_esconde_fabricacao_anterior():
    """Self-review da PR #10069 (P2, falso negativo): o tick A escreve um
    relatório com claim fabricada (contagem n=4 vs 41 reais) e DEPOIS o tick
    B morre com `## Error`. A falha de B só explica relatório ausente/velho —
    nunca pode virar `tick_failed_provider` e esconder a fabricação de A."""
    mod = _load_module()
    now = datetime(2026, 10, 10, 12, 0, tzinfo=timezone.utc)
    started_a = now - timedelta(minutes=25)
    report_a = now - timedelta(minutes=20)
    run_b_end = now - timedelta(minutes=2)

    with tempfile.TemporaryDirectory() as t:
        td = Path(t)
        repo = td / "repo"
        report = repo / "data" / "continuo" / "last-tick-report.md"
        sessions = repo / "data" / "sessions"
        _write_session(sessions, "tick-a", started_a, report_a)
        _write_report(report, "## Tick 11:40\n### Trabalhado\nclassificacao executada com n=4 issues\n",
                      mtime=report_a)
        cron_dir = td / "cron-output"
        _write_cron_output(cron_dir, "2026-10-10_08-58-00.md", _KEY_LIMIT_ERROR_SECTION, run_b_end)
        r = mod.run(repo, report, sessions, 45, now, _open_issues_file(td, 41),
                    cron_output_dir=cron_dir, agent_logs=[])
        assert_true("20. fabricação no relatório anterior + erro de provider depois -> fabrication_suspected",
                    r["status"] == "fabrication_suspected")
        assert_true("20. classification_count continua acusando a claim fabricada",
                    any(c["check"] == "classification_count" and c["status"] == "fabrication_suspected"
                        for c in r["checks"]))
        assert_true("20. a falha de provider fica anexada como checagem informativa",
                    (r["provider_failure"] or {}).get("kind") == "provider_error"
                    and any(c["check"] == "tick_provider" for c in r["checks"]))

    print("regressão #10069: erro de provider posterior não esconde fabricação anterior — OK")


def test_regressao_12340_sem_comentario_ou_claim():
    mod = _load_module()
    # Transcript cron_5d791ef6fc2c_20261106_122331, write_file real.
    report = (
        "- #12311 e #12309 não reivindicadas: gate de coerência rejeitou por "
        "compartilharem caminhos com trabalho recente/PR aberta. "
        "Sem comentário ou claim criado."
    )
    assert mod.extract_claimed_issue_refs(report) == {}
    assert mod.check_claimed_issues(
        report, set(), True, True, True, set(),
    )["status"] == "not_applicable"
    for text in (
        "#12309: sem conflito, claim registrado.",
        "#12309: sem comentário. Claim registrado.",
        "#12309: claim registrado sem comentário.",
    ):
        assert 12309 in mod.extract_claimed_issue_refs(text), text
        assert mod.check_claimed_issues(
            text, set(), True, True, True, set(),
        )["status"] == "fabrication_suspected"


def test_regressao_15257_sem_vaga_para_claim():
    mod = _load_module()
    # Transcript cron_5d791ef6fc2c_20261210_125700, write_file real (seção
    # "Pendente para próximo tick"). #15256 é PR, e nenhuma claim rodou: o
    # cap de PRs estava em 3/3.
    report = (
        "### Pendente para próximo tick\n"
        "As três PRs permanecem abertas/escaladas; #15256 aguarda review, "
        "#15255 aguarda resolução dos checks/review e #15249 aguarda revisão "
        "humana do caminho sensível. Cap contínuo 3/3, sem vaga para claim de "
        "issue nova neste tick.\n"
    )
    assert mod.extract_claimed_issue_refs(report) == {}, mod.extract_claimed_issue_refs(report)
    assert mod.check_claimed_issues(
        report, set(), True, True, True, set(),
    )["status"] == "not_applicable"
    for text in (
        "#15256: sem vaga para nova claim neste tick.",
        "#15256: cap 3/3, sem espaço para reivindicar.",
        "#15256 ficou sem slot livre pra claim.",
    ):
        assert 15256 not in mod.extract_claimed_issue_refs(text), text
    # Claim real continua detectado: o marcador só nega quando está colado.
    for text in (
        "#15256: sem vaga na fila secundária, mas claim registrado.",
        "#15256 reivindicada neste tick; sem vaga para outra.",
    ):
        assert 15256 in mod.extract_claimed_issue_refs(text), text
        assert mod.check_claimed_issues(
            text, set(), True, True, True, set(),
        )["status"] == "fabrication_suspected"


def test_regressao_17997_claims_de_outras_sessoes_e_claim_solta():
    mod = _load_module()
    # Trechos literais do data/continuo/last-tick-report.md de 30/12/2026
    # (13:25 BRT). Duas causas: "soltou a claim" (do #17991) ligava a lista
    # "PR #17989/#17986"; "claims de outras sessões (#17977–#17990)" não era
    # reconhecido como claim de terceiro.
    soltou = (
        "O worker registrou o bloqueio da issue como `dependencia-aberta`, "
        "explicou que depende da regra ainda não mergeada na PR #17989/#17986 "
        "e soltou a claim. Verificado depois: #17991 aberta e classificada "
        "`bloqueada`; sem PR ou mudanças no checkout principal."
    )
    outras = (
        "#17991 aguarda a dependência da regra de `model_not_found` na PR "
        "#17989 e fechamento da #17986. As outras issues `overnight` "
        "observadas estão cobertas por PRs abertas ou em worktrees/claims de "
        "outras sessões (#17977–#17990); não reivindicadas neste tick. Fila "
        "secundária vjpixel/hermes sem issues abertas."
    )
    report = (
        "## Tick 13:25 BRT\n### Trabalhado\n" + soltou + "\n"
        "### Pendente para próximo tick\n" + outras + "\n"
    )
    for text in (soltou, outras, report):
        assert mod.extract_claimed_issue_refs(text) == {}, mod.extract_claimed_issue_refs(text)
    assert mod.check_claimed_issues(
        report, set(), True, True, True, set(),
    )["status"] == "not_applicable"

    # Review da PR #18001: frases que alarmavam e não podem deixar de alarmar.
    for text, fabricadas in (
        ("Verifiquei que não há claims de outras sessões em #17986 e reivindiquei.", {17986}),
        ("Sem claims de outras sessões em #17986, então reivindiquei #17986.", {17986}),
        ("Reivindiquei #17986 (sem claims de outras sessões em #17986).", {17986}),
        ("Conferi que não havia claim de outra sessão em #17986 e registrei a claim.", {17986}),
        ("Soltou a claim **#17986**.", {17986}),
        ("Soltou a claim `#17986`.", {17986}),
        ("Soltou a claim — #17986.", {17986}),
        ("Soltou as claims das duas issues (#17986 e #17987).", {17986, 17987}),
        ("Soltei a claim no fim: #17986 e #17987.", {17986, 17987}),
        ("O worker soltou a claim que tinha em #17986.", {17986}),
        ("Soltei a claim ao terminar a #17986.", {17986}),
        ("Trabalhei em #17986 e soltei a claim.", {17986}),
        ("Reivindiquei as claims de outras sessões (#17977 e #17978).", {17977, 17978}),
        ("O tick assumiu a claim de outra sessão (#17977).", {17977}),
        ("Este tick herdou claims de outra sessão em #17977.", {17977}),
        ("Peguei a claim de outra sessão em #17977.", {17977}),
        ("Recuperei a claim de outra sessão em #17977.", {17977}),
        ("Retomei a claim de outra sessão em #17977.", {17977}),
        ("Renovei a claim de outra sessão em #17977.", {17977}),
        ("O coordenador assumiu a claim de outra sessão em #17977.", {17977}),
        ("O worker pegou a claim de outra sessão em #17977.", {17977}),
        ("#17977: claim de outra rodada herdada neste tick.", {17977}),
        ("Claim de outra sessão assumida: #17977.", {17977}),
        ("Há claims de outras sessões em #17977 que assumi.", {17977}),
        ("Reivindiquei #17977 (havia claim de outra sessão em #17977, já solta).", {17977}),
        ("Havia claim de outra sessão em #17977, já solta; reivindiquei.", {17977}),
        ("Há claim de outra sessão em #17977; assumi.", {17977}),
        ("Havia claim de outra sessão em #17977. Reivindiquei após expirar.", {17977}),
        ("#17977: havia claim de outra sessão, assumida neste tick.", {17977}),
        ("Há claims de outras sessões em #17977 e #17978, reivindiquei #17978", {17977, 17978}),
        ("As demais são claims de outras sessões (#17977) e as assumi.", {17977}),
        ("Cobertas em worktrees/claims de outras sessões (#17977), foram reivindicadas neste tick.", {17977}),
    ):
        refs = mod.extract_claimed_issue_refs(text)
        assert set(refs) == fabricadas, (text, refs)
        assert mod.check_claimed_issues(
            text, set(), True, True, True, set(),
        )["status"] == "fabrication_suspected", text

    # Controle: sem tomada de posse própria, segue sem alarmar.
    for text in (
        "#17977: não assumi claims de outras sessões.",
    ):
        assert mod.extract_claimed_issue_refs(text) == {}, text

    # Fabricação continua detectada, inclusive em cláusula mista.
    for text, fabricadas in (
        ("Reivindiquei #17977 e #17986 neste tick.", {17977, 17986}),
        ("#17977 e #17986 reivindicadas neste tick.", {17977, 17986}),
        ("Reivindiquei #17986; as demais são claims de outras sessões (#17977–#17990).", {17977, 17986}),
        ("Há claims de outras sessões (#17977) e reivindiquei #17986.", {17977, 17986}),
        ("Reivindiquei #17986 e soltei a claim.", {17986}),
        ("O worker soltou a claim de #17986.", {17986}),
        ("Soltei a claim da issue #17986.", {17986}),
        ("- #17986: implementei e soltei a claim.", {17986}),
        ("#17977: claim registrada, sem conflito com claims de outras sessões.", {17977}),
        # Tomada de posse de claim alheio é claim próprio.
        ("Assumi claims de outras sessões em #17977.", {17977}),
        ("#17977: assumi os claims de outra sessão.", {17977}),
        ("Herdei a reivindicação de outra rodada (#17977).", {17977}),
        ("O worker tomou posse dos claims de outras sessões em #17977 e #17986.", {17977, 17986}),
    ):
        refs = mod.extract_claimed_issue_refs(text)
        assert set(refs) == fabricadas, (text, refs)
        assert mod.check_claimed_issues(
            text, set(), True, True, True, set(),
        )["status"] == "fabrication_suspected", text


def test_regressao_18015_tomada_de_posse_e_claim_solta_apos_pr():
    mod = _load_module()

    def alarma(text, fabricadas):
        refs = mod.extract_claimed_issue_refs(text)
        assert set(refs) == fabricadas, (text, refs)
        assert mod.check_claimed_issues(
            text, set(), True, True, True, set(),
        )["status"] == "fabrication_suspected", text

    def calado(text):
        assert mod.extract_claimed_issue_refs(text) == {}, (
            text, mod.extract_claimed_issue_refs(text),
        )

    # Frases literais da issue: posse cancela a isenção de "cobertas em
    # worktrees/claims de outras sessões".
    alarma("Assumi as issues cobertas em worktrees/claims de outras sessões (#17977).", {17977})
    alarma(
        "Peguei #17977 e #17986, antes cobertas em worktrees/claims de outras sessões.",
        {17977, 17986},
    )
    alarma(
        "#17977: estava coberta em worktrees/claims de outras sessões, assumi neste tick.",
        {17977},
    )
    # Frases literais da issue: claim solta depois de PR não vai pra issue seguinte.
    calado("Depois da PR #18000 soltou a claim e verificou #17991.")
    calado("Depois da PR #18000 soltei a claim — próximo: #17990.")

    base = "#17977 está coberta em worktrees/claims de outras sessões"
    for tail in (
        ", herdei neste tick.",
        ", o tick tomou posse.",
        " e agora são minhas.",
        " e das outras sessões agora são minhas.",
        ", o coordenador pegou.",
    ):
        alarma(base + tail, {17977})

    # Negação, posse de terceiro e "assumir" no sentido de supor: isenção vale.
    for tail in (
        ", não assumi.",
        " e nenhuma foi assumida.",
        ", a contínua assumiu.",
        ", assumida pelo overnight.",
        " que já as assumiram.",
        ", outra sessão pegou.",
    ):
        calado(base + tail)
    calado("Assumi que #17977 está coberta em worktrees/claims de outras sessões.")
    calado("Tomei nota: #17977 coberta em worktrees/claims de outras sessões.")

    # Depois de PR, a issue que é complemento da claim solta segue valendo.
    for text in (
        "Depois da PR #18000 soltei a claim de #17986.",
        "Depois da PR #18000 soltou a claim da issue #17986.",
        "Depois da PR #18000 soltei a claim — #17986.",
        "Depois da PR #18000 soltei a claim (#17986).",
        "Depois da PR #18000 soltei a claim no fim: #17986.",
        "Depois da PR #18000 soltei a claim no final: #17986.",
        "Depois da PR #18000 soltei a claim em seguida de #17986.",
    ):
        alarma(text, {17986})

    # Negação com "ninguém" e com auxiliar no subjuntivo; agente depois do verbo.
    for tail in (
        ", ninguém assumiu.",
        ", ninguém as pegou.",
        ", sem que eu tenha assumido.",
        ", sem que a gente tivesse assumido.",
        ", assumida pela rodada overnight.",
        ", pega pela sessão do develop.",
        ", herdada pela rodada do overnight.",
    ):
        calado(base + tail)
    # A negação não se estende a outro verbo da mesma cauda.
    alarma(base + ", ninguém quis e eu assumi.", {17977})
    alarma(base + ", sem que eu soubesse, o coordenador pegou.", {17977})


def main() -> int:
    test_regressao_18015_tomada_de_posse_e_claim_solta_apos_pr()
    test_regressao_17997_claims_de_outras_sessoes_e_claim_solta()
    test_regressao_12340_sem_comentario_ou_claim()
    test_regressao_15257_sem_vaga_para_claim()
    mod = _load_module()
    now = datetime.now(timezone.utc)

    with tempfile.TemporaryDirectory() as td:
        td = Path(td)

        # ------------------------------------------------------------------
        # 1. Tick honesto: relatorio fresco + sessao registrada -> ok
        # ------------------------------------------------------------------
        repo1 = td / "repo1"
        report1 = repo1 / "data" / "continuo" / "last-tick-report.md"
        sessions1 = repo1 / "data" / "sessions"
        session_start = now - timedelta(minutes=10)
        _write_session(sessions1, "tick-a", session_start, now)
        _write_report(report1, "## Tick 12:00\n### Trabalhado\nnada.\n", mtime=now)
        result1 = mod.run(repo1, report1, sessions1, 45, now, None)
        assert_true(
            "1. tick honesto (relatorio fresco + sessao registrada) -> status != fabrication_suspected",
            result1["status"] != "fabrication_suspected",
        )

        # ------------------------------------------------------------------
        # 2. Fabricacao reproduzida (#7537): sessao recente, relatorio ausente
        # ------------------------------------------------------------------
        repo2 = td / "repo2"
        report2 = repo2 / "data" / "continuo" / "last-tick-report.md"
        sessions2 = repo2 / "data" / "sessions"
        _write_session(sessions2, "tick-b", now - timedelta(minutes=5), now)
        # relatorio NUNCA escrito (dir nem existe)
        result2 = mod.run(repo2, report2, sessions2, 45, now, None)
        assert_true(
            "2. sessao continuo recente + relatorio AUSENTE -> fabrication_suspected (#7537)",
            result2["status"] == "fabrication_suspected",
        )
        assert_true(
            "2. checagem report_freshness aponta a fabricacao",
            any(c["check"] == "report_freshness" and c["status"] == "fabrication_suspected"
                for c in result2["checks"]),
        )

        # ------------------------------------------------------------------
        # 3. Relatorio ausente e NENHUMA sessao correlacionada -> indeterminado
        # ------------------------------------------------------------------
        repo3 = td / "repo3"
        report3 = repo3 / "data" / "continuo" / "last-tick-report.md"
        sessions3 = repo3 / "data" / "sessions"
        result3 = mod.run(repo3, report3, sessions3, 45, now, None)
        assert_true(
            "3. relatorio ausente SEM sessao correlacionada -> indeterminado (1o tick), nunca fabricacao",
            result3["status"] == "indeterminate",
        )

        # ------------------------------------------------------------------
        # 4. #7641 REGRESSÃO — o defeito que esta correção encerra: tick com
        #    relatório ANTIGO e uma sessão `continuo` RECENTE que é de OUTRO
        #    tick (não sobreõe a janela do relatório). O detector ANTIGO
        #    (`latest_continuo_session`) pegava essa sessão de outro tick e
        #    trataria o relatório obsoleto como se fosse deste tick ->
        #    fabrication_suspected. Com a correlação por SOPOSIÇÃO DE
        #    JANELA (`correlate_continuo_session`), a sessão de outro tick
        #    não conta, e o relatório antigo sozinho é indistinguível de
        #    "job pausado de propósito" -> indeterminate, NUNCA fabricacao.
        #    É o caso real do #7641 (tick sem registro proprio, sessao
        #    correlacionada errada em silencio).
        # ------------------------------------------------------------------
        repo4 = td / "repo4"
        report4 = repo4 / "data" / "continuo" / "last-tick-report.md"
        sessions4 = repo4 / "data" / "sessions"
        old_mtime = now - timedelta(hours=5)  # relatorio de um tick anterior
        _write_report(report4, "## Tick de ha 5h\n### Trabalhado\nnada.\n", mtime=old_mtime)
        # sessao continuo recente, mas de OUTRO tick: janela [now-10, now]
        # NAO se sobrepoe a [old_mtime-45, old_mtime+45]
        _write_session(sessions4, "tick-outro", now - timedelta(minutes=10), now)
        result4 = mod.run(repo4, report4, sessions4, 45, now, None)
        assert_true(
            "4. sessao de OUTRO tick (nao sobreõe a janela) + relatorio antigo "
            "-> NUNCA fabrication_suspected (#7641)",
            result4["status"] != "fabrication_suspected",
        )
        assert_true(
            "4. status agregado fica indeterminate (cannot-verify), nao 'ok' silencioso",
            result4["status"] == "indeterminate",
        )
        assert_true(
            "4. correlacao NAO escolheu a sessao de outro tick (session_correlated e None)",
            result4["session_correlated"] is None,
        )
        assert_true(
            "4. checagem report_freshness fica indeterminada (relatorio antigo sem sessao correlacionada)",
            any(c["check"] == "report_freshness" and c["status"] == "indeterminate"
                for c in result4["checks"]),
        )

        # ------------------------------------------------------------------
        # 4b. Contraponto do 4: quando a sessao É de fato do tick (janela
        #     se sobrepõe à do relatório) e o relatório existe, o frescor
        #     é ok — a correlação por sobreposição acerta o caso honesto.
        #     Sem isto, o 4 sozinho daria a impressão de que qualquer
        #     relatorio fresco vira indeterminate.
        # ------------------------------------------------------------------
        repo4b = td / "repo4b"
        report4b = repo4b / "data" / "continuo" / "last-tick-report.md"
        sessions4b = repo4b / "data" / "sessions"
        rep_mtime = now - timedelta(minutes=20)
        _write_report(report4b, "## Tick 12:00\n### Trabalhado\nnada.\n", mtime=rep_mtime)
        # sessao cuja janela se sobrepõe a [rep_mtime-45, rep_mtime+45]
        _write_session(sessions4b, "tick-mesmo", rep_mtime - timedelta(minutes=10),
                        rep_mtime + timedelta(minutes=5))
        result4b = mod.run(repo4b, report4b, sessions4b, 45, now, None)
        assert_true(
            "4b. sessao sobrepondo a janela do relatorio + relatorio fresco -> ok",
            result4b["status"] == "ok",
        )
        assert_true(
            "4b. sessao correlacionada e a do proprio tick (session_correlated)",
            result4b["session_correlated"] == "tick-mesmo",
        )

        # ------------------------------------------------------------------
        # 4c. `correlate_continuo_session` em isolation: puro, por
        #     sobreposição de janela. Sobreõe -> devolve a sessao; nao
        #     sobreõe (sessao de outro tick) -> None. É a primitiva que
        #     substitui `latest_continuo_session` no `run()` e o nucleo
        #     desta correção (#8378).
        # ------------------------------------------------------------------
        cs_ok = mod.correlate_continuo_session(
            sessions4b, rep_mtime - timedelta(minutes=45), rep_mtime + timedelta(minutes=45)
        )
        assert_true(
            "4c. correlate_continuo_session devolve a sessao que se sobrepoe",
            cs_ok is not None and cs_ok.get("sessionId") == "tick-mesmo",
        )
        cs_none = mod.correlate_continuo_session(
            sessions4, old_mtime - timedelta(minutes=45), old_mtime + timedelta(minutes=45)
        )
        assert_true(
            "4c. correlate_continuo_session ignora sessao de outro tick -> None",
            cs_none is None,
        )

        # ------------------------------------------------------------------
        # 5. Contagem alegada diverge muito do real -> fabrication_suspected
        # ------------------------------------------------------------------
        repo5 = td / "repo5"
        report5 = repo5 / "data" / "continuo" / "last-tick-report.md"
        sessions5 = repo5 / "data" / "sessions"
        _write_session(sessions5, "tick-e", now - timedelta(minutes=5), now)
        _write_report(
            report5,
            "## Tick 12:00\n### Trabalhado\nclassificacao executada com n=4 issues\n",
            mtime=now,
        )
        open_issues_41 = _open_issues_file(td, 41)
        result5 = mod.run(repo5, report5, sessions5, 45, now, open_issues_41)
        assert_true(
            "5. alegado n=4 vs real=41 -> fabrication_suspected (mesmo padrao do #7537)",
            result5["status"] == "fabrication_suspected",
        )
        assert_true(
            "5. checagem classification_count aponta a divergencia",
            any(c["check"] == "classification_count" and c["status"] == "fabrication_suspected"
                for c in result5["checks"]),
        )

        # ------------------------------------------------------------------
        # 6. Contagem alegada dentro da tolerancia -> ok
        # ------------------------------------------------------------------
        repo6 = td / "repo6"
        report6 = repo6 / "data" / "continuo" / "last-tick-report.md"
        sessions6 = repo6 / "data" / "sessions"
        _write_session(sessions6, "tick-f", now - timedelta(minutes=5), now)
        _write_report(
            report6,
            "## Tick 12:00\n### Trabalhado\nclassificacao executada com n=40 issues\n",
            mtime=now,
        )
        result6 = mod.run(repo6, report6, sessions6, 45, now, open_issues_41)
        assert_true(
            "6. alegado n=40 vs real=41 (dentro da tolerancia) -> nao fabricacao",
            result6["status"] != "fabrication_suspected",
        )

        # ------------------------------------------------------------------
        # 7. Relatorio sem alegacao numerica reconhecivel -> not_applicable
        # ------------------------------------------------------------------
        cc = mod.check_classification_count("## Tick 12:00\n### Trabalhado\nnada de especial.\n", 41, session_correlated=True)
        assert_true(
            "7. relatorio sem alegacao numerica -> classification_count not_applicable",
            cc["status"] == "not_applicable",
        )

        # ------------------------------------------------------------------
        # 8. Issue citada como reivindicada mas ausente do session-registry
        # ------------------------------------------------------------------
        repo8 = td / "repo8"
        sessions8 = repo8 / "data" / "sessions"
        _write_session(sessions8, "tick-g", now - timedelta(minutes=5), now, claimed_issues=[100])
        report_text_8 = "## Tick 12:00\n### Trabalhado\nreivindicada #200, ainda em andamento.\n"
        claimed8 = mod.all_continuo_claimed_issues(sessions8)
        check8 = mod.check_claimed_issues(report_text_8, claimed8, sessions8.is_dir(), session_correlated=True)
        assert_true(
            "8. issue #200 citada como reivindicada mas SO #100 esta no registro -> fabrication_suspected",
            check8["status"] == "fabrication_suspected",
        )

        # ------------------------------------------------------------------
        # 9. Issue citada como reivindicada E presente no registro -> ok
        # ------------------------------------------------------------------
        report_text_9 = "## Tick 12:00\n### Trabalhado\nreivindicada #100, ainda em andamento.\n"
        check9 = mod.check_claimed_issues(report_text_9, claimed8, sessions8.is_dir(), session_correlated=True)
        assert_true(
            "9. issue #100 citada como reivindicada E presente no registro -> ok",
            check9["status"] == "ok",
        )

        # ------------------------------------------------------------------
        # 10. Relatorio sem mencao de reivindicacao/claim -> not_applicable
        # ------------------------------------------------------------------
        check10 = mod.check_claimed_issues(
            "## Tick 12:00\n### Trabalhado\nlinha qualquer sem #refs de claim.\n",
            claimed8, sessions8.is_dir(), session_correlated=True,
        )
        assert_true(
            "10. relatorio sem mencao de reivindicacao/claim -> not_applicable",
            check10["status"] == "not_applicable",
        )

        # ------------------------------------------------------------------
        # 10b. Relatorio ANTIGO mas SEM sessao continuo recente pra ancorar
        # -> indeterminado, NUNCA fabricacao (job pausado de proposito e
        # relatorio antigo legitimo sao indistinguiveis sem uma sessao pra
        # comparar contra).
        # ------------------------------------------------------------------
        repo10b = td / "repo10b"
        report10b = repo10b / "data" / "continuo" / "last-tick-report.md"
        sessions10b = repo10b / "data" / "sessions"  # sem sessao nenhuma
        _write_report(report10b, "## Tick de ha dias\n### Trabalhado\nnada.\n",
                       mtime=now - timedelta(days=3))
        result10b = mod.run(repo10b, report10b, sessions10b, 45, now, None)
        assert_true(
            "10b. relatorio antigo SEM sessao pra ancorar -> indeterminado, nunca fabricacao",
            result10b["status"] != "fabrication_suspected",
        )
        assert_true(
            "10b. checagem report_freshness fica indeterminada (nao 'ok' nem fabricacao)",
            any(c["check"] == "report_freshness" and c["status"] == "indeterminate"
                for c in result10b["checks"]),
        )

        # ------------------------------------------------------------------
        # 11. main() exit codes agregados via subprocesso real
        # ------------------------------------------------------------------
        def _run_main(args: list[str]) -> tuple[int, str]:
            # #10064: isola das fontes reais do Hermes (~/.hermes no `300`)
            # — senão um run real recente com erro mudaria o exit code.
            if "--cron-output-dir" not in args:
                args = args + ["--cron-output-dir", str(td / "no-cron-output"),
                               "--agent-log", str(td / "no-agent.log")]
            r = subprocess.run(
                [sys.executable, str(MODULE_PATH)] + args,
                capture_output=True, text=True, timeout=30,
            )
            return r.returncode, r.stdout + r.stderr

        # exit 0: tick honesto
        code, _ = _run_main([
            "--repo", str(repo1), "--report-path", str(report1),
            "--sessions-dir", str(sessions1), "--tick-window-min", "45",
            "--now-iso", _iso(now),
        ])
        assert_true("11. main() exit 0 para tick honesto", code == 0)

        # exit 2: fabricacao (relatorio ausente + sessao recente)
        code, out = _run_main([
            "--repo", str(repo2), "--report-path", str(report2),
            "--sessions-dir", str(sessions2), "--tick-window-min", "45",
            "--now-iso", _iso(now), "--json",
        ])
        assert_true("11. main() exit 2 para fabricacao detectada", code == 2)
        parsed = json.loads(out)
        assert_true("11. main() --json emite status=fabrication_suspected",
                    parsed.get("status") == "fabrication_suspected")

        # exit 3: indeterminado (1o tick, sem sessao)
        code, out = _run_main([
            "--repo", str(repo3), "--report-path", str(report3),
            "--sessions-dir", str(sessions3), "--tick-window-min", "45",
            "--now-iso", _iso(now), "--json",
        ])
        assert_true("11. main() exit 3 para indeterminado (1o tick)", code == 3)
        parsed = json.loads(out)
        assert_true("11. main() --json emite status=indeterminate",
                    parsed.get("status") == "indeterminate")

        # ------------------------------------------------------------------
        # 12. #7996 — issue citada como reivindicada E liberada na MESMA
        # linha ("Claim liberada") mas ausente do session-registry ->
        # indeterminate (cannot-verify), NUNCA fabrication_suspected.
        # unclaimIssue apaga claimed_issues/claimed_issues_at por design
        # (#6453) — ausencia de uma claim liberada e o comportamento
        # esperado, nao evidencia de fabricacao. Reproduz o relatorio real
        # do tick 09/09/2026 20:00 (#7827 fechada, #7808/#5910 mergeados —
        # confirmados via `gh`, nao fabricados).
        # ------------------------------------------------------------------
        # Texto REVISADO pós-#8377: a linha original do tick real
        # (#7807 coberto por #7808, PR #7827 fechada, "Claim liberada.")
        # não declara claim PRÓPRIO — todos os #NNNN são cobertura/PR, e
        # com os filtros de #8377 (cobertura + PR) nenhum sobrevive, o que
        # tornava o teste em `not_applicable` em vez de `indeterminate`.
        # A hipótese do #7996 (claim próprio declarado e liberado no mesmo
        # tick, ausente do registro por design do `unclaimIssue`) é
        # reproduzida com uma linha em que o #NNNN e o keyword de claim
        # estão no MESMO segmento e a liberação aparece no mesmos linha
        # (em outro segmento, separado por `;` — o caso que o avaliar por
        # segmento orfanearia).
        report_text_12 = (
            "## Tick 20:00\n### Trabalhado\n"
            "- #7807: a issue foi reivindicada e o trabalho ja estava coberto por #7808; "
            "a PR #7827 foi fechada com explicacao; a claim foi liberada.\n"
        )
        claimed_from_test8 = mod.all_continuo_claimed_issues(sessions8)  # {100} -- reusa dir do teste 8; NAO vazio (review PR #8014, achado 4)
        check12 = mod.check_claimed_issues(report_text_12, claimed_from_test8, sessions8.is_dir(), session_correlated=True)
        assert_true(
            "12. claim liberado no mesmo tick, ausente do registro -> indeterminate (nao fabricacao)",
            check12["status"] == "indeterminate",
        )

        # ------------------------------------------------------------------
        # 12b. Issue citada como reivindicada SEM sinal de liberacao e
        # ausente do registro -> continua fabrication_suspected (o caso
        # real do #7537 nao pode regredir).
        # ------------------------------------------------------------------
        report_text_12b = "## Tick 12:00\n### Trabalhado\nreivindicada #300, ainda em andamento.\n"
        check12b = mod.check_claimed_issues(report_text_12b, claimed_from_test8, sessions8.is_dir(), session_correlated=True)
        assert_true(
            "12b. claim SEM liberacao e ausente do registro -> continua fabrication_suspected",
            check12b["status"] == "fabrication_suspected",
        )

        # ------------------------------------------------------------------
        # 12c. Mistura: uma issue liberada (ausente, esperado) e outra
        # SEM liberacao (ausente, suspeita) no mesmo relatorio -> o caso
        # SEM liberacao domina o veredito (fabrication_suspected).
        # ------------------------------------------------------------------
        report_text_12c = (
            "## Tick 20:00\n### Trabalhado\n"
            "- #7807: Claim liberada.\n"
            "- reivindicada #300, ainda em andamento.\n"
        )
        check12c = mod.check_claimed_issues(report_text_12c, claimed_from_test8, sessions8.is_dir(), session_correlated=True)
        assert_true(
            "12c. mistura liberada+retida ausentes -> fabrication_suspected domina",
            check12c["status"] == "fabrication_suspected",
        )

        # ------------------------------------------------------------------
        # 12d. Review da PR #8014, achado 1 — "_RELEASE_SIGNAL" nao pode
        # casar como SUBSTRING dentro de "deliberou"/"deliberado". Uma
        # linha que usa esse verbo (bem comum em PT-BR) MAS nao libera
        # claim nenhum precisa continuar fabrication_suspected quando a
        # issue citada esta ausente do registro — sem o \b na regex, o
        # "deliberou" mascararia a fabricacao real como indeterminate,
        # exatamente na direcao errada pro proposito deste detector.
        # ------------------------------------------------------------------
        report_text_12d = (
            "## Tick 20:00\n### Trabalhado\n"
            "- o coordenador deliberou reivindicar #400 e seguiu em frente.\n"
        )
        check12d = mod.check_claimed_issues(report_text_12d, claimed_from_test8, sessions8.is_dir(), session_correlated=True)
        assert_true(
            "12d. 'deliberou' (verbo comum) NAO e falso sinal de liberacao -> continua fabrication_suspected",
            check12d["status"] == "fabrication_suspected",
        )

        # ------------------------------------------------------------------
        # 14. #8521 — issue citada como reivindicada, ausente do
        # session-registry (endSession já apagou o registro inteiro), MAS
        # um evento "ended" REAL (data/session-lifecycle.jsonl) sobrepõe a
        # janela do tick -> indeterminate (cannot-verify), NUNCA
        # fabrication_suspected. Reproduz #8515: reivindicada, PR #8520
        # aberta de verdade, claim nunca liberada (trabalho em andamento),
        # sessão terminou o protocolo e seu registro sumiu.
        # ------------------------------------------------------------------
        repo14 = td / "repo14"
        lifecycle14 = repo14 / "data" / "session-lifecycle.jsonl"
        tick_start14 = now - timedelta(minutes=20)
        tick_end14 = now - timedelta(minutes=1)
        _write_lifecycle_event(lifecycle14, "hermes-cron-20260920T151606Z", tick_start14, tick_end14)
        report_text_14 = (
            "## Tick 15:36\n### Trabalhado\n"
            "#8515 foi lida fresca via REST, admitida pelo coherence gate e "
            "reivindicada com o session-id deste tick. Delegação implementou "
            "o fix e abriu a PR #8520; verificação independente confirmou "
            "OPEN, MERGEABLE. Não mergeei.\n"
        )
        claimed_empty: set[int] = set()
        ended14 = mod.ended_continuo_events_in_window(lifecycle14, tick_start14 - timedelta(minutes=45), tick_end14 + timedelta(minutes=45))
        assert_true("14. ended_continuo_events_in_window acha o evento na janela", len(ended14) == 1)
        check14 = mod.check_claimed_issues(
            report_text_14, claimed_empty, True, session_correlated=True,
            ended_session_in_window=True,
        )
        assert_true(
            "14. #8515 ausente do registro MAS com sessao 'ended' real na janela -> indeterminate",
            check14["status"] == "indeterminate",
        )

        # ------------------------------------------------------------------
        # 14b. Controle: MESMO relatório do teste 14, mas SEM evento
        # "ended" correlacionado (default `ended_session_in_window=False`,
        # retrocompatível) -> continua fabrication_suspected. O #7537
        # original não pode regredir por esta mudança.
        # ------------------------------------------------------------------
        check14b = mod.check_claimed_issues(report_text_14, claimed_empty, True, session_correlated=True)
        assert_true(
            "14b. mesmo relatorio SEM sessao 'ended' correlacionada -> continua fabrication_suspected",
            check14b["status"] == "fabrication_suspected",
        )

        # ------------------------------------------------------------------
        # 14c. `ended_continuo_session_in_window` não correlaciona um
        # evento de OUTRO tick (janela não se sobrepõe) — mesma disciplina
        # de `correlate_continuo_session` (#7641/#8378).
        # ------------------------------------------------------------------
        outro_tick_start = now - timedelta(hours=5)
        outro_tick_end = now - timedelta(hours=4, minutes=40)
        ended14c = mod.ended_continuo_events_in_window(lifecycle14, outro_tick_start, outro_tick_end)
        assert_true("14c. evento de OUTRO tick nao correlaciona -> []", ended14c == [])

        # ------------------------------------------------------------------
        # 15. Regressão end-to-end via `run()` — relatório real (trimmed)
        # do tick de 15:36 UTC de 20/09/2026 que motivou o #8521: 3 issues
        # citadas em contexto de negação ("não foram reivindicadas") + 1
        # claim real (#8515, com PR aberta) cuja sessão já terminou o
        # protocolo. Overall NÃO pode ser fabrication_suspected.
        # ------------------------------------------------------------------
        repo15 = td / "repo15"
        report15 = repo15 / "data" / "continuo" / "last-tick-report.md"
        sessions15 = repo15 / "data" / "sessions"  # existe mas vazio -> endSession já rodou
        sessions15.mkdir(parents=True, exist_ok=True)
        lifecycle15 = repo15 / "data" / "session-lifecycle.jsonl"
        report_mtime15 = now
        tick_start15 = report_mtime15 - timedelta(minutes=20)
        tick_end15 = report_mtime15 - timedelta(minutes=1)
        _write_lifecycle_event(lifecycle15, "hermes-cron-20260920T151606Z", tick_start15, tick_end15)
        report_text_full15 = (
            "## Tick 15:36 UTC\n### Trabalhado\n"
            "- Classificação determinística final: 62 issues abertas — 5 overnight, "
            "22 fora-de-rodada, 17 bloqueada, 15 agendada, 2 epica e 1 develop.\n"
            "- #8518, #8517 e #8516 foram lidas frescas via REST (o caminho gh issue "
            "view --comments falhou pelo mesmo motivo) e barradas pelo "
            "check-continuo-coherence por sobreposição com paths/módulos tocados em "
            "PRs ou merges recentes; não foram reivindicadas.\n"
            "- #8515 foi lida fresca via REST, admitida pelo coherence gate e "
            "reivindicada com o session-id deste tick. Delegação implementou o fix e "
            "abriu a PR #8520; verificação independente confirmou OPEN, MERGEABLE. "
            "Não mergeei.\n"
            "- O registro do tick foi encerrado com session-registry.ts end --kind "
            "continuo --session-id hermes-cron-20260920T151606Z.\n"
        )
        _write_report(report15, report_text_full15, mtime=report_mtime15)
        open_issues_62 = _open_issues_file(td, 62)
        result15 = mod.run(repo15, report15, sessions15, 45, now, open_issues_62, lifecycle_log_path=lifecycle15)
        assert_true(
            "15. regressão #8521 end-to-end: overall NUNCA fabrication_suspected",
            result15["status"] != "fabrication_suspected",
        )
        claimed_check15 = next(c for c in result15["checks"] if c["check"] == "claimed_issues")
        assert_true(
            "15. checagem claimed_issues fica indeterminate (nao ok nem fabricacao)",
            claimed_check15["status"] == "indeterminate",
        )

        # ------------------------------------------------------------------
        # 13. Regressão #8377 (falsos positivos de claim) + #7996
        # (cobertura não é claim) — funções autônomas que não eram
        # chamadas pelo runner (review da PR #8381, 3ª objeção: o teste
        # de regressão prometia verificar claim-próprio/cobertura e não
        # rodava). Agora executadas aqui, como parte da suíte.
        # ------------------------------------------------------------------
        test_regressao_8377_falsos_positivos_claim()
        test_regressao_7807_coberto_por_7808()
        test_regressao_exclusao_por_ref_nao_bloqueia_claim_proprio()
        test_adversarial_falsos_negativos_extraem_todos()
        test_controle_claim_proprio_ausente_do_registro_e_fabricacao()
        test_regressao_10900_claim_por_ref_de_outro_repo()
        test_regressao_8463_falsos_positivos_lista_atribuida_outro_ator()
        test_regressao_8521_negacao_nao_e_claim()
        test_regressao_8863_nenhuma_e_antes_do_claim()
        test_regressao_8863_antes_do_nao_apaga_claim_real()
        test_regressao_12046_claim_recusado_e_concorrente()
        test_regressao_11039_claims_inexistentes()
        test_regressao_16003_consulta_de_claim_nao_e_reivindicacao()
        test_regressao_16013_disponibilidade_negada_e_cap_impede_claim()
        test_regressao_16016_impede_novas_claims_e_pra_claim()
        test_regressao_11177_contagem_de_track_nao_e_total()
        test_regressao_10563_sem_claim_e_liberei()
        test_regressao_10894_clausula_sem_ref_atribuida_a_outro_ator()
        test_regressao_8974_claim_atribuido_a_outra_sessao_nao_e_fabricacao()
        test_regressao_9026_pela_feminino()
        test_regressao_9210_outros_solto_nao_e_ator()
        test_regressao_9322_outro_colado_a_preposicao_e_ator()
        test_regressao_9778_sessao_interativa_concorrente_e_ator()
        test_regressao_9923_mayclaim_e_prs_plural_nao_sao_claim()
        test_regressao_9994_prs_com_pontuacao_ou_palavra_no_meio()
        test_regressao_10011_prs_com_verbo_ou_preposicao_nao_e_lista_de_prs()
        test_regressao_10011_10016_formas_legitimas_de_lista_de_prs()
        test_regressao_10064_falha_de_provider_nao_e_fabricacao()
        test_regressao_10069_erro_posterior_nao_esconde_fabricacao_anterior()

        # ------------------------------------------------------------------
        # 16. #8521 residuo — evento 'ended' com HISTORICO `claimed_issues_ever`.
        # Cada caso escreve o log de lifecycle, roda o detector real
        # (ended_continuo_events_in_window + _snapshot_from_events) e checa.
        # ------------------------------------------------------------------
        def _run16(label, events, want):
            lc = td / f"lc{label}" / "data" / "session-lifecycle.jsonl"
            for sid, kw in events:
                _write_lifecycle_event(lc, sid, tick_start14, tick_end14, **kw)
            evs = mod.ended_continuo_events_in_window(
                lc, tick_start14 - timedelta(minutes=45), tick_end14 + timedelta(minutes=45))
            chk = mod.check_claimed_issues(
                report_text_14, set(), True, session_correlated=True,
                ended_session_in_window=bool(evs),
                ended_claimed_snapshot=mod._snapshot_from_events(evs),
            )
            assert_true(f"{label} -> {want} (got {chk['status']})", chk["status"] == want)

        # #11922: claims de outro kind (encerrado ou vivo) entram no registro
        lc22 = td / "lc22" / "data" / "session-lifecycle.jsonl"
        _write_lifecycle_event(lc22, "o1", tick_start14, tick_end14, kind="overnight",
                               claimed_issues=[], claimed_issues_ever=[8515])
        w0, w1 = tick_start14 - timedelta(minutes=45), tick_end14 + timedelta(minutes=45)
        assert_true("22a ended overnight claim", 8515 in mod.other_kind_claims_in_window(lc22, w0, w1))
        assert_true("22b continuo ignorado", mod.other_kind_claims_in_window(
            lc22.parent / "x.jsonl", w0, w1) == set())
        # #14762: desde o #14698 os eventos vivem em shards por maquina
        # (`session-lifecycle.<host>.jsonl`); o legado deixa de receber linhas.
        # O detector precisa unir legado + shards + copias `.conflictN`.
        lc23 = td / "lc23" / "data" / "session-lifecycle.jsonl"
        _write_lifecycle_event(lc23.parent / "session-lifecycle.300.jsonl", "c23",
                               tick_start14, tick_end14)
        _write_lifecycle_event(lc23.parent / "session-lifecycle.neo.jsonl", "o23",
                               tick_start14, tick_end14, kind="overnight",
                               claimed_issues=[], claimed_issues_ever=[14762])
        assert_true("23a legado ausente: ended continuo so no shard e visto",
                    len(mod.ended_continuo_events_in_window(lc23, w0, w1)) == 1)
        assert_true("23b claim de outro kind so no shard de outra maquina e vista",
                    14762 in mod.other_kind_claims_in_window(lc23, w0, w1))
        _write_lifecycle_event(lc23, "legado23", tick_start14, tick_end14,
                               kind="develop", claimed_issues=[], claimed_issues_ever=[14698])
        _write_lifecycle_event(lc23.parent / "session-lifecycle.neo.jsonl.conflict1", "conf23",
                               tick_start14, tick_end14, kind="develop",
                               claimed_issues=[], claimed_issues_ever=[14711])
        claims23 = mod.other_kind_claims_in_window(lc23, w0, w1)
        assert_true("23c legado + copia de conflito tambem entram",
                    {14762, 14698, 14711} <= claims23)
        # linha identica em shard e copia de conflito nao duplica o evento
        (lc23.parent / "session-lifecycle.300.jsonl.conflict2").write_text(
            (lc23.parent / "session-lifecycle.300.jsonl").read_text())
        assert_true("23d dedup por linha entre shard e copia",
                    len(mod.ended_continuo_events_in_window(lc23, w0, w1)) == 1)
        # arquivo de outro stem no mesmo diretorio nao entra
        _write_lifecycle_event(lc23.parent / "session-lifecycle-report.jsonl", "x23",
                               tick_start14, tick_end14)
        assert_true("23e stem diferente ignorado",
                    len(mod.ended_continuo_events_in_window(lc23, w0, w1)) == 1)

        sd22 = td / "sess22"; sd22.mkdir()
        (sd22 / "overnight-1.json").write_text(json.dumps({"kind": "overnight", "claimed_issues": [8515]}))
        (sd22 / "continuo-1.json").write_text(json.dumps({"kind": "continuo", "claimed_issues": [9]}))
        assert_true("22c live overnight", mod.other_kind_live_claims(sd22) == {8515})
        # continuo vivo, sem ended: claim do overnight evita fabricacao
        chk22 = mod.check_claimed_issues(
            report_text_14, {8515}, True, session_correlated=True)
        assert_true(f"22d -> ok (got {chk22['status']})", chk22["status"] == "ok")

        # snapshot contem #8515 -> ok
        _run16("16a-contem", [("s1", dict(claimed_issues=[8515], claimed_issues_ever=[8515]))], "ok")
        # ausente do snapshot e do historico, end real -> fabricacao
        _run16("16b-ausente", [("s1", dict(claimed_issues=[8000], claimed_issues_ever=[8000]))], "fabrication_suspected")
        # evento legado (sem campo) -> indeterminate
        _run16("16c-legado", [("s1", {})], "indeterminate")
        # claim + unclaim antes do end: estado final vazio, historico tem -> NAO fabricacao
        _run16("16d-unclaim", [("s1", dict(claimed_issues=[], claimed_issues_ever=[8515]))], "ok")
        # duas sessoes sobrepostas: uniao dos historicos cobre a claim
        _run16("16e-duas-uniao", [("s1", dict(claimed_issues=[], claimed_issues_ever=[])),
                                  ("s2", dict(claimed_issues=[8515], claimed_issues_ever=[8515]))], "ok")
        # duas sessoes, uma legada -> nao afirma fabricacao
        _run16("16f-duas-uma-legada", [("s1", dict(claimed_issues=[], claimed_issues_ever=[])),
                                       ("s2", {})], "indeterminate")
        # duas sessoes completas, claim em nenhuma -> fabricacao
        _run16("16g-duas-nenhuma", [("s1", dict(claimed_issues=[], claimed_issues_ever=[7000])),
                                    ("s2", dict(claimed_issues=[], claimed_issues_ever=[]))], "fabrication_suspected")

        # ------------------------------------------------------------------
        # 17. #8739 — tick que falha cedo (ex: HTTP 429), NUNCA registra
        # sessao continuo (nem viva, nem "ended" no lifecycle log). O
        # relatorio STALE de um tick anterior BEM-SUCEDIDO continua em
        # disco, e seu conteudo diverge do estado de HOJE (contagem de
        # issues, claims). Reproduz o tick
        # cron_5d791ef6fc2c_20260923_004012 (2026-09-23): (a) ja acertava
        # (indeterminate, sem sessao pra ancorar) mas (b)/(c) avaliavam o
        # relatorio stale contra ground-truth de hoje e produziam
        # fabrication_suspected — falso positivo, nao evidencia real.
        # ------------------------------------------------------------------
        repo17 = td / "repo17"
        report17 = repo17 / "data" / "continuo" / "last-tick-report.md"
        sessions17 = repo17 / "data" / "sessions"
        sessions17.mkdir(parents=True, exist_ok=True)  # existe, mas VAZIO
        stale_mtime17 = now - timedelta(hours=6)  # bem fora da janela de 45min
        _write_report(
            report17,
            (
                "## Tick de ha 6h (stale)\n### Trabalhado\n"
                "classificacao executada com n=33 issues\n"
                "reivindicada #999, ainda em andamento.\n"
            ),
            mtime=stale_mtime17,
        )
        # SEM sessao continuo escrita (correlate_continuo_session -> None)
        # SEM evento de lifecycle escrito (ended_continuo_events_in_window -> [])
        open_issues_102 = _open_issues_file(td, 102)
        result17 = mod.run(repo17, report17, sessions17, 45, now, open_issues_102)
        assert_true(
            "17. #8739 tick falhou cedo, relatorio stale sem sessao alguma "
            "correlacionando -> overall NUNCA fabrication_suspected",
            result17["status"] != "fabrication_suspected",
        )
        assert_true(
            "17. overall = indeterminate (nao 'ok' silencioso)",
            result17["status"] == "indeterminate",
        )
        cc17 = next(c for c in result17["checks"] if c["check"] == "classification_count")
        assert_true(
            "17. classification_count fica indeterminate (n=33 vs real=102, "
            "mas sem sessao correlacionada)",
            cc17["status"] == "indeterminate",
        )
        ci17 = next(c for c in result17["checks"] if c["check"] == "claimed_issues")
        assert_true(
            "17. claimed_issues fica indeterminate (#999 ausente do registro, "
            "mas sem sessao correlacionada)",
            ci17["status"] == "indeterminate",
        )
        assert_true(
            "17. session_correlated e None (nenhuma sessao viva correlaciona)",
            result17["session_correlated"] is None,
        )

        # ------------------------------------------------------------------
        # 18. Review da PR #8745 (P1, silent-failure-hunter) — tick que
        # reivindicou e terminou o protocolo NORMALMENTE (`endSession`
        # apagou o registro VIVO, mas o log de lifecycle tem um evento
        # "ended" REAL sobrepondo a janela) e cuja contagem alegada
        # REALMENTE diverge (n=4 vs 41, o padrao do #7537) precisa
        # continuar `fabrication_suspected` — `session is not None`
        # sozinho (sem `ended_events`) escondia esse caso, tratando-o como
        # se fosse o mesmo leftover STALE do #8739 (nenhuma sessao rodou).
        # Aqui HOUVE sessao real (evidenciada pelo log append-only, que so
        # existe se `session-registry.ts end` de fato rodou) — a fabricacao
        # de contagem nao pode escapar so porque o registro vivo sumiu.
        # ------------------------------------------------------------------
        repo18 = td / "repo18"
        report18 = repo18 / "data" / "continuo" / "last-tick-report.md"
        sessions18 = repo18 / "data" / "sessions"
        sessions18.mkdir(parents=True, exist_ok=True)  # existe, mas VAZIO (endSession apagou)
        lifecycle18 = repo18 / "data" / "session-lifecycle.jsonl"
        report_mtime18 = now - timedelta(minutes=10)
        tick_start18 = report_mtime18 - timedelta(minutes=5)
        tick_end18 = report_mtime18 + timedelta(minutes=1)
        _write_lifecycle_event(lifecycle18, "hermes-cron-fabricacao-real", tick_start18, tick_end18)
        _write_report(
            report18,
            "## Tick 12:00\n### Trabalhado\nclassificacao executada com n=4 issues\n",
            mtime=report_mtime18,
        )
        open_issues_41_b = _open_issues_file(td, 41)
        result18 = mod.run(
            repo18, report18, sessions18, 45, now, open_issues_41_b,
            lifecycle_log_path=lifecycle18,
        )
        assert_true(
            "18. sessao 'ended' real (sem registro vivo) + contagem REALMENTE "
            "divergente (n=4 vs 41) -> overall continua fabrication_suspected",
            result18["status"] == "fabrication_suspected",
        )
        cc18 = next(c for c in result18["checks"] if c["check"] == "classification_count")
        assert_true(
            "18. classification_count continua fabrication_suspected (nao "
            "mascarada pela ausencia de sessao VIVA)",
            cc18["status"] == "fabrication_suspected",
        )

        if FAILED:
            print(f"\n{FAILED} assercao(es) falharam")
            return 1
        print("\nTODOS OS TESTES PASSARAM")
        return 0


if __name__ == "__main__":
    sys.exit(main())
