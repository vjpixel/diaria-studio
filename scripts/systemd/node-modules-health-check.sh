#!/bin/sh
# node-modules-health-check.sh (#6030)
#
# Watchdog em shell (sem node/tsx, salvo o check 3) para o modo de falha do incidente
# 260824: node_modules esvaziado → toda task systemd do checkout falha com
# ERR_MODULE_NOT_FOUND → e os PRÓPRIOS alarmes (todos tsx no mesmo checkout)
# morrem junto, ninguém é avisado.
#
# Os checks 1 e 2 e o alerta não dependem de nada dentro de node_modules:
#   - sh + coreutils + gh (CLI GitHub, pré-autenticado nesta máquina).
#   - Notificação = issue no GitHub (mesmo canal da rede de alarmes tsx,
#     mas por caminho independente).
#
# Checks:
#   1. node_modules/.bin/tsx existe no checkout.
#   2. Units diaria-*.service --user em estado failed (sweep barato, redundância
#      com Diaria-Systemd-Failed-Units-Alarm — que é tsx e morre na mesma causa).
#   3. (#17442) versão instalada bate com o package-lock.json. Roda em tsx, só
#      quando o check 1 passou: as tasks chamam syncCode() e nada instala aqui.
#
# Carência do check 3: só alarma se a leitura anterior também falhou (merge que
# mexe no lockfile ou `npm install` em curso passam sozinhos).
#
# Dedupe/cooldown: o estado guarda uma linha `tipo timestamp` por problema já
# alertado; um tipo sem alerta nos últimos ALERT_COOLDOWN_SECS (default 4h)
# fura o cooldown dos outros. DIARIA_NODE_MODULES não vale para a comparação do
# check 3, que lê $CHECKOUT/node_modules. Se o gh falhar (rede),
# escreve fallback em ALERT_FALLBACK_FILE e sai 1 — tentará de novo no próximo
# tick do timer.
#
# Testável sem tocar produção: PATH_CHECK_DIR e FAILED_UNITS_CMD são
# sobrescrevíveis por env (usados nos testes ao vivo do próprio fix).

set -u

CHECKOUT="${DIARIA_CHECKOUT:-/home/vjpixel/diaria-studio}"
PATH_CHECK_DIR="${DIARIA_NODE_MODULES:-$CHECKOUT/node_modules}"
TSX_BIN="$PATH_CHECK_DIR/.bin/tsx"
FAILED_UNITS_CMD="${DIARIA_FAILED_UNITS_CMD:-systemctl --user list-units 'diaria-*.service' --state=failed --plain --no-legend}"
STATE_FILE="${DIARIA_HEALTH_STATE:-$HOME/.cache/diaria/node-modules-health.state}"
FALLBACK_FILE="${DIARIA_HEALTH_FALLBACK:-$HOME/.cache/diaria/node-modules-health.ALERT}"
ALERT_COOLDOWN_SECS="${DIARIA_ALERT_COOLDOWN_SECS:-14400}"
DEFAULT_DEPS_CHECK_CMD='timeout 60 "$TSX_BIN" "$CHECKOUT/scripts/check-node-modules-integrity.ts" --lockfile-only --root "$CHECKOUT"'
DEPS_CHECK_CMD="${DIARIA_DEPS_CHECK_CMD:-$DEFAULT_DEPS_CHECK_CMD}"
ALERT_LABELS="bug,P1,alarm"
# A unit roda com cwd em $HOME, que não é repo git: sem isto o `gh` sempre falha.
export GH_REPO="${GH_REPO:-vjpixel/diaria-studio}"
DEPS_PENDING_FILE="$STATE_FILE.deps-pending"
GH_ERR_FILE="$STATE_FILE.gh-err"

mkdir -p "$(dirname "$STATE_FILE")"

problems=""
kinds=""

# --- Check 1: tsx presente -------------------------------------------------
if [ ! -x "$TSX_BIN" ]; then
    kinds="$kinds tsx"
    problems="$problems
- \`$TSX_BIN\` ausente ou não-executável — tasks systemd do checkout falham com ERR_MODULE_NOT_FOUND (modo do incidente #6030)."
fi

# --- Check 2: units diaria-* failed ----------------------------------------
failed_units=$(eval "$FAILED_UNITS_CMD" 2>/dev/null | tr -d '●' | awk '{for(i=1;i<=NF;i++) if ($i ~ /\.service$/) print $i}' | sort -u)
if [ -n "$failed_units" ]; then
    indented=$(echo "$failed_units" | sed 's/^/- `/; s/$/`/')
    kinds="$kinds units"
    problems="$problems
Units diaria-*.service --user em estado failed:
$indented"
fi

# --- Check 3: dependências x lockfile (#17442) -----------------------------
deps_status=0
if [ -x "$TSX_BIN" ]; then
    deps_out=$(eval "$DEPS_CHECK_CMD" 2>&1)
    deps_status=$?
fi
if [ "$deps_status" -eq 0 ]; then
    rm -f "$DEPS_PENDING_FILE"
elif [ ! -f "$DEPS_PENDING_FILE" ] && touch "$DEPS_PENDING_FILE"; then
    : # 1ª leitura ruim: espera a próxima (sem marcador gravável, alarma já)
elif [ "$deps_status" -eq 3 ]; then
    kinds="$kinds deps"
    problems="$problems
- Dependências defasadas: $deps_out. Rodar \`npm install --no-save\` no checkout principal."
else
    kinds="$kinds deps-check"
    problems="$problems
- Comparação das dependências com o lockfile não rodou (exit $deps_status): $(printf '%s' "$deps_out" | head -n 15)"
fi

if [ -z "$problems" ]; then
    # Saudável: limpa estado de alerta anterior e fallback pendente.
    rm -f "$STATE_FILE" "$FALLBACK_FILE"
    exit 0
fi

host=$(hostname)
date_str=$(date -u +"%Y-%m-%d %H:%M UTC")
body="# ⚠️ node-modules health-check (#6030)

**Host:** $host
**Quando:** $date_str

Detecções:$problems

_Alarme gerado por \`scripts/systemd/node-modules-health-check.sh\` — alerta por caminho INDEPENDENTE de node/tsx (a rede tsx de alarmes morre junto com o checkout, #6030); só o check de dependências usa tsx. Cooldown ${ALERT_COOLDOWN_SECS}s; reabre/recomenta se persistir._"

# --- Debounce ----------------------------------------------------------------
now=$(date +%s)
due=0
# Tipo que sumiu sai do estado: se voltar, alarma de novo, sem herdar cooldown.
if [ -f "$STATE_FILE" ]; then
    awk -v cur="$kinds" 'BEGIN { split(cur, a, " "); for (i in a) seen[a[i]] = 1 } NF == 2 && ($1 in seen)' "$STATE_FILE" > "$STATE_FILE.tmp" && mv "$STATE_FILE.tmp" "$STATE_FILE"
fi
for kind in $kinds; do
    # Só epoch de 10 dígitos: `089` ou número enorme abortam o `$(( ))` do dash.
    # Ausente, corrompido ou no futuro conta como não alertado.
    last=$(awk -v k="$kind" '$1 == k && length($2) == 10 && $2 ~ /^[1-9][0-9]*$/ { print $2; exit }' "$STATE_FILE" 2>/dev/null)
    if [ -z "$last" ] || [ "$last" -gt "$now" ] || [ $((now - last)) -ge "$ALERT_COOLDOWN_SECS" ]; then
        due=1
    fi
done
if [ "$due" -eq 0 ]; then
    # Em cooldown e ainda doente: mantém fallback em disco como evidência.
    printf '%s\n' "$body" > "$FALLBACK_FILE"
    exit 0
fi

save_state() {
    for kind in $kinds; do echo "$kind $now"; done > "$STATE_FILE.tmp" && mv "$STATE_FILE.tmp" "$STATE_FILE"
}

title="[diar.ia.br] node-modules health-check: checkout com problema (tsx, dependências ou units)"
marker="node-modules health-check"

# Dedupe: se já existe issue aberta deste alarme, comenta nela em vez de criar outra.
existing=$(gh issue list --state open --search "$marker in:title" --json number --jq '.[0].number' 2>"$GH_ERR_FILE")

if [ -n "$existing" ] && [ "$existing" != "null" ]; then
    if printf '%s\n' "$body" | gh issue comment "$existing" --body-file - >/dev/null 2>"$GH_ERR_FILE"; then
        save_state
        rm -f "$FALLBACK_FILE"
        exit 0
    fi
else
    created=$(printf '%s\n' "$body" | gh issue create --title "$title" --body-file - --label "$ALERT_LABELS" 2>"$GH_ERR_FILE")
    if [ -n "$created" ]; then
        save_state
        rm -f "$FALLBACK_FILE"
        logger -t diaria-health-check "alerta entregue: $created"
        exit 0
    fi
fi

# gh falhou (rede/auth?): registra fallback em disco e sinaliza erro.
printf '%s\n' "$body" > "$FALLBACK_FILE"
logger -t diaria-health-check "ERRO: problema detectado mas entrega via gh falhou; evidência em $FALLBACK_FILE (gh: $(head -n 1 "$GH_ERR_FILE" 2>/dev/null))"
exit 1
