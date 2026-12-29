#!/usr/bin/env bash
# review-session.sh (#16366) — o que as sessões de review automático
# (`continuo-pr-review.sh`, `opus-daily-diff-review.sh`) podem fazer.
#
# A sessão só LÊ e devolve um resultado estruturado; quem roda `git` e `gh` é
# o script. Por isso ela não tem shell, escrita nem `gh`:
#
#   - `--restricted`: ignora os settings de usuário/projeto/local (as `allow`
#     do `.claude/settings.json` não valem aqui; `--allowedTools` sozinho não
#     as retirava) e prende as ferramentas de arquivo ao diretório de trabalho;
#   - `--tools`: só leitura de arquivo e consulta de documentação;
#   - `--permission-mode dontAsk`: o que não está liberado é negado;
#   - `--strict-mcp-config` sem `--mcp-config`: nenhum servidor MCP;
#   - diretório de trabalho: cópia descartável só dos arquivos versionados
#     (`review_snapshot`), sem `.env`, `data/` ou symlinks.
#
# Não adicionar `Bash` nem regra `allow` de `Read` (a regra liberaria leitura
# fora do diretório de trabalho). Regra de Bash por padrão de comando não
# serve: não cobre `bash -c` nem as opções de escrita do próprio `git`.
#
# Sourced pelos scripts; não roda nada ao ser carregado.

REVIEW_LIB_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"

# `enabledPlugins` é o mesmo corte de `headless-context-trim.sh` (#14950),
# junto aqui porque o CLI recebe um `--settings` só (paridade travada em teste).
# shellcheck disable=SC2034
REVIEW_SESSION_SETTINGS_JSON='{"enabledPlugins":{"marketing@synced":false,"adobe-for-creativity@synced":false},"permissions":{"allow":["WebSearch","WebFetch(domain:developers.facebook.com)","WebFetch(domain:developers.google.com)","WebFetch(domain:developers.kit.com)","WebFetch(domain:developers.brevo.com)","WebFetch(domain:developers.buffer.com)","WebFetch(domain:developers.cloudflare.com)","WebFetch(domain:docs.github.com)","WebFetch(domain:learn.microsoft.com)","WebFetch(domain:docs.x.com)","WebFetch(domain:developers.x.com)","WebFetch(domain:developers.tiktok.com)","WebFetch(domain:docs.stripe.com)","WebFetch(domain:code.claude.com)"],"deny":["Bash","Write","Edit","NotebookEdit","Agent","mcp__*","Read(**/.env*)"]}}'

# shellcheck disable=SC2034
REVIEW_SESSION_FLAGS=(
  --restricted
  --tools "Read,Grep,Glob,WebSearch,WebFetch"
  --permission-mode dontAsk
  --strict-mcp-config
  # Nada lê a transcrição destas sessões (o cwd é descartável): não gravar.
  --no-session-persistence
  --settings "$REVIEW_SESSION_SETTINGS_JSON"
)

# Veredito de uma PR (`continuo-pr-review.sh`).
# shellcheck disable=SC2034
REVIEW_VERDICT_SCHEMA='{"type":"object","properties":{"verdict":{"type":"string","enum":["approve","reject"]},"comment":{"type":"string","minLength":1},"high_confidence_pending":{"type":"integer","minimum":0}},"required":["verdict","comment","high_confidence_pending"],"additionalProperties":false}'

# Achados do review diário (`opus-daily-diff-review.sh`).
# shellcheck disable=SC2034
REVIEW_FINDINGS_SCHEMA='{"type":"object","properties":{"findings":{"type":"array","items":{"type":"object","properties":{"title":{"type":"string","minLength":1},"body":{"type":"string","minLength":1},"type":{"type":"string","enum":["bug","enhancement"]},"priority":{"type":"string","enum":["P0","P1","P2","P3"]},"commit":{"type":"string"}},"required":["title","body","type","priority","commit"],"additionalProperties":false}}},"required":["findings"],"additionalProperties":false}'

# Tira do shell atual toda variável exportada com nome de credencial (#17776),
# menos o login do CLI. Chamar DENTRO do subshell do `claude`: o `gh` do script
# segue com as dele. Mesma regra de `scripts/lib/stage-child-env.ts` (paridade
# travada em teste). Variável que o `unset` não tira (readonly) devolve 1: o
# `claude` não abre. Limite: nome que não é identificador do bash (`a.b_TOKEN`)
# não aparece no `compgen` e segue para o filho.
review_unset_secrets() {
  local name
  for name in $(compgen -e); do
    case "${name^^}" in CLAUDE_CODE_OAUTH_*|SSH_AUTH_SOCK) continue ;; esac
    [[ "$name" =~ ^GIT_CONFIG_KEY_[0-9]+$ ]] && continue
    if [[ "${name^^}" =~ (^|_)(KEY|KEYS|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PAT|CREDENTIAL|CREDENTIALS|WEBHOOK|AUTH|COOKIE|JSON)(_|$) ]]; then
      if ! unset "$name" 2>/dev/null; then
        echo "[review-session] ERRO: não foi possível tirar $name do ambiente (readonly?); o claude não foi aberto" >&2
        return 1
      fi
    fi
  done
}

# Envolve texto vindo de fora em delimitadores com um código sorteado na hora.
# O texto não fecha o bloco porque não tem como conhecer o código; na hipótese
# de já contê-lo, sorteia outro.
# Uso: review_delimit RÓTULO TEXTO
review_delimit() {
  local label="$1" text="$2" nonce=""
  while :; do
    nonce=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
    [ "${#nonce}" -eq 32 ] || return 1
    case "$text" in *"$nonce"*) ;; *) break ;; esac
  done
  printf '<<<DADO-EXTERNO %s %s>>>\n%s\n<<<FIM-DADO-EXTERNO %s %s>>>\n' "$label" "$nonce" "$text" "$label" "$nonce"
}

# Comentários, reviews e threads da PR em texto, para o review não repetir
# achado já respondido. Sem `gh` na sessão, quem lê é o script. Limites: 4000
# caracteres por item e REVIEW_DISCUSSION_MAX no total, ficando os mais
# recentes; o que sobrar de fora é avisado. Falha (rc != 0) se não conseguir ler.
# Uso: review_pr_discussion PR   (repo do `GH_REPO` ou do diretório atual)
REVIEW_DISCUSSION_MAX=40000
review_pr_discussion() {
  local pr="$1" raw=""
  raw=$(gh api graphql -F owner='{owner}' -F name='{repo}' -F pr="$pr" -f query='
    query($owner:String!,$name:String!,$pr:Int!){ repository(owner:$owner,name:$name){ pullRequest(number:$pr){
      comments(last:100){ totalCount nodes{ author{__typename login} authorAssociation createdAt body } }
      reviews(last:50){ totalCount nodes{ author{__typename login} authorAssociation createdAt body state } }
      reviewThreads(last:100){ totalCount nodes{ isResolved path line
        comments(first:20){ totalCount nodes{ author{__typename login} authorAssociation createdAt body } } } }
    } } }') || return 1
  printf '%s' "$raw" | jq -er --argjson max "$REVIEW_DISCUSSION_MAX" '
    # #16481: só vínculo com o repo ou o bot do Actions (no GraphQL, `Bot`
    # `github-actions`, vínculo CONTRIBUTOR) entra, ANTES de ordenar e cortar.
    def trusted: (.authorAssociation as $a | $a == "OWNER" or $a == "MEMBER" or $a == "COLLABORATOR")
      or (.author.__typename == "Bot" and .author.login == "github-actions");
    def entry($where): {ok: trusted, at: .createdAt, text: ("[\(.createdAt)] \(.author.login // "autor removido") (vínculo: \(.authorAssociation)) \($where)\n\(.body[0:4000])\(if (.body | length) > 4000 then " [cortado]" else "" end)")};
    .data.repository.pullRequest
    | select(. != null)
    | ([.comments, .reviews, .reviewThreads] | map(.totalCount - (.nodes | length)) | add) as $unfetched
    | ([.reviewThreads.nodes[] | .comments | .totalCount - (.nodes | length)] | add // 0) as $unfetched_replies
    | [ (.comments.nodes[] | entry("comentário")),
        (.reviews.nodes[] | select(.body != "") | entry("review \(.state)")),
        (.reviewThreads.nodes[] | . as $t | .comments.nodes[]
          | entry("thread \(if $t.isResolved then "resolvida" else "NÃO resolvida" end) em \($t.path):\($t.line // "?")")) ]
    | (map(select(.ok | not)) | length) as $untrusted
    | map(select(.ok))
    | sort_by(.at) | reverse
    | reduce .[] as $e ({used: 0, kept: [], dropped: 0};
        if .used + ($e.text | length) <= $max then .used += ($e.text | length) | .kept += [$e.text]
        else .dropped += 1 | .used = $max end)
    | (.dropped + $unfetched + $unfetched_replies) as $out
    | ((.kept | reverse) + (if $out > 0 then ["(\($out) itens mais antigos ou excedentes ficaram de fora)"] else [] end)
       + (if $untrusted > 0 then ["(\($untrusted) itens de autor sem vínculo com o repo ficaram de fora)"] else [] end))
    | if length == 0 then "(nenhum comentário)" else join("\n\n") end'
}

# Cópia descartável dos arquivos de texto versionados de REF: o diretório de
# trabalho da sessão. Symlinks são apagados (apontariam para fora dela).
# Uso: review_snapshot REPO REF DESTINO
review_snapshot() {
  local repo="$1" ref="$2" dest="$3"
  mkdir -p "$dest" || return 1
  git -C "$repo" archive "$ref" -- . \
    ':(exclude)*.jpg' ':(exclude)*.jpeg' ':(exclude)*.png' ':(exclude)*.webp' ':(exclude)*.gif' \
    ':(exclude)*.mp3' ':(exclude)*.mp4' ':(exclude)*.ttf' ':(exclude)*.otf' ':(exclude)*.woff' \
    ':(exclude)*.woff2' ':(exclude)*.pdf' | tar -x -C "$dest" || return 1
  find "$dest" -type l -delete
}

# Grava em DESTINO o CLAUDE.md de REF, a ser passado por
# `--append-system-prompt-file`: com `--restricted` o CLI não carrega CLAUDE.md
# sozinho, e ele é o critério do review. REF é sempre código já mergeado (a base
# da PR, ou o HEAD do master no diário), nunca a versão vinda da PR.
# Uso: review_project_rules REPO REF DESTINO
review_project_rules() {
  local repo="$1" ref="$2" dest="$3"
  if git -C "$repo" cat-file -e "$ref:CLAUDE.md" 2>/dev/null; then
    { printf '# Regras do projeto (CLAUDE.md já mergeado), critério deste review\n\n'
      git -C "$repo" cat-file blob "$ref:CLAUDE.md"; } > "$dest"
  else
    printf '# Este repositório não tem CLAUDE.md\n' > "$dest"
  fi
}

# Grava em DESTINO o que a sessão precisa da mudança, no lugar de dar `git` a
# ela: `diff.patch`, `commits.txt` (cada commit com os arquivos que tocou) e,
# em `head/`, a versão nova dos arquivos alterados. O sufixo `.pr-head` marca
# que um `CLAUDE.md` ou regra vindos da mudança são material, não instrução.
# Uso: review_material REPO DIFF_RANGE LOG_RANGE HEAD_SHA DESTINO
review_material() {
  local repo="$1" diff_range="$2" log_range="$3" head="$4" dest="$5" text="" path=""
  mkdir -p "$dest/head" || return 1
  text=$(git -C "$repo" diff --no-ext-diff --no-textconv --no-color "$diff_range") || return 1
  review_delimit diff "$text" > "$dest/diff.patch" || return 1
  text=$(git -C "$repo" log --no-color --name-status --format='commit %H %s' "$log_range") || return 1
  review_delimit commits "$text" > "$dest/commits.txt" || return 1
  while IFS= read -r -d '' path; do
    case "/$path/" in *"/../"*|//*) continue ;; esac
    mkdir -p "$dest/head/$(dirname "$path")" || return 1
    # Arquivo removido ou submódulo não tem blob no HEAD: fica só no diff.
    git -C "$repo" cat-file blob "$head:$path" > "$dest/head/$path.pr-head" 2>/dev/null \
      || rm -f "$dest/head/$path.pr-head"
  done < <(git -C "$repo" diff --no-renames --name-only -z "$diff_range")
}

# Texto escrito pela sessão antes de ir ao GitHub (repo público): o mesmo
# sanitizador das issues do diário (`public-text.mjs`). Falha se ele falhar.
review_sanitize_public() {
  printf '%s' "$1" | node "$REVIEW_LIB_DIR/public-text.mjs"
}

# Lê o veredito da saída `--output-format json` da sessão. Imprime uma linha
# JSON `{verdict, comment}`; nada se a sessão não devolveu um resultado válido.
# #17079: com finding de confiança alta pendente o veredito vira `reject`,
# qualquer que seja o declarado; sem a contagem não há veredito.
review_extract_verdict() {
  jq -Rrc 'fromjson? | select(type == "object" and .type == "result" and .is_error != true)
    | .structured_output
    | select(type == "object" and (.verdict == "approve" or .verdict == "reject"))
    | select((.comment | type) == "string" and (.comment | length) > 0)
    | select((.high_confidence_pending | type) == "number" and .high_confidence_pending >= 0)
    | {verdict: (if .high_confidence_pending > 0 then "reject" else .verdict end), comment}' "$1" | tail -n 1
}

# Publica o review: texto da sessão saneado + marcador montado pelo script.
# Uso: review_publish_comment PR VEREDITO_JSON MARKER_PREFIX MARKER_SUFFIX
review_publish_comment() {
  local pr="$1" json="$2" prefix="$3" suffix="$4" verdict="" comment=""
  verdict=$(printf '%s' "$json" | jq -r '.verdict') || return 1
  case "$verdict" in approve|reject) ;; *) return 1 ;; esac
  comment=$(printf '%s' "$json" | jq -r '.comment') || return 1
  comment=$(review_sanitize_public "$comment") || return 1
  [ -n "$comment" ] || return 1
  gh pr comment "$pr" --body "$comment

${prefix}${verdict}${suffix}" >&2
}
