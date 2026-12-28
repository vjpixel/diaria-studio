#!/usr/bin/env python3
"""
hermes-model-cost-report.test.py — regressão pro #6880 (decorre do #6708).

`collect()` fazia `LEFT JOIN sessions s ON s.id = u.session_id` só pra
produzir a coluna `pedido` (`s.model`) e o campo derivado `substituido`
(`pedido != modelo`). `sessions.model` é o modelo CORRENTE da sessão
(mutável) — não o modelo pedido NA CHAMADA que gerou aquela linha
agregada. Uma sessão que trocasse de modelo DEPOIS de fazer chamadas com
um modelo mais antigo fabricava uma "substituição" que nunca aconteceu.
Foi exatamente esse artefato de JOIN que abriu o #6708 como falso P1
(nenhuma cobrança fora da allowlist tinha de fato ocorrido).

Cobre:
  1. `collect()` nunca mais retorna as chaves `pedido`/`substituido`.
  2. `collect()` funciona SEM a tabela `sessions` existir no banco —
     prova que a dependência foi removida de verdade, não só escondida.
  3. `_is_leak`/`vazamento_pago` continuam corretos (dependem só de
     `model`/`provider`, nunca tocaram `pedido`) — não é uma regressão
     por associação com o fix.
  7. #15400: roteador gratuito `openrouter/free` (FREE_ROUTER_MODELS) só é
     vazamento com custo real/estimado > 0; sem custo informado é
     fail-closed; vale em `collect()` e em `collect_tick_composition()`.
  8. #15493: o custo NULL chega cru ao `_is_leak` pelo caminho real
     (`collect()`/`collect_tick_composition()` sobre banco com linha de
     custo NULL, inclusive grupo misto NULL + 0), sem `or 0`/`COALESCE`.
  9. #15497: grupo parcialmente NULL exibe/soma os custos conhecidos em
     `custo_real` (o fail-closed do grupo NULL fica so no `_is_leak`).

#6912 (01/09/2026): também cobre `collect_tick_composition` — o detector de
degradação silenciosa POR TICK do job `continuo` (fallback local invisível
quando agregado por dia+modelo, ver docstring da função):
  4. tick 100% no modelo primário -> degraded=False.
  5. tick com qualquer chamada no fallback local (qwen) -> degraded=True,
     mesmo que a maioria das chamadas tenha sido no primário.
  6. session_id fora do padrão `hermes-cron-{JOB_ID}-*` não entra na
     composição (não é o job continuo).

Uso: python3 hermes/scripts/hermes-model-cost-report.test.py
"""

from __future__ import annotations

import datetime as dt
import importlib.util
import io
import contextlib
import sqlite3
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
MODULE_PATH = HERE / "hermes-model-cost-report.py"

FAILED = 0


def _load_module():
    spec = importlib.util.spec_from_file_location("hermes_model_cost_report", MODULE_PATH)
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


def _seed_usage_only(db_path: Path) -> None:
    """Banco com session_model_usage mas SEM a tabela sessions — prova que
    collect() não depende mais dela."""
    con = sqlite3.connect(db_path)
    con.execute(
        """
        CREATE TABLE session_model_usage (
            session_id TEXT,
            model TEXT,
            billing_provider TEXT,
            api_call_count INTEGER,
            input_tokens INTEGER,
            output_tokens INTEGER,
            actual_cost_usd REAL,
            estimated_cost_usd REAL,
            first_seen REAL
        )
        """
    )
    now = time.time()
    # Cenário do #6708: uma sessão fez chamadas com um modelo :free (nunca
    # cobrou), sem nenhuma linha de vazamento real.
    con.execute(
        "INSERT INTO session_model_usage VALUES (?,?,?,?,?,?,?,?,?)",
        ("s1", "z-ai/glm-5.3-flash:free", "openrouter", 3, 1000, 500, 0.0, 0.0, now),
    )
    # Linha de vazamento real: pago, fora da allowlist.
    con.execute(
        "INSERT INTO session_model_usage VALUES (?,?,?,?,?,?,?,?,?)",
        ("s2", "z-ai/glm-5.2", "openrouter", 17, 100000, 100000, 0.459, 0.459, now),
    )
    con.commit()
    con.close()


def _seed_tick_composition(db_path: Path, job_id: str) -> None:
    """Banco com 5 ticks do continuo — 1 saudavel (100% primario), 1
    degradado (chamou o fallback local), 1 com o id do modelo prefixado, 1
    no formato historico de hifens, 1 com chamada paga + :free (#10431) — e
    1 sessao fora do padrao (nao e do job continuo, nao deve entrar na
    composicao).

    #6963: os session_id usam o formato REAL de producao,
    `cron_{job_id}_<data>_<hora>` (UNDERSCORE). A fixture antiga usava
    `hermes-cron-{job_id}-*`, o MESMO padrao errado da implementacao — por
    isso o teste ficava verde enquanto a query casava zero linhas no banco
    de verdade (0 contra 238, medido em producao em 01/09). Um teste que
    seeda a suposicao da implementacao nao testa nada alem dela mesma."""
    con = sqlite3.connect(db_path)
    con.execute(
        """
        CREATE TABLE session_model_usage (
            session_id TEXT,
            model TEXT,
            billing_provider TEXT,
            api_call_count INTEGER,
            input_tokens INTEGER,
            output_tokens INTEGER,
            actual_cost_usd REAL,
            estimated_cost_usd REAL,
            first_seen REAL
        )
        """
    )
    now = time.time()
    rows = [
        # tick saudavel: só primário.
        (f"cron_{job_id}_20260901_010101", "gpt-5.6-luna", "openai-codex", 5, 1000, 500, 0.0, 0.0, now),
        # tick degradado: maioria no primário, mas ALGUMA chamada caiu no
        # fallback local (qwen) — degraded=True mesmo sendo minoria.
        (f"cron_{job_id}_20260901_020202", "gpt-5.6-luna", "openai-codex", 8, 2000, 1000, 0.0, 0.0, now),
        (f"cron_{job_id}_20260901_020202", "qwen3.5:latest", "custom", 2, 200, 100, 0.0, 0.0, now),
        # tick saudável cuja chamada foi gravada com o id PREFIXADO do
        # mesmo modelo primário (PAID_ALLOWLIST já prova que as duas formas
        # aparecem em produção) — precisa contar como primário, não cair em
        # other_calls (finding do review do #6912).
        (f"cron_{job_id}_20260901_030303", "openai-codex/gpt-5.6-luna", "openai-codex", 4, 800, 400, 0.0, 0.0, now),
        # #6963: formato HISTORICO de hifens — segue aceito de proposito,
        # pra um deploy antigo/futuro do Hermes que volte a produzi-lo nao
        # ficar invisivel do mesmo jeito que o real ficou.
        (f"hermes-cron-{job_id}-ddd444", "gpt-5.6-luna", "openai-codex", 3, 300, 150, 0.0, 0.0, now),
        # #10431: tick com uma chamada num id PAGO da OpenRouter (o ex-modelo
        # da lane, glm-5.3-flash; de proposito NAO o slug fixo antigo, deepseek) e outra num :free. A coluna
        # pago=% nao pode depender de um slug fixo: o pago entra em
        # paid_fallback, o :free em other_calls.
        (f"cron_{job_id}_20260901_040404", "gpt-6-luna", "openai-codex", 6, 600, 300, 0.0, 0.0, now),
        (f"cron_{job_id}_20260901_040404", "z-ai/glm-5.3-flash", "openrouter", 2, 200, 100, 0.01, 0.01, now),
        (f"cron_{job_id}_20260901_040404", "poolside/laguna-s-2.1:free", "openrouter", 2, 200, 100, 0.0, 0.0, now),
        # sessão fora do padrão (não é job continuo) — não deve aparecer.
        ("outra-sessao-qualquer", "gpt-5.6-luna", "openai-codex", 9, 900, 900, 0.0, 0.0, now),
    ]
    con.executemany(
        "INSERT INTO session_model_usage VALUES (?,?,?,?,?,?,?,?,?)", rows
    )
    con.commit()
    con.close()


def main() -> int:
    mod = _load_module()

    with tempfile.TemporaryDirectory() as td:
        db_path = Path(td) / "state.db"
        _seed_usage_only(db_path)
        mod.STATE_DB = db_path

        rows = mod.collect(days=1)

        assert_true("collect() retorna as 2 linhas seedadas", len(rows) == 2)

        for r in rows:
            assert_true(
                f"linha {r['modelo']!r}: NÃO tem a chave 'pedido' (artefato de JOIN removido, #6880)",
                "pedido" not in r,
            )
            assert_true(
                f"linha {r['modelo']!r}: NÃO tem a chave 'substituido' (derivada de 'pedido', removida junto)",
                "substituido" not in r,
            )

        free_row = next(r for r in rows if r["modelo"] == "z-ai/glm-5.3-flash:free")
        assert_true(
            "linha :free (sem sessions.model divergente possível de existir) -> vazamento_pago=False",
            free_row["vazamento_pago"] is False,
        )

        leak_row = next(r for r in rows if r["modelo"] == "z-ai/glm-5.2")
        assert_true(
            "linha paga fora da allowlist (sem :free, sem match na allowlist) -> vazamento_pago=True",
            leak_row["vazamento_pago"] is True,
        )

    with tempfile.TemporaryDirectory() as td:
        db_path = Path(td) / "state.db"
        _seed_tick_composition(db_path, mod.CONTINUO_JOB_ID)
        mod.STATE_DB = db_path

        ticks = mod.collect_tick_composition(days=1)
        session_ids = {t["session_id"] for t in ticks}

        assert_true(
            "collect_tick_composition() só retorna sessões do job contínuo (5, não 6 — a alheia fica de fora)",
            len(ticks) == 5,
        )
        assert_true(
            "sessão fora do padrão (outra-sessao-qualquer) NÃO entra na composição",
            "outra-sessao-qualquer" not in session_ids,
        )

        # #6963 — O TESTE QUE TERIA PEGO O BUG. O formato real de producao e
        # `cron_{id}_...` (underscore); a query usava `hermes-cron-{id}-%`
        # (hifens) e casava ZERO linhas — 0 contra 238 no banco real. Com a
        # fixture antiga (que seedava hifens) tudo passava. Esta assercao
        # falha contra a implementacao anterior.
        assert_true(
            "#6963: session_id no formato REAL de producao (cron_{id}_data_hora) entra na composição",
            any(t["session_id"].startswith(f"cron_{mod.CONTINUO_JOB_ID}_") for t in ticks),
        )
        assert_true(
            "#6963: formato histórico de hifens continua aceito (nenhum dos dois fica invisível)",
            any(t["session_id"].startswith(f"hermes-cron-{mod.CONTINUO_JOB_ID}-") for t in ticks),
        )

        saudavel = next(t for t in ticks if t["session_id"].endswith("010101"))
        assert_true(
            "tick 100% no modelo primário -> degraded=False",
            saudavel["degraded"] is False and saudavel["primary_pct"] == 100.0,
        )

        degradado = next(t for t in ticks if t["session_id"].endswith("020202"))
        assert_true(
            "tick com QUALQUER chamada no fallback local -> degraded=True, mesmo sendo minoria das chamadas",
            degradado["degraded"] is True and degradado["local_fallback_pct"] > 0
            and degradado["primary_pct"] > degradado["local_fallback_pct"],
        )

        # #6912 (review): PAID_ALLOWLIST já prova que o mesmo modelo aparece
        # sob 2 ids ("gpt-5.6-luna" e "openai-codex/gpt-5.6-luna") — a forma
        # prefixada tinha que contar como primário, não cair em other_calls.
        prefixado = next(t for t in ticks if t["session_id"].endswith("030303"))
        assert_true(
            "tick com modelo primário sob o id PREFIXADO (openai-codex/gpt-5.6-luna) -> conta como primário, não other_calls",
            prefixado["degraded"] is False and prefixado["primary_pct"] == 100.0
            and prefixado["other_calls"] == 0,
        )

        # #10431: a coluna pago=% conta QUALQUER id pago (via _is_leak), nao
        # mais o slug fixo CONTINUO_PAID_FALLBACK_MODEL (removido). Contra a
        # implementacao anterior (slug fixo = deepseek), o glm cairia em
        # other_calls e o tick pareceria sem chamada paga.
        pago = next(t for t in ticks if t["session_id"].endswith("040404"))
        assert_true(
            "#10431: chamada num id pago da OpenRouter conta em paid_fallback, :free conta em other_calls",
            pago["paid_fallback_calls"] == 2 and pago["other_calls"] == 2
            and pago["primary_calls"] == 6 and pago["paid_fallback_pct"] == 20.0,
        )
        assert_true(
            "#10431: tick só com primário não tem chamada paga",
            saudavel["paid_fallback_calls"] == 0 and degradado["paid_fallback_calls"] == 0,
        )

    # #10431: o --price-check (#6818 item 4) foi removido — inerte desde que o
    # #10387 esvaziou o baseline e tirou a chamada do watchdog.
    for gone in ("PAID_PRICE_BASELINE", "PAID_MODELS_NOT_ON_OPENROUTER", "PRICE_INCREASE_DECISIONS",
                 "detect_price_changes", "extract_catalog_pricing", "price_check_exit_code",
                 "CONTINUO_PAID_FALLBACK_MODEL"):
        assert_true(f"#10431: {gone} removido do módulo", not hasattr(mod, gone))

    # #10387 (18/10/2026, decisao do editor): nenhum modelo pago do
    # OpenRouter e intencional. PAID_ALLOWLIST vazio; o ex-fallback pago do
    # continuo (deepseek) e o ex-modelo da lane (glm) sao vazamento.
    assert_true(
        "#10387: PAID_ALLOWLIST vazio (nenhum modelo pago do OpenRouter e intencional)",
        len(mod.PAID_ALLOWLIST) == 0,
    )
    assert_true(
        "#10387: qualquer id pago do OpenRouter sem :free e vazamento; o mesmo id com :free nao",
        mod._is_leak("deepseek/deepseek-v4-flash", "openrouter") is True
        and mod._is_leak("z-ai/glm-5.3-flash", "openrouter") is True
        and mod._is_leak("poolside/laguna-s-2.1:free", "openrouter") is False,
    )
    assert_true(
        "primario do continuo na rota de assinatura nunca e vazamento (mesma classe de erro)",
        not any(mod._is_leak(m, "openai-codex", 0.0, 0.0, "subscription_included")
                for m in mod.CONTINUO_PRIMARY_MODEL_IDS),
    )

    # #10431 item 1: o luna da rota de assinatura (openai-codex) nao e
    # vazamento; o MESMO luna faturado pela OpenRouter (id `openai/...`) e.
    # Rota real verificada em 18/10/2026: ~/.hermes/config.yaml roda o luna so
    # por provider openai-codex, e o state.db nao tem luna com
    # billing_provider=openrouter. Luna la = config errada, deve acusar.
    assert_true(
        "#10431: luna via openai-codex -> nao e vazamento",
        mod._is_leak("gpt-6-luna", "openai-codex") is False,
    )
    assert_true(
        "#10431: luna faturado pela OpenRouter (openai/gpt-6-luna) -> vazamento",
        mod._is_leak("openai/gpt-6-luna", "openrouter") is True
        and "openai/gpt-6-luna" not in mod.SUBSCRIPTION_ROUTE_MODELS,
    )

    # --- #7649 (08/09/2026): elo de assinatura claude.ai de claude-delegate.sh ---
    assert_true(
        "#7649: elo de assinatura ('sonnet') esta em SUBSCRIPTION_ROUTE_MODELS (nunca sinalizado como vazamento)",
        "sonnet" in mod.SUBSCRIPTION_ROUTE_MODELS,
    )
    assert_true(
        "#7649: _is_leak('sonnet', 'anthropic') -> False (nao e vazamento, mesmo com provider billable)",
        mod._is_leak("sonnet", "anthropic") is False,
    )
    assert_true(
        "#7649: _is_leak('sonnet', '') -> False mesmo com provider AUSENTE (fail-closed do #6446 nao pega um id na allowlist)",
        mod._is_leak("sonnet", "") is False,
    )

    # --- #8738 (23/09/2026): version bump gpt-5.6-luna -> gpt-6-luna ---
    #
    # Mesma classe de drift do #7649/PR #7648: o id do modelo "Luna" do
    # orquestrador mudou de versão (gpt-5.6-luna -> gpt-6-luna) sem a
    # allowlist acompanhar, e as 2 linhas cobradas $0/$0 (nas 2 formas,
    # nua e prefixada com openai-codex/) viraram falso "PAGO FORA DA
    # ALLOWLIST" no relatório. As formas ANTIGAS não foram removidas —
    # continuam cobertas por testes anteriores neste arquivo.
    assert_true(
        "#8738: _is_leak('gpt-6-luna', 'openai-codex') -> False (forma nua, mesmo com provider billable)",
        mod._is_leak("gpt-6-luna", "openai-codex") is False,
    )
    assert_true(
        "#8738: _is_leak('openai-codex/gpt-6-luna', 'openai-codex') -> False (forma prefixada)",
        mod._is_leak("openai-codex/gpt-6-luna", "openai-codex") is False,
    )
    assert_true(
        "#8738: _is_leak('gpt-6-luna', 'main') -> False (billing_provider 'main' observado no state.db real)",
        mod._is_leak("gpt-6-luna", "main") is False,
    )
    assert_true(
        "#8738: gpt-6-luna (as 2 formas) está em CONTINUO_PRIMARY_MODEL_IDS, senão o tick-composition "
        "classifica chamadas do modelo bumpado como 'outros' em vez de primário",
        {"gpt-6-luna", "openai-codex/gpt-6-luna"} <= set(mod.CONTINUO_PRIMARY_MODEL_IDS),
    )

    # --- #15400 (12/12/2026): roteador gratuito `openrouter/free` ---
    #
    # O Free Models Router da OpenRouter grava o proprio id (sem ":free") com
    # billing_provider=openrouter. Linha real do state.db do 300 em
    # 12/12/2026: ('openrouter/free', 'openrouter', 3 chamadas, real 0.0,
    # est 0.0) — abriu a #15400 como falso P1 "PAGO FORA DA ALLOWLIST".
    assert_true(
        "#15400: 'openrouter/free' esta em FREE_ROUTER_MODELS e fora do PAID_ALLOWLIST",
        "openrouter/free" in mod.FREE_ROUTER_MODELS
        and "openrouter/free" not in mod.PAID_ALLOWLIST,
    )
    assert_true(
        "#15400: _is_leak('openrouter/free', 'openrouter', 0.0) -> False (custo 0); sem custo informado -> fail-closed",
        mod._is_leak("openrouter/free", "openrouter", 0.0) is False
        and mod._is_leak("openrouter/free", "openrouter", 0.0, 0.0) is False
        and mod._is_leak("openrouter/free", "openrouter") is True,
    )
    assert_true(
        "#15400: estimado > 0 com real 0 tambem e vazamento no roteador gratuito",
        mod._is_leak("openrouter/free", "openrouter", 0.0, 0.01) is True,
    )
    assert_true(
        "#15400: _is_leak('openrouter/free', 'openrouter', 0.01) -> True (roteador gratuito que COBROU e vazamento)",
        mod._is_leak("openrouter/free", "openrouter", 0.01) is True,
    )
    assert_true(
        "#15400: outro id 'openrouter/*' sem :free continua vazamento (excecao e por id exato, nao por prefixo)",
        mod._is_leak("openrouter/auto", "openrouter") is True,
    )

    with tempfile.TemporaryDirectory() as td:
        db_path = Path(td) / "state.db"
        con = sqlite3.connect(db_path)
        con.execute(
            "CREATE TABLE session_model_usage (session_id TEXT, model TEXT, billing_provider TEXT, "
            "api_call_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, "
            "actual_cost_usd REAL, estimated_cost_usd REAL, first_seen REAL)"
        )
        now = time.time()
        con.execute(
            "INSERT INTO session_model_usage VALUES (?,?,?,?,?,?,?,?,?)",
            ("s-free", "openrouter/free", "openrouter", 3, 1000, 200, 0.0, 0.0, now),
        )
        con.execute(
            "INSERT INTO session_model_usage VALUES (?,?,?,?,?,?,?,?,?)",
            ("s-cobrou", "openrouter/free", "openrouter", 1, 10, 10, 0.02, 0.02, now - 86400 * 3),
        )
        con.commit()
        con.close()
        old_db = mod.STATE_DB
        mod.STATE_DB = db_path
        try:
            rows = mod.collect(days=7)
        finally:
            mod.STATE_DB = old_db
        free_rows = [r for r in rows if r["dia"] == dt.date.fromtimestamp(now).isoformat()]
        cobrou_rows = [r for r in rows if r["dia"] != dt.date.fromtimestamp(now).isoformat()]
        assert_true(
            "#15400: collect() — linha 'openrouter/free' com custo 0 (cenario real da issue) -> vazamento_pago=False",
            len(free_rows) == 1 and free_rows[0]["vazamento_pago"] is False,
        )
        assert_true(
            "#15400: collect() repassa o custo real — 'openrouter/free' com actual_cost > 0 -> vazamento_pago=True",
            len(cobrou_rows) == 1 and cobrou_rows[0]["vazamento_pago"] is True,
        )
    # tick do continuo com roteador gratuito: custo 0 -> other; custo > 0 -> paid
    with tempfile.TemporaryDirectory() as td:
        db_path = Path(td) / "state.db"
        con = sqlite3.connect(db_path)
        con.execute(
            "CREATE TABLE session_model_usage (session_id TEXT, model TEXT, billing_provider TEXT, "
            "api_call_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, "
            "actual_cost_usd REAL, estimated_cost_usd REAL, first_seen REAL)"
        )
        now = time.time()
        for sid, cost in (("gratis", 0.0), ("cobrou", 0.03)):
            con.execute(
                "INSERT INTO session_model_usage VALUES (?,?,?,?,?,?,?,?,?)",
                (f"hermes-cron-{mod.CONTINUO_JOB_ID}-{sid}", "openrouter/free",
                 "openrouter", 2, 10, 10, cost, cost, now),
            )
        con.commit()
        con.close()
        old_db = mod.STATE_DB
        mod.STATE_DB = db_path
        try:
            ticks = {t["session_id"].rsplit("-", 1)[-1]: t
                     for t in mod.collect_tick_composition(days=1)}
        finally:
            mod.STATE_DB = old_db
        assert_true(
            "#15400: collect_tick_composition — roteador gratuito sem custo vai para other_calls, com custo para paid_fallback_calls",
            ticks["gratis"]["paid_fallback_calls"] == 0 and ticks["gratis"]["other_calls"] == 2
            and ticks["cobrou"]["paid_fallback_calls"] == 2,
        )

    # --- #15493: custo NULL chega cru ao _is_leak (fail-closed pelo caminho real) ---
    # Antes, `SUM(COALESCE(actual_cost_usd, 0))` + `actual or 0` transformavam
    # "custo nao informado" em "custo 0" e o roteador gratuito sem custo nunca
    # era acusado em collect()/collect_tick_composition().
    with tempfile.TemporaryDirectory() as td:
        db_path = Path(td) / "state.db"
        con = sqlite3.connect(db_path)
        con.execute(
            "CREATE TABLE session_model_usage (session_id TEXT, model TEXT, billing_provider TEXT, "
            "api_call_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, "
            "actual_cost_usd REAL, estimated_cost_usd REAL, first_seen REAL)"
        )
        now = time.time()
        rows_seed = [
            # dia 0: roteador gratuito com custo NULL (real e estimado) -> vazamento
            ("s-null", "openrouter/free", "openrouter", 2, 10, 10, None, None, now),
            # dia -2: grupo MISTO — uma linha com custo 0, outra sem custo.
            # SUM() ignoraria o NULL e daria 0; o grupo tem de ser acusado.
            ("s-mix-0", "openrouter/free", "openrouter", 1, 10, 10, 0.0, 0.0, now - 86400 * 2),
            ("s-mix-null", "openrouter/free", "openrouter", 1, 10, 10, None, 0.0, now - 86400 * 2),
            # dia -4: caso real da #15400 (custo 0) segue NAO acusado
            ("s-zero", "openrouter/free", "openrouter", 3, 10, 10, 0.0, 0.0, now - 86400 * 4),
            # dia -4: modelo local com custo NULL segue NAO acusado (custo so pesa
            # para FREE_ROUTER_MODELS)
            ("s-local", "qwen3.5:latest", "custom", 5, 10, 10, None, None, now - 86400 * 4),
        ]
        con.executemany("INSERT INTO session_model_usage VALUES (?,?,?,?,?,?,?,?,?)", rows_seed)
        con.commit()
        con.close()
        old_db = mod.STATE_DB
        mod.STATE_DB = db_path
        try:
            rows = mod.collect(days=7)
        finally:
            mod.STATE_DB = old_db

        def _day(offset: int) -> str:
            return dt.date.fromtimestamp(now - 86400 * offset).isoformat()

        def _row(offset: int, model: str) -> list[dict]:
            return [r for r in rows if r["dia"] == _day(offset) and r["modelo"] == model]

        null_rows = _row(0, "openrouter/free")
        mix_rows = _row(2, "openrouter/free")
        zero_rows = _row(4, "openrouter/free")
        local_rows = _row(4, "qwen3.5:latest")
        assert_true(
            "#15493: collect() — 'openrouter/free' com custo NULL -> vazamento_pago=True (fail-closed)",
            len(null_rows) == 1 and null_rows[0]["vazamento_pago"] is True
            and null_rows[0]["custo_real"] == 0 and null_rows[0]["custo_estimado"] == 0,
        )
        assert_true(
            "#15493: collect() — grupo misto (custo 0 + custo NULL) -> vazamento_pago=True",
            len(mix_rows) == 1 and mix_rows[0]["vazamento_pago"] is True
            and mix_rows[0]["chamadas"] == 2,
        )
        assert_true(
            "#15493: collect() — caso real da #15400 (custo 0) segue vazamento_pago=False",
            len(zero_rows) == 1 and zero_rows[0]["vazamento_pago"] is False,
        )
        assert_true(
            "#15493: collect() — modelo local com custo NULL segue vazamento_pago=False",
            len(local_rows) == 1 and local_rows[0]["vazamento_pago"] is False,
        )

    with tempfile.TemporaryDirectory() as td:
        db_path = Path(td) / "state.db"
        con = sqlite3.connect(db_path)
        con.execute(
            "CREATE TABLE session_model_usage (session_id TEXT, model TEXT, billing_provider TEXT, "
            "api_call_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, "
            "actual_cost_usd REAL, estimated_cost_usd REAL, first_seen REAL)"
        )
        now = time.time()
        for sid, cost in (("semcusto", None), ("zero", 0.0)):
            con.execute(
                "INSERT INTO session_model_usage VALUES (?,?,?,?,?,?,?,?,?)",
                (f"hermes-cron-{mod.CONTINUO_JOB_ID}-{sid}", "openrouter/free",
                 "openrouter", 2, 10, 10, cost, cost, now),
            )
        con.commit()
        con.close()
        old_db = mod.STATE_DB
        mod.STATE_DB = db_path
        try:
            ticks = {t["session_id"].rsplit("-", 1)[-1]: t
                     for t in mod.collect_tick_composition(days=1)}
        finally:
            mod.STATE_DB = old_db
        assert_true(
            "#15493: collect_tick_composition — roteador gratuito com custo NULL vai para paid_fallback_calls; custo 0 segue em other_calls",
            ticks["semcusto"]["paid_fallback_calls"] == 2 and ticks["semcusto"]["other_calls"] == 0
            and ticks["zero"]["paid_fallback_calls"] == 0 and ticks["zero"]["other_calls"] == 2,
        )
    # --- #15497: grupo parcialmente NULL exibe e soma os custos conhecidos ---
    # O fail-closed do ACTUAL_COST_SQL (grupo inteiro NULL) vale so para o
    # _is_leak; `custo_real` e o total do relatorio somam o que foi cobrado.
    with tempfile.TemporaryDirectory() as td:
        db_path = Path(td) / "state.db"
        con = sqlite3.connect(db_path)
        con.execute(
            "CREATE TABLE session_model_usage (session_id TEXT, model TEXT, billing_provider TEXT, "
            "api_call_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, "
            "actual_cost_usd REAL, estimated_cost_usd REAL, first_seen REAL)"
        )
        now = time.time()
        paid = "anthropic/claude-sonnet-4"  # modelo pago qualquer (nao gratuito)
        con.executemany(
            "INSERT INTO session_model_usage VALUES (?,?,?,?,?,?,?,?,?)",
            [
                # modelo pago: uma sessao cobrou 0,80, a outra veio sem custo
                ("p-cobrou", paid, "openrouter", 1, 10, 10, 0.80, 0.80, now),
                ("p-semcusto", paid, "openrouter", 1, 10, 10, None, 0.10, now),
                # roteador gratuito misto: 0,30 cobrado + linha sem custo
                ("f-cobrou", "openrouter/free", "openrouter", 1, 10, 10, 0.30, 0.0, now),
                ("f-semcusto", "openrouter/free", "openrouter", 1, 10, 10, None, 0.0, now),
            ],
        )
        con.commit()
        con.close()
        old_db = mod.STATE_DB
        mod.STATE_DB = db_path
        try:
            rows = mod.collect(days=1)
        finally:
            mod.STATE_DB = old_db
        by_model = {r["modelo"]: r for r in rows}
        assert_true(
            "#15497: collect() — modelo pago com custo 0,80 + NULL exibe custo_real == 0.8",
            by_model[paid]["custo_real"] == 0.8,
        )
        assert_true(
            "#15497: collect() — roteador gratuito misto (0,30 + NULL) exibe 0.3 e segue vazamento_pago=True (fail-closed)",
            by_model["openrouter/free"]["custo_real"] == 0.3
            and by_model["openrouter/free"]["vazamento_pago"] is True,
        )
        assert_true(
            "#15497: total real do relatorio soma os custos conhecidos (1.1)",
            round(sum(r["custo_real"] for r in rows), 6) == 1.1,
        )

    # --- #16214: rota de assinatura isenta pela ROTA, nao por lista de ids ---
    # Linha real do state.db do 300 em 22/12/2026: gpt-6.1-terra, openai-codex,
    # billing_mode=subscription_included, custo real e estimado 0 — acusada
    # como "PAGO FORA DA ALLOWLIST" (P1 falso).
    route = "subscription_included"
    assert_true(
        "#16214: isencao por rota nao depende do id (bump futuro incluso)",
        mod._is_leak("gpt-6.1-terra", "openai-codex", 0.0, 0.0, route) is False
        and mod._is_leak("gpt-7-modelo-futuro", "openai-codex", 0.0, 0.0, route) is False,
    )
    assert_true(
        "#16214: qualquer sinal ausente ou custo > 0 segue vazamento",
        all(mod._is_leak("gpt-6.1-terra", p, a, e, m) is True for p, a, e, m in (
            ("openai-codex", 0.01, 0.0, route),
            ("openai-codex", 0.0, 0.01, route),
            ("openai-codex", None, 0.0, route),
            ("openai-codex", 0.0, None, route),
            ("openai-codex", 0.0, 0.0, ""),
            ("openai-codex", 0.0, 0.0, None),
            ("openrouter", 0.0, 0.0, route),
        )),
    )
    assert_true(
        "#16214: gpt-6.1-terra (2 formas) e primario do continuo e fica fora da lista manual",
        {"gpt-6.1-terra", "openai-codex/gpt-6.1-terra"} <= set(mod.CONTINUO_PRIMARY_MODEL_IDS)
        and not {"gpt-6.1-terra", "openai-codex/gpt-6.1-terra"} & set(mod.SUBSCRIPTION_ROUTE_MODELS),
    )

    schema = (
        "CREATE TABLE session_model_usage (session_id TEXT, model TEXT, billing_provider TEXT, "
        "billing_mode TEXT, api_call_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, "
        "actual_cost_usd REAL, estimated_cost_usd REAL, first_seen REAL)"
    )
    with tempfile.TemporaryDirectory() as td:
        db_path = Path(td) / "state.db"
        con = sqlite3.connect(db_path)
        con.execute(schema)
        now = time.time()
        tick = f"cron_{mod.CONTINUO_JOB_ID}_20261222_010101"
        con.executemany(
            "INSERT INTO session_model_usage VALUES (?,?,?,?,?,?,?,?,?,?)",
            [
                (tick, "gpt-6.1-terra", "openai-codex", route, 15, 10, 10, 0.0, 0.0, now),
                # bump futuro, ainda fora de qualquer lista
                (tick, "gpt-9-futuro", "openai-codex", route, 2, 10, 10, 0.0, 0.0, now),
                (tick, "openai/gpt-6.1-terra", "openrouter", route, 1, 10, 10, 0.0, 0.0, now),
                (tick, "deepseek/deepseek-v4-flash", "openrouter", route, 3, 10, 10, 0.0, 0.64, now),
                # grupo misto: uma linha de assinatura nao isenta a outra
                ("m1", "gpt-misto", "openai-codex", route, 1, 10, 10, 0.0, 0.0, now),
                ("m2", "gpt-misto", "openai-codex", "", 1, 10, 10, 0.0, 0.0, now),
                ("n1", "gpt-sem-estimado", "openai-codex", route, 1, 10, 10, 0.0, 0.0, now),
                ("n2", "gpt-sem-estimado", "openai-codex", route, 1, 10, 10, 0.0, None, now),
            ],
        )
        con.commit()
        con.close()
        old_db = mod.STATE_DB
        mod.STATE_DB = db_path
        try:
            verdicts = {(r["modelo"], r["provider"]): r["vazamento_pago"] for r in mod.collect(days=1)}
            ticks = mod.collect_tick_composition(days=1)
        finally:
            mod.STATE_DB = old_db
        assert_true(
            "#16214: collect() nao acusa gpt-6.1-terra nem bump futuro pela rota de assinatura",
            verdicts[("gpt-6.1-terra", "openai-codex")] is False
            and verdicts[("gpt-9-futuro", "openai-codex")] is False,
        )
        assert_true(
            "#16214: collect() — openrouter com subscription_included segue vazamento (terra e deepseek)",
            verdicts[("openai/gpt-6.1-terra", "openrouter")] is True
            and verdicts[("deepseek/deepseek-v4-flash", "openrouter")] is True,
        )
        assert_true(
            "#16214: collect() — grupo com billing_mode misto ou estimado NULL e fail-closed",
            verdicts[("gpt-misto", "openai-codex")] is True
            and verdicts[("gpt-sem-estimado", "openai-codex")] is True,
        )
        t = ticks[0]
        assert_true(
            "#16214: tick — terra e primario, bump futuro e 'outros', openrouter e pago",
            len(ticks) == 1 and t["primary_calls"] == 15 and t["other_calls"] == 2
            and t["paid_fallback_calls"] == 4,
        )

    # --- #17031: auxiliar (billing_provider="main") no backend do Codex ---
    codex_url = "https://chatgpt.com/backend-api/codex/"
    with tempfile.TemporaryDirectory() as td:
        db_path = Path(td) / "state.db"
        con = sqlite3.connect(db_path)
        con.execute(schema.replace("billing_mode TEXT,", "billing_mode TEXT, billing_base_url TEXT,"))
        now = time.time()
        tick = f"cron_{mod.CONTINUO_JOB_ID}_20261224_135421"
        con.executemany(
            "INSERT INTO session_model_usage VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            [
                (tick, "gpt-6.1-terra", "main", "", codex_url, 1, 479, 7, 0.0, 0.0, now),
                ("g1", "gemini-3.6-flash", "main", "",
                 "https://generativelanguage.googleapis.com/v1beta", 1, 247, 0, 0.0, 0.00037, now),
                ("c1", "gpt-com-custo", "main", "", codex_url, 1, 10, 10, 0.0, 0.5, now),
                ("x1", "gpt-misto-url", "main", "", codex_url, 1, 10, 10, 0.0, 0.0, now),
                ("x2", "gpt-misto-url", "main", "", "https://outro.example/v1", 1, 10, 10, 0.0, 0.0, now),
                ("o1", "gpt-outro-provider", "openrouter", "", codex_url, 1, 10, 10, 0.0, 0.0, now),
            ],
        )
        con.commit()
        con.close()
        old_db = mod.STATE_DB
        mod.STATE_DB = db_path
        try:
            verdicts = {r["modelo"]: r["vazamento_pago"] for r in mod.collect(days=1)}
            ticks = mod.collect_tick_composition(days=1)
        finally:
            mod.STATE_DB = old_db
        assert_true(
            "#17031: auxiliar 'main' no backend do Codex com custo 0 nao e vazamento",
            verdicts["gpt-6.1-terra"] is False,
        )
        assert_true(
            "#17031: custo > 0, base_url misto ou provider diferente seguem vazamento",
            all(verdicts[m] is True for m in (
                "gpt-com-custo", "gpt-misto-url", "gpt-outro-provider")),
        )
        assert_true(
            "#17031: tick — a linha auxiliar do terra nao conta como paga",
            len(ticks) == 1 and ticks[0]["paid_fallback_calls"] == 0 and ticks[0]["primary_calls"] == 1,
        )

    # --- #17031: rota do provedor Google (uso intencional, custo visivel) ---
    g_url = "https://generativelanguage.googleapis.com/v1beta"
    or_url = "https://openrouter.ai/api/v1"
    with tempfile.TemporaryDirectory() as td:
        db_path = Path(td) / "state.db"
        con = sqlite3.connect(db_path)
        con.execute(schema.replace("billing_mode TEXT,", "billing_mode TEXT, billing_base_url TEXT,"))
        now = time.time()
        tick = f"cron_{mod.CONTINUO_JOB_ID}_20261228_100000"
        con.executemany(
            "INSERT INTO session_model_usage VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            [
                ("a1", "gemini-3.6-flash", "main", "", g_url, 1, 247, 0, 0.0, 0.00037, now),
                (tick, "gemini-4-pro", "gemini", "", g_url, 3, 10, 10, 0.25, 0.5, now),
                ("a2", "gemini-sem-url", "gemini", "", "", 1, 10, 10, 0.0, 0.1, now),
                ("o1", "google/gemini-3.6-flash", "openrouter", "", or_url, 1, 10, 10, 0.02, 0.02, now),
                ("o2", "gemini-em-outro", "openai", "", g_url, 1, 10, 10, 0.0, 0.1, now),
                ("o3", "gemini-proxy", "gemini", "", "https://proxy.example/v1", 1, 10, 10, 0.0, 0.1, now),
                ("o4", "gemini-host-falso", "main", "",
                 "https://generativelanguage.googleapis.com.example/v1", 1, 10, 10, 0.0, 0.1, now),
                ("o5", "z-ai/glm-5.2", "openrouter", "", or_url, 17, 10, 10, 0.459, 0.459, now),
            ],
        )
        con.commit()
        con.close()
        old_db = mod.STATE_DB
        mod.STATE_DB = db_path
        try:
            rows = mod.collect(days=1)
            ticks = mod.collect_tick_composition(days=1)
        finally:
            mod.STATE_DB = old_db
        by_model = {r["modelo"]: r for r in rows}
        assert_true(
            "#17031: provedor Google (main auxiliar ou gemini) nao e vazamento, mesmo com custo",
            all(by_model[m]["vazamento_pago"] is False and by_model[m]["rota_google"] is True
                for m in ("gemini-3.6-flash", "gemini-4-pro", "gemini-sem-url")),
        )
        assert_true(
            "#17031: 'gemini' no nome vindo de outro provedor/endpoint, e glm pago, seguem vazamento",
            all(by_model[m]["vazamento_pago"] is True and by_model[m]["rota_google"] is False
                for m in ("google/gemini-3.6-flash", "gemini-em-outro", "gemini-proxy",
                          "gemini-host-falso", "z-ai/glm-5.2")),
        )
        assert_true(
            "#17031: custo da rota Google preservado (real e estimado)",
            by_model["gemini-4-pro"]["custo_real"] == 0.25
            and by_model["gemini-3.6-flash"]["custo_estimado"] == 0.00037,
        )
        assert_true(
            "#17031: tick — chamada Google nao conta como paga",
            len(ticks) == 1 and ticks[0]["paid_fallback_calls"] == 0 and ticks[0]["other_calls"] == 3,
        )
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            mod.render(rows, 1)
        out = buf.getvalue()
        assert_true(
            "#17031: render destaca custo real > 0 da rota Google e mostra o estimado",
            "!! CUSTO REAL NA Rota Google" in out and "CUSTO REAL > 0" in out
            and "estimado $0.600370" in out,
        )
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            mod.render([r for r in rows if r["modelo"] == "gemini-3.6-flash"], 1)
        out = buf.getvalue()
        assert_true(
            "#17031: render mostra a rota Google sem alarme com custo real 0",
            "Rota Google" in out and "estimado $0.000370" in out and "!!" not in out,
        )

    if FAILED:
        print(f"\n{FAILED} asserção(ões) falharam")
        return 1
    print("\nTODOS OS TESTES PASSARAM")
    return 0


if __name__ == "__main__":
    sys.exit(main())
