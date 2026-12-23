#!/usr/bin/env bash
# test/continuo-pr-review-session-failure-reason-14667.test.sh (#14667)
#
# Regressão: a sessão de review (`claude -p`) que saía não-zero deixava só
# `falhas=1` no resumo do tick. A saída dela ia pro stderr do script, que o
# scheduler do Hermes descarta quando o script sai 0 (sempre, por desenho) —
# o `re-review-esgotado` da PR #14614 ficou sem causa recuperável.
#
# Mesmo padrão do #6910: extrai as funções REAIS `log_infra_error` e
# `record_review_session_failure` de hermes/scripts/continuo-pr-review.sh e
# roda as duas de verdade, sob `set -euo pipefail` (o modo do script real).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/../hermes/scripts/continuo-pr-review.sh"
TMPDIR="$(mktemp -d)"
trap 'rm -rf "$TMPDIR"' EXIT

FAILED_ASSERTS=0
assert_true() {
  local desc="$1" cond="$2"
  if [ "$cond" = "1" ]; then
    echo "ok: $desc"
  else
    echo "FAIL: $desc"
    FAILED_ASSERTS=$((FAILED_ASSERTS + 1))
  fi
}

LOG_SRC=$(awk '/^log_infra_error\(\) \{/,/^\}/' "$SCRIPT")
REC_SRC=$(awk '/^record_review_session_failure\(\) \{/,/^\}/' "$SCRIPT")
TAIL_DEF=$(grep -m1 '^REVIEW_OUTPUT_TAIL_BYTES=' "$SCRIPT" || true)
if [ -z "$LOG_SRC" ] || [ -z "$REC_SRC" ] || [ -z "$TAIL_DEF" ]; then
  echo "FAIL: não conseguiu extrair log_infra_error/record_review_session_failure/REVIEW_OUTPUT_TAIL_BYTES de $SCRIPT"
  exit 1
fi
case "$REC_SRC" in
  *"log_infra_error"*) ;;
  *) echo "FAIL: record_review_session_failure extraída não chama log_infra_error"; exit 1 ;;
esac

INFRA_ERROR_LOG="$TMPDIR/infra-errors.jsonl"
INFRA_ERROR_SUMMARY=""
eval "$TAIL_DEF"
eval "$LOG_SRC"
eval "$REC_SRC"

# Caso 1: sessão com saída e rc não-zero — o motivo (última linha) chega ao
# resumo e o fim da saída inteiro chega ao log.
OUT1="$TMPDIR/out1.txt"
printf 'iniciando review\nAPI Error: 401 authentication_error\n\n' > "$OUT1"
record_review_session_failure "14614" "1" "$OUT1"

LINE1=$(sed -n '1p' "$INFRA_ERROR_LOG")
assert_true "log: exit_code=review_session_rc=1" \
  "$([ "$(echo "$LINE1" | jq -r '.exit_code')" = "review_session_rc=1" ] && echo 1 || echo 0)"
assert_true "log: reason guarda a saída da sessão (não só o contador)" \
  "$(echo "$LINE1" | jq -r '.reason' | grep -q 'iniciando review' && echo 1 || echo 0)"
assert_true "resumo: cita PR, rc e a última linha não vazia da sessão" \
  "$(grep -q 'PR #14614 (review_session_rc=1): .*última linha: API Error: 401' <<<"$INFRA_ERROR_SUMMARY" && echo 1 || echo 0)"

# Caso 2: timeout (rc=124) sem saída nenhuma — hint de timeout e marcador de
# saída vazia, sem derrubar o shell sob pipefail.
OUT2="$TMPDIR/out2.txt"
: > "$OUT2"
record_review_session_failure "200" "124" "$OUT2"
assert_true "rc=124 vira hint de timeout + aviso de saída vazia" \
  "$(grep -q 'PR #200 .*rc=124 (timeout de 1800s); última linha: (sessão não produziu saída)' <<<"$INFRA_ERROR_SUMMARY" && echo 1 || echo 0)"

# Caso 3: saída só com linhas em branco — o grep sem match não pode matar o
# script (set -e + pipefail).
OUT3="$TMPDIR/out3.txt"
printf '\n   \n\n' > "$OUT3"
record_review_session_failure "300" "2" "$OUT3"
assert_true "saída só em branco não derruba o shell e cai no aviso de saída vazia" \
  "$(grep -q 'PR #300 .*última linha: (sessão não produziu saída)' <<<"$INFRA_ERROR_SUMMARY" && echo 1 || echo 0)"

# Caso 4: saída maior que o teto — o log guarda só o FIM (é onde está o erro).
OUT4="$TMPDIR/out4.txt"
{ printf 'INICIO-%.0s' $(seq 1 2000); printf '\nERRO-FINAL\n'; } > "$OUT4"
record_review_session_failure "400" "1" "$OUT4"
REASON4=$(sed -n '4p' "$INFRA_ERROR_LOG" | jq -r '.reason')
assert_true "saída grande: log mantém o fim (ERRO-FINAL)" \
  "$(grep -q 'ERRO-FINAL' <<<"$REASON4" && echo 1 || echo 0)"
assert_true "saída grande: log corta o começo (teto de REVIEW_OUTPUT_TAIL_BYTES)" \
  "$([ "${#REASON4}" -lt 6000 ] && echo 1 || echo 0)"

# Script real: a falha da sessão chama a função e o bloco de motivos do
# stdout entregue também abre quando só FAILED>0.
assert_true "script real: o ramo CLAUDE_RC!=0 chama record_review_session_failure" \
  "$(grep -q 'record_review_session_failure "\$PR" "\$CLAUDE_RC" "\$REVIEW_OUT_FILE"' "$SCRIPT" && echo 1 || echo 0)"
assert_true "script real: a saída da sessão vai pro arquivo E pro stderr em tempo real (tee)" \
  "$(grep -q -- '--effort low 2>&1 | tee "\$REVIEW_OUT_FILE" >&2)' "$SCRIPT" && echo 1 || echo 0)"
assert_true "script real: trap apaga o arquivo temporário se o script morrer na sessão" \
  "$(grep -q "trap 'cleanup_review_out_file; cleanup_review_work_dir' EXIT" "$SCRIPT" && grep -q 'trap - EXIT TERM INT' "$SCRIPT" && echo 1 || echo 0)"

# Caso 5: `tail -c` cortando um caractere UTF-8 multibyte no início do trecho
# não pode perder a linha do JSONL (o `jq --arg` troca o byte inválido por
# U+FFFD em vez de recusar).
OUT5="$TMPDIR/out5.txt"
# 'AAA' + 'ç' (2 bytes) + 3988 'y' + '\nERRO-UTF8\n' (11 bytes): do 2º byte
# do 'ç' até o fim são exatamente 4000 bytes, então o `tail -c` começa no
# meio do caractere.
{ printf 'AAA\xc3\xa7'; printf 'y%.0s' $(seq 1 3988); printf '\nERRO-UTF8\n'; } > "$OUT5"
BEFORE5=$(wc -l < "$INFRA_ERROR_LOG")
record_review_session_failure "500" "1" "$OUT5"
AFTER5=$(wc -l < "$INFRA_ERROR_LOG")
assert_true "UTF-8 cortado no início: a linha do JSONL ainda é gravada" \
  "$([ "$AFTER5" -eq $((BEFORE5 + 1)) ] && echo 1 || echo 0)"
# Reason capturado antes do grep: `jq | grep -q` sob pipefail dá SIGPIPE no jq.
REASON5=$(tail -n 1 "$INFRA_ERROR_LOG" | jq -r '.reason')
assert_true "UTF-8 cortado no início: reason ainda tem o fim (ERRO-UTF8)" \
  "$(case "$REASON5" in *ERRO-UTF8*) echo 1 ;; *) echo 0 ;; esac)"

# Caso 6: cleanup_review_out_file apaga o arquivo e é idempotente.
CLEAN_SRC=$(awk '/^cleanup_review_out_file\(\) \{/,/^\}/' "$SCRIPT")
[ -n "$CLEAN_SRC" ] || { echo "FAIL: não conseguiu extrair cleanup_review_out_file"; exit 1; }
eval "$CLEAN_SRC"
REVIEW_OUT_FILE="$TMPDIR/out6.txt"
: > "$REVIEW_OUT_FILE"
cleanup_review_out_file
cleanup_review_out_file
assert_true "cleanup_review_out_file apaga o arquivo e pode rodar 2x" \
  "$([ ! -e "$TMPDIR/out6.txt" ] && [ -z "$REVIEW_OUT_FILE" ] && echo 1 || echo 0)"
assert_true "script real: bloco de motivos abre com FAILED>0" \
  "$(grep -q 'if \[ "\$INFRA_ERRORS" -gt 0 \] || \[ "\$FAILED" -gt 0 \]; then' "$SCRIPT" && echo 1 || echo 0)"

if [ "$FAILED_ASSERTS" -gt 0 ]; then
  echo ""
  echo "$FAILED_ASSERTS asserção(ões) falharam"
  exit 1
fi
echo ""
echo "TODOS OS TESTES PASSARAM"
