#!/usr/bin/env bash
# test/continuo-pr-review-same-tick-retry-14773.test.sh (#14773)
#
# Regressão: PR aprovada e verde recusada por base velha (#13470) recebia o
# update-branch do #13641 e o merge ficava pro tick seguinte, 2h depois. Nesse
# intervalo o master andava de novo, o tick seguinte fazia outro update-branch,
# e a PR nunca mergeava pelo contínuo (#14721: 7 HEADs novos em 12h). Agora,
# no MESMO tick: espera o CI do HEAD novo, transporta o approve (#14667) e
# roda o portão de novo. Extrai as funções REAIS via awk e roda contra
# `gh`/`git`/`npx` fakes.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/../hermes/scripts/continuo-pr-review.sh"
FAILED=0
assert_eq() {
  if [ "$2" = "$3" ]; then echo "ok: $1"; else echo "FAIL: $1 — esperava [$3], obtido [$2]"; FAILED=$((FAILED + 1)); fi
}
extract_fn() { awk "/^$1\\(\\) \\{/,/^\\}/" "$SCRIPT"; }
SRCS=""
for fn in log_infra_error acquire_merge_lock_with_retry release_merge_lock try_merge_gate \
  base_refresh_retry_available retry_merge_after_base_refresh post_review_carry_over; do
  src="$(extract_fn "$fn")"
  [ -n "$src" ] || { echo "FAIL: extração de $fn falhou"; exit 1; }
  SRCS="$SRCS"$'\n'"$src"
done

WORKDIR="$(mktemp -d)"; trap 'rm -rf "$WORKDIR"' EXIT
mkdir -p "$WORKDIR/bin"
# Fila de valores: cada chamada consome a 1ª linha; a última se repete.
cat > "$WORKDIR/bin/pop" <<'F'
#!/usr/bin/env bash
f="$1"; v="$(head -n 1 "$f")"
if [ "$(wc -l < "$f")" -gt 1 ]; then tail -n +2 "$f" > "$f.tmp" && mv "$f.tmp" "$f"; fi
echo "$v"
F
cat > "$WORKDIR/bin/npx" <<'F'
#!/usr/bin/env bash
shift; script="$1"; shift
case "$script" in
  scripts/check-continuo-merge-gate.ts)
    echo "gate" >> "$EVENTS_LOG"
    echo "{\"details\":{\"reviewedHeadSha\":\"$(cat "$WORKDIR_FAKE/reviewed")\"}}"; exit 0 ;;
  scripts/lib/session-registry.ts)
    case "$1" in
      merge-lock-acquire) echo acquire >> "$EVENTS_LOG" ;;
      merge-lock-release) echo release >> "$EVENTS_LOG" ;;
    esac; exit 0 ;;
  scripts/check-continuo-update-branch.ts) exit 0 ;;
  scripts/gh-pr-update-branch.ts)
    echo "update-branch:$*" >> "$EVENTS_LOG"
    # #14808: o `npx` pode escrever `npm notice` no stderr, intermitente.
    [ -f "$WORKDIR_FAKE/npm-notice" ] && echo "npm notice New minor version of npm available! 10.8.2 -> 10.9.0" >&2
    [ -f "$WORKDIR_FAKE/garbage-stdout" ] && { echo "saída que não é JSON"; exit 0; }
    case " $* " in
      *" --no-wait "*) echo '{"outcome":"accepted"}' ;;
      *) echo '{"outcome":"updated","headBefore":"old","headAfter":"newhead"}' ;;
    esac
    exit 0 ;;
  scripts/check-pr-checks-gate.ts)
    echo "checks" >> "$EVENTS_LOG"
    exit "$(pop "$WORKDIR_FAKE/checks-rcs")" ;;
  scripts/check-continuo-review-stale.ts)
    echo "stale:$*" >> "$EVENTS_LOG"
    rc="$(cat "$WORKDIR_FAKE/stale-rc")"
    if [ "$rc" = 11 ]; then
      echo '{"carryOver":true,"carryOverComment":"transportado head=newhead"}'
    else
      echo '{"carryOver":false}'
    fi
    exit "$rc" ;;
esac
exit 9
F
cat > "$WORKDIR/bin/gh" <<'F'
#!/usr/bin/env bash
if [ "$1" = "api" ]; then
  case "$2" in
    */pulls/*) echo master ;;
    */compare/*) printf 'ahead\t%s\n' "$(pop "$WORKDIR_FAKE/behind")" ;;
  esac
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "comment" ]; then
  echo "comment:$3" >> "$EVENTS_LOG"; echo newhead > "$WORKDIR_FAKE/reviewed"; exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "merge" ]; then
  echo "merge:$3:$6" >> "$EVENTS_LOG"; exit 0
fi
exit 0
F
cat > "$WORKDIR/bin/git" <<'F'
#!/usr/bin/env bash
case " $* " in
  *" fetch "*) echo "fetch" >> "$EVENTS_LOG"; [ -f "$WORKDIR_FAKE/fetch-fail" ] && { echo "rede"; exit 1; } ;;
esac
exit 0
F
chmod +x "$WORKDIR/bin/"*

EVENTS_LOG="$WORKDIR/events.log"
# $1 = PR. Variáveis BASE_REFRESH_* do ambiente do teste passam direto.
run_pr() {
  (
    export EVENTS_LOG WORKDIR_FAKE="$WORKDIR" PATH="$WORKDIR/bin:$PATH"
    export INFRA_ERROR_LOG="$WORKDIR/infra.jsonl" SESSION_ID="t-$$"
    export MERGE_LOCK_MAX_RETRIES=1 MERGE_LOCK_RETRY_DELAY_S=0
    TARGET_REPO=""; REVIEW_CWD="$WORKDIR"
    INFRA_ERRORS=0; INFRA_ERROR_SUMMARY=""; MERGED=0; LOCK_BLOCKED=0; BASE_REFRESHED=0
    BASE_REFRESH_WAIT_S="${T_WAIT_S:-1200}"; BASE_REFRESH_WAIT_BUDGET_S="${T_BUDGET_S:-2700}"
    BASE_REFRESH_POLL_S="${T_POLL_S:-0}"; BASE_REFRESH_WAITED_S="${T_WAITED_S:-0}"
    BASE_REFRESH_RETRY_ACTIVE=0; BASE_REFRESH_RETRIED=0
    set -euo pipefail
    eval "$SRCS"
    register_pending_data_writes() { :; }
    set +e; try_merge_gate "$1"; rc=$?; set -e
    echo "RC=$rc MERGED=$MERGED BASE_REFRESHED=$BASE_REFRESHED RETRIED=$BASE_REFRESH_RETRIED INFRA=$INFRA_ERRORS" > "$WORKDIR/counters.txt"
  )
}
reset() {
  : > "$EVENTS_LOG"; : > "$WORKDIR/infra.jsonl"; rm -f "$WORKDIR/fetch-fail" "$WORKDIR/npm-notice" "$WORKDIR/garbage-stdout"
  echo "head-of-7" > "$WORKDIR/reviewed"; echo 11 > "$WORKDIR/stale-rc"
  printf '2\n0\n' > "$WORKDIR/behind"; printf '2\n0\n' > "$WORKDIR/checks-rcs"
  unset T_WAIT_S T_BUDGET_S T_POLL_S T_WAITED_S
}
events() { tr '\n' ' ' < "$EVENTS_LOG"; }

# 1. Caminho feliz: base andou → update-branch esperando o HEAD → CI pendente
#    e depois verde → fetch → transporte (sem consumir tentativa) → portão de
#    novo com a base fresca → merge preso ao HEAD novo. Tudo no mesmo tick.
reset
run_pr 7
assert_eq "feliz: sequência completa no mesmo tick" "$(events)" \
  "gate acquire release update-branch:--pr 7 --expected-head head-of-7 checks checks fetch stale:--pr 7 --git-cwd $WORKDIR --carry-over-only comment:7 gate acquire merge:7:newhead release "
assert_eq "feliz: mergeada, 1 volta" "$(cat "$WORKDIR/counters.txt")" "RC=0 MERGED=1 BASE_REFRESHED=1 RETRIED=1 INFRA=0"

# 2. A base anda de novo durante o CI: o portão aninhado faz o update-branch
#    `--no-wait` de antes e NÃO entra numa 2ª volta (uma por PR por tick).
reset; printf '2\n1\n' > "$WORKDIR/behind"
run_pr 7
assert_eq "base andou de novo: sem merge" "$(grep -c '^merge:' "$EVENTS_LOG")" "0"
assert_eq "base andou de novo: 2º update-branch é --no-wait" \
  "$(grep -c '^update-branch:--pr 7 --expected-head newhead --no-wait$' "$EVENTS_LOG")" "1"
assert_eq "base andou de novo: só uma espera de CI (sem 2ª volta)" "$(grep -c '^stale:' "$EVENTS_LOG")" "1"

# 3. CI vermelho no HEAD novo: sem transporte, sem merge, motivo no log.
reset; printf '1\n' > "$WORKDIR/checks-rcs"
run_pr 7
assert_eq "CI vermelho: sem transporte nem merge" "$(grep -c '^stale:\|^comment:\|^merge:' "$EVENTS_LOG")" "0"
assert_eq "CI vermelho: base_refresh_ci_rc=1 no log" "$(grep -c 'base_refresh_ci_rc=1' "$WORKDIR/infra.jsonl")" "1"
assert_eq "CI vermelho: tick segue sem erro de infra" "$(cat "$WORKDIR/counters.txt")" "RC=0 MERGED=0 BASE_REFRESHED=1 RETRIED=0 INFRA=0"

# 4. CI ainda rodando no teto por PR: desiste da volta, merge fica pro próximo tick.
reset; printf '2\n' > "$WORKDIR/checks-rcs"; T_WAIT_S=1 T_POLL_S=1
export T_WAIT_S T_POLL_S
run_pr 7
assert_eq "CI pendente no teto: sem merge" "$(grep -c '^merge:\|^stale:' "$EVENTS_LOG")" "0"
assert_eq "CI pendente no teto: base_refresh_ci_rc=2 no log" "$(grep -c 'base_refresh_ci_rc=2' "$WORKDIR/infra.jsonl")" "1"

# 5. Diff mudou (sem transporte): nada de comentário nem 2º portão; a sessão
#    de review fica pro fluxo normal do próximo tick.
reset; echo 0 > "$WORKDIR/stale-rc"
run_pr 7
assert_eq "sem transporte: sem comentário nem merge" "$(grep -c '^comment:\|^merge:' "$EVENTS_LOG")" "0"
assert_eq "sem transporte: um portão só" "$(grep -c '^gate$' "$EVENTS_LOG")" "1"

# 6. Fetch falha: erro de infra visível, sem transporte.
reset; touch "$WORKDIR/fetch-fail"
run_pr 7
assert_eq "fetch falhou: sem transporte" "$(grep -c '^stale:' "$EVENTS_LOG")" "0"
assert_eq "fetch falhou: conta como infra" "$(cat "$WORKDIR/counters.txt")" "RC=0 MERGED=0 BASE_REFRESHED=1 RETRIED=0 INFRA=1"

# 7. Volta desligada (teto 0) ou orçamento do tick esgotado: comportamento do
#    #13641 de antes — update-branch --no-wait, sem espera de CI.
reset; T_WAIT_S=0; export T_WAIT_S
run_pr 7
assert_eq "desligada: update-branch --no-wait, sem checks" "$(events)" \
  "gate acquire release update-branch:--pr 7 --expected-head head-of-7 --no-wait "
reset; T_BUDGET_S=100 T_WAITED_S=100; export T_BUDGET_S T_WAITED_S
run_pr 7
assert_eq "orçamento esgotado: update-branch --no-wait, sem checks" "$(events)" \
  "gate acquire release update-branch:--pr 7 --expected-head head-of-7 --no-wait "

# 8. (#14808) `npm notice` no stderr do `npx` com JSON válido no stdout: a volta
#    no mesmo tick roda igual ao caminho feliz. Com `2>&1` o aviso entrava no
#    texto que o `jq` lê, o outcome saía vazio e a volta sumia sem log.
reset; touch "$WORKDIR/npm-notice"
run_pr 7
assert_eq "npm notice no stderr: sequência completa no mesmo tick" "$(events)" \
  "gate acquire release update-branch:--pr 7 --expected-head head-of-7 checks checks fetch stale:--pr 7 --git-cwd $WORKDIR --carry-over-only comment:7 gate acquire merge:7:newhead release "
assert_eq "npm notice no stderr: mergeada, sem erro de infra" "$(cat "$WORKDIR/counters.txt")" "RC=0 MERGED=1 BASE_REFRESHED=1 RETRIED=1 INFRA=0"

# 9. (#14808) rc 0 sem outcome legível: sem volta, mas o motivo vai pro log.
reset; touch "$WORKDIR/garbage-stdout" "$WORKDIR/npm-notice"
run_pr 7
assert_eq "outcome ilegível: sem espera de CI nem merge" "$(grep -c '^checks$\|^merge:' "$EVENTS_LOG")" "0"
assert_eq "outcome ilegível: base_refresh_outcome_unreadable no log" \
  "$(grep -c 'base_refresh_outcome_unreadable' "$WORKDIR/infra.jsonl")" "1"
assert_eq "outcome ilegível: stderr do npx citado no log" "$(grep -c 'npm notice New minor' "$WORKDIR/infra.jsonl")" "1"

[ "$FAILED" -eq 0 ] || { echo FALHOU; exit 1; }
echo "TODOS OS TESTES PASSARAM"
