#!/usr/bin/env bash
# Teste de regressão #8740 — register-continuo-tick.sh precisa:
#   1. Gerar o SESSION_ID no formato hermes-cron-<job>-<ts> e IMPRIMIR em
#      stdout mesmo quando o registro falha (o chamador precisa do id de
#      qualquer forma, fail-soft).
#   2. Ao registrar com sucesso, chamar `npx tsx scripts/lib/session-
#      registry.ts register --kind continuo --session-id <id>` (nunca
#      `overnight`/`develop` — mesma classe de erro do #6483) e gravar o
#      SESSION_ID no path estável ($SESSION_ID_FILE_OVERRIDE).
#   3. Ao falhar (rc != 0 do `npx` fake, ou `cd` pro repo falhando), NUNCA
#      abortar (`set -e` não propaga pro chamador) — sempre sair 0, sempre
#      imprimir o SESSION_ID, e nunca sobrescrever o arquivo estável com
#      lixo.
#
# Usa um `npx` FAKE no PATH — nunca chama o `session-registry.ts` real
# (evitaria escrever em `data/sessions/` de verdade, que é o junction
# Google Drive compartilhado entre máquinas — #7699/#5227 já ensinaram o preço
# de tocar esse diretório por engano num teste).
#
# Uso: bash hermes/scripts/register-continuo-tick.test.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$DIR/register-continuo-tick.sh"
FAILED=0

assert_eq() {
  local desc="$1" expected="$2" actual="$3"
  if [ "$expected" != "$actual" ]; then
    echo "FAIL: $desc — esperado [$expected], obtido [$actual]"
    FAILED=1
  else
    echo "ok: $desc"
  fi
}

assert_contains() {
  local desc="$1" haystack="$2" needle="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    echo "ok: $desc"
  else
    echo "FAIL: $desc — esperava conter [$needle], obtido [$haystack]"
    FAILED=1
  fi
}

WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

mkdir -p "$WORKDIR/bin" "$WORKDIR/repo"
NPX_CALL_LOG="$WORKDIR/npx-calls.log"
NPX_RC_FILE="$WORKDIR/npx-rc"
echo 0 > "$NPX_RC_FILE"
# #14355: quantas chamadas de `register` ainda devem falhar antes de o fake
# voltar a obedecer o NPX_RC_FILE (simula falha transitória + retry).
REGISTER_FAILS_FILE="$WORKDIR/register-fails"
echo 0 > "$REGISTER_FAILS_FILE"

# Nunca deixar o teste escrever o log do pré-script no ~/.hermes real
# (#14355): todo caso usa um log no WORKDIR, salvo o que testa o default
# (e esse troca o HOME).
export HERMES_CONTINUO_PRE_SCRIPT_LOG="$WORKDIR/pre-script.log"
export REGISTER_RETRY_DELAY_OVERRIDE=0

cat > "$WORKDIR/bin/npx" <<EOF
#!/usr/bin/env bash
echo "\$*" >> "$NPX_CALL_LOG"
rc=\$(cat "$NPX_RC_FILE")
case "\$2" in
  *session-registry*)
    fails=\$(cat "$REGISTER_FAILS_FILE")
    if [ "\$fails" -gt 0 ]; then
      echo \$((fails - 1)) > "$REGISTER_FAILS_FILE"
      echo "boom transitório: EBUSY data/sessions" >&2
      exit 7
    fi
    ;;
esac
if [ "\$rc" = "0" ]; then
  case "\$2" in
    *sweep-continuo-orphan-sessions*) echo "sweep: ok" ;;
    *) echo "session-registry: registered data/sessions/continuo-fake-\$7.json" ;;
  esac
else
  echo "boom: registro falhou de propósito" >&2
fi
exit "\$rc"
EOF
chmod +x "$WORKDIR/bin/npx"

run_script() {
  local session_id_file="$1"
  PATH="$WORKDIR/bin:$PATH" \
    REPO_ROOT_OVERRIDE="$WORKDIR/repo" \
    SESSION_ID_FILE_OVERRIDE="$session_id_file" \
    SESSION_TS_OVERRIDE="20260924T120000Z" \
    "$SCRIPT" "test-job-id"
}

# ── Caso 1: registro com sucesso ──
: > "$NPX_RC_FILE"; echo 0 > "$NPX_RC_FILE"
: > "$NPX_CALL_LOG"
SID_FILE_1="$WORKDIR/session-id-1"
OUT1=$(run_script "$SID_FILE_1")
RC1=$?

assert_eq "sucesso — exit code é 0" "0" "$RC1"
assert_eq "sucesso — SESSION_ID impresso em stdout" "hermes-cron-test-job-id-20260924T120000Z" "$OUT1"
if [ -f "$SID_FILE_1" ]; then
  assert_eq "sucesso — SESSION_ID gravado no arquivo estável" "hermes-cron-test-job-id-20260924T120000Z" "$(cat "$SID_FILE_1")"
else
  echo "FAIL: sucesso — arquivo estável não foi criado"
  FAILED=1
fi
CALL1="$(cat "$NPX_CALL_LOG")"
assert_contains "sucesso — chamou tsx session-registry.ts" "$CALL1" "scripts/lib/session-registry.ts"
assert_contains "sucesso — subcomando register" "$CALL1" "register"
assert_contains "sucesso — kind continuo (nunca overnight/develop, #6483)" "$CALL1" "--kind continuo"
assert_contains "sucesso — session-id propagado" "$CALL1" "--session-id hermes-cron-test-job-id-20260924T120000Z"
# #10002: sweep de sessões órfãs do MESMO job roda antes do register,
# excluindo a sessão nova.
assert_contains "sucesso — sweep de órfãs chamado (#10002)" "$CALL1" "scripts/sweep-continuo-orphan-sessions.ts --job test-job-id --exclude hermes-cron-test-job-id-20260924T120000Z"
# #10064: o sweep recebe a saída do cron do job pra encerrar na hora o tick
# anterior que morreu no provider (## Error), sem esperar o corte de 6h.
assert_contains "sucesso — sweep recebe --cron-output-dir do job (#10064)" "$CALL1" "--cron-output-dir $HOME/.hermes/cron/output/test-job-id"
assert_eq "sucesso — sweep vem ANTES do register (#10002)" "sweep-continuo-orphan-sessions" "$(head -n1 "$NPX_CALL_LOG" | grep -o 'sweep-continuo-orphan-sessions')"

# ── Caso 2: registro falha (rc != 0) — fail-soft ──
echo 1 > "$NPX_RC_FILE"
: > "$NPX_CALL_LOG"
SID_FILE_2="$WORKDIR/session-id-2"
OUT2=$(run_script "$SID_FILE_2")
RC2=$?

assert_eq "falha do register — exit code do wrapper continua 0 (fail-soft)" "0" "$RC2"
assert_eq "falha do register — SESSION_ID ainda é impresso em stdout" "hermes-cron-test-job-id-20260924T120000Z" "$OUT2"
if [ -f "$SID_FILE_2" ]; then
  echo "FAIL: falha do register — arquivo estável não deveria ser criado quando o registro falhou"
  FAILED=1
else
  echo "ok: falha do register — arquivo estável não foi criado (nada pra reusar)"
fi
# #14355: falha persistente → exatamente 2 tentativas (1 retry), nunca mais.
assert_eq "falha do register — register tentado 2 vezes (1 retry, #14355)" "2" "$(grep -c 'session-registry.ts register' "$NPX_CALL_LOG")"

# ── Caso 5 (#14355): falha transitória — 1ª tentativa falha, a 2ª registra ──
echo 0 > "$NPX_RC_FILE"
echo 1 > "$REGISTER_FAILS_FILE"
: > "$NPX_CALL_LOG"
: > "$HERMES_CONTINUO_PRE_SCRIPT_LOG"
SID_FILE_5="$WORKDIR/session-id-5"
OUT5=$(run_script "$SID_FILE_5")
RC5=$?
assert_eq "retry — exit code 0" "0" "$RC5"
assert_eq "retry — SESSION_ID impresso só ele em stdout" "hermes-cron-test-job-id-20260924T120000Z" "$OUT5"
assert_eq "retry — register chamado 2 vezes" "2" "$(grep -c 'session-registry.ts register' "$NPX_CALL_LOG")"
if [ -f "$SID_FILE_5" ]; then
  assert_eq "retry — 2ª tentativa grava o arquivo estável" "hermes-cron-test-job-id-20260924T120000Z" "$(cat "$SID_FILE_5")"
else
  echo "FAIL: retry — arquivo estável não foi criado depois da 2ª tentativa bem-sucedida"
  FAILED=1
fi
LOG5="$(cat "$HERMES_CONTINUO_PRE_SCRIPT_LOG")"
assert_contains "retry — log guarda o exit da 1ª tentativa" "$LOG5" "register tentativa 1/2 exit=7"
assert_contains "retry — log guarda a causa (stderr do register)" "$LOG5" "boom transitório: EBUSY data/sessions"
assert_contains "retry — log guarda o exit da 2ª tentativa" "$LOG5" "register tentativa 2/2 exit=0"
assert_contains "retry — linha do log leva o SESSION_ID" "$LOG5" "hermes-cron-test-job-id-20260924T120000Z [register-continuo-tick]"
if grep -qE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z ' "$HERMES_CONTINUO_PRE_SCRIPT_LOG"; then
  echo "ok: retry — linhas do log começam com timestamp UTC"
else
  echo "FAIL: retry — linha do log sem timestamp UTC: [$LOG5]"
  FAILED=1
fi

# ── Caso 6 (#14355): falha persistente fica no log com os 2 exits ──
echo 1 > "$NPX_RC_FILE"
echo 0 > "$REGISTER_FAILS_FILE"
: > "$NPX_CALL_LOG"
: > "$HERMES_CONTINUO_PRE_SCRIPT_LOG"
run_script "$WORKDIR/session-id-6" >/dev/null
LOG6="$(cat "$HERMES_CONTINUO_PRE_SCRIPT_LOG")"
assert_contains "falha persistente — log tem exit da 1ª" "$LOG6" "register tentativa 1/2 exit=1"
assert_contains "falha persistente — log tem exit da 2ª" "$LOG6" "register tentativa 2/2 exit=1"
assert_contains "falha persistente — log registra o AVISO final" "$LOG6" "falhou nas 2 tentativas"
assert_contains "falha persistente — log registra a falha do sweep com exit" "$LOG6" "sweep de sessões órfãs falhou (exit 1"

# ── Caso 7 (#14355): cd falha também fica no log ──
: > "$HERMES_CONTINUO_PRE_SCRIPT_LOG"
PATH="$WORKDIR/bin:$PATH" REPO_ROOT_OVERRIDE="$WORKDIR/nao-existe" \
  SESSION_ID_FILE_OVERRIDE="$WORKDIR/session-id-7" SESSION_TS_OVERRIDE="20260924T170000Z" \
  "$SCRIPT" "test-job-id" >/dev/null
assert_contains "cd falha — log registra o AVISO" "$(cat "$HERMES_CONTINUO_PRE_SCRIPT_LOG")" "não consegui entrar em $WORKDIR/nao-existe"

# ── Caso 8 (#14355): default do log = pre-script.log no diretório de saída
#    do cron do job (derivado do JOB_ID e do HOME, nunca hardcoded) ──
echo 0 > "$NPX_RC_FILE"
FAKE_HOME="$WORKDIR/home"
mkdir -p "$FAKE_HOME"
env -u HERMES_CONTINUO_PRE_SCRIPT_LOG -u HERMES_CRON_OUTPUT_DIR HOME="$FAKE_HOME" \
  PATH="$WORKDIR/bin:$PATH" REPO_ROOT_OVERRIDE="$WORKDIR/repo" \
  SESSION_ID_FILE_OVERRIDE="$WORKDIR/session-id-8" SESSION_TS_OVERRIDE="20260924T180000Z" \
  "$SCRIPT" "job-xyz" >/dev/null
DEFAULT_LOG="$FAKE_HOME/.hermes/cron/output/job-xyz/pre-script.log"
if [ -f "$DEFAULT_LOG" ]; then
  assert_contains "log default — no diretório de saída do cron do job" "$(cat "$DEFAULT_LOG")" "register tentativa 1/2 exit=0"
else
  echo "FAIL: log default — $DEFAULT_LOG não foi criado"
  FAILED=1
fi

# ── Caso 9 (#14355): log que não abre não derruba o tick ──
echo 0 > "$NPX_RC_FILE"
OUT9=$(HERMES_CONTINUO_PRE_SCRIPT_LOG="/proc/nao-pode/pre-script.log" run_script "$WORKDIR/session-id-9")
RC9=$?
assert_eq "log inacessível — exit 0" "0" "$RC9"
assert_eq "log inacessível — SESSION_ID impresso" "hermes-cron-test-job-id-20260924T120000Z" "$OUT9"
assert_eq "log inacessível — registro segue" "hermes-cron-test-job-id-20260924T120000Z" "$(cat "$WORKDIR/session-id-9" 2>/dev/null)"

# ── Caso 10 (#14355): log acima do teto é aparado para as últimas linhas ──
seq 1 6000 > "$HERMES_CONTINUO_PRE_SCRIPT_LOG"
run_script "$WORKDIR/session-id-10" >/dev/null
N10=$(wc -l < "$HERMES_CONTINUO_PRE_SCRIPT_LOG")
if [ "$N10" -le 2100 ] && [ "$N10" -ge 2000 ]; then
  echo "ok: log aparado — $N10 linhas depois de 6000"
else
  echo "FAIL: log aparado — esperava ~2000 linhas, obtido $N10"
  FAILED=1
fi
assert_eq "log aparado — guarda as linhas mais recentes" "4001" "$(head -n1 "$HERMES_CONTINUO_PRE_SCRIPT_LOG")"

# ── Caso 3: cd pro repo falha (path inexistente) — ainda fail-soft ──
: > "$NPX_CALL_LOG"
SID_FILE_3="$WORKDIR/session-id-3"
OUT3=$(PATH="$WORKDIR/bin:$PATH" \
  REPO_ROOT_OVERRIDE="$WORKDIR/nao-existe" \
  SESSION_ID_FILE_OVERRIDE="$SID_FILE_3" \
  SESSION_TS_OVERRIDE="20260924T130000Z" \
  "$SCRIPT" "outro-job")
RC3=$?

assert_eq "cd falha — exit code continua 0" "0" "$RC3"
assert_eq "cd falha — SESSION_ID ainda impresso" "hermes-cron-outro-job-20260924T130000Z" "$OUT3"
if [ -s "$NPX_CALL_LOG" ]; then
  echo "FAIL: cd falha — não devia ter chamado npx (repo inacessível)"
  FAILED=1
else
  echo "ok: cd falha — npx nunca foi chamado"
fi

# ── Caso 3b (#8740 review): arquivo já tem SESSION_ID de um tick ANTERIOR
#    e ESTE tick falha (register ou cd) — o arquivo velho não pode
#    sobreviver disfarçado de atual (reintroduziria o bug do #6443 por
#    falha silenciosa do wrapper, não por reuso de id fixo) ──
SID_FILE_3B="$WORKDIR/session-id-3b"
echo "hermes-cron-test-job-id-TICK-ANTIGO" > "$SID_FILE_3B"

echo 1 > "$NPX_RC_FILE"
: > "$NPX_CALL_LOG"
OUT3B=$(PATH="$WORKDIR/bin:$PATH" \
  REPO_ROOT_OVERRIDE="$WORKDIR/repo" \
  SESSION_ID_FILE_OVERRIDE="$SID_FILE_3B" \
  SESSION_TS_OVERRIDE="20260924T150000Z" \
  "$SCRIPT" "test-job-id")
RC3B=$?

assert_eq "arquivo com id antigo, tick atual falha — exit code continua 0" "0" "$RC3B"
assert_eq "arquivo com id antigo, tick atual falha — SESSION_ID NOVO impresso" "hermes-cron-test-job-id-20260924T150000Z" "$OUT3B"
if [ -f "$SID_FILE_3B" ]; then
  echo "FAIL: arquivo com id antigo, tick atual falha — o SESSION_ID do tick anterior deveria ter sido limpo (não sobrar disfarçado de atual)"
  FAILED=1
else
  echo "ok: arquivo com id antigo, tick atual falha — arquivo foi limpo, nada sobrevive disfarçado de atual"
fi

# ── Caso 3c (#8740 review, finding #4): register tem SUCESSO mas a
#    ESCRITA do arquivo estável falha (ex: path sem permissão/diretório
#    inexistente) — deve continuar fail-soft (exit 0, SESSION_ID impresso),
#    nunca abortar por causa só da escrita do arquivo ──
echo 0 > "$NPX_RC_FILE"
: > "$NPX_CALL_LOG"
SID_FILE_3C="$WORKDIR/sem-permissao/session-id-3c"  # diretório pai não existe -> echo > falha
OUT3C=$(PATH="$WORKDIR/bin:$PATH" \
  REPO_ROOT_OVERRIDE="$WORKDIR/repo" \
  SESSION_ID_FILE_OVERRIDE="$SID_FILE_3C" \
  SESSION_TS_OVERRIDE="20260924T160000Z" \
  "$SCRIPT" "test-job-id")
RC3C=$?

assert_eq "register OK, escrita do arquivo falha — exit code continua 0" "0" "$RC3C"
assert_eq "register OK, escrita do arquivo falha — SESSION_ID ainda impresso" "hermes-cron-test-job-id-20260924T160000Z" "$OUT3C"
CALL3C="$(cat "$NPX_CALL_LOG")"
assert_contains "register OK, escrita do arquivo falha — register foi chamado mesmo assim" "$CALL3C" "register"
if [ -e "$SID_FILE_3C" ]; then
  echo "FAIL: register OK, escrita do arquivo falha — arquivo não deveria existir (diretório pai ausente)"
  FAILED=1
else
  echo "ok: register OK, escrita do arquivo falha — arquivo de fato não foi criado (falha real, não falso positivo)"
fi

# ── Caso 4: default de JOB_ID (sem argumento nem env) ──
: > "$NPX_RC_FILE"; echo 0 > "$NPX_RC_FILE"
: > "$NPX_CALL_LOG"
SID_FILE_4="$WORKDIR/session-id-4"
OUT4=$(PATH="$WORKDIR/bin:$PATH" \
  REPO_ROOT_OVERRIDE="$WORKDIR/repo" \
  SESSION_ID_FILE_OVERRIDE="$SID_FILE_4" \
  SESSION_TS_OVERRIDE="20260924T140000Z" \
  "$SCRIPT")
assert_eq "default de JOB_ID — usa o job real do tick (5d791ef6fc2c)" "hermes-cron-5d791ef6fc2c-20260924T140000Z" "$OUT4"

if [ "$FAILED" -eq 1 ]; then
  echo "FALHOU"
  exit 1
fi
echo "TODOS OS TESTES PASSARAM"
