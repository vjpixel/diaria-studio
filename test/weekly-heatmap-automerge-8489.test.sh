#!/usr/bin/env bash
# test/weekly-heatmap-automerge-8489.test.sh (#8489)
#
# Exercita o SCRIPT REAL `.github/scripts/merge-bot-pr.sh` (usado pelo
# heatmap e pelo regen-home) com `gh` e `sleep` fakes no PATH. Nenhuma chamada
# de rede, nenhum sleep real.
#
# Prova o comportamento que o guard de texto (`.test.ts`) não cobre: os checks
# vêm de vários workflows e não se registram no mesmo instante (finding P1 do
# PR #8491), então o merge só sai com a contagem estável.
#
# #16376: a PR é aberta com o token do App e dispara a CI; "nenhum check"
# deixou de ser caso normal (#8883) e passa a barrar o merge.
#
# Uso: bash test/weekly-heatmap-automerge-8489.test.sh
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT_FILE="$ROOT/.github/scripts/merge-bot-pr.sh"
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

SCRIPT="$(cat "$SCRIPT_FILE")"
OUT_FILE="$(mktemp)"
trap 'rm -f "$OUT_FILE"' EXIT

# ── roda o script com `gh`/`sleep` fakes ──────────────────────────────────
# $1: roteiro de contagens de check (uma por chamada de `gh pr view`; a
#     última linha se repete). $2: exit code do `gh pr checks --watch`.
# $3: quantas primeiras chamadas de watch falham (API oscilando). $4: quantas
#     primeiras chamadas de merge falham. $5: estado que `gh pr view` devolve.
# $6: checks fora de pass/skipping que `gh pr checks --json` lista. $7: exit
#     code dessa listagem.
# Ecoa "<rc>|<checks no momento do merge, ou vazio>|<nº de watches>".
run_scenario() {
  local counts="$1" watch_rc="$2" watch_fails="${3:-0}" merge_fails="${4:-0}" state="${5:-OPEN}" bad="${6:-}" list_rc="${7:-0}" refs="${8:-}" refs_rc="${9:-0}"
  local tmp; tmp="$(mktemp -d)"
  printf '%s\n' "$counts" > "$tmp/counts"
  : > "$tmp/merged"; : > "$tmp/watches"; : > "$tmp/merges"; echo 0 > "$tmp/idx"

  cat > "$tmp/gh" <<GH
#!/usr/bin/env bash
sub="\$1 \$2"
case "\$sub" in
  "pr view")
    case "\$*" in *"--json state"*) echo "$state"; exit 0 ;; esac
    case "\$*" in *"--json headRefName"*) echo "regen-home/x"; exit 0 ;; esac
    i=\$(cat "$tmp/idx"); i=\$((i + 1)); echo "\$i" > "$tmp/idx"
    n=\$(sed -n "\${i}p" "$tmp/counts")
    [ -z "\$n" ] && n=\$(tail -n 1 "$tmp/counts")
    echo "\$n" > "$tmp/last-count"
    echo "\$n" ;;
  "pr checks")
    case "\$*" in *"--json bucket"*) echo "$bad"; exit $list_rc ;; esac
    echo x >> "$tmp/watches"
    [ \$(wc -l < "$tmp/watches") -le $watch_fails ] && exit 1
    exit $watch_rc ;;
  "pr merge")
    echo "gh \$*" >> "$OUT_FILE"
    echo x >> "$tmp/merges"
    [ \$(wc -l < "$tmp/merges") -le $merge_fails ] && exit 1
    cat "$tmp/last-count" > "$tmp/merged" ;;
  "api repos/o/r/git/matching-refs/heads/regen-home/x")
    printf '%s\n' "$refs"
    exit $refs_rc ;;
  *) echo "gh fake: subcomando inesperado: \$*" >&2; exit 99 ;;
esac
GH
  printf '#!/usr/bin/env bash\nexit 0\n' > "$tmp/sleep"
  chmod +x "$tmp/gh" "$tmp/sleep"

  PATH="$tmp:$PATH" PR=123 HEAD_SHA=abc MERGE_TOKEN=fake GITHUB_REPOSITORY=o/r bash -c "$SCRIPT" >>"$OUT_FILE" 2>&1
  local rc=$?
  echo "$rc|$(cat "$tmp/merged")|$(wc -l < "$tmp/watches" | tr -d ' ')"
  rm -rf "$tmp"
}

# 1. Retardatários: 1 check registrado, os outros 13 chegam depois. O merge
#    só pode acontecer depois da contagem estabilizar em 14 — este é o
#    finding P1 do review; com a versão "espera ≥1 check" o merge saía com 1.
R="$(run_scenario "$(printf '1\n14\n14\n')" 0)"
assert_eq "retardatário: mergeia só com a contagem estável (14, não 1)" "0|14|2" "$R"

# 2. Caminho feliz: os 14 já estão lá desde a 1ª leitura.
R="$(run_scenario "$(printf '14\n14\n14\n')" 0)"
assert_eq "14 checks estáveis desde o início -> mergeia" "0|14|2" "$R"

# 3. Check vermelho: `gh pr checks --watch --fail-fast` sai != 0 e o `-e`
#    default do Actions aborta ANTES do merge.
R="$(run_scenario "$(printf '14\n14\n')" 1)"
assert_eq "check vermelho -> falha nas 3 tentativas e NÃO mergeia" "1||3" "$R"

# 3b. #16865: erro passageiro da API no watch -> retenta e mergeia.
R="$(run_scenario "$(printf '14\n')" 0 1)"
assert_eq "watch falha 1x -> retenta e mergeia" "0|14|3" "$R"

# 3c. #16865: erro passageiro no merge -> retenta.
R="$(run_scenario "$(printf '14\n')" 0 0 1)"
assert_eq "merge falha 1x -> retenta e mergeia" "0|14|2" "$R"

# 3d. #16865: merge sempre falhando com a PR aberta -> erro.
R="$(run_scenario "$(printf '14\n')" 0 0 9)"
assert_eq "merge sempre falha -> erro" "1||2" "$R"

# 3e. #16865: resposta perdida com o merge já feito -> sucesso.
R="$(run_scenario "$(printf '14\n')" 0 0 9 MERGED)"
assert_eq "merge 'falha' mas PR está MERGED -> ok" "0||2" "$R"

# 3f. #16865: check CANCELADO sai 0 no --watch -> não mergeia.
R="$(run_scenario "$(printf '14\n')" 0 0 0 OPEN "test: cancel")"
assert_eq "check cancelado -> NÃO mergeia" "1||2" "$R"

# 3g. #16865: listagem dos checks falhando -> não mergeia.
R="$(run_scenario "$(printf '14\n')" 0 0 0 OPEN "" 1)"
assert_eq "listagem de checks falha -> NÃO mergeia" "1||2" "$R"

# 4. Nenhum check se registra -> erro, sem merge e sem watch.
R="$(run_scenario "$(printf '0\n')" 0)"
assert_eq "nenhum check dentro do teto -> falha e NÃO mergeia" "1||0" "$R"

# 5. Contagem que nunca estabiliza -> erro, sem merge.
R="$(run_scenario "$(printf '%s\n' $(seq 1 40))" 0)"
assert_eq "contagem sempre crescendo -> falha e NÃO mergeia" "1||20" "$R"

# 6. #17285: `--repo` no merge (sem ele o gh tenta trocar para `master` e sai
#    antes de apagar a branch remota).
: > "$OUT_FILE"
R="$(run_scenario "$(printf '14\n')" 0)"
assert_eq "merge leva --repo e --delete-branch" "1" \
  "$(grep -c 'gh pr merge 123 --repo o/r --squash --delete-branch' "$OUT_FILE")"
assert_eq "branch apagada -> sem aviso" "0" "$(grep -c '::warning::' "$OUT_FILE")"

# 6b. Branch remota ficou -> avisa, exit 0 (nos dois caminhos de sucesso).
for caso in "0|OPEN|0|14|2" "9|MERGED|0||2"; do
  IFS='|' read -r fails state rc merged watches <<<"$caso"
  : > "$OUT_FILE"
  R="$(run_scenario "$(printf '14\n')" 0 0 "$fails" "$state" "" 0 refs/heads/regen-home/x)"
  assert_eq "branch ficou ($state) -> exit inalterado" "$rc|$merged|$watches" "$R"
  assert_eq "branch ficou ($state) -> avisa" "1" "$(grep -c 'a branch remota regen-home/x ficou' "$OUT_FILE")"
done

# 6c. matching-refs casa por prefixo: outra branch não é sobra.
: > "$OUT_FILE"
R="$(run_scenario "$(printf '14\n')" 0 0 0 OPEN "" 0 refs/heads/regen-home/x-2)"
assert_eq "só prefixo -> sem aviso" "0" "$(grep -c '::warning::' "$OUT_FILE")"

# 6d. Consulta falhando -> avisa que não conferiu, exit 0.
: > "$OUT_FILE"
R="$(run_scenario "$(printf '14\n')" 0 0 0 OPEN "" 0 "" 1)"
assert_eq "consulta falha -> exit 0" "0|14|2" "$R"
assert_eq "consulta falha -> avisa" "1" "$(grep -c 'não consegui conferir' "$OUT_FILE")"

if [ "$FAILED" -ne 0 ]; then
  echo "— FALHOU"
  exit 1
fi
echo "— todos os cenários passaram"
