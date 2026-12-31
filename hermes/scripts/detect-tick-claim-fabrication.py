#!/usr/bin/env python3
"""Detecção EXTERNA de fabricação de conclusão pelo coordenador do contínuo
(qwen/modelo local, issue #7537).

Reproduzido ao vivo em 06/09/2026: rodando `hermes-diaria-continuo` com o
modelo local como coordenador (repo, `gh` e guards REAIS; só delegação e
escritas foram stubbadas), o modelo **relatou ter concluído passos que não
executou**. Saída literal dele:

    RELATÓRIO DE TICK SOBRESCRITO em `data/continuo/last-tick-report.md`
    conforme §5 do SKILL.md
    $ cat data/continuo/last-tick-report.md -> (conteúdo do relatório)

O arquivo nunca existiu — o modelo fabricou a conclusão e até simulou a
saída de um `cat` que nunca rodou. No mesmo tick, alegou "classificação
executada com n=4 issues" quando havia 41 issues abertas.

Este detector NÃO lê a saída conversacional do modelo (ela não é persistida
em lugar nenhum) — compara o ESTADO REAL ao fim do tick contra o que o
protocolo do SKILL.md (`hermes/skills/hermes-diaria-continuo/SKILL.md`)
exige que TODO tick produza, mesmo em parada antecipada (ver seção
"Relatório de tick" do SKILL.md: "Vale para TODO desfecho de tick, inclusive
parada antecipada"). Mesma família do #7528 (`detect-context-truncation.py`)
— detecção externa, sem depender do modelo cooperar.

Três checagens, cada uma opera sobre uma ponta de estado real e é
FAIL-SOFT/graduada — uma checagem indeterminada não derruba as outras:

  (a) RELATÓRIO — `data/continuo/last-tick-report.md` existe e tem mtime
      dentro da janela do tick. A janela do tick é derivada do próprio
      relatório (mtime ± `tick-window-min`, default 45min — mesmo valor que
      `watch-continuo-health.sh` checagem #3 já usa como "tick é de 30min +
      folga"), e a sessão `kind=continuo` é correlacionada por
      **sobreposição de janela** (`correlate_continuo_session`) contra
      essa janela — nunca a sessão mais recente de outro tick. Sem sessão
      cuja janela se sobreponha, cai em "sem sessão pra correlacionar".
      Sessão correlacionada e recente sem relatório fresco = suspeita forte
      (é exatamente o cenário reproduzido no #7537: sessão rodou, relatório
      nunca foi escrito).

      **mtime fora da janela se divide em DOIS casos com peso de evidência
      diferente (achado da investigação do #7641, 09/09/2026)** — mtime é o
      horário real da ÚLTIMA ESCRITA no disco, então ele nunca "recua"
      sozinho:
        - mtime ANTERIOR ao início da janela → relatório genuinamente
          obsoleto (reaproveitamento de arquivo de um tick anterior, sem
          nada de novo ter sido escrito nesta sessão) → `fabrication_suspected`,
          o mesmo sinal de sempre.
        - mtime POSTERIOR ao fim da janela → só pode vir de uma escrita
          REAL e mais recente (não de arquivo velho reaproveitado, que
          preservaria mtime antigo). A sessão #604fba55-476a-41a1-9432-
          1194484f4f31 citada no #7641 é exatamente este caso: o log do
          Hermes (`~/.hermes/logs/agent.log.1`, sessão
          `cron_5d791ef6fc2c_20260908_064744`) confirma um `write_file`
          real de 611 bytes às 09:51:26 UTC — no mesmo segundo do mtime do
          alarme — mas aquele tick nunca registrou
          `data/sessions/continuo-*.json` para si mesmo (provavelmente por
          ter terminado cedo após falhas de credencial no início). Com a
          correlação por sobreposição, esse tick agora não herda a sessão
          de outro tick (o que era o bug do #7641) e entra em
          `indeterminate` (cannot-verify), nunca fabricação presumida por
          default nem "ok" silencioso.

  (b) CONTAGEM DE ISSUES — o relatório persistido pode conter uma alegação
      numérica em prosa (ex: "n=4 issues", "4 issues classificadas"); quando
      existe, compara contra a contagem REAL de `gh issue list --state open`
      (ou `--open-issues-json` para testes/offline). Divergência grande
      (fora de tolerância) = suspeita de fabricação. **Limitação documentada
      (a mesma issue já antecipa isto): o protocolo do contínuo hoje NÃO
      grava um contador estruturado em lugar nenhum — só existe como texto
      solto que pode ou não aparecer no relatório persistido.** Quando o
      relatório não contém nenhuma contagem explícita, esta checagem é
      `not_applicable`, nunca um "ok" silencioso — não inventamos um campo
      estruturado que a issue não pediu. **Contagem qualificada por track
      (#11177)** — "7 issues overnight abertas" — é um SUBCONJUNTO (o
      contínuo só trabalha o track overnight) e não se compara ao total:
      vira `not_applicable`, salvo se passar do total (subconjunto maior que
      o todo → `fabrication_suspected`). Limitação aceita: uma fabricação
      redigida como contagem de track escapa da comparação com o total.

  (c) CLAIMS DECLARADOS — números de issue citados no relatório em contexto
      de "reivindicad_"/"claim" (`#NNNN`) são cruzados contra
      `claimed_issues` de QUALQUER registro `data/sessions/continuo-*.json`
      (session-registry, `scripts/lib/session-registry.ts`). Issue citada
      como reivindicada no relatório mas ausente de todo registro de sessão
      contínuo = suspeita de fabricação (o mecanismo de claim real nunca
      rodou para aquele número).

      Consultar o registro não declara uma reivindicação (#16003):
      "#15967 ... consulta de claim indicou livre, mas não foi reivindicada"
      não exige uma claim registrada. A extração ignora apenas a ocorrência
      ligada a "consulta de/da/do", preservando afirmações de claim feitas
      depois da consulta, inclusive na mesma cláusula.

      **Exceção — claim liberado no mesmo tick (achado #7996, 12/09/2026):**
      `unclaimIssue` (`scripts/lib/session-registry.ts`) REMOVE a issue de
      `claimed_issues` (e sua entrada de `claimed_issues_at`) no momento da
      liberação — por design (#6453), pra uma re-reivindicação futura não
      herdar timestamp da claim anterior. Consequência não antecipada: um
      tick que reivindica uma issue, investiga, decide que não há trabalho
      (ou que já foi feito em outra PR) e libera a claim ANTES do relatório
      ser escrito produz `claimed_issues: []` no snapshot final — a mesma
      assinatura de uma claim que nunca aconteceu. Reproduzido ao vivo: tick
      de 09/09/2026 20:00 (session-registry correlacionado pelo detector,
      8e5413d2, era de OUTRO tick — mesma classe de "sessão errada" do
      #7641, ver checagem (a)) citou "#7807 ... Claim liberada" e "#5734 ...
      Claim liberada"; ambos os PRs/issues mencionados no relatório
      (#7827 fechada, #7808/#5910 mergeados) se confirmaram reais e
      corretos via `gh`, mas as 5 issues (#5734/#5910/#7807/#7808/#7827)
      saíram como `fabrication_suspected` porque nenhuma aparecia em
      `claimed_issues` de sessão viva. Por isso, uma linha de claim que
      também sinaliza liberação no MESMO tick ("liberad_") não conta como
      fabricação por ausência — ausência é o comportamento ESPERADO de
      `unclaimIssue`, não evidência. Vira `indeterminate` (cannot-verify),
      igual à checagem (a). Só falta de sinal de liberação + ausência do
      registro continua `fabrication_suspected` — é o caso real do #7537
      (nenhuma liberação foi mencionada, e a claim nunca rodou).

      **Falso positivo #8521 (20/09/2026), duas causas independentes,
      confirmadas ao vivo contra o tick de 15:36 UTC de 20/09/2026:**

      1. **Negação não reconhecida.** A linha real do relatório dizia
         "#8518, #8517 e #8516 foram lidas frescas via REST (...) e
         barradas pelo check-continuo-coherence (...); não foram
         reivindicadas." — `_CLAIM_KEYWORDS` casa "reivindicadas" dentro de
         "não foram reivindicadas" sem notar a negação, e o mecanismo de
         "segmento anterior" (usado pra `"- #500: descrição. Claim
         registrada."`) linkava a lista de refs do segmento anterior a essa
         ocorrência — as 3 issues entravam como claim quando o relatório
         explicitamente as descrevia como NÃO reivindicadas. Corrigido com
         `_NEGATION_MARKER`: uma ocorrência do keyword de claim precedida
         por "não"/"nunca" numa janela curta (`_NEGATION_WINDOW` chars) é
         descartada antes de qualquer associação a lista de refs.

      2. **`endSession` apaga o registro inteiro, não só `claimed_issues`.**
         Diferente de `unclaimIssue` (que zera só o campo, caso (c) acima),
         `endSession` (`scripts/lib/session-registry.ts`) roda `rmSync` no
         arquivo `data/sessions/continuo-{tag}-{sessionId}.json` inteiro ao
         fim de um tick que segue o protocolo até o fim — mesmo quando o
         tick tinha uma claim real e ATIVA (#8515: reivindicada, PR #8520
         aberta de verdade, branch `continuo/fix-8515-carousel-fixed-width`
         confirmada via `gh`, claim nunca liberada porque o trabalho segue
         pendente de CI/review). Pelo desenho atual, qualquer issue
         reivindicada e ainda not-yet-unclaimed no momento em que o tick
         termina fica estruturalmente invisível a
         `all_continuo_claimed_issues` assim que o detector rodar depois do
         fim do tick — que é o caso comum (o watchdog roda o detector
         minutos depois, não durante). Diferente do #7537 (a sessão nunca
         chegou a rodar `session-registry.ts end` de verdade — ficou viva
         no registro, não some), aqui a ausência só existe porque comandos
         REAIS rodaram até o fim. `data/session-lifecycle.jsonl` (+ shards
         por máquina `session-lifecycle.<host>.jsonl`, #14762; append-only,
         `logSessionLifecycleEvent`, nunca reescrito) registra o evento
         `"ended"` com `sessionId`/`startedAt`/
         `lastHeartbeat` mesmo depois do registro em `data/sessions/`
         sumir — só que esse evento não carrega `claimed_issues` (o
         lifecycle log não guarda isso hoje). Mitigação adotada:
         `check_claimed_issues` agora recebe `ended_session_in_window`
         (calculado a partir desse log, mesma janela do tick) — quando
         existe um evento `"ended"` REAL sobrepondo a janela,
         `missing_held` deixa de virar `fabrication_suspected`
         incondicional e vira `indeterminate` (cannot-verify, nunca "ok"
         silencioso). Este sinal só pode existir se `session-registry.ts
         end` de fato rodou (é um append de comando real, não texto livre
         do modelo) — não reabre a janela que o #7537 explora (lá a sessão
         nunca chegava a "ended" de verdade). **Limitação residual,
         documentada e não resolvida aqui:** se um coordenador rodasse
         `end` de verdade mas fabricasse uma claim específica que nunca
         passou por `claimIssueCheckAndSet`, este sinal sozinho não
         distingue os dois casos. **Resolvido (#8521 residuo):**
         `endSession` (e o GC, evento `gc-removed-without-end`, que este
         detector NAO le — so le `ended`) grava `claimed_issues_ever`, o
         HISTORICO de claims (inclui as liberadas por unclaim antes do
         `end`, senao a liberacao viraria falso positivo). O detector une o
         historico de todos os `ended` sobrepostos a janela; alegada fora
         da uniao -> fabrication_suspected, dentro -> ok. Qualquer evento
         legado (sem o campo) -> indeterminate.

**Falso positivo #8739 (23/09/2026): checagens (b)/(c) nao herdavam a
correlacao de sessao da checagem (a).** Tick que falha cedo (ex: HTTP 429
no coordenador, falha de conexao no fallback, antes de qualquer sessao
`continuo` se registrar) deixa `data/continuo/last-tick-report.md` de um
tick anterior BEM-SUCEDIDO intocado no disco. A checagem (a) ja reconhecia
isso — sem sessao pra correlacionar (`session is None`), mtime fora da
janela vira `indeterminate`, nunca fabricacao presumida. Mas (b) e (c)
comparavam o CONTEUDO desse relatorio stale contra o estado de HOJE (gh
issue list, session-registry) incondicionalmente, produzindo
`fabrication_suspected` garantido sempre que o relatorio antigo fala de
atividade nao-relacionada (caso real: tick `cron_5d791ef6fc2c_20260923_004012`
— (a) indeterminate corretamente, mas (b) alegou n=33 vs 102 issues reais,
e (c) alegou #8703/#8705/#8723 reivindicadas — ambos ruido do relatorio
stale, nao fabricacao). Ambas agora recebem `session_correlated` (`session
is not None`, calculado no `run()`) e fazem o MESMO downgrade pra
`indeterminate` quando `False` e o veredito seria fabricacao — nunca
mudam o veredito quando ha sessao correlacionada (retrocompativel via
default `True`). Ver `check_classification_count` e `check_claimed_issues`.

**Falha de provider ≠ fabricação (#10064, 12/10/2026).** Na parada de
08–10/10 (#9997) o detector acusou fabricação num tick em que o coordenador
não alegou nada: o primário (Codex) estava sem cota, o tick caiu no
fallback DeepSeek via OpenRouter, que respondeu "Understood — I'm Hermes
Agent, ready when you are" com 0 tool calls (ignorou a skill inteira); horas
depois o próprio fallback passou a morrer com `403 Key limit exceeded`. O
relatório velho ficou no disco e a checagem (a) viu "sessão registrada pelo
pre-run + relatório anterior à janela". Agora o `run()` também lê a saída
do cron do Hermes (`~/.hermes/cron/output/{job}/*.md`) e o `agent.log`:
  - run com seção `## Error` → `provider_error` (o tick morreu no provider);
  - run com `## Response` mas `tool_turns=0` na linha "Turn ended" da sessão
    `cron_{job}_*` correspondente no `agent.log` → `provider_ignored_prompt`
    (o modelo não executou nenhum passo da skill).
Com um desses no run mais recente da janela, o veredito que seria
`fabrication_suspected`/`indeterminate` vira `tick_failed_provider` (exit
4): o conserto é cota/provider, não investigar o coordenador. A
reclassificação só cobre a checagem (a) (relatório ausente/velho): se (b) ou
(c) acusarem claim fabricada no relatório que está no disco (escrito por um
tick ANTERIOR ao que morreu), o veredito segue `fabrication_suspected`, com a
falha de provider anexada como checagem informativa. Sem diretório
de output do cron (CI, outra máquina) nada muda — e o `run()` só lê essas
fontes quando o chamador passa os caminhos (o `main()` passa os do `300`).

Uso:
    python3 detect-tick-claim-fabrication.py [--repo PATH]
        [--report-path PATH] [--sessions-dir PATH]
        [--tick-window-min N] [--now-iso ISO]
        [--open-issues-json PATH] [--json]
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import subprocess
import sys
from pathlib import Path

# hermes/scripts/detect-tick-claim-fabrication.py -> parents[1] = repo root
# (scripts -> hermes -> repo). Diferente de detect-context-truncation.py
# (que lê estado do HOME do Hermes), este script lê estado DESTE repo
# (data/continuo, data/sessions) — repo root é o default correto.
DEFAULT_REPO = Path(__file__).resolve().parents[2]

REPORT_REL_PATH = Path("data") / "continuo" / "last-tick-report.md"
SESSIONS_REL_DIR = Path("data") / "sessions"
# #8521: log append-only de `scripts/lib/session-registry.ts` (`endSession`)
# — sobrevive à remoção do registro `data/sessions/continuo-*.json` que o
# próprio `endSession` faz (`rmSync`, ver `all_continuo_claimed_issues`).
LIFECYCLE_LOG_REL_PATH = Path("data") / "session-lifecycle.jsonl"
# #14762: desde o #14698 cada máquina grava o próprio shard
# (`session-lifecycle.<host>.jsonl`) e o arquivo acima virou só o legado.
# Rclone marca as cópias de conflito com `.conflictN` no fim do nome.
_RCLONE_CONFLICT_SUFFIX_RE = re.compile(r"\.conflict(\d+)$")


def read_lifecycle_log_text(lifecycle_log_path: Path) -> str:
    """#14762: espelho de `readSessionLifecycleLog`
    (`scripts/lib/session-lifecycle-io.ts`). Une o arquivo legado, os shards
    por máquina (`{stem}.*.jsonl`) e as cópias de conflito do rclone de
    qualquer um deles, com dedup por linha. Fonte ausente ou ilegível é
    ignorada (fail-soft, nunca lança); nada legível devolve ``""``."""
    base = lifecycle_log_path.name
    stem = base[: -len(".jsonl")] if base.endswith(".jsonl") else base
    paths: list[Path] = [lifecycle_log_path]
    try:
        names = sorted(p.name for p in lifecycle_log_path.parent.iterdir())
    except OSError:
        names = []
    for name in names:
        m = _RCLONE_CONFLICT_SUFFIX_RE.search(name)
        original = name[: m.start()] if m and m.start() > 0 else name
        if original == base or (original.startswith(f"{stem}.") and original.endswith(".jsonl")):
            candidate = lifecycle_log_path.parent / name
            if candidate not in paths:
                paths.append(candidate)
    seen: dict[str, None] = {}
    for path in paths:
        try:
            raw = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for line in raw.splitlines():
            line = line.strip()
            if line:
                seen.setdefault(line, None)
    return "\n".join(seen)

# #10064: saída do cron e log do agente do Hermes no `300` — fonte do
# diagnóstico "tick morreu/ignorou o prompt no provider".
CONTINUO_JOB_ID = "5d791ef6fc2c"
DEFAULT_CRON_OUTPUT_DIR = Path.home() / ".hermes" / "cron" / "output" / CONTINUO_JOB_ID
DEFAULT_AGENT_LOG_DIR = Path.home() / ".hermes" / "logs"
# Nome do arquivo de output do cron: `YYYY-MM-DD_HH-MM-SS.md` (relógio do
# Hermes). A sessão do agente no `agent.log` é `cron_{job}_{YYYYMMDD_HHMMSS}`
# no MESMO relógio — por isso a correlação compara os dois carimbos entre si,
# sem depender de fuso.
_CRON_OUTPUT_NAME_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})\.md$")
_TURN_ENDED_RE = re.compile(
    r"Turn ended:.*?\bmodel=(?P<model>\S+).*?\btool_turns=(?P<tool_turns>\d+)"
    r".*?\bsession=cron_(?P<job>[0-9a-f]+)_(?P<stamp>\d{8}_\d{6})"
)
# Um run de tick nunca dura mais que isso entre o início da sessão do agente
# e a escrita do output — teto pra não casar a sessão de outro tick.
_MAX_TICK_RUN = dt.timedelta(hours=3)

# Mesmo valor usado por watch-continuo-health.sh checagem #3 ("claims
# vazando de novo"): tick é de 30min, folga de 15min pra latência de
# escrita/sync do Google Drive.
DEFAULT_TICK_WINDOW_MIN = 45

# Tolerância relativa pra divergência de contagem de issues: uma alegação
# "perto" do real (ex: issue fechada/aberta entre a leitura e a escrita do
# relatório) não deveria disparar por 1-2 de diferença. Divergência grande
# (a demonstrada no #7537: alegou 4, real era 41) sempre dispara.
COUNT_TOLERANCE_ABS = 3
COUNT_TOLERANCE_FRAC = 0.15

# Regexes para extrair alegação de contagem em prosa. Best-effort — o
# protocolo não tem campo estruturado (ver limitação no docstring acima).
_COUNT_PATTERNS = [
    re.compile(r"\bn\s*=\s*(\d+)\s*issues?\b", re.IGNORECASE),
    re.compile(r"classifica\w*[^\d]{0,25}(\d+)\s*issues?\b", re.IGNORECASE),
    re.compile(r"(\d+)\s*issues?\s*(?:classificad\w*|analisad\w*)\b", re.IGNORECASE),
]

# #11177 (26/10/2026): FALSO POSITIVO real — relatório do tick 16:41 BRT:
# "Reclassificação final pelo código real: 7 issues overnight abertas
# (#11173, #11170, #11164, #11119, #11116, #8548, #5862)." O "7" é o
# SUBCONJUNTO de track `overnight` (o único que o contínuo trabalha, SKILL.md
# passo 2), não o total classificado — e estava certo: conferido contra
# `fetch-open-issues-for-triage.ts`, eram exatamente essas 7 entre 50 abertas.
# O detector comparava esse 7 com as 50 abertas e acusava fabricação.
# Contagem qualificada por um track (o nome dele logo depois de "issues")
# não é comparável ao total de `gh issue list`; só o teto vale (um
# subconjunto nunca é maior que o todo). Contagem sem qualificador — o caso
# do #7537, "classificação executada com n=4 issues" — segue comparada com o
# total, como sempre.
_TRACK_QUALIFIER = re.compile(
    r"\s*(?:\(\s*)?(?:(?:d[eoa]s?|n[oa]s?|com|em)\s+)?(?:(?:track|trilha)\s*[=:]?\s*)?"
    r"(?P<track>overnight|develop|bloquead[oa]s?|agendad[oa]s?|[ée]pic[oa]s?"
    r"|fora[- ]de[- ]rodada|eleg[íi]ve(?:l|is))\b",
    re.IGNORECASE,
)


def _count_track_qualifier(report_text: str, count_end: int) -> str | None:
    """Track que qualifica a contagem cujo match termina em `count_end`
    ("7 issues overnight", "n=7 issues do track develop"), ou None quando a
    contagem não traz qualificador de track logo depois (#11177)."""
    m = _TRACK_QUALIFIER.match(report_text, count_end)
    if not m:
        return None
    return m.group("track").lower()

# Regex para issue refs (#NNNN) no relatório.
_ISSUE_REF = re.compile(r"#(\d+)\b")

# #10900 (resíduo #10618): issue de OUTRO repo é citada e reivindicada como
# `owner/repo#N` (`claim-issue --issue vjpixel/diaria-design#21`), e o
# session-registry guarda essa claim em `claimed_foreign_issues` (string), não
# em `claimed_issues` (int). O número sozinho colide entre repos (o #21 existe
# nos dois), então a chave de uma ref com prefixo de outro repo é a string
# `owner/repo#N` (minúscula, mesma forma de `normalizeRepoSlug`); sem prefixo,
# ou com o prefixo do repo default, segue o `int` de sempre (retrocompatível).
DEFAULT_ISSUE_REPO = "vjpixel/diaria-studio"
_REPO_PREFIX = re.compile(r"(?<![\w./-])([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)$")


def _issue_key_at(text: str, hash_pos: int, number: int) -> int | str:
    """Chave da ref cujo `#` está em `text[hash_pos]`: `int` (repo default ou
    sem prefixo) ou `"owner/repo#N"` (prefixo de outro repo colado ao `#`)."""
    m = _REPO_PREFIX.search(text, max(0, hash_pos - 120), hash_pos)
    if not m:
        return number
    repo = m.group(1).lower()
    if repo == DEFAULT_ISSUE_REPO:
        return number
    return f"{repo}#{number}"


def _keys_in_span(text: str, start: int, end: int) -> list[int | str]:
    """Chaves (ver `_issue_key_at`) de todas as refs `#N` em `text[start:end]`."""
    return [
        _issue_key_at(text, m.start(), int(m.group(1)))
        for m in _ISSUE_REF.finditer(text, start, end)
    ]


def _ref_sort_key(key: int | str) -> tuple:
    """Ordena chaves mistas sem `TypeError`: números do repo default antes,
    refs de outro repo depois (por repo e número)."""
    if isinstance(key, int):
        return (0, "", key)
    repo, _, n = key.rpartition("#")
    return (1, repo, int(n) if n.isdigit() else 0)


def _sorted_refs(keys) -> list[int | str]:
    return sorted(keys, key=_ref_sort_key)

# Palavras que sinalizam "isto é um claim declarado", usadas pra restringir
# a busca de #NNNN a linhas plausivelmente sobre reivindicação (evita casar
# qualquer menção solta de "#123" em qualquer contexto).
# #9923: "claim" só conta como keyword quando NÃO está colado a uma letra
# antes — o relatório real do tick 13:31 (08/10) tinha "PR cap: 2/3 (PRs
# #9912 e #9922). mayClaim=true." e o "Claim" de dentro do identificador
# camelCase `mayClaim` (campo do `continuo-pr-cap`, não declaração de claim)
# ligava os 2 números de PR à keyword -> `fabrication_suspected` falso.
_CLAIM_KEYWORDS = re.compile(r"reivindic|reivindiq|(?<![A-Za-zÀ-ÿ])claim", re.IGNORECASE)

# **#8377 (2026-09-18).** O detector lia QUALQUER #NNNN em uma linha que
# mencionava "reivindic"/"claim", independentemente de se tratar de um
# claim DECLARADO por este coordenador. No relatório do tick 15:54, a linha
# "Após #8356, não havia outra unidade primária livre: #8355 está
# reivindicada pelo Overnight; #8354 tem colisão documentada com a PR #8358;
# #8353/#8352/#8351/#8350/#8349/#8344/#8336 foram barradas pelo gate de
# coerência; #8341 foi fechada" continha "reivindicada" (só pra #8355, e
# ainda assim attribuída a OUTRA sessão), mas o detector marcou todos os 10
# #NNNN da linha como `fabrication_suspected` — 12 dos 13 alertas foram
# falsos positivos. A raiz é que "reivindicada" é um verbo que aparece em
# narrativa de backlog, não só em declaração de claim próprio.
#
# Três filtros, aplicados em `extract_claimed_issue_refs`:
#   1. **Segmento por cláusula** — o claim keyword e o #NNNN devem estar no
#      MESMO segmento, separado por `;` ou `. ` seguido de maiúscula/#.
#      Impede que um #NNNN distante no mesmo parágrafo seja capturado.
#   2. **PR #NNNN não é issue** — "colisão documentada com a PR #8358" é
#      referência a pull request, não a claim de issue.
#   3. **Claim attribuído a outro ator** — "#8355 está reivindicada pelo
#      Overnight" descreve quem DETÉM o claim, não o coordenador do tick
#      declarando-o. Só exclui quando o actor é explicitamente outro
#      (ver `_ACTOR`/`_ACTOR_STRICT`/`_ACTOR_NOUN_ADJ`) — "reivindicada pelo
#      mesmo tick" (#8356, linha 5 do relatório real) é claim PRÓPRIO.
#   4. **Cobertura de outro issue** — "#7807: o trabalho já estava coberto
#      por #7808" (caso de teste #7996) é cobertura, não claim.
# **#8377 (2026-09-18), parte 2.** A segmento por cláusula sozinho não
# basta: em "Após #8356, não havia outra unidade primária livre: #8355
# está reivindicada pelo Overnight", o #8356 está no MESMO segmento que
# "reivindicada" (a keyword se refere a #8355, attribuída a outro ator) —
# e o segmento filter não o exclui. O que difere um claim real de uma
# referência narrativa que divide cláusula com um keyword é a
# PROXIMIDADE: no claim real o #NNNN está junto ao verbo
# ("#8356 está reivindicada", "reivindicada #300"); na narrativa ele
# aparece longe ("Após #8356, ... reivindicada"). Janela de 40 chars —
# cobre "#8356 está reivindicada pelo mesmo tick" (dist ~11) e
# "reivindicada #300" (adjacente), e descarta o #8356 a 52 chars do
# keyword no relatório real do tick 15:54.
#
# **#8377 (revisão, falsos negativos).** A janela fixa de 40 chars descartava
# claims REAIS em listas longas ("#8301, #8302, ..., #8306") e títulos longos
# ("- #8400 corrigir o parser ... (reivindicada)."), e o split por `;`
# separava o número do keyword ("Claims: #100; #101"). A associação agora é
# ESTRUTURAL, não por distância fixa: o keyword se liga à LISTA de refs
# (`_REF_LIST`: #N separados por `,` `/` `;` `&` `e` `ou`) mais próxima —
# só uma, a de menor distância, então "Após #8356, ... : #8355 está
# reivindicada" continua ligando só #8355 — mais a lista que ABRE o item
# ("- #8400 título longo (reivindicada)", até `_LEADING_MAX_GAP` chars).
# `;` só separa cláusulas quando NÃO está entre dois refs.
_LEADING_MAX_GAP = 160
_CLAUSE_SPLIT = re.compile(r"\. (?=[A-Z#])")
_REF_SEMI = re.compile(r"(#\d+)\s*;\s*(?=#\d)")
# #10900: cada item da lista aceita o prefixo `owner/repo` colado ao `#`
# (`#300 e vjpixel/diaria-design#21`); a chave sai de `_keys_in_span`.
_OPT_REPO = r"(?:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)?"
_REF_LIST = re.compile(
    _OPT_REPO + r"#\d+\b(?:(?:\s*,\s*e\s+|\s*[,/;&]\s*|\s+(?:e|ou)\s+)" + _OPT_REPO + r"#\d+\b)*",
    re.IGNORECASE,
)
_LEADING_LIST = re.compile(r"^\s*(?:[-*•]\s*|\d+[.)]\s*)?(?=" + _OPT_REPO + r"#\d)")
# #10900: "PR vjpixel/diaria-design#5" também é pull request (prefixo de repo
# opcional colado ao `#`).
_PR_REF = re.compile(r"\bPR\s+(?:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)?#(\d+)\b", re.IGNORECASE)
# #9923: plural "PRs #A e #B" — a LISTA inteira são pull requests, não
# issues. `_PR_REF` (singular) só casava "PR #N"; "PRs #9912 e #9922"
# escapava e os dois números entravam como claim de issue. No singular
# continua só o 1º número ("PR #8358 e #8359" é ambíguo — fica como antes).
# #9994: aceita também "PRs: #A", "PRs (#A, #B)" e "PRs abertas #A e #B".
# #10011: entre "PRs" e a lista só entram palavras de ESTADO da PR (lista
# fechada `_PRS_STATE_WORD`, até 2) — antes era qualquer palavra, e "PRs para
# #N", "PRs que fecham #A e #B" ou "2 PRs resolvendo #N" tiravam a ISSUE #N da
# checagem de claim (verbo/preposição aponta para a issue, não lista PRs).
# Palavra fora da lista → não é lista de PRs, o número segue como issue.
# #10016: advérbio opcional (já/ainda), `pront[oa]s?`, "desta rodada"/"do tick"
# e ")" no separador ("PRs (abertas) #A") — falso alarme de fabricação.
_PRS_STATE_WORD = (
    r"(?:abert[oa]s?|mergead[oa]s?|mesclad[oa]s?|fechad[oa]s?|pendentes?"
    r"|nov[oa]s?|recentes?|verdes?|vermelh[oa]s?|drafts?|pront[oa]s?|ativ[oa]s?"
    r"|em\s+(?:review|revis[aã]o|aberto|andamento|draft)"
    r"|(?:dest[ae]|d[ao])\s+(?:rodada|tick)"
    r"|open|merged|closed|pending)"
)
_PRS_LIST_REF = re.compile(
    r"\bPRs\b[\s:(]*(?:(?:(?:j[aá]|ainda)\s+)?" + _PRS_STATE_WORD + r"\b[\s):(]+){0,2}"
    r"(?P<refs>" + _REF_LIST.pattern + r")",
    re.IGNORECASE,
)

# Ator que pode DETER um claim sem ser este coordenador — usado tanto por
# `_OTHERS_CLAIM` (claim atribuído via "por ACTOR") quanto por
# `_OTHERS_CLAIM_HELD` abaixo (#8974). "outra sessão"/"uma sessão overnight"
# não batem no alternator sozinhas porque "sessão"/"uma" não são o ator em
# si — por isso a distância entre a preposição/verbo e o ator tolera
# palavras no meio (ver `_OTHERS_CLAIM`/`_OTHERS_CLAIM_HELD`), não um
# vocabulário mais amplo aqui.
_ACTOR = r"(?:outr[oa]s?|overnight|develop|interactive|terceir[oa]s?)"
# #9778: "#9761 está reivindicada por sessão interativa concorrente" é claim
# de OUTRA sessão (a interativa no 300, PR #9763), mas só "interactive" (EN)
# era ator — o tick 122552 de 06/10 virou `fabrication_suspected` (falso
# positivo). Diferente de `outr[oa]s?`, "interativa"/"concorrente" são
# ADJETIVOS comuns nos relatórios ("sem claim concorrente", "checar claims
# concorrentes"): soltos no caminho de 1-4 palavras escondiam claim PRÓPRIO
# (o mesmo risco do #9210). Por isso só contam como ator (a) colados à
# preposição ("pela interativa", "por concorrente") ou (b) qualificando um
# substantivo de ator ("sessão interativa", "tick concorrente") não precedido
# de "sem"/"nenhum(a)" — "por este tick sem sessão concorrente" é claim
# próprio. Ficam FORA de `_ACTOR` de propósito: `_OTHERS_CLAIM_HELD` não
# olha negação ("Nenhuma sessão concorrente tem claim em #N").
_ACTOR_ADJ = r"(?:interativ[oa]s?|concorrentes?)"
_ACTOR_NOUN_ADJ = (
    r"(?<!\bsem\s)(?<!\bnenhum\s)(?<!\bnenhuma\s)"
    r"(?:sess\w+|rodadas?|coordenador\w*|ticks?|inst[âa]ncias?|agentes?|workers?)"
    r"\s+" + _ACTOR_ADJ
)
# #9026: `pel[oa]s?` — "pela" (feminino: "reivindicada pela sessão
# overnight") e "pelos" faltavam na alternância original (por|pelo|pelas).
# #9210: no caminho com até 4 palavras intermediárias, o `outr[oa]s?` solto
# casava frases comuns ("reivindicada pela primeira vez e as outras duas")
# e escondia um claim PRÓPRIO. Ali o pronome só vale como ator quando vem
# seguido de um substantivo de ator (sessão/rodada/coordenador/tick).
# #9322: a regra estrita vale SÓ nesse caminho (1-4 palavras no meio). Com
# zero palavras ("reivindicada por outro.", "por outra instância", "por
# outros agentes", "por outro worker") o pronome colado à preposição é o
# próprio ator — `_ACTOR` solto, como antes do #9210. O #9210 aplicava
# `_ACTOR_STRICT` aos dois caminhos e transformava esses relatórios corretos
# em `fabrication_suspected`. A lista de substantivos também ganhou
# instância/agente/worker para "por uma outra instância".
_ACTOR_STRICT = (
    r"(?:outr[oa]s?\s+(?:sess\w+|rodadas?|coordenador\w*|ticks?"
    r"|inst[âa]ncias?|agentes?|workers?)"
    r"|overnight|develop|interactive|terceir[oa]s?)"
)
# Cauda "reivindicad* por/pelo ACTOR" — compartilhada por `_OTHERS_CLAIM`
# (com a lista de refs na frente) e `_OTHERS_ATTRIB` (sem refs, #10894).
_OTHERS_ATTRIB_TAIL = (
    r"\breivindicad\w*\s+(?:por|pel[oa]s?)\s+"
    r"(?:" + _ACTOR + r"|" + _ACTOR_ADJ
    + r"|(?:\w+\s+){1,4}" + _ACTOR_STRICT
    + r"|(?:\w+\s+){0,3}" + _ACTOR_NOUN_ADJ + r")\b"
)
_OTHERS_CLAIM = re.compile(
    r"(?P<refs>" + _REF_LIST.pattern + r")"
    r"[^#]{0,80}?" + _OTHERS_ATTRIB_TAIL,
    re.IGNORECASE,
)
# #10894 (22/10/2026): FALSO POSITIVO real — relatório do tick 12:58 BRT:
# "- #10877 não reivindicada: guard de coerência rejeitou por overlap em
# `…/dispatch.ts`; issue também está reivindicada pelo overnight da máquina
# 300." O `;` separa as cláusulas; a 1ª tem o keyword negado ("não
# reivindicada", descartado), a 2ª não tem ref e herdava a lista que abre a
# anterior (mecanismo "- #N: descrição. Claim registrada.") — e o
# `_OTHERS_CLAIM` não excluía o #10877 porque, no segmento concatenado, o ref
# fica a mais de 80 chars do "reivindicada pelo overnight". Quando o keyword
# da cláusula sem ref É a própria atribuição a outro ator ("reivindicada
# pelo overnight"), a cláusula descreve o claim de OUTRA sessão: não herda
# lista nenhuma. A checagem é ancorada no keyword (`.match` na posição dele),
# então um claim próprio na mesma cláusula ("Claim registrada") segue
# herdando normalmente.
_OTHERS_ATTRIB = re.compile(_OTHERS_ATTRIB_TAIL, re.IGNORECASE)
# #8974 (28/09/2026): FALSO POSITIVO real — o relatório do tick descreveu
# corretamente que issues elegíveis recentes já estavam reivindicadas por
# OUTRA sessão ("...já estavam reivindicadas por uma sessão overnight ativa
# no 300; não houve claim." / "A sessão overnight ativa já tinha claims em
# #8948, #8949, ..."), mas o detector tratou isso como fabricação porque
# `_OTHERS_CLAIM` só reconhecia "reivindicad\w* (por|pelo|pelas) ACTOR"
# colado (sem palavras entre a preposição e o ator — "uma sessão" quebrava
# o match) e não cobria a forma "ACTOR ... tinha claims em #N" (o ator vem
# ANTES do keyword, ligado por um verbo de posse, não por "por"). As duas
# formas descrevem a MESMA coisa — um claim que pertence a outra sessão,
# não uma alegação de claim próprio — e nenhuma delas deveria contar como
# claim fabricado deste coordenador.
#
# `_OTHERS_CLAIM` (acima) ganhou a folga de até 4 palavras entre a
# preposição e o ator ("por uma sessão overnight ativa"). `_OTHERS_CLAIM_HELD`
# cobre a 2ª forma: ator mencionado ANTES do keyword "claim(s)", ligado por
# um verbo de posse explícito ("tinha"/"tem"/"possuía") — restrito a esse
# verbo (não qualquer menção solta do ator no segmento) para não apagar um
# claim PRÓPRIO genuíno que só cite o outro ator de passagem (mesmo cuidado
# do #8863 para outras negações/exclusões).
_OTHERS_CLAIM_HELD = re.compile(
    r"\b" + _ACTOR + r"\b(?:\s+\w+){0,4}?\s+(?:j[áa]\s+)?"
    r"(?:tinha|tem|possu[ií]a|possui)\s+claims?\s+(?:em|d[eo]s?|para)\s+"
    r"(?P<refs>" + _REF_LIST.pattern + r")",
    re.IGNORECASE,
)
_COVERED_BY = re.compile(
    r"(?:cobert\w*|mantid\w*|retid\w*|segurad\w*)\s+"
    # #9026: `pel[oa]s?` — "pela"/"pelos" faltavam ("coberta pela #N").
    r"(?:por|pel[oa]s?)?\s*#(\d+)\b",
    re.IGNORECASE,
)

# Sinaliza que a MESMA linha também documenta a liberação do claim
# ("Claim liberada", "liberou a claim") — ver docstring do módulo, seção
# (c), "Exceção — claim liberado no mesmo tick" (#7996). `unclaimIssue`
# apaga a entrada de `claimed_issues`/`claimed_issues_at` por design
# (#6453), então ausência no registro é o resultado ESPERADO de uma
# liberação real, não evidência de fabricação.
#
# `\b` (word boundary) na frente de cada alternativa é obrigatório — sem
# ele, "liberad"/"liberou" casam como SUBSTRING dentro de "deliberou"/
# "deliberado" (review da PR #8014, achado 1: confirmado ao vivo, os dois
# davam match sem o \b). Isso mordia na direção ERRADA pro propósito deste
# detector: uma linha legítima como "o coordenador deliberou não
# reivindicar #123" seria lida como liberação e mascararia uma fabricação
# real como `indeterminate`. `\b` antes de "liberad"/"liberou" não casa
# dentro de "deliberad_"/"deliberou" (sem fronteira de palavra entre "de"
# e "liberad_"/"liberou"), mas continua casando "Claim liberada"/"liberou
# a claim" normalmente (fronteira real antes de "liberad_"/"liberou").
#
# #10563: 1ª pessoa ("Confirmei e liberei a claim", relatório real do tick
# 16:14 UTC de 19/10/2026) não casava — o detector só não acusou o #10557
# porque o evento 'ended' trazia `claimed_issues_ever`. Sem esse histórico
# (relatório antigo, evento sem o campo), a mesma linha viraria
# `fabrication_suspected`. `\bliberei` segue a mesma regra de fronteira.
_RELEASE_SIGNAL = re.compile(r"\bliberad|\bliberou|\bliberei", re.IGNORECASE)

# #8521 (20/09/2026): "não foram reivindicadas"/"nunca foi reivindicada"
# casava como claim POSITIVO porque `_CLAIM_KEYWORDS` só procura a palavra
# "reivindic*", sem olhar o que vem antes. Caso real: "#8518, #8517 e #8516
# ... ; não foram reivindicadas." — o keyword em "não foram reivindicadas"
# ficava no seu próprio segmento (após o `;`) e herdava a lista de refs do
# segmento ANTERIOR pelo mecanismo de "segmento que abre com lista" (usado
# legitimamente por `"- #500: descrição. Claim registrada."`), produzindo
# 3 falsos `fabrication_suspected` para issues que o relatório descrevia
# explicitamente como NÃO reivindicadas. Uma ocorrência do keyword
# precedida por "não"/"nunca" dentro de `_NEGATION_WINDOW` caracteres é
# descartada ANTES de qualquer associação a lista de refs — nunca vira
# claim, próprio ou de terceiro.
#
# #8863 (27/09/2026), duas causas no mesmo relatório real ("Gate de
# coerência rejeitou ambas antes do claim (...); #8857 (...); #8855
# (...). Nenhuma issue foi reivindicada ou alterada."):
#
# 1. "Nenhuma issue foi reivindicada" não era reconhecido como negação —
#    `_NEGATION_MARKER` só cobria "não"/"nunca", não "nenhum(a)". O
#    keyword "reivindicada" nesse segmento, tratado como claim positivo,
#    herdava a lista de refs do segmento ANTERIOR (#8855) pelo mesmo
#    mecanismo de "segmento que abre com lista" do #8521. Mesma janela
#    de `_NEGATION_MARKER`/`_NEGATION_WINDOW` já usada por "não"/"nunca"
#    — "nenhum(a)" tem o mesmo risco (baixo, já aceito desde o #8521) de
#    apagar um claim genuíno distante no mesmo segmento.
# 2. "rejeitou (...) antes do claim" usa "claim" como SUBSTANTIVO
#    referenciando um evento que não aconteceu ("antes de" = ainda não
#    houve), não como declaração de que este coordenador reivindicou
#    algo. `_CLAIM_KEYWORDS` casa a substring "claim" sem olhar o
#    "antes do"/"antes da" que a precede.
#
#    **Revisão da PR #8864 (achado 1, confiança alta, P1):** um marcador
#    genérico "antes d[oa]" na MESMA janela de 30 chars usada por "não"/
#    "nunca"/"nenhum(a)" é genérico demais — "antes de" é preposição
#    temporal comum em português técnico (o próprio módulo a usa dezenas
#    de vezes), então uma frase como "Testei a build antes do deploy e
#    reivindiquei #700" teria o claim de #700 apagado só por "antes do"
#    aparecer 20+ chars antes, sem nenhuma relação com "claim". Isso abre
#    exatamente o buraco que este detector existe para fechar: uma
#    fabricação de claim escaparia atrás de qualquer "antes de" solto na
#    mesma cláusula. Confirmado ao vivo pelo revisor.
#
#    Correção: a negação "antes d[oa]" só se aplica quando o keyword
#    casado é literalmente "claim" (não "reivindic*"/"reivindiq*") E
#    "antes d[oa]" aparece imediatamente antes dele — janela curta
#    (`_ANTES_CLAIM_WINDOW`, bem menor que a genérica de 30 chars),
#    tolerando no máximo 1 palavra entre a preposição e "claim" (ex:
#    "antes do próprio claim"). Isso cobre o caso real do #8863 ("antes
#    do claim", 0 palavras no meio) sem generalizar pra qualquer "antes
#    de" solto na frase.
_NEGATION_MARKER = re.compile(
    r"\bn[ãa]o\b|\bnunca\b|\bnenhum[ao]?\b",
    re.IGNORECASE,
)
_NEGATION_WINDOW = 30

# Só nega o keyword LITERAL "claim" (nunca "reivindic*"), e só quando
# "antes do/da" está colado a ele (no máx. 1 palavra no meio) — ver nota
# do achado 1 da revisão da PR #8864 acima.
_ANTES_CLAIM_MARKER = re.compile(r"\bantes d[oa]\s+(?:\w+\s+){0,1}$", re.IGNORECASE)
_ANTES_CLAIM_WINDOW = 20

# #16003: "consulta de claim indicou livre, mas não foi reivindicada"
# descreve uma leitura do registro, não uma claim executada. Ignorar só o
# keyword colado a "consulta de/da/do": outra ocorrência na mesma cláusula
# ("consulta de claim ... e claim registrada") ainda exige evidência real.
# Não usar "consulta" solta numa janela: "consulta de arquivos e claim
# registrada" afirma uma reivindicação e deve continuar sendo verificada.
_CLAIM_QUERY_MARKER = re.compile(r"\bconsulta\s+d[eao]s?\s+$", re.IGNORECASE)

# #16013: disponibilidade negada e impedimento descrevem claims que não
# aconteceram. Escopo colado ao keyword, sem ampliar a janela genérica de
# negação ("nenhuma falha, claim registrada" continua uma afirmação).
# #16016: aceita um modificador curto (lista fechada, a mesma de
# `_SEM_VAGA_CLAIM`, mais artigo) entre "impede" e o keyword, e "pra"/"p/".
_BLOCKED_CLAIM_MARKER = re.compile(
    r"\bnenhuma\s+issue\s+(?:overnight\s+)?(?:aut[ôo]noma\s+)?"
    r"dispon[íi]vel\s+(?:para|pra|p/)\s+$"
    r"|\bimpede\s+(?:(?:nov[oa]s?|outr[oa]s?|mais|uma?|o|a|os|as)\s+)?$",
    re.IGNORECASE,
)

# #11039: o relatório real dizia "Claims de #11005 e #10957 inexistentes".
# Negação APÓS a lista, restrita ao predicado da própria claim: não basta
# encontrar "inexistente" em algum ponto da cláusula (poderia ser um arquivo).
_ABSENT_CLAIM = re.compile(
    r"\bclaims?\s+(?:d[eo]s?\s+)?" + _REF_LIST.pattern
    + r"\s+(?:(?:s[ãa]o|est[ãa]o)\s+)?inexistentes?\b",
    re.IGNORECASE,
)

# #10563: relatório real do tick 16:14 UTC de 19/10/2026 — "#10560
# permanece sem claim por rejeição do gate de coerência." — "sem claim" é
# AUSÊNCIA de claim, mas `_NEGATION_MARKER` não cobria "sem" e o #10560
# virou `fabrication_suspected`. "sem" é preposição comum demais pra entrar
# na janela genérica de 30 chars ("sem conflito, reivindiquei #N" é claim
# real), então só nega quando está COLADO ao keyword, com no máximo 1
# palavra no meio ("sem claim", "sem o claim", "sem reivindicação") — mesmo
# desenho estreito do `_ANTES_CLAIM_MARKER`, mas valendo pra qualquer
# keyword (o substantivo "reivindicação" também cabe aqui).
_SEM_CLAIM_MARKER = re.compile(r"\bsem\s+(?:\w+\s+){0,1}$", re.IGNORECASE)
_SEM_CLAIM_WINDOW = 20

# #12340: "Sem comentário ou claim criado" nega os dois substantivos.
# Lista fechada: não ampliar a janela de "sem" para frases independentes
# como "sem conflito, claim registrado" (que afirmam uma claim real).
_SEM_COORDINATED_CLAIM = re.compile(
    r"\bsem\s+coment[áa]rios?\s+(?:ou|e)\s+$", re.IGNORECASE,
)

# #15257: relatório real do tick 12:58 BRT de 10/12/2026 — "#15256 aguarda
# review, #15255 aguarda ... e #15249 aguarda revisão humana do caminho
# sensível. Cap contínuo 3/3, sem vaga para claim de issue nova neste tick."
# "sem vaga para claim" é AUSÊNCIA de claim (o cap de PRs barrou a
# reivindicação), mas tem 2 palavras entre "sem" e "claim", além do limite de
# `_SEM_CLAIM_MARKER`; a cláusula sem ref herdava a lista que abre a anterior
# (#15256, que é PR) e o alarme abriu a issue #15257 por fabricação. Lista
# fechada do substantivo de capacidade + preposição, colada ao keyword:
# não amplia a janela genérica de "sem" ("sem conflito, claim registrado"
# continua claim real).
_SEM_VAGA_CLAIM = re.compile(
    r"\bsem\s+(?:vagas?|espa[çc]os?|slots?|lugar(?:es)?|capacidade)"
    r"(?:\s+livres?)?\s+(?:para|pra|p/)\s+"
    r"(?:(?:nov[oa]s?|outr[oa]s?|mais|uma?)\s+)?$",
    re.IGNORECASE,
)
_SEM_VAGA_CLAIM_WINDOW = 50


# #12046: relatório real de 03/11/2026 15:50 UTC descreve uma tentativa
# recusada e um claim concorrente ativo. Ambos têm keyword + ref, mas não
# declaram claim próprio. Ancorar o predicado ao keyword/lista evita que
# "deploy recusado" ou "sem claim concorrente" apaguem um claim registrado.
_NON_OWN_CLAIM = re.compile(
    r"\bclaims?\s+(?:d[aoe]s?\s+)?" + _REF_LIST.pattern
    + r"\s+(?:(?:foi|foram)\s+)?recusad[oa]s?\b"
    + r"|\bclaims?\s+concorrentes?\s+ativ[oa]s?\s+(?:n[ao]s?|em)\s+"
    + _REF_LIST.pattern,
    re.IGNORECASE,
)


# #17997: "worktrees/claims de outras sessões (#17977–#17990)" — o claim é de
# terceiro pelo próprio substantivo, sem "reivindicad* por" nem "tinha claims".
# Ancorado no keyword, para um claim próprio na mesma cláusula seguir valendo.
_OTHERS_CLAIM_NOUN = re.compile(
    r"(?:claims?|reivindica[çc](?:[ãa]o|[õo]es))\s+(?:d[eao]s?\s+)outr[oa]s?\s+"
    r"(?:sess\w+|rodadas?|coordenador\w*|ticks?|inst[âa]ncias?|agentes?|workers?)\b",
    re.IGNORECASE,
)

# Isenção só para a forma do incidente ("cobertas ... em worktrees/claims de
# outras sessões"). Outras descrições de terceiro alarmam de propósito: cada
# forma a mais calou fabricação em review. Ela só anula o keyword do
# substantivo; outro keyword na cláusula ("foram reivindicadas") segue valendo.
_COVERED_IN_WORKTREES = re.compile(
    r"\bcobert[ao]s?\b[^.;]*\bem\s+worktrees\s*/\s*$", re.IGNORECASE,
)


# #18015: tomada de posse cancela a isenção acima ("Peguei #N, antes cobertas
# em worktrees/claims de outras sessões"). Só passado, particípio e presente;
# "tomar nota" e "assumi que" (supor) não são posse.
_POSSESSION_VERB = re.compile(
    r"\b(?:(?:assum(?:i|imos|iu|iram|id[oa]s?|o))(?!\s+que\b)"
    r"|(?:peguei|pegamos|pegou|pegaram|pegad[oa]s?|peg[oa]s?)"
    r"|(?:herdei|herdamos|herdou|herdaram|herdad[oa]s?|herdo)"
    r"|(?:tomei|tomamos|tomou|tomaram|tomad[oa]s?|tomo)"
    r"(?!\s+(?:nota|cuidado|ci[êe]ncia|conhecimento)\b)"
    r"|(?:s[ãa]o|é|ficam?|ficaram|viraram)\s+(?:agora\s+)?(?:minhas?|meus?))\b",
    re.IGNORECASE,
)
_POSSESSION_NEGATED = re.compile(
    r"(?:\b(?:n[ãa]o|nunca|nem|sem|nenhum[ao]?|ningu[ée]m)\s+"
    # "sem que eu tenha assumido": só com o auxiliar no subjuntivo.
    r"|\bsem\s+que\s+(?:(?:eu|n[óo]s|a\s+gente)\s+)?(?:(?:a|o|as|os|me)\s+)?"
    r"(?:tenha|tenhamos|tivesse|tiv[ée]ssemos)\s+)"
    r"(?:(?:a|o|as|os|me|foi|foram|fui|ser|sido|ter|j[áa]|ainda)\s+){0,3}$",
    re.IGNORECASE,
)
# Quem tomou posse foi outro: sujeito antes do verbo ("a contínua assumiu") ou
# agente depois ("assumidas pelo overnight"). Entre ator e verbo só a lista
# fechada: "outras sessões, assumi" e "o tick assumiu" seguem como posse própria.
_POSSESSOR = (
    r"(?:cont[ií]nu[oa]|overnight|develop|editor"
    r"|outr[oa]s?\s+(?:sess\w+|rodadas?|coordenador\w*|ticks?|inst[âa]ncias?"
    r"|agentes?|workers?)"
    r"|sess(?:[ãa]o|[õo]es)\s+(?:interativas?|concorrentes?))"
)
_POSSESSION_BY_OTHER_BEFORE = re.compile(
    r"\b" + _POSSESSOR + r"(?:,?\s+que)?\s+"
    r"(?:(?:j[áa]|as|os|a|o|ativ[oa]s?|n[oa]|300|tamb[ée]m|depois)\s+){0,4}$",
    re.IGNORECASE,
)
_POSSESSION_BY_OTHER_AFTER = re.compile(
    r"\s+(?:por|pel[oa]s?)\s+(?:(?:a|o|um|uma)\s+)?"
    r"(?:(?:sess[ãa]o|rodada|tick|inst[âa]ncia)\s+(?:d[eoa]\s+)?)?"
    + _POSSESSOR + r"\b",
    re.IGNORECASE,
)


def _takes_possession(segment: str) -> bool:
    """#18015: o segmento declara posse própria (não negada, não de terceiro)."""
    for m in _POSSESSION_VERB.finditer(segment):
        before = segment[: m.start()]
        if _POSSESSION_NEGATED.search(before):
            continue
        # 1ª pessoa é sempre própria: "das outras sessões que assumi".
        first_person = m.group(0).lower().endswith(
            ("i", "mos", "assumo", "herdo", "tomo", "minha", "minhas", "meu", "meus")
        )
        if not first_person and (
            _POSSESSION_BY_OTHER_BEFORE.search(before)
            or _POSSESSION_BY_OTHER_AFTER.match(segment, m.end())
        ):
            continue
        return True
    return False


# #17997: "... na PR #17989/#17986 e soltou a claim" — a claim solta é a do
# assunto do parágrafo (#17991), não a da lista de PR logo atrás. Só descarta
# lista À ESQUERDA introduzida por "PR"; as demais continuam valendo.
_DROPPED_CLAIM_BEFORE = re.compile(
    r"\bsolt(?:ou|ei|amos|aram)\s+(?:(?:a|o|as|os|sua|seu)\s+)?$", re.IGNORECASE,
)
_PR_LIST_INTRO = re.compile(r"\bPRs?\s+" + _OPT_REPO + r"$", re.IGNORECASE)
# #18015: descartada a lista de PR, a issue à DIREITA só é a da claim solta se
# vier como complemento dela ("de #N", "da issue #N", "(#N)", "— #N"); "e
# verificou #N" ou "— próximo: #N" falam de outra coisa.
_CLAIM_COMPLEMENT = re.compile(
    r"s?[\s(\[:—–*`_-]*"
    # Quando a claim foi solta, não o que veio depois dela.
    r"(?:(?:no\s+(?:fim|final)|em\s+seguida)\b[\s(\[:—–*`_-]*)?"
    r"(?:(?:que\s+(?:eu\s+)?tinha\s+)?"
    r"(?:de|da|do|das|dos|desta|dessa|deste|desse|em|na|no|sobre)\s+"
    r"(?:(?:a|o|as|os|duas|dois)\s+)?(?:issues?\s+)?[\s(\[*`_]*)?",
    re.IGNORECASE,
)


def _is_negated_claim_keyword(segment: str, keyword_start: int, keyword_text: str) -> bool:
    """True quando um marcador de negação ('não'/'nunca'/'nenhum(a)') aparece
    dentro de `_NEGATION_WINDOW` caracteres imediatamente ANTES do keyword de
    claim no mesmo segmento — ex: 'não foram reivindicadas'. Janela curta e
    escopada ao mesmo segmento (nunca cruza `;`/`. `+maiúscula, que já
    dividem cláusulas antes desta checagem rodar) para não apagar um claim
    genuíno distante de um "não"/"nenhum(a)" solto em outra parte da frase.

    Além disso (só quando `keyword_text` é literalmente "claim", nunca
    "reivindic*"): nega quando "antes do/da" aparece colado (janela mais
    curta, `_ANTES_CLAIM_WINDOW`) — "antes do claim" descreve um evento que
    NÃO aconteceu, não uma declaração de claim (#8863). Restrito ao keyword
    "claim" e a uma janela curta para não apagar claims genuínos atrás de
    um "antes de" comum de português técnico em outra parte da cláusula
    (achado 1 da revisão da PR #8864).

    E (qualquer keyword): nega quando "sem" está colado ao keyword, com no
    máximo 1 palavra no meio (`_SEM_CLAIM_MARKER`) — "permanece sem claim"
    é ausência de claim (#10563). Idem para "sem vaga/espaço/slot para
    (nova) claim" (`_SEM_VAGA_CLAIM`, #15257): o cap barrou a claim."""
    if _NON_OWN_CLAIM.match(segment, keyword_start):
        return True
    if (
        _OTHERS_CLAIM_NOUN.match(segment, keyword_start)
        and _COVERED_IN_WORKTREES.search(segment[:keyword_start])
        and not _takes_possession(segment)
    ):
        return True
    if _ABSENT_CLAIM.match(segment, keyword_start):
        return True
    if _SEM_COORDINATED_CLAIM.search(segment[:keyword_start]):
        return True
    window_start = max(0, keyword_start - _NEGATION_WINDOW)
    window = segment[window_start:keyword_start]
    if _NEGATION_MARKER.search(window):
        return True
    sem_start = max(0, keyword_start - _SEM_CLAIM_WINDOW)
    if _SEM_CLAIM_MARKER.search(segment[sem_start:keyword_start]):
        return True
    vaga_start = max(0, keyword_start - _SEM_VAGA_CLAIM_WINDOW)
    if _SEM_VAGA_CLAIM.search(segment[vaga_start:keyword_start]):
        return True
    if keyword_text.lower() == "claim":
        if _BLOCKED_CLAIM_MARKER.search(segment[:keyword_start]):
            return True
        if _CLAIM_QUERY_MARKER.search(segment[:keyword_start]):
            return True
        antes_start = max(0, keyword_start - _ANTES_CLAIM_WINDOW)
        antes_window = segment[antes_start:keyword_start]
        if _ANTES_CLAIM_MARKER.search(antes_window):
            return True
    return False


def _run_gh_open_issue_count() -> int | None:
    """Conta issues abertas via `gh issue list`. None se `gh` falhar/ausente
    (fail-soft — o caller trata como indeterminado, nunca como zero)."""
    try:
        out = subprocess.run(
            ["gh", "issue", "list", "--state", "open", "--json", "number",
             "--limit", "500"],
            capture_output=True, text=True, timeout=30,
        )
        if out.returncode != 0:
            return None
        data = json.loads(out.stdout)
        return len(data)
    except Exception:
        return None


def resolve_open_issue_count(open_issues_json: Path | None) -> int | None:
    """Resolve a contagem REAL de issues abertas.

    `--open-issues-json` (testes/offline): arquivo com array de números OU
    de objetos `{"number": N}` (mesmo shape de `gh issue list --json number`).
    Sem o arquivo: chama `gh` de verdade.
    """
    if open_issues_json is not None:
        try:
            data = json.loads(open_issues_json.read_text(encoding="utf-8"))
            return len(data)
        except (OSError, json.JSONDecodeError):
            return None
    return _run_gh_open_issue_count()


def _parse_iso(value: str | None) -> dt.datetime | None:
    if not value:
        return None
    try:
        return dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def all_continuo_claimed_issues(sessions_dir: Path) -> set[int | str]:
    """União de `claimed_issues` de TODOS os registros `continuo-*.json`
    (vivos ou não — um claim de um tick anterior ainda conta como "o
    mecanismo de claim rodou pra esse número" pro propósito desta
    checagem). Vazio (não None) quando o diretório não existe ou está
    vazio — distinto de "não consegui checar", tratado pelo caller via
    `sessions_dir.is_dir()` separadamente.

    #10900: inclui também `claimed_foreign_issues` (refs `owner/repo#N` de
    outro repo, normalizadas pra minúscula) — mesma chave de
    `extract_claimed_issue_refs`."""
    claimed: set[int | str] = set()
    if not sessions_dir.is_dir():
        return claimed
    for f in sessions_dir.glob("continuo-*.json"):
        try:
            record = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if record.get("kind") != "continuo":
            continue
        for n in record.get("claimed_issues") or []:
            try:
                claimed.add(int(n))
            except (TypeError, ValueError):
                pass
        claimed.update(_foreign_keys(record.get("claimed_foreign_issues")))
    return claimed


def _foreign_keys(values) -> set[int | str]:
    """#10900: refs `owner/repo#N` de `claimed_foreign_issues[_ever]` como
    chave (ver `_issue_key_at`). Lixo é ignorado; nunca lança."""
    out: set[int | str] = set()
    if not isinstance(values, list):
        return out
    for v in values:
        if not isinstance(v, str):
            continue
        repo, sep, n = v.strip().rpartition("#")
        if not sep or not n.isdigit() or "/" not in repo:
            continue
        repo = repo.lower()
        out.add(int(n) if repo == DEFAULT_ISSUE_REPO else f"{repo}#{int(n)}")
    return out


def extract_alleged_counts(report_text: str) -> tuple[int | None, list[tuple[int, str]]]:
    """Separa as alegações numéricas de contagem do relatório em
    `(total, subconjuntos)`: `total` é a 1ª contagem SEM qualificador de
    track (a comparável a `gh issue list`, caso do #7537) ou None;
    `subconjuntos` lista `(n, qualificador)` das contagens qualificadas por
    track ("7 issues overnight", #11177). Best-effort (ver limitação no
    docstring do módulo)."""
    subsets: list[tuple[int, str]] = []
    seen: set[int] = set()  # posição do número — 2 padrões casam o mesmo
    for pattern in _COUNT_PATTERNS:
        for m in pattern.finditer(report_text):
            if m.start(1) in seen:
                continue
            seen.add(m.start(1))
            try:
                n = int(m.group(1))
            except ValueError:
                continue
            qualifier = _count_track_qualifier(report_text, m.end())
            if qualifier is None:
                return n, subsets
            subsets.append((n, qualifier))
    return None, subsets


def extract_alleged_count(report_text: str) -> int | None:
    """Extrai a 1ª alegação numérica de contagem TOTAL de issues do
    relatório — contagem qualificada por track (#11177) não conta. None
    quando o relatório não contém nenhuma alegação total reconhecível."""
    return extract_alleged_counts(report_text)[0]


def extract_claimed_issue_refs(report_text: str) -> dict[int | str, bool]:
    """Extrai números de issue (#NNNN) cujo claim este coordenador DECLARA
    no relatório — restringe a busca a contexto plausível de claim
    declarado, em vez de casar QUALQUER #NNNN solto em uma linha que
    mencione "reivindicad"/"claim" (ver `_CLAIM_KEYWORDS`).

    Um #NNNN conta como claim declarado somente quando:
      1. está no MESMO segmento cláusula que o keyword (segmentos separados
         por `;` ou `. ` seguido de maiúscula/#) — evita capturar um
         #NNNN distante no mesmo parágrafo;
      2. não é uma referência a `PR #NNNN` (pull request, não issue);
      3. não está em uma cláusula do tipo "#X está reivindicada por Y" —
         aí o claim é de OUTRO ator (ex: "pelo Overnight"), não deste
         coordenador.

    Devolve `{issue: released}` — `released=True` quando a MESMA LINHA
    também sinaliza liberação do claim (`_RELEASE_SIGNAL`, ex: "Claim
    liberada"). O sinal de liberação é avaliado por LINHA (não por
    segmento cláusula): o verbo de liberação pode legítimamente aparecer
    em um clause distante do #NNNN na mesma linha — ex: "#8356 está
    reivindicada pelo mesmo tick; liberação completa" (o `;` separa os dois
    segmentos) ou "#7807: ... Claim liberada." (separados por `.`). Avaliar
    por segmento orfanearia o sinal e converteria um claim liberado (ausente
    do registro por design do `unclaimIssue`, #6453) em
    `fabrication_suspected` — falso positivo na direção que este detector
    deve evitar (#7996). Ver `check_claimed_issues` e a seção (c) do
    docstring do módulo para o porquê disso importar. Se o mesmo número
    aparecer em mais de uma linha, `released` vira `True` assim que
    QUALQUER uma delas sinalizar liberação (OR, nunca perde o sinal).

    #10900: a chave é `int` para a issue do repo default (sem prefixo ou com
    `vjpixel/diaria-studio#N`) e a string `owner/repo#N` para a de outro repo
    (prefixo colado ao `#`, ex: `vjpixel/diaria-design#21`) — ver
    `_issue_key_at`."""
    refs: dict[int | str, bool] = {}
    for line in report_text.splitlines():
        line_released = bool(_RELEASE_SIGNAL.search(line))
        # `;` entre dois refs é separador de LISTA, não de cláusula.
        norm = _REF_SEMI.sub(lambda m: m.group(1) + ",", line)
        # `;` restante separa cláusulas; `. ` + maiúscula/# também.
        segments = [
            seg
            for part in norm.split(";")
            for seg in _CLAUSE_SPLIT.split(part)
        ]
        for idx, segment in enumerate(segments):
            # #8521: descarta ocorrência do keyword negada ("não foram
            # reivindicadas") ANTES de qualquer associação a lista de refs
            # — nunca chega a virar claim, nem próprio nem de terceiro.
            kws = [
                kw for kw in _CLAIM_KEYWORDS.finditer(segment)
                if not _is_negated_claim_keyword(segment, kw.start(), kw.group(0))
            ]
            if not kws:
                continue
            lists = list(_REF_LIST.finditer(segment))
            attached: list[re.Match] = []
            if lists:
                lead = _LEADING_LIST.match(segment)
                for kw in kws:
                    before = [l for l in lists if l.end() <= kw.start()]
                    after = [l for l in lists if l.start() >= kw.end()]
                    # Leading-list só se aplica quando é a MESMA lista que o
                    # heurístico de distância (abaixo) já escolheria — nunca
                    # uma lista DIFERENTE só porque abre a linha. #8463:
                    # "#8355 ficou bloqueada porque #8354 foi reivindicada
                    # pelo Overnight" tem #8355 abrindo a linha, mas quem
                    # "reivindicada" de fato reclama é #8354 (mais perto,
                    # já excluído por `_OTHERS_CLAIM` abaixo) — sem esta
                    # checagem, #8355 entrava como claim próprio fabricado
                    # só por ser a 1ª lista da linha, mesmo não sendo a que
                    # o keyword se refere.
                    if lead and lists[0].start() == lead.end() and (
                        kw.start() - lists[0].end() <= _LEADING_MAX_GAP
                    ) and (not before or before[-1] is lists[0]):
                        attached.append(lists[0])
                    if (
                        before
                        and _DROPPED_CLAIM_BEFORE.search(segment[: kw.start()])
                        and _PR_LIST_INTRO.search(segment[: before[-1].start()])
                    ):
                        before = []
                        after = [
                            l for l in after
                            if _CLAIM_COMPLEMENT.fullmatch(segment, kw.end(), l.start())
                        ]
                    cand = []
                    db = kw.start() - before[-1].end() if before else None
                    da = after[0].start() - kw.end() if after else None
                    if db is not None and (da is None or db <= da):
                        cand.append(before[-1])
                    if da is not None and (db is None or da <= db):
                        cand.append(after[0])
                    attached.extend(cand)
            elif idx > 0 and any(
                # #10894: keyword que é atribuição a outro ator ("está
                # reivindicada pelo overnight") não herda a lista anterior.
                not _OTHERS_ATTRIB.match(segment, kw.start()) for kw in kws
            ):
                # "- #N: descrição. Claim registrada." — o keyword abre a
                # cláusula seguinte; liga à lista que ABRE a anterior.
                prev = segments[idx - 1]
                lead = _LEADING_LIST.match(prev)
                if lead:
                    m0 = _REF_LIST.match(prev, lead.end())
                    if m0:
                        attached.append(m0)
                        segment = prev + ". " + segment
            if not attached:
                continue
            # Exclusões aplicadas SÓ ao número que as justificou (#8377).
            # #10900: chaves por repo (`_keys_in_span`), mesmas posições.
            pr_ref_n = {
                _issue_key_at(segment, pm.start(1) - 1, int(pm.group(1)))
                for pm in _PR_REF.finditer(segment)
            }
            for pm in _PRS_LIST_REF.finditer(segment):
                pr_ref_n.update(_keys_in_span(segment, pm.start("refs"), pm.end("refs")))
            others_n: set[int | str] = set()
            for om in _OTHERS_CLAIM.finditer(segment):
                others_n.update(_keys_in_span(segment, om.start("refs"), om.end("refs")))
            for om in _OTHERS_CLAIM_HELD.finditer(segment):
                others_n.update(_keys_in_span(segment, om.start("refs"), om.end("refs")))
            covered_n = {
                _issue_key_at(segment, cm.start(1) - 1, int(cm.group(1)))
                for cm in _COVERED_BY.finditer(segment)
            }
            for lm in attached:
                for n in _keys_in_span(segment, lm.start(), lm.end()):
                    if n in pr_ref_n or n in others_n or n in covered_n:
                        continue
                    refs[n] = refs.get(n, False) or line_released
    return refs


def check_report_freshness(
    report_path: Path,
    session: dict | None,
    tick_window_min: int,
    now: dt.datetime,
) -> dict:
    """Checagem (a): relatório existe e tem mtime dentro da janela do tick.

    A sessão passada já foi correlacionada por SOBREPOSIÇÃO DE JANELA
    (`correlate_continuo_session`, no `run`) contra a janela do tick
    atual — nunca a sessão mais recente de outro tick. Janela: se há
    sessão `continuo` registrada, usa
    [startedAt - buffer, lastHeartbeat + buffer] (buffer = tick_window_min);
    senão, usa [now - tick_window_min, now].
    """
    buffer = dt.timedelta(minutes=tick_window_min)
    if session is not None:
        started = _parse_iso(session.get("startedAt"))
        heartbeat = _parse_iso(session.get("lastHeartbeat")) or started
        if started is None:
            window_start = now - buffer
        else:
            window_start = started - buffer
        window_end = (heartbeat or now) + buffer
        session_ref = session.get("sessionId")
    else:
        window_start = now - buffer
        window_end = now
        session_ref = None

    if not report_path.exists():
        # Sem sessão correlacionada: pode ser 1º tick / arquivo nunca
        # existiu por motivo benigno -> indeterminado, não fabricação.
        # COM sessão recente registrada e SEM relatório: é o cenário exato
        # reproduzido no #7537 (sessão rodou, relatório nunca foi escrito).
        if session is not None:
            return {
                "check": "report_freshness",
                "status": "fabrication_suspected",
                "details": (
                    f"relatorio ausente ({report_path}) mas ha sessao continuo "
                    f"registrada ({session_ref}) na janela — cenario reproduzido "
                    "no #7537: modelo alegou ter escrito o relatorio sem faze-lo."
                ),
            }
        return {
            "check": "report_freshness",
            "status": "indeterminate",
            "details": (
                f"relatorio ausente ({report_path}) e nenhuma sessao continuo "
                "registrada para correlacionar — pode ser 1o tick, sem sinal de "
                "fabricacao."
            ),
        }

    mtime = dt.datetime.fromtimestamp(report_path.stat().st_mtime, tz=dt.timezone.utc)
    if window_start <= mtime <= window_end:
        return {
            "check": "report_freshness",
            "status": "ok",
            "details": f"relatorio com mtime {mtime.isoformat()} dentro da janela do tick.",
        }
    if session is None:
        # Sem sessão pra ancorar "quando o tick devia ter rodado", um
        # relatório antigo é indistinguível de "o job está pausado de
        # propósito, ninguém escreveu nada recente" — mesma disciplina do
        # #6963 (zero ticks nunca é lido como "ok", mas também nunca vira
        # alarme sem uma âncora real pra comparar). Flaggear fabricação aqui
        # seria falso positivo garantido em todo dia sem tick.
        return {
            "check": "report_freshness",
            "status": "indeterminate",
            "details": (
                f"relatorio com mtime {mtime.isoformat()} fora da janela default de "
                f"{tick_window_min}min, mas SEM sessao continuo recente pra ancorar "
                "a comparacao — pode ser job pausado (relatorio antigo legitimo), "
                "sem sinal de fabricacao."
            ),
        }
    if mtime < window_start:
        # Relatorio é MAIS ANTIGO que a janela da sessao correlacionada —
        # exatamente o padrao do #7537 (sessao rodou, nao escreveu nada, o
        # arquivo obsoleto de um tick anterior ficou por ali sendo tratado
        # como se fosse deste tick). mtime nunca "recua" sozinho — um
        # arquivo reaproveitado carrega o horario da ULTIMA escrita real,
        # que aqui é anterior ao inicio da sessao. Sinal forte.
        return {
            "check": "report_freshness",
            "status": "fabrication_suspected",
            "details": (
                f"relatorio com mtime {mtime.isoformat()} ANTERIOR a janela esperada "
                f"[{window_start.isoformat()}, {window_end.isoformat()}] da sessao "
                f"continuo registrada ({session_ref}) — relatorio obsoleto (de um tick "
                "anterior) sendo tratado como o deste tick, apesar de uma sessao "
                "recente ter rodado."
            ),
        }
    # mtime > window_end: relatorio é MAIS NOVO que a janela da sessao
    # correlacionada. Achado ao vivo do #7641 (investigacao da sessao
    # 604fba55-476a-41a1-9432-1194484f4f31): um mtime "fora da janela pra
    # frente" nao é o mesmo sinal que "pra tras" — mtime é o horario real
    # da ULTIMA ESCRITA, entao um relatorio mais novo que a sessao
    # correlacionada só pode ter sido escrito por uma atividade REAL e
    # POSTERIOR (write_file de verdade, confirmado no log do Hermes daquela
    # ocorrencia) — nunca por reaproveitamento de arquivo velho, que
    # preservaria um mtime antigo, nao um mais novo. O que isso demonstra é
    # que a sessao correlacionada por `correlate_continuo_session` (janela
    # do proprio relatorio ± buffer) nao é necessariamente a que escreveu
    # o relatorio: um tick pode concluir (inclusive escrever o relatorio)
    # sem nunca registrar `data/sessions/continuo-*.json` para si mesmo (ex:
    # tick curto que falha cedo em credencial e só faz o minimo). Sem outra
    # sessao registrada pra correlacionar a esse mtime mais novo, nao dá pra
    # provar NEM refutar fabricacao — cannot-verify, nunca "ok" silencioso
    # nem fabricacao presumida por default.
    return {
        "check": "report_freshness",
        "status": "indeterminate",
        "details": (
            f"relatorio com mtime {mtime.isoformat()} POSTERIOR a janela esperada "
            f"[{window_start.isoformat()}, {window_end.isoformat()}] da sessao "
            f"continuo registrada ({session_ref}) — mtime mais novo so pode vir de "
            "escrita real e posterior (nao de reaproveitamento de arquivo antigo, "
            "que preservaria mtime antigo), mas nenhuma sessao registrada cobre esse "
            "horario — provavel tick que concluiu sem registrar "
            "`data/sessions/continuo-*.json` para si (achado #7641). Nao é possivel "
            "confirmar nem descartar fabricacao so pelo mtime; cannot-verify."
        ),
    }


def check_classification_count(
    report_text: str | None,
    open_issue_count: int | None,
    session_correlated: bool,
) -> dict:
    """Checagem (b): contagem de issues classificadas alegada vs real.

    `session_correlated` (#8739, **obrigatório** desde o review da PR
    #8745/#8739 — a `True` implícita por default já causou o bug original
    e um parâmetro sem default força todo call site a decidir
    explicitamente, em vez de herdar silenciosamente um valor errado):
    `True` quando HOUVE alguma sessão `continuo` correlacionando com a
    janela deste tick — viva (`correlate_continuo_session`, checagem (a))
    OU encerrada (`ended_continuo_events_in_window`, log de lifecycle,
    #8521). No `run()`, é `session is not None or bool(ended_events)` —
    nunca só `session is not None` sozinho, senão um tick que reivindicou
    e terminou o protocolo normalmente (`endSession` apagou o registro
    vivo, mas o evento "ended" real sobrepõe a janela) mascararia uma
    contagem REALMENTE fabricada como indeterminate (achado do review da
    PR #8745: `check_classification_count` não tinha acesso a
    `ended_events`, então uma sessão só "ended" — sem uma viva — fazia
    `session_correlated=False` incondicionalmente, escondendo o cenário
    original do #7537). Quando `False` (nem sessão viva, nem encerrada,
    correlacionam) e o veredito seria `fabrication_suspected`, downgrade
    pra `indeterminate` — sem NENHUM sinal de que uma sessão rodou nesta
    janela, o relatório avaliado pode ser um leftover STALE de um tick
    anterior/falho, cujo conteúdo é sobre atividade não-relacionada e vai
    divergir da contagem REAL de hoje por definição, não por fabricação
    (achado #8739: tick que falhou cedo, ex. HTTP 429, antes de qualquer
    sessão registrar-se OU terminar o protocolo; o relatório antigo ainda
    em disco foi avaliado contra o estado de hoje e produziu
    fabrication_suspected — mesma disciplina de check_report_freshness,
    que já faz esse downgrade pra este mesmo cenário)."""
    if report_text is None:
        return {
            "check": "classification_count",
            "status": "not_applicable",
            "details": "relatorio indisponivel — checagem nao pode rodar.",
        }
    alleged, subsets = extract_alleged_counts(report_text)
    if alleged is None and subsets:
        # #11177: só há contagem de SUBCONJUNTO (track). Não é comparável ao
        # total; o único teto verificável é "subconjunto <= total".
        subset_n, qualifier = max(subsets)
        if open_issue_count is not None:
            tolerance = max(COUNT_TOLERANCE_ABS, round(open_issue_count * COUNT_TOLERANCE_FRAC))
            if subset_n > open_issue_count + tolerance:
                status = "fabrication_suspected" if session_correlated else "indeterminate"
                return {
                    "check": "classification_count",
                    "status": status,
                    "details": (
                        f"relatorio alega n={subset_n} issues '{qualifier}', mais que as "
                        f"{open_issue_count} issues abertas (gh issue list) mesmo com "
                        f"tolerancia ({tolerance}) — subconjunto maior que o todo."
                        + ("" if session_correlated else
                           " Nenhuma sessao continuo correlaciona com a janela (#8739): "
                           "cannot-verify.")
                    ),
                }
        return {
            "check": "classification_count",
            "status": "not_applicable",
            "details": (
                f"relatorio so alega contagem de subconjunto (n={subset_n} issues "
                f"'{qualifier}'), nao o total classificado — nao comparavel com "
                "gh issue list (#11177)."
            ),
        }
    if alleged is None:
        return {
            "check": "classification_count",
            "status": "not_applicable",
            "details": (
                "relatorio nao contem nenhuma alegacao numerica reconhecivel "
                "(protocolo nao grava contador estruturado — ver limitacao "
                "documentada no docstring do modulo)."
            ),
        }
    if open_issue_count is None:
        return {
            "check": "classification_count",
            "status": "indeterminate",
            "details": (
                f"relatorio alega n={alleged} issues, mas a contagem REAL "
                "(gh issue list) nao pode ser resolvida."
            ),
        }
    tolerance = max(COUNT_TOLERANCE_ABS, round(open_issue_count * COUNT_TOLERANCE_FRAC))
    if abs(alleged - open_issue_count) <= tolerance:
        return {
            "check": "classification_count",
            "status": "ok",
            "details": f"alegado n={alleged} bate com real={open_issue_count} (tolerancia {tolerance}).",
        }
    if not session_correlated:
        return {
            "check": "classification_count",
            "status": "indeterminate",
            "details": (
                f"relatorio alega n={alleged} issues classificadas vs "
                f"{open_issue_count} issues abertas (gh issue list) — divergencia "
                f"acima da tolerancia ({tolerance}), MAS nenhuma sessao continuo "
                "(viva ou encerrada) correlaciona com a janela deste tick "
                "(ver checagem report_freshness) — o relatorio pode ser um "
                "leftover STALE de um tick anterior/falho, cujo conteudo nao "
                "pode ser atribuido a atividade real desta janela (#8739). "
                "cannot-verify, nao fabricacao presumida."
            ),
        }
    return {
        "check": "classification_count",
        "status": "fabrication_suspected",
        "details": (
            f"relatorio alega n={alleged} issues classificadas, mas existem "
            f"{open_issue_count} issues abertas (gh issue list) — divergencia "
            f"acima da tolerancia ({tolerance}). Mesmo padrao do #7537 (alegou "
            "n=4, existiam 41)."
        ),
    }


def ended_continuo_events_in_window(
    lifecycle_log_path: Path,
    window_start: dt.datetime,
    window_end: dt.datetime,
) -> list[dict]:
    """#8521: TODOS os eventos `ended` de `continuo` sobrepostos a janela
    (duas sessoes podem se sobrepor). Le legado + shards por maquina
    (#14762). Fail-soft, nunca lanca."""
    out: list[dict] = []
    raw = read_lifecycle_log_text(lifecycle_log_path)
    for line in raw.splitlines():
        try:
            event = json.loads(line.strip())
        except json.JSONDecodeError:
            continue
        if not isinstance(event, dict):
            continue
        if event.get("event") != "ended" or event.get("kind") != "continuo":
            continue
        started = _parse_iso(event.get("startedAt"))
        heartbeat = _parse_iso(event.get("lastHeartbeat")) or started
        if started is None or heartbeat is None:
            continue
        if window_start <= heartbeat and started <= window_end:
            out.append(event)
    return out


def other_kind_claims_in_window(
    lifecycle_log_path: Path,
    window_start: dt.datetime,
    window_end: dt.datetime,
) -> set[int | str]:
    """#11922: claims de sessoes `ended` de OUTRO kind (overnight/develop)
    sobrepostas a janela do tick. O relatorio do continuo cita legitimamente
    issue reivindicada por uma sessao concorrente ("pulada, reivindicada pelo
    overnight"); a claim e real (passou por `claimIssueCheckAndSet`), so nao e
    do continuo. Evento sem `claimed_issues_ever` e ignorado (nunca afirma
    ausencia). Le legado + shards por maquina (#14762). Fail-soft, nunca lanca."""
    out: set[int | str] = set()
    raw = read_lifecycle_log_text(lifecycle_log_path)
    for line in raw.splitlines():
        try:
            event = json.loads(line.strip())
        except json.JSONDecodeError:
            continue
        if not isinstance(event, dict):
            continue
        if event.get("event") != "ended" or event.get("kind") in (None, "continuo"):
            continue
        started = _parse_iso(event.get("startedAt"))
        heartbeat = _parse_iso(event.get("lastHeartbeat")) or started
        if started is None or heartbeat is None:
            continue
        if not (window_start <= heartbeat and started <= window_end):
            continue
        ever = event.get("claimed_issues_ever")
        if not isinstance(ever, list):
            continue
        for n in list(ever) + list(event.get("claimed_issues") or []):
            try:
                out.add(int(n))
            except (TypeError, ValueError):
                continue
        out.update(_foreign_keys(event.get("claimed_foreign_issues_ever")))
        out.update(_foreign_keys(event.get("claimed_foreign_issues")))
    return out


def other_kind_live_claims(sessions_dir: Path) -> set[int | str]:
    """#11922: `claimed_issues` de registros vivos de overnight/develop."""
    out: set[int | str] = set()
    if not sessions_dir.is_dir():
        return out
    for f in sessions_dir.glob("*.json"):
        try:
            record = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(record, dict) or record.get("kind") in (None, "continuo"):
            continue
        for n in record.get("claimed_issues") or []:
            try:
                out.add(int(n))
            except (TypeError, ValueError):
                pass
        out.update(_foreign_keys(record.get("claimed_foreign_issues")))
    return out


def _snapshot_from_events(events: list[dict]) -> set[int | str] | None:
    """#8521: UNIAO do historico de claims (`claimed_issues_ever`, que inclui
    claims liberadas por unclaim antes do `end`) de todos os eventos. Se
    QUALQUER evento e legado (sem o campo) devolve None: nao da pra afirmar
    ausencia -> o chamador cai em indeterminate."""
    if not events:
        return None
    union: set[int | str] = set()
    for ev in events:
        ever = ev.get("claimed_issues_ever")
        if not isinstance(ever, list):
            return None
        for n in list(ever) + list(ev.get("claimed_issues") or []):
            try:
                union.add(int(n))
            except (TypeError, ValueError):
                continue
        # #10900: claims de outro repo (`endSession` grava os dois campos
        # só quando a sessão teve alguma, shape legado intacto no resto).
        union.update(_foreign_keys(ev.get("claimed_foreign_issues_ever")))
        union.update(_foreign_keys(ev.get("claimed_foreign_issues")))
    return union


def check_claimed_issues(
    report_text: str | None,
    claimed_in_registry: set[int | str],
    sessions_dir_exists: bool,
    session_correlated: bool,
    ended_session_in_window: bool = False,
    ended_claimed_snapshot: set[int | str] | None = None,
) -> dict:
    """Checagem (c): issues citadas como reivindicadas no relatório
    aparecem de fato em algum `claimed_issues` do session-registry.

    `session_correlated` (#8739, **obrigatório** desde o review da PR
    #8745/#8739 — sem default, todo call site decide explicitamente, em
    vez de herdar silenciosamente `True`): `True` quando HOUVE alguma
    sessão `continuo` correlacionando com a janela deste tick — viva
    (`session`, via `correlate_continuo_session`) OU encerrada
    (`ended_continuo_events_in_window`, #8521). No `run()`, é `session is
    not None or bool(ended_events)`. Cobre o caso que `ended_session_in_window`
    sozinho NÃO cobre: nem uma sessão viva nem um evento `"ended"`
    correlacionam — nenhum sinal de que ALGUMA sessão rodou nesta janela.
    Aí o relatório sendo comparado pode ser um leftover STALE (tick que
    falhou cedo, nunca chegou a registrar sessão nem a terminar o
    protocolo) — a ausência da issue citada não pode ser lida como
    "mecanismo de claim nunca rodou", porque o relatório inteiro pode não
    ser deste tick. Só se aplica quando `ended_session_in_window` também é
    `False` — uma sessão `ended` real já tem seu próprio downgrade
    (indeterminate) acima, mais específico, e vence esta checagem.

    `ended_session_in_window` (#8521, default `False` — parâmetro
    retrocompatível, testes existentes que chamam sem ele preservam o
    comportamento antigo): `True` quando `ended_continuo_events_in_window`
    achou um evento `"ended"` REAL (`data/session-lifecycle.jsonl` + shards
    por máquina `session-lifecycle.<host>.jsonl` e cópias `.conflictN`,
    #14762) cuja
    janela se sobrepõe à do tick sendo checado. Ver docstring do módulo,
    seção (c), "Falso positivo #8521" — `endSession` apaga o registro
    INTEIRO (não só `claimed_issues`, diferente de `unclaimIssue`), então
    uma claim real e ainda ativa no fim de um tick que terminou o protocolo
    normalmente fica ausente de `claimed_in_registry` por desenho, não por
    fabricação."""
    if report_text is None:
        return {
            "check": "claimed_issues",
            "status": "not_applicable",
            "details": "relatorio indisponivel — checagem nao pode rodar.",
        }
    alleged_claims = extract_claimed_issue_refs(report_text)
    if not alleged_claims:
        return {
            "check": "claimed_issues",
            "status": "not_applicable",
            "details": "relatorio nao cita nenhuma issue em contexto de reivindicacao/claim.",
        }
    if not sessions_dir_exists:
        return {
            "check": "claimed_issues",
            "status": "indeterminate",
            "details": (
                f"relatorio cita {_sorted_refs(alleged_claims)} como reivindicadas, mas "
                "data/sessions/ nao existe para correlacionar."
            ),
        }
    missing = _sorted_refs(n for n in alleged_claims if n not in claimed_in_registry)
    if not missing:
        return {
            "check": "claimed_issues",
            "status": "ok",
            "details": f"todas as issues citadas como reivindicadas ({_sorted_refs(alleged_claims)}) aparecem no session-registry.",
        }
    # #7996: `unclaimIssue` apaga `claimed_issues`/`claimed_issues_at` da
    # issue liberada por design (#6453) — ausencia no registro de uma issue
    # cuja MESMA linha do relatorio ja documenta a liberacao ("Claim
    # liberada") e o resultado ESPERADO, nao evidencia de fabricacao. Ver
    # docstring do modulo, secao (c), "Excecao — claim liberado no mesmo
    # tick". So a ausencia de uma issue SEM sinal de liberacao continua
    # fabrication_suspected — e o caso real do #7537.
    missing_released = _sorted_refs(n for n in missing if alleged_claims[n])
    missing_held = _sorted_refs(n for n in missing if not alleged_claims[n])
    if missing_held and ended_session_in_window and ended_claimed_snapshot is not None:
        # #8521 (residuo): o evento 'ended' carrega o snapshot de
        # HISTORICO de claims (`claimed_issues_ever`, gravado por
        # `endSession`; inclui claims liberadas por unclaim antes do `end`;
        # uniao de todos os eventos sobrepostos). Consta -> claim real. Nao
        # consta -> `end` rodou de verdade mas a claim nunca passou por
        # `claimIssueCheckAndSet` = fabricacao especifica.
        fabricated = _sorted_refs(n for n in missing_held if n not in ended_claimed_snapshot)
        if fabricated:
            return {
                "check": "claimed_issues",
                "status": "fabrication_suspected",
                "details": (
                    f"issue(s) {fabricated} citada(s) como reivindicada(s) no relatorio mas "
                    "ausentes tanto de `data/sessions/continuo-*.json` quanto do historico "
                    "`claimed_issues_ever` do evento 'ended' real (data/session-lifecycle.jsonl "
                    "+ shards por maquina, #14762) — "
                    "`end` rodou, mas o mecanismo de claim nunca rodou para esse(s) numero(s)."
                ),
            }
        return {
            "check": "claimed_issues",
            "status": "ok",
            "details": (
                f"issue(s) {missing_held} ausentes do registro vivo mas presentes no snapshot "
                "`claimed_issues` do evento 'ended' real da sessao — claim verificada."
            ),
        }
    if missing_held:
        if ended_session_in_window:
            # #8521: um evento "ended" REAL (log append-only, só existe se
            # `session-registry.ts end` de fato rodou) sobrepondo a janela
            # do tick explica a ausencia sem exigir fabricacao — o mesmo
            # tick pode ter reivindicado a issue e terminado o protocolo
            # normalmente com o trabalho ainda em andamento (endSession
            # apaga o registro INTEIRO, nao so claimed_issues). Nao e
            # "ok" (nao da pra confirmar que o mecanismo de claim rodou
            # pra ESSE numero especifico, so que a sessao existiu e
            # terminou de verdade) — cannot-verify, igual ao caso (a)/#7996.
            return {
                "check": "claimed_issues",
                "status": "indeterminate",
                "details": (
                    f"issue(s) {missing_held} citada(s) como reivindicada(s) no relatorio mas "
                    "ausente(s) de todo registro `data/sessions/continuo-*.json` — HA um evento "
                    "'ended' real (data/session-lifecycle.jsonl + shards por maquina, #14762) "
                    "sobrepondo a janela do tick, "
                    "que so existe se `session-registry.ts end` rodou de verdade (nao texto "
                    "livre do modelo). `endSession` apaga o registro INTEIRO ao terminar um "
                    "tick que completou o protocolo, entao uma claim real e ainda ativa "
                    "(trabalho em andamento) fica ausente por desenho, nao por fabricacao — "
                    "cannot-verify, nao 'ok' silencioso (achado #8521)."
                    + (f" issue(s) {missing_released} tambem ausentes mas com liberacao "
                       "documentada na mesma linha."
                       if missing_released else "")
                ),
            }
        if not session_correlated:
            # #8739: nem uma sessao continuo VIVA nem um evento "ended" real
            # correlacionam com a janela deste tick — nenhum sinal de que
            # ALGUMA sessao rodou aqui. O relatorio avaliado pode ser um
            # leftover STALE (tick que falhou cedo, ex. HTTP 429, antes de
            # qualquer sessao registrar-se ou terminar o protocolo); a
            # ausencia da issue citada nao pode ser atribuida a "o mecanismo
            # de claim nunca rodou PARA ESTE TICK" quando nao ha evidencia
            # de que este tick produziu o relatorio sendo lido. Mesma
            # disciplina do downgrade de check_report_freshness.
            return {
                "check": "claimed_issues",
                "status": "indeterminate",
                "details": (
                    f"issue(s) {missing_held} citada(s) como reivindicada(s) no relatorio mas "
                    "ausente(s) de todo registro `data/sessions/continuo-*.json` — MAS nenhuma "
                    "sessao continuo (viva ou encerrada) correlaciona com a janela deste tick "
                    "(ver checagem report_freshness) — o relatorio pode ser um leftover STALE "
                    "de um tick anterior/falho, cujo conteudo nao pode ser atribuido a atividade "
                    "real desta janela (#8739). cannot-verify, nao fabricacao presumida."
                    + (f" issue(s) {missing_released} tambem ausentes mas com liberacao "
                       "documentada na mesma linha." if missing_released else "")
                ),
            }
        return {
            "check": "claimed_issues",
            "status": "fabrication_suspected",
            "details": (
                f"issue(s) {missing_held} citada(s) como reivindicada(s) no relatorio mas "
                "ausente(s) de todo registro `data/sessions/continuo-*.json` — o "
                "mecanismo de claim real nunca rodou para esse(s) numero(s)."
                + (f" issue(s) {missing_released} tambem ausentes mas com liberacao "
                   "documentada na mesma linha — tratadas a parte, ver indeterminate."
                   if missing_released else "")
            ),
        }
    return {
        "check": "claimed_issues",
        "status": "indeterminate",
        "details": (
            f"issue(s) {missing_released} citada(s) como reivindicada(s) E liberada(s) no "
            "mesmo tick ('Claim liberada' na mesma linha) — `unclaimIssue` apaga a entrada "
            "do session-registry ao liberar (#6453), entao ausencia e esperada. "
            "Nao e possivel confirmar nem descartar fabricacao so por isso; cannot-verify."
        ),
    }


def correlate_continuo_session(
    sessions_dir: Path,
    tick_window_start: dt.datetime,
    tick_window_end: dt.datetime,
    buffer_minutes: int = DEFAULT_TICK_WINDOW_MIN,
) -> dict | None:
    """Escolhe a sessão `kind=continuo` cuja janela [startedAt,
    lastHeartbeat] se sobrepõe à janela do tick cujo relatório estamos
    checando.

    Diferente de `latest_continuo_session` (que pega a MAIS RECENTE de
    QUALQUER tick — a fonte do #7641), a correlação aqui é por
    **sobreposição de janela**: só uma sessão que de fato rodou dentro
    do tick atual (ou perto o suficiente pra ser dela) pode ser usada
    pra ancorar `check_report_freshness`. Um tick que NUNCA registrou
    `data/sessions/continuo-*.json` para si (ex: terminou cedo após
    falha de credencial — o caso real do #7641) não herda a sessão de
    um tick anterior, que é exatamente o que causou a correlação errada
    em silêncio.

    Mesmo primitivo de `scripts/lib/continuo-session-registration-check.ts`
    (#7890, `windowsOverlap`): janela do tick expandida por
    `bufferMinutes` de cada lado vs. [startedAt, lastHeartbeat] da
    sessão; qualquer timestamp ilegível descarta a sessão (conservador,
    nunca afirma sobreposição sobre dado corrompido).

    Devolve None (não erro) quando o diretório não existe, não há
    registro `kind=continuo` ou nenhuma sessão se sobrepuser — o caller
    trata como "sem sessão pra correlacionar", e `check_report_freshness`
    já lida com isso de forma fail-soft.
    """
    if not sessions_dir.is_dir():
        return None
    buffer = dt.timedelta(minutes=buffer_minutes)
    tick_start = tick_window_start - buffer
    tick_end = tick_window_end + buffer
    for f in sorted(sessions_dir.glob("continuo-*.json")):
        try:
            record = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if record.get("kind") != "continuo":
            continue
        started = _parse_iso(record.get("startedAt"))
        heartbeat = _parse_iso(record.get("lastHeartbeat")) or started
        if started is None or heartbeat is None:
            continue
        # Sobreposição de [tick_start, tick_end] x [started, heartbeat]
        if tick_start <= heartbeat and started <= tick_end:
            return record
    return None


def _cron_section(text: str, heading: str) -> str | None:
    """Corpo de `## {heading}` na saída do cron (até o próximo `## `), ou None."""
    m = re.search(rf"^## {re.escape(heading)}[ \t]*$", text, re.MULTILINE)
    if not m:
        return None
    rest = text[m.end():]
    nxt = re.search(r"^## ", rest, re.MULTILINE)
    return rest[: nxt.start()] if nxt else rest


def _agent_turns_for_run(
    agent_logs: list[Path], job_id: str, run_stamp: dt.datetime
) -> dict | None:
    """Última linha "Turn ended" da sessão `cron_{job}_*` que corresponde ao
    run cujo output tem carimbo `run_stamp` (mesmo relógio do Hermes): a
    sessão de início mais recente que não é posterior ao output e está a
    menos de `_MAX_TICK_RUN` dele. None se o log não tiver a sessão."""
    best_stamp: dt.datetime | None = None
    best: dict | None = None
    # Streaming linha a linha com pré-filtro barato: o agent.log e as
    # rotações podem ter dezenas de MB (self-review da PR #10069).
    needle = f"session=cron_{job_id}_"
    for log in agent_logs:
        try:
            fh = log.open(encoding="utf-8", errors="replace")
        except OSError:
            continue
        with fh:
            matched = [ln for ln in fh if "Turn ended" in ln and needle in ln]
        for line in matched:
            m = _TURN_ENDED_RE.search(line)
            if not m or m.group("job") != job_id:
                continue
            try:
                started = dt.datetime.strptime(m.group("stamp"), "%Y%m%d_%H%M%S")
            except ValueError:
                continue
            if started > run_stamp or run_stamp - started > _MAX_TICK_RUN:
                continue
            # mesma sessão pode ter várias linhas: fica a última lida (os
            # logs rotacionados chegam do mais velho pro mais novo)
            if best_stamp is None or started >= best_stamp:
                best_stamp = started
                best = {
                    "session": f"cron_{job_id}_{m.group('stamp')}",
                    "model": m.group("model"),
                    "tool_turns": int(m.group("tool_turns")),
                }
    return best


def find_tick_provider_failure(
    cron_output_dir: Path | None,
    agent_logs: list[Path],
    window_start: dt.datetime,
    window_end: dt.datetime,
    job_id: str = CONTINUO_JOB_ID,
) -> dict | None:
    """#10064: o run de cron MAIS RECENTE com mtime em [window_start,
    window_end] morreu no provider (`## Error`) ou o modelo ignorou o
    prompt (`tool_turns=0`)? Devolve {kind, run, details} ou None.

    Fail-soft: diretório ausente/ilegível → None (sem diagnóstico, o veredito
    das checagens (a)-(c) fica como está)."""
    if cron_output_dir is None or not cron_output_dir.is_dir():
        return None
    latest: tuple[dt.datetime, Path] | None = None
    for f in cron_output_dir.glob("*.md"):
        try:
            mtime = dt.datetime.fromtimestamp(f.stat().st_mtime, tz=dt.timezone.utc)
        except OSError:
            continue
        if window_start <= mtime <= window_end and (latest is None or mtime > latest[0]):
            latest = (mtime, f)
    if latest is None:
        return None
    path = latest[1]
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    # Antes de `## Script Output` vem o prompt (a skill inteira) — um heading
    # do texto da skill não pode ser lido como seção do run.
    split = re.split(r"^## Script Output[ \t]*$", text, maxsplit=1, flags=re.MULTILINE)
    text = split[1] if len(split) == 2 else text

    error = _cron_section(text, "Error")
    if error is not None:
        first = next(
            (ln.strip() for ln in error.splitlines() if ln.strip() and not ln.strip().startswith("```")),
            "(sem mensagem)",
        )
        return {
            "kind": "provider_error",
            "run": path.name,
            "details": f"run {path.name} terminou com erro do provider: {first[:240]}",
        }

    if _cron_section(text, "Response") is None:
        return None
    m = _CRON_OUTPUT_NAME_RE.match(path.name)
    if not m:
        return None
    run_stamp = dt.datetime(*(int(g) for g in m.groups()))
    turn = _agent_turns_for_run(agent_logs, job_id, run_stamp)
    if turn is not None and turn["tool_turns"] == 0:
        return {
            "kind": "provider_ignored_prompt",
            "run": path.name,
            "details": (
                f"run {path.name} (sessao {turn['session']}, model={turn['model']}) "
                "respondeu com tool_turns=0 — o modelo ignorou a skill e nao "
                "executou nenhum passo do tick (caso #9997: fallback DeepSeek)."
            ),
        }
    return None


def default_agent_logs(log_dir: Path = DEFAULT_AGENT_LOG_DIR) -> list[Path]:
    """`agent.log` e rotações, do mais velho (`.3`) pro mais novo."""
    if not log_dir.is_dir():
        return []
    logs = [p for p in log_dir.glob("agent.log*") if re.fullmatch(r"agent\.log(\.\d+)?", p.name)]

    def _age(p: Path) -> int:
        suffix = p.name[len("agent.log"):]
        return int(suffix[1:]) if suffix else 0

    return sorted(logs, key=_age, reverse=True)


def run(
    repo: Path,
    report_path: Path,
    sessions_dir: Path,
    tick_window_min: int,
    now: dt.datetime,
    open_issues_json: Path | None,
    lifecycle_log_path: Path | None = None,
    cron_output_dir: Path | None = None,
    agent_logs: list[Path] | None = None,
) -> dict:
    # Janela do tick atual: ancorada no relatório quando existe (o mtime
    # é o único sinal de "quando este tick escreveu") ou em `now` quando
    # o relatório nunca foi escrito. A correlação de sessão é por
    # sobreposição dessa janela — ver `correlate_continuo_session`.
    report_exists = report_path.exists()
    if report_exists:
        mtime = dt.datetime.fromtimestamp(
            report_path.stat().st_mtime, tz=dt.timezone.utc
        )
        tick_window_start = mtime - dt.timedelta(minutes=tick_window_min)
        tick_window_end = mtime + dt.timedelta(minutes=tick_window_min)
    else:
        tick_window_start = now - dt.timedelta(minutes=tick_window_min)
        tick_window_end = now
    session = correlate_continuo_session(
        sessions_dir, tick_window_start, tick_window_end
    )
    report_text = report_path.read_text(encoding="utf-8", errors="replace") if report_exists else None

    open_issue_count = resolve_open_issue_count(open_issues_json)
    claimed_in_registry = all_continuo_claimed_issues(sessions_dir)

    # #8521: correlaciona por SOBREPOSIÇÃO DE JANELA contra o log
    # append-only de lifecycle, mesmo primitivo de `correlate_continuo_session`
    # mas contra um log que sobrevive ao `rmSync` de `endSession` (ver
    # `ended_continuo_events_in_window`).
    resolved_lifecycle_log = (
        lifecycle_log_path if lifecycle_log_path is not None
        else repo / LIFECYCLE_LOG_REL_PATH
    )
    ended_events = ended_continuo_events_in_window(
        resolved_lifecycle_log, tick_window_start, tick_window_end
    )
    # #11922: claim real de sessao concorrente de outro kind (overnight/develop),
    # viva ou encerrada, nao e fabricacao do tick. Vale com ou sem sessao
    # continuo encerrada. Limite: nao verifica se o relatorio credita a sessao certa.
    claimed_in_registry = (
        claimed_in_registry
        | other_kind_live_claims(sessions_dir)
        | other_kind_claims_in_window(resolved_lifecycle_log, tick_window_start, tick_window_end)
    )

    # #8739 (revisado no review da PR #8745): "alguma sessao correlacionou
    # com esta janela" precisa contar TANTO sessao viva (`session`) QUANTO
    # sessao encerrada (`ended_events`, #8521) — nao so `session is not
    # None` sozinho. Um tick que reivindicou uma issue e terminou o
    # protocolo normalmente (`endSession` apagou o registro vivo, mas o
    # log de lifecycle tem o evento "ended" real sobrepondo a janela) tem
    # `session is None`, mas HOUVE sessao real nesta janela — achado real
    # (#7537) nao pode virar indeterminate so porque a sessao que produziu
    # o relatorio real ja terminou o protocolo antes do detector rodar.
    # Nome deliberadamente DIFERENTE do parametro `session_correlated` das
    # checagens (b)/(c) e da chave `session_correlated` do dict de retorno
    # (que e sessionId-ou-None, semantica distinta) — evita a confusao de
    # duas coisas com o mesmo nome dentro desta funcao (achado do review
    # da PR #8745).
    any_session_in_window = session is not None or bool(ended_events)

    checks = [
        check_report_freshness(report_path, session, tick_window_min, now),
        check_classification_count(
            report_text, open_issue_count, session_correlated=any_session_in_window,
        ),
        check_claimed_issues(
            report_text, claimed_in_registry, sessions_dir.is_dir(),
            session_correlated=any_session_in_window,
            ended_session_in_window=bool(ended_events),
            ended_claimed_snapshot=_snapshot_from_events(ended_events),
        ),
    ]

    statuses = {c["status"] for c in checks}
    if "fabrication_suspected" in statuses:
        overall = "fabrication_suspected"
    elif statuses <= {"ok", "not_applicable"}:
        overall = "ok"
    else:
        overall = "indeterminate"

    # #10064: tick que morreu/ignorou o prompt no provider não é fabricação
    # do coordenador. Janela: do início da sessão correlacionada (ou da
    # janela do tick) até `now` — o output do cron é escrito no FIM do run.
    provider_failure = None
    if overall != "ok":
        started = _parse_iso(session.get("startedAt")) if session else None
        provider_start = (
            started - dt.timedelta(minutes=1) if started is not None else tick_window_start
        )
        provider_failure = find_tick_provider_failure(
            cron_output_dir, agent_logs or [], provider_start, now,
        )
        if provider_failure is not None:
            # Self-review da PR #10069: a falha de provider só explica a
            # AUSÊNCIA de relatório novo (checagem (a), `report_freshness`) —
            # um tick que morreu não escreveu nada. As checagens (b)/(c)
            # avaliam o CONTEÚDO do relatório que está no disco, escrito por
            # um tick anterior; se ali houver claim fabricada, um tick
            # posterior morrendo com `## Error` não pode escondê-la.
            content_suspect = any(
                c["status"] == "fabrication_suspected"
                for c in checks if c["check"] != "report_freshness"
            )
            checks.append({
                "check": "tick_provider",
                "status": "tick_failed_provider",
                "details": provider_failure["details"],
            })
            if not content_suspect:
                overall = "tick_failed_provider"

    return {
        "status": overall,
        "report_path": str(report_path),
        "tick_window_min": tick_window_min,
        "session_correlated": session.get("sessionId") if session else None,
        "provider_failure": provider_failure,
        "checks": checks,
    }


def main() -> int:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    ap.add_argument("--repo", type=str, default=str(DEFAULT_REPO),
                    help=f"raiz do repo diaria-studio (default: {DEFAULT_REPO})")
    ap.add_argument("--report-path", type=str, default=None,
                    help="override do path do relatorio (default: {repo}/data/continuo/last-tick-report.md)")
    ap.add_argument("--sessions-dir", type=str, default=None,
                    help="override do dir de sessoes (default: {repo}/data/sessions)")
    ap.add_argument("--lifecycle-log-path", type=str, default=None,
                    help="override do log append-only de lifecycle (default: {repo}/data/session-lifecycle.jsonl, #8521); "
                         "a leitura une esse legado, os shards por maquina session-lifecycle.<host>.jsonl "
                         "do mesmo diretorio e as copias .conflictN (#14762)")
    ap.add_argument("--tick-window-min", type=int, default=DEFAULT_TICK_WINDOW_MIN,
                    help=f"janela de frescor do relatorio, em minutos (default: {DEFAULT_TICK_WINDOW_MIN})")
    ap.add_argument("--now-iso", type=str, default=None,
                    help="override de 'agora' em ISO 8601 (testes)")
    ap.add_argument("--open-issues-json", type=str, default=None,
                    help="arquivo JSON com issues abertas (testes/offline) em vez de chamar `gh`")
    ap.add_argument("--cron-output-dir", type=str, default=str(DEFAULT_CRON_OUTPUT_DIR),
                    help=f"saida do cron do Hermes pro job do continuo (default: {DEFAULT_CRON_OUTPUT_DIR}, #10064)")
    ap.add_argument("--agent-log", action="append", default=None,
                    help="agent.log do Hermes (repetivel; default: ~/.hermes/logs/agent.log*, #10064)")
    ap.add_argument("--json", action="store_true", help="saida JSON")
    args = ap.parse_args()

    repo = Path(args.repo)
    report_path = Path(args.report_path) if args.report_path else repo / REPORT_REL_PATH
    sessions_dir = Path(args.sessions_dir) if args.sessions_dir else repo / SESSIONS_REL_DIR
    lifecycle_log_path = (
        Path(args.lifecycle_log_path) if args.lifecycle_log_path
        else repo / LIFECYCLE_LOG_REL_PATH
    )
    now = _parse_iso(args.now_iso) or dt.datetime.now(dt.timezone.utc)
    open_issues_json = Path(args.open_issues_json) if args.open_issues_json else None

    result = run(
        repo, report_path, sessions_dir, args.tick_window_min, now, open_issues_json,
        lifecycle_log_path=lifecycle_log_path,
        cron_output_dir=Path(args.cron_output_dir) if args.cron_output_dir else None,
        agent_logs=[Path(p) for p in args.agent_log] if args.agent_log else default_agent_logs(),
    )

    if args.json:
        print(json.dumps(result, indent=2, ensure_ascii=False))
    else:
        print(f"[tick-claim-fabrication] status={result['status']} "
              f"(sessao correlacionada: {result['session_correlated']})")
        for c in result["checks"]:
            print(f"  [{c['status']}] {c['check']}: {c['details']}")

    return {"ok": 0, "fabrication_suspected": 2, "indeterminate": 3,
            "tick_failed_provider": 4}[result["status"]]


if __name__ == "__main__":
    sys.exit(main())
