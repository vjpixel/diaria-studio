#!/usr/bin/env python3
"""Relatorio de qual MODELO respondeu e QUANTO custou, por dia e por sessao.

Motivacao (27/08/2026): o Hermes degrada silenciosamente pela cadeia de
fallback ate o qwen local de 4B quando o balde free do OpenRouter (1000
req/dia, compartilhado por CONTA entre TODOS os :free) esgota — e o sintoma
que chega ao editor e so "o agente esta burro hoje", sem nada que diga qual
modelo respondeu.

Alem disso, a substituicao de um modelo que falha pode aterrissar num id
PAGO: em 27/08 01:23 uma sessao pediu `thinkingmachines/inkling:free` (que
recusa chamada via API crua) e acabou cobrada em `z-ai/glm-5.2` sem o
sufixo :free — 17 chamadas, 202.692 tokens, USD 0,459. Por isso o relatorio
sinaliza toda linha cobrada num id que NAO termina em ":free" e nao esta na
allowlist de modelos pagos intencionais (excecoes: rotas de assinatura,
`stealth/*` e o roteador gratuito `openrouter/free` quando custo real e
estimado sao 0, #15400). A rota de assinatura e reconhecida pelo proprio
registro de billing (#16214, `_is_subscription_route`), sem depender do id.
A rota do provedor Google (`_is_google_route`, #17031) tambem nao e acusada,
mas o custo dela sai em bloco proprio, com destaque se o real passar de 0.

Nao instrumenta nada: le `session_model_usage` do state.db, que o proprio
Hermes ja preenche (model, billing_provider, actual/estimated_cost_usd).
Sobrevive a atualizacao do Hermes porque nao toca no codigo dele.

LIMITACAO CONHECIDA (#6708, 29/08/2026): este script so DETECTA a cobranca
indevida depois do fato (le o billing ja gravado) — nao valida o override
ANTES da chamada disparar. A causa raiz da resolucao de modelo fica no
Hermes CORE (overrides de sessao persistidos, provavelmente
`~/.hermes/sessions/sessions.json`, mais a cadeia de smart_model_routing
em `~/.hermes/config.yaml`) — nenhum dos dois vive neste repo, e nao
existem nesta maquina/worktree (checado em 29/08/2026: `~/.hermes/`
inteiro ausente aqui, por design — so existe no `300`). Investigar/
corrigir a causa raiz exige acesso a essa maquina; nao reproduzido nem
instrumentado a partir daqui. O que ESTE script ja cobre (deteccao
pos-fato via `vazamento_pago`/`_is_leak`, com base no `model`/`provider`
REALMENTE cobrados) e o que `watch-continuo-health.sh` ja consome pra
abrir issue automaticamente segue valido e e a mitigacao disponivel
enquanto a causa raiz no Hermes core nao for corrigida.

#6880 (01/09/2026, decorre do #6708): a coluna `pedido` (e o campo
derivado `substituido`) FORAM REMOVIDOS. `pedido` vinha de `sessions.model`
via `LEFT JOIN sessions s ON s.id = u.session_id` — mas `sessions.model` e
o modelo CORRENTE da sessao (mutavel), nao o modelo pedido NA CHAMADA que
gerou aquela linha agregada de `session_model_usage`. Qualquer sessao que
trocasse de modelo DEPOIS de fazer chamadas com um modelo mais antigo
fabricava uma "substituicao" que nunca aconteceu — foi exatamente esse
artefato de JOIN que abriu o #6708 como falso P1 (nenhuma cobranca fora da
allowlist tinha de fato ocorrido). `vazamento_pago`/`_is_leak` NAO usava
`pedido` pra nada — deriva so de `model`/`provider`, os campos REALMENTE
cobrados — e continua correto sem nenhuma mudanca.

#6912 (01/09/2026): `--tick-composition` reporta a composicao de modelo POR
TICK do job `continuo` (ver `collect_tick_composition`) — detecta degradacao
silenciosa pra fallback local (qwen) que `collect()` esconde ao agregar por
dia+modelo. So DETECTA/reporta por enquanto (consumido por
`watch-continuo-health.sh`); o limiar de alarme fica pra depois que houver
linha de base medida (issue #6912 pede baseline antes de calibrar).

Uso:
    python3 hermes-model-cost-report.py [--days N] [--json] [--tick-composition]
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import sqlite3
import sys
from pathlib import Path

STATE_DB = Path.home() / ".hermes" / "state.db"

# Modelos PAGOS do OpenRouter que o config engaja DE PROPOSITO. VAZIO desde o
# #10387 (18/10/2026, decisao do editor: "nao estou mais usando modelos pagos
# no OpenRouter") — so `:free`. Qualquer id pago que apareca no relatorio e
# vazamento e deve ser investigado, nao normalizado. Readicionar algo aqui
# exige NOVA decisao do editor revertendo o #10387.
#
# Historico: ate o #10387 aqui vivia "deepseek/deepseek-v4-flash" (fallback
# pago do ~/.hermes/config.yaml desde 08/09/2026, elo pago do
# claude-delegate.sh desde o #10278, lane piloto do #6930 desde o #10367); o
# "z-ai/glm-5.3-flash" ja tinha saido no #10367.
PAID_ALLOWLIST: frozenset[str] = frozenset()

# Modelos cobrados por ROTA DE ASSINATURA (nao pelo OpenRouter, custo $0 por
# chamada) — nao sao vazamento. #16214: linha do openai-codex marcada
# `subscription_included` e isenta pela ROTA (`_is_subscription_route`), sem
# entrar aqui; a lista so vale para as linhas sem essa marca (historico com
# billing_mode vazio, billing_provider "main", elo "sonnet"). Bump de modelo
# na rota do codex NAO pede entrada nova. Ate o #10387 viviam dentro do PAID_ALLOWLIST;
# sairam pra ca pra que o PAID_ALLOWLIST pudesse ficar vazio sem transformar o
# orquestrador (luna via openai-codex) e o elo de assinatura do
# claude-delegate.sh em falso positivo diario.
#
# #10431: os ids aqui sao os que a ROTA DE ASSINATURA grava (`gpt-6-luna`,
# `openai-codex/gpt-6-luna`, `sonnet`). O mesmo luna cobrado PELA OpenRouter
# chega com outro id (`openai/gpt-6-luna`) e segue sendo vazamento — de
# proposito: em 18/10/2026 o ~/.hermes/config.yaml do 300 roda o luna so por
# `provider: openai-codex` (fallbacks todos `:free` na OpenRouter), e o
# session_model_usage do state.db nao tem nenhuma linha de luna com
# billing_provider=openrouter em todo o historico (so openai-codex, main e
# vazio). Luna la seria config errada, nao uso normal.
SUBSCRIPTION_ROUTE_MODELS: frozenset[str] = frozenset({
    "openai-codex/gpt-5.6-luna",
    "gpt-5.6-luna",
    # #8738 (23/09/2026): version bump do mesmo modelo "Luna" do
    # orquestrador acima — gpt-5.6-luna virou gpt-6-luna em 23/09/2026
    # (confirmado no state.db: session_model_usage de 2026-09-22 grava
    # model='gpt-5.6-luna', de 2026-09-23 grava model='gpt-6-luna', mesmo
    # billing_provider IN ('openai-codex','main'), mesmo custo real/
    # estimado $0 nas duas formas). Sem a entrada nova o id bumpado cai
    # fora da allowlist e vira falso-positivo "PAGO FORA DA ALLOWLIST"
    # todo dia — mesma classe de drift do PR #7648 que motivou as 2
    # entradas gpt-5.6-luna acima. As entradas antigas NAO sao removidas:
    # trafego historico/ainda-nao-migrado pode referenciar o id velho.
    "openai-codex/gpt-6-luna",
    "gpt-6-luna",
    # #7649 (08/09/2026): elo final de assinatura claude.ai de
    # claude-delegate.sh (quando os 3 :free falham; ate o #10387 havia um elo
    # pago de gateway antes dele). Sentinela "sonnet" gravada literalmente como `model` na
    # linha de billing — nao e cobranca de gateway (roda com as 5 vars
    # ANTHROPIC_* de gateway UNSET, ver docstring do wrapper), mas sem
    # allowlist seria indistinguivel de um vazamento pago de verdade. Mesmo
    # tratamento do gpt-5.6-luna acima (drift do PR #7648): entra aqui pra
    # _is_leak nao sinalizar.
    "sonnet",
})

# #15400 (12/12/2026): roteadores GRATUITOS da OpenRouter cujo id nao termina
# em ":free". `openrouter/free` e o "Free Models Router": escolhe um modelo
# :free por chamada e grava o proprio id do roteador em session_model_usage
# (billing_provider=openrouter), sem o sufixo. Antes daqui ele caia no ramo
# BILLABLE_PROVIDERS e virava "PAGO FORA DA ALLOWLIST" com est=$0 — o falso
# P1 da #15400. Nao e allowlist de pago: so deixa de acusar enquanto a linha
# NAO tiver custo real; com actual_cost_usd > 0 volta a ser vazamento (ver
# _is_leak), porque ai o roteador cobrou de fato.
FREE_ROUTER_MODELS: frozenset[str] = frozenset({
    "openrouter/free",
})

# #6912 (01/09/2026): cadeia de modelo do job `continuo` — MANTIDA A MAO
# neste arquivo, igual ao PAID_ALLOWLIST acima. `~/.hermes/cron/jobs.json` e
# `~/.hermes/config.yaml` (onde a cadeia REAL de smart_model_routing vive)
# sao fora de escopo deste repo (mesma fronteira do #6708 no topo do
# docstring) — nunca ler de la a partir daqui. Se a cadeia mudar no Hermes
# core, estas constantes ficam defasadas ate alguem atualizar a mao; e o
# mesmo trade-off ja aceito pro PAID_ALLOWLIST.
CONTINUO_JOB_ID = "5d791ef6fc2c"
# #6912 (review): o SUBSCRIPTION_ROUTE_MODELS acima (ex-PAID_ALLOWLIST) ja prova que o MESMO modelo aparece
# gravado sob 2 ids diferentes ("gpt-5.6-luna" e "openai-codex/gpt-5.6-luna",
# dependendo do provider/rota) — casar so a forma nua deixava a forma
# prefixada cair silenciosamente em other_calls, sem aparecer em nenhum
# percentual, corrompendo justo a linha de base que esta issue quer coletar.
# #8738 (23/09/2026): mesmo version bump do SUBSCRIPTION_ROUTE_MODELS acima
# (gpt-5.6-luna -> gpt-6-luna) — sem as 2 formas novas aqui, chamadas do
# job continuo com o id bumpado cairiam silenciosamente em "outros",
# mascarando degradacao pro fallback local (o proposito deste conjunto).
# Formas antigas MANTIDAS, mesmo trade-off do PAID_ALLOWLIST acima.
CONTINUO_PRIMARY_MODEL_IDS = {
    "gpt-5.6-luna",
    "openai-codex/gpt-5.6-luna",
    "gpt-6-luna",
    "openai-codex/gpt-6-luna",
    # #16214: modelo primario do job desde dezembro/2026. Sem as formas aqui
    # a composicao por tick conta o primario como "outros". Elas NAO entram
    # no SUBSCRIPTION_ROUTE_MODELS: a isencao vem da rota.
    "openai-codex/gpt-6.1-terra",
    "gpt-6.1-terra",
}
CONTINUO_LOCAL_FALLBACK_HINT = "qwen"
# #10431: nao ha mais fallback pago INTENCIONAL do continuo (#10387 tirou o
# deepseek-v4-flash do PAID_ALLOWLIST e da cadeia). A coluna "pago=%" da
# composicao por tick conta QUALQUER id que `_is_leak` acusa (sem :free, fora
# da rota de assinatura, nao local) — nao mais um slug fixo, que apodrecia a cada troca de modelo
# (glm -> deepseek -> nenhum) e deixava um pago novo cair em "outros".

# #10431: o `--price-check` (#6818 item 4, alarme de aumento de preco em
# modelo PAGO ja em uso — PAID_PRICE_BASELINE, PRICE_INCREASE_DECISIONS,
# PAID_MODELS_NOT_ON_OPENROUTER, leitura do catalogo publico da OpenRouter)
# foi REMOVIDO. O #10387 ja tinha esvaziado o baseline e tirado a chamada do
# watch-continuo-health.sh; sem modelo pago em uso nao ha preco a vigiar e o
# modo ficou inerte. Quem vigia custo e o alarme de billing
# (`scripts/openrouter-billing-leak-check.ts`, qualquer cobranca > 0 acusa).
# O codigo e os testes de regressao (#6818/#7085/#9633/#10065/#10132/#10278/
# #10295) estao no historico do git, se uma decisao futura reabrir modelo pago.


def _connect() -> sqlite3.Connection:
    if not STATE_DB.exists():
        sys.exit(f"state.db nao encontrado em {STATE_DB}")
    return sqlite3.connect(f"file:{STATE_DB}?mode=ro", uri=True)


# Providers que podem COBRAR. Local (`custom`/ollama) nunca cobra, entao um id
# local sem sufixo :free nao e vazamento — era o falso-positivo da 1a versao.
BILLABLE_PROVIDERS = {"openrouter", "openai-codex", "openai", "anthropic"}

# Providers conhecidos que NUNCA cobram (inferencia local).
FREE_PROVIDERS = {"custom", "ollama"}

# Ids que denunciam modelo local mesmo com billing_provider ausente no row.
LOCAL_MODEL_HINTS = ("qwen-64k", "qwen3.5", "gemma3", ":latest")


# #16214: rota de assinatura reconhecida pelo registro de billing, nao pelo id
# (o bump de modelo abriu P1 falso 2x: #8738 e #16214).
SUBSCRIPTION_ROUTE_PROVIDER = "openai-codex"
SUBSCRIPTION_BILLING_MODE = "subscription_included"

# #17031: tarefa auxiliar do Hermes (approval, title_generation) com
# `provider: main` grava billing_provider="main" e billing_mode vazio. O que
# prova a rota ali e o endpoint: este backend so aceita OAuth do ChatGPT.
AUXILIARY_PROVIDER = "main"
CODEX_BACKEND_BASE_URL = "https://chatgpt.com/backend-api/codex"


def _is_codex_auxiliary_route(provider: str | None, base_url: str | None,
                              actual_cost: float | None, est_cost: float | None) -> bool:
    """Linha auxiliar ("main") no backend do Codex, com os dois custos 0."""
    return (
        (provider or "").lower() == AUXILIARY_PROVIDER
        and (base_url or "").rstrip("/") == CODEX_BACKEND_BASE_URL
        and actual_cost == 0
        and est_cost == 0
    )


# #17031: uso do Gemini pela API do Google e intencional (decisao do editor,
# 28/12/2026). A isencao e do PROVEDOR, nunca do nome do modelo. Nada aqui
# supoe chave gratuita: o custo continua no relatorio. Vertex fica de fora.
GOOGLE_PROVIDER = "gemini"
GOOGLE_BASE_URL_PREFIX = "https://generativelanguage.googleapis.com/"


def _is_google_route(provider: str | None, url_kind: str | None) -> bool:
    """`url_kind` vem de `_google_url_kind_sql`: "google", "empty" ou outro.

    Provider "gemini" vale sem base_url gravada; "main" (tarefa auxiliar) so
    vale com o endpoint do Google provado. Qualquer outro provider, nao.
    """
    prov = (provider or "").lower()
    if prov == GOOGLE_PROVIDER:
        return url_kind in ("google", "empty")
    return prov == AUXILIARY_PROVIDER and url_kind == "google"


def _is_subscription_route(provider: str | None, billing_mode: str | None,
                           actual_cost: float | None, est_cost: float | None) -> bool:
    """True so com os 4 sinais juntos; qualquer um ausente e fail-closed.

    `billing_mode` sozinho NAO prova assinatura: o state.db do 300 tem
    `deepseek/deepseek-v4-flash` via openrouter marcado
    `subscription_included` com custo estimado > 0.
    """
    return (
        (provider or "").lower() == SUBSCRIPTION_ROUTE_PROVIDER
        and billing_mode == SUBSCRIPTION_BILLING_MODE
        and actual_cost == 0
        and est_cost == 0
    )


def _is_leak(model: str, provider: str, actual_cost: float | None = None,
             est_cost: float | None = None, billing_mode: str | None = None,
             base_url: str | None = None,
             google_url_kind: str | None = None) -> bool:
    """True para id pago fora da allowlist (candidato a cobranca indevida).

    FAIL-CLOSED em provider desconhecido (finding P2 do review do PR #6446):
    a versao anterior tratava billing_provider NULL/vazio como "nao cobra" —
    o oposto do proposito do detector. Agora provider ausente so escapa se o
    MODELO em si for comprovadamente gratuito/local; caso contrario, flag.

    `billing_mode` (#16214): com provider openai-codex, "subscription_included"
    e os dois custos conhecidos e 0, a linha e de assinatura qualquer que seja
    o id (ver `_is_subscription_route`).

    Para FREE_ROUTER_MODELS, `actual_cost`/`est_cost` (#15400) decidem sozinhos:
    roteador gratuito com max(real, estimado) > 0 cobrou de fato e e
    vazamento; com ambos 0, nao. Sem custo informado (`actual_cost=None`)
    segue FAIL-CLOSED como o resto: quem nao sabe o custo nao pode afirmar
    que o roteador foi gratuito.
    """
    if not model:
        return False
    if model in FREE_ROUTER_MODELS:
        if actual_cost is None:
            return True
        return max(actual_cost or 0, est_cost or 0) > 0
    if model.endswith(":free") or model in PAID_ALLOWLIST or model in SUBSCRIPTION_ROUTE_MODELS:
        return False
    if _is_subscription_route(provider, billing_mode, actual_cost, est_cost):
        return False
    if _is_codex_auxiliary_route(provider, base_url, actual_cost, est_cost):
        return False
    if _is_google_route(provider, google_url_kind):  # #17031: com ou sem custo
        return False
    # stealth/* rodou gratuito durante a janela de preview (ox-alpha, ate
    # 26/08/2026). Sem sufixo :free, mas nunca cobrou.
    if model.startswith("stealth/"):
        return False
    prov = (provider or "").lower()
    if prov in FREE_PROVIDERS:
        return False
    if prov in BILLABLE_PROVIDERS:
        return True
    # Provider ausente/desconhecido: suspeito por default, a menos que o id
    # do modelo seja claramente local.
    return not any(h in model for h in LOCAL_MODEL_HINTS)


# #15493: custo real agregado SEM COALESCE. `SUM()` do SQL ignora NULL, entao
# um grupo com uma linha sem custo e outra com custo 0 somaria 0 e esconderia
# a linha sem custo. Aqui o grupo inteiro vira NULL se QUALQUER linha nao tem
# `actual_cost_usd` — e esse None chega cru ao `_is_leak`, que e fail-closed
# para o roteador gratuito (FREE_ROUTER_MODELS). Antes, `SUM(COALESCE(..., 0))`
# + `actual or 0` no chamador transformavam "custo desconhecido" em "custo 0"
# e o ramo `actual_cost is None` do `_is_leak` nunca era exercitado.
#
# #15497: esse valor fail-closed serve SO ao `_is_leak`. Para exibicao e
# totais (`custo_real`, total "real" do relatorio) vale KNOWN_COST_SQL, a soma
# dos custos conhecidos: com o fail-closed, um grupo com 0,80 cobrado + uma
# linha sem custo exibia $0 e sumia do total, subnotificando o gasto.
ACTUAL_COST_SQL = (
    "CASE WHEN COUNT(u.actual_cost_usd) = COUNT(*) "
    "THEN SUM(u.actual_cost_usd) END"
)
KNOWN_COST_SQL = "SUM(u.actual_cost_usd)"


# #16214: `billing_mode` do grupo, para o `_is_subscription_route`. So vale se
# TODAS as linhas do grupo sao "subscription_included" e tem estimado conhecido
# (o real ja e coberto pelo ACTUAL_COST_SQL); grupo misto vira NULL e segue a
# regra por id, sem deixar uma linha de assinatura esconder outra rota.
def _billing_mode_sql(con: sqlite3.Connection) -> str:
    columns = {r[1] for r in con.execute("PRAGMA table_info(session_model_usage)")}
    if "billing_mode" not in columns:  # esquema antigo: sem isencao por rota
        return "NULL"
    return (
        f"CASE WHEN SUM(COALESCE(u.billing_mode, '') = '{SUBSCRIPTION_BILLING_MODE}') = COUNT(*) "
        "AND COUNT(u.estimated_cost_usd) = COUNT(*) "
        f"THEN '{SUBSCRIPTION_BILLING_MODE}' END"
    )


# #17031: base_url do grupo para o `_is_codex_auxiliary_route`. Vale so se
# TODAS as linhas sao do backend do Codex e tem estimado conhecido.
def _codex_base_url_sql(con: sqlite3.Connection) -> str:
    columns = {r[1] for r in con.execute("PRAGMA table_info(session_model_usage)")}
    if "billing_base_url" not in columns:
        return "NULL"
    return (
        f"CASE WHEN SUM(RTRIM(COALESCE(u.billing_base_url, ''), '/') = '{CODEX_BACKEND_BASE_URL}') = COUNT(*) "
        "AND COUNT(u.estimated_cost_usd) = COUNT(*) "
        f"THEN '{CODEX_BACKEND_BASE_URL}' END"
    )


# #17031: classe de endpoint do grupo para o `_is_google_route`. Grupo com
# linhas misturadas vira "other" (fail-closed).
def _google_url_kind_sql(con: sqlite3.Connection) -> str:
    columns = {r[1] for r in con.execute("PRAGMA table_info(session_model_usage)")}
    if "billing_base_url" not in columns:
        return "'empty'"
    url = "COALESCE(u.billing_base_url, '')"
    return (
        f"CASE WHEN SUM({url} LIKE '{GOOGLE_BASE_URL_PREFIX}%') = COUNT(*) THEN 'google' "
        f"WHEN SUM({url} = '') = COUNT(*) THEN 'empty' ELSE 'other' END"
    )


def collect(days: int) -> list[dict]:
    cutoff = (dt.datetime.now() - dt.timedelta(days=days)).timestamp()
    con = _connect()
    rows = con.execute(
        f"""
        SELECT date(u.first_seen, 'unixepoch', 'localtime') AS dia,
               u.model,
               u.billing_provider,
               SUM(u.api_call_count),
               SUM(u.input_tokens),
               SUM(u.output_tokens),
               {KNOWN_COST_SQL},
               {ACTUAL_COST_SQL},
               SUM(u.estimated_cost_usd),
               {_billing_mode_sql(con)},
               {_codex_base_url_sql(con)},
               {_google_url_kind_sql(con)}
          FROM session_model_usage u
         WHERE u.first_seen > ?
         GROUP BY dia, u.model, u.billing_provider
         ORDER BY dia DESC, 9 DESC, 4 DESC
        """,
        (cutoff,),
    ).fetchall()
    con.close()

    out = []
    for dia, model, prov, calls, tin, tout, known, actual, est, mode, base_url, gkind in rows:
        model = model or "?"
        out.append(
            {
                "dia": dia,
                "modelo": model,
                "provider": prov or "?",
                "chamadas": calls or 0,
                "tokens_in": tin or 0,
                "tokens_out": tout or 0,
                # #15497: custos conhecidos do grupo, mesmo com linha sem custo.
                "custo_real": round(known or 0, 6),
                "custo_estimado": round(est or 0, 6),
                # #15493: custo cru — None (custo nao informado) tem de chegar
                # ao _is_leak para o fail-closed do roteador gratuito valer.
                "vazamento_pago": _is_leak(model, prov or "", actual, est, mode, base_url, gkind),
                "rota_google": _is_google_route(prov, gkind),
            }
        )
    return out


def collect_tick_composition(days: int) -> list[dict]:
    """Composicao de modelo POR TICK do job `continuo` (#6912).

    Motivacao: `collect()` agrupa por `(dia, model, provider)` — isso ESCONDE
    qual tick/sessao especifico rodou em qual modelo. Uma sessao inteira que
    degradou pro fallback local (qwen) some dentro da media do dia junto com
    dezenas de outras sessoes/jobs que rodaram normal no primario — o sintoma
    "silencioso" que o #6708 documentou no topo do arquivo, so que na camada
    de TICK em vez de cobranca.

    `session_id` do continuo e prefixado com o proprio job id do cron do
    Hermes — agrupa por essa coluna diretamente, sem JOIN com `sessions`
    (mesma licao do #6880: nao reintroduzir uma dependencia que ja se
    provou artefato).

    #6963: o formato REAL gravado em `session_model_usage` e
    `cron_{JOB_ID}_<data>_<hora>` (UNDERSCORE, sem prefixo `hermes-`) —
    ex. `cron_5d791ef6fc2c_20260901_170808`. O padrao anterior usado aqui,
    `hermes-cron-{JOB_ID}-%`, casava **ZERO** linhas: medido no banco de
    producao em 01/09, 0 linhas contra 238 do formato real. Ou seja, esta
    funcao SEMPRE devolveu `[]` e o detector de degradacao silenciosa do
    #6912 nunca teve como disparar. O teste nao pegou porque seedava a
    fixture com o mesmo padrao errado da implementacao — codificou a
    suposicao em vez da realidade do banco.

    Os DOIS padroes sao aceitos de proposito: o real (`cron_..._%`) e o
    hifenizado (`hermes-cron-...-%`), por precaucao. **O hifenizado NUNCA
    foi confirmado nesta tabela** — achado do review da PR #6966: o formato
    com hifens que aparece no repo e o `sessionId` do `session-registry.ts`
    (claims em `data/sessions/*.json`), um namespace DIFERENTE do
    `session_id` que o Hermes grava em `session_model_usage`. A medicao de
    0 linhas e compativel tanto com "ja existiu e parou" quanto com "nunca
    existiu aqui", e nao ha evidencia de qual das duas. Fica aceito porque
    o `OR` e defensivo e sem custo (nenhuma sessao alheia casa qualquer um
    dos dois padroes) — nao porque se saiba que foi usado. Aceitar a menos
    foi exatamente o bug.

    Os `_` do padrao real sao ESCAPADOS: em `LIKE` do SQL, `_` e curinga de
    UM caractere, entao `cron_{id}_%` sem escape tambem casaria
    `cronX{id}Y...`. Aqui isso seria overmatch inofensivo (nenhuma outra
    sessao tem essa forma), mas deixar o curinga implicito num padrao que
    parece literal e a semente da proxima leitura errada — e foi
    exatamente uma leitura errada de formato que originou este bug.
    """
    cutoff = (dt.datetime.now() - dt.timedelta(days=days)).timestamp()
    con = _connect()
    like_underscore = f"cron\\_{CONTINUO_JOB_ID}\\_%"
    like_hyphen = f"hermes-cron-{CONTINUO_JOB_ID}-%"
    rows = con.execute(
        f"""
        SELECT u.session_id,
               MIN(date(u.first_seen, 'unixepoch', 'localtime')) AS dia,
               u.model,
               SUM(u.api_call_count),
               {ACTUAL_COST_SQL},
               SUM(u.estimated_cost_usd),
               CASE WHEN SUM(COALESCE(u.billing_provider, '') = '{SUBSCRIPTION_ROUTE_PROVIDER}') = COUNT(*)
                    THEN '{SUBSCRIPTION_ROUTE_PROVIDER}' END,
               {_billing_mode_sql(con)},
               CASE WHEN SUM(COALESCE(u.billing_provider, '') = '{AUXILIARY_PROVIDER}') = COUNT(*)
                    THEN {_codex_base_url_sql(con)} END,
               CASE WHEN MIN(COALESCE(u.billing_provider, '')) = MAX(COALESCE(u.billing_provider, ''))
                    THEN MIN(u.billing_provider) END,
               {_google_url_kind_sql(con)}
          FROM session_model_usage u
         WHERE u.first_seen > ?
           AND (u.session_id LIKE ? ESCAPE '\\' OR u.session_id LIKE ?)
         GROUP BY u.session_id, u.model
         ORDER BY dia ASC, u.session_id ASC
        """,
        (cutoff, like_underscore, like_hyphen),
    ).fetchall()
    con.close()

    ticks: dict[str, dict] = {}
    for session_id, dia, model, calls, actual, est, prov, mode, aux_url, only_prov, gkind in rows:
        model = model or "?"
        calls = calls or 0
        t = ticks.setdefault(
            session_id,
            {"session_id": session_id, "dia": dia, "primary_calls": 0,
             "local_fallback_calls": 0, "paid_fallback_calls": 0,
             "other_calls": 0, "total_calls": 0},
        )
        t["total_calls"] += calls
        if model in CONTINUO_PRIMARY_MODEL_IDS:
            t["primary_calls"] += calls
        elif CONTINUO_LOCAL_FALLBACK_HINT in model:
            t["local_fallback_calls"] += calls
        elif (not _is_subscription_route(prov, mode, actual, est)  # #16214
              and not _is_codex_auxiliary_route(AUXILIARY_PROVIDER, aux_url, actual, est)  # #17031
              and not _is_google_route(only_prov, gkind)  # #17031
              and _is_leak(model, "", actual, est)):  # #15493: custo cru, sem `or 0`
            # #10431: provider vazio = fail-closed do _is_leak (pago, a menos
            # que :free/stealth/rota de assinatura/hint de modelo local/
            # roteador gratuito sem custo, #15400). O billing_provider so e
            # lido para a rota de assinatura (#16214).
            t["paid_fallback_calls"] += calls
        else:
            t["other_calls"] += calls

    out = []
    for t in ticks.values():
        total = t["total_calls"] or 1
        out.append(
            {
                **t,
                "primary_pct": round(100 * t["primary_calls"] / total, 1),
                "local_fallback_pct": round(100 * t["local_fallback_calls"] / total, 1),
                "paid_fallback_pct": round(100 * t["paid_fallback_calls"] / total, 1),
                # degraded = QUALQUER chamada no fallback local — sem limiar,
                # a mera presenca ja prova que o primario falhou naquele
                # tick (o limiar de alarme fica pra depois, quando houver
                # linha de base medida — ver #6912).
                "degraded": t["local_fallback_calls"] > 0,
            }
        )
    out.sort(key=lambda r: (r["dia"], r["session_id"]))
    return out


def render(rows: list[dict], days: int) -> None:
    if not rows:
        print(f"Nenhum uso registrado nos ultimos {days} dias.")
        return

    print(f"=== Uso por modelo — ultimos {days} dias ===\n")
    print(f"{'dia':11} {'modelo':40} {'calls':>6} {'in':>9} {'out':>8} "
          f"{'real':>9} {'est':>9}")
    print("-" * 96)

    dia_atual = None
    for r in rows:
        if dia_atual and r["dia"] != dia_atual:
            print()
        dia_atual = r["dia"]
        flag = "  <-- PAGO FORA DA ALLOWLIST" if r["vazamento_pago"] else ""
        if r.get("rota_google"):
            flag = "  [Google]" + ("  <-- CUSTO REAL > 0" if r["custo_real"] > 0 else "")
        print(
            f"{r['dia']:11} {r['modelo'][:40]:40} {r['chamadas']:>6} "
            f"{r['tokens_in']:>9} {r['tokens_out']:>8} "
            f"${r['custo_real']:>8.4f} ${r['custo_estimado']:>8.4f}{flag}"
        )

    real = sum(r["custo_real"] for r in rows)
    est = sum(r["custo_estimado"] for r in rows)
    print("-" * 96)
    print(f"TOTAL  real=${real:.4f}  estimado=${est:.4f}"
          f"  ({real / days:.4f}/dia real)")

    local = sum(r["chamadas"] for r in rows if r["provider"] == "custom"
                or "qwen" in r["modelo"])
    total_calls = sum(r["chamadas"] for r in rows) or 1
    pct = 100 * local / total_calls
    print(f"Chamadas no modelo LOCAL: {local}/{total_calls} ({pct:.1f}%)"
          f"{'   <-- degradacao alta, checar balde free' if pct > 40 else ''}")

    google = [r for r in rows if r.get("rota_google")]
    if google:
        g_real = sum(r["custo_real"] for r in google)
        g_est = sum(r["custo_estimado"] for r in google)
        marca = "!! CUSTO REAL NA " if g_real > 0 else ""
        print(f"\n{marca}Rota Google (uso intencional, #17031): "
              f"real ${g_real:.6f}  estimado ${g_est:.6f}")
        print("   'real' e o que o Hermes gravou, nao a fatura do Google.")

    leaks = [r for r in rows if r["vazamento_pago"]]
    if leaks:
        print(f"\n!! {len(leaks)} linha(s) cobradas em id PAGO fora da "
              f"allowlist — total est ${sum(x['custo_estimado'] for x in leaks):.4f}"
              f" / real ${sum(x['custo_real'] for x in leaks):.4f}")
        for r in leaks:
            print(f"   {r['dia']}  {r['modelo']}  est ${r['custo_estimado']:.4f}"
                  f"  real ${r['custo_real']:.4f}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--days", type=int, default=7, help="janela em dias (default 7)")
    ap.add_argument("--json", action="store_true", help="saida JSON")
    ap.add_argument("--tick-composition", action="store_true",
                     help="composicao de modelo por TICK do job continuo (#6912), em vez do relatorio por dia/modelo")
    args = ap.parse_args()

    if args.tick_composition:
        rows = collect_tick_composition(args.days)
        if args.json:
            print(json.dumps(rows, indent=2, ensure_ascii=False))
        else:
            if not rows:
                print(f"Nenhum tick do continuo registrado nos ultimos {args.days} dias.")
            for r in rows:
                flag = "  <-- DEGRADADO (usou fallback local)" if r["degraded"] else ""
                print(f"{r['dia']:11} {r['session_id']:40} "
                      f"primario={r['primary_pct']:5.1f}%  local={r['local_fallback_pct']:5.1f}%  "
                      f"pago={r['paid_fallback_pct']:5.1f}%{flag}")
        return

    rows = collect(args.days)
    if args.json:
        print(json.dumps(rows, indent=2, ensure_ascii=False))
    else:
        render(rows, args.days)


if __name__ == "__main__":
    main()
