#!/usr/bin/env bash
# scripts/ci-install-ffmpeg.sh (#15101, #15110)
#
# Instala o ffmpeg nos jobs do GitHub Actions que precisam dele (`ci.yml`,
# `weekly-e2e.yml`; #12903). Antes era `sudo apt-get update && sudo apt-get
# install -y ffmpeg` cru no workflow, sem teto: em 08/12/2026 o passo travou
# duas vezes no apt (~45 e ~37 min, runs 48092791543 e 48104086407) e segurou
# o shard até alguém cancelar à mão.
#
# O que este script garante:
# 1. ffmpeg e ffprobe já no PATH -> sai 0 sem tocar o apt.
# 2. Cada comando do apt roda sob `timeout`, com teto próprio: o `update`
#    (FFMPEG_INSTALL_UPDATE_TIMEOUT, default 90 s) é curto; o `install`
#    (FFMPEG_INSTALL_INSTALL_TIMEOUT, default 360 s) é maior, porque baixa e
#    desempacota dezenas de pacotes e um mirror lento ainda está progredindo
#    (#15110: 120 s matou um install no meio do unpack). FFMPEG_INSTALL_CMD_TIMEOUT,
#    se definido, vale para os dois (compatível com o #15101).
# 3. Até FFMPEG_INSTALL_ATTEMPTS tentativas (default 3), com espera crescente
#    entre elas (FFMPEG_INSTALL_BACKOFF segundos x tentativa, default 10).
# 4. Antes de cada nova tentativa, `dpkg --configure -a` (teto
#    FFMPEG_INSTALL_CONFIGURE_TIMEOUT, default 180 s). Um install morto pelo
#    `timeout` deixa o dpkg "interrompido", e aí todo apt-get seguinte sai 100
#    com `E: dpkg was interrupted, you must manually run 'sudo dpkg --configure
#    -a'` (#15110, run 48118384846): sem este passo o retry nunca funciona.
# 5. Prazo total FFMPEG_INSTALL_DEADLINE (default 780 s = 13 min): cada teto é
#    cortado pelo que resta do prazo, e nenhuma tentativa começa sem folga.
#    Assim o pior caso cabe no `timeout-minutes: 15` do passo, qualquer que
#    seja a combinação dos tetos acima.
# 6. Esgotadas as tentativas (ou o prazo), sai 1 com mensagem clara: o job
#    fica vermelho no passo certo, em minutos, em vez de pendurado.
#
# 7. Antes de tudo, desliga o repositório apt da Microsoft (#15796). O runner
#    ubuntu-26.04 traz `packages.microsoft.com` em sources.list.d e, quando o
#    InRelease dele devolve 403, o `apt-get update` sai 100 em todas as
#    tentativas e o shard cai antes de rodar teste. O ffmpeg vem do Ubuntu, não
#    precisa desse repositório. Arquivo de lista que só tem a Microsoft é
#    renomeado para `*.disabled-15796` (o apt ignora); linha da Microsoft num
#    arquivo misto com repositório do Ubuntu é comentada. FFMPEG_INSTALL_APT_DIR
#    (default /etc/apt) existe para o teste.
#
# 8. Cache dos .deb (#16550). Com FFMPEG_DEB_CACHE_DIR definido (o workflow
#    restaura e grava o diretório com `actions/cache`):
#    a. cache íntegro (SHA256SUMS lista exatamente os .deb presentes e todos os
#       hashes conferem) -> `apt-get install` dos arquivos locais com o índice
#       do apt isolado (sourcelist/sourceparts em /dev/null e lists vazio).
#       Sem isso o apt acha a mesma versão no índice da imagem e baixa tudo do
#       espelho, ignorando os arquivos. Teto FFMPEG_CACHE_INSTALL_TIMEOUT,
#       default 60 s: sem rede são segundos, e o prazo é do caminho do apt;
#    b. cache ausente, com hash divergente ou cuja instalação falha -> o caminho
#       do apt descrito acima, como antes do #16550;
#    c. o apt instalou -> os .deb baixados vão para o diretório, com SHA256SUMS
#       novo, e o script escreve `save=true` em GITHUB_OUTPUT.
#    O manifesto viaja junto com os .deb: ele pega cache truncado ou corrompido.
#    Contra troca deliberada, a proteção é o escopo do cache do GitHub (PR não
#    grava no cache que o master e as outras PRs leem).
#    São .deb, e não um binário estático, para os testes usarem a mesma versão
#    e os mesmos filtros do ffmpeg do Ubuntu que já usavam.
# 9. Falha final sai no resumo do job como infraestrutura, não como teste.
#
# Travado por `test/ci-install-ffmpeg-15101.test.ts` e
# `test/ci-ffmpeg-cache-16550.test.ts`.
#
# SUDO (default `sudo`) existe para o teste rodar sem root: SUDO= roda o
# apt-get e o dpkg direto.
set -u

if command -v ffmpeg >/dev/null 2>&1 && command -v ffprobe >/dev/null 2>&1; then
  echo "[ci-install-ffmpeg] ffmpeg já presente no PATH; apt não é chamado."
  exit 0
fi

ATTEMPTS="${FFMPEG_INSTALL_ATTEMPTS:-3}"
UPDATE_TIMEOUT="${FFMPEG_INSTALL_CMD_TIMEOUT:-${FFMPEG_INSTALL_UPDATE_TIMEOUT:-90}}"
INSTALL_TIMEOUT="${FFMPEG_INSTALL_CMD_TIMEOUT:-${FFMPEG_INSTALL_INSTALL_TIMEOUT:-360}}"
CONFIGURE_TIMEOUT="${FFMPEG_INSTALL_CONFIGURE_TIMEOUT:-180}"
DEADLINE="${FFMPEG_INSTALL_DEADLINE:-780}"
BACKOFF="${FFMPEG_INSTALL_BACKOFF:-10}"
CACHE_DIR="${FFMPEG_DEB_CACHE_DIR:-}"
CACHE_TIMEOUT="${FFMPEG_INSTALL_CMD_TIMEOUT:-${FFMPEG_CACHE_INSTALL_TIMEOUT:-60}}"
# `timeout --kill-after` soma este tanto ao teto no pior caso.
KILL_AFTER=10
SUDO="${SUDO-sudo}"
APT_OPTS=(
  -o Acquire::Retries=3
  -o Acquire::http::Timeout=30
  -o Acquire::https::Timeout=30
  -o DPkg::Lock::Timeout=60
)

# Segundos que restam do prazo total, descontada a folga do --kill-after.
remaining() {
  echo $((DEADLINE - SECONDS - KILL_AFTER))
}

# Teto efetivo de um comando: o menor entre o teto dele e o que resta do prazo.
cap() {
  local want="$1" left
  left="$(remaining)"
  if [ "$left" -lt "$want" ]; then echo "$left"; else echo "$want"; fi
}

# Roda um comando com teto; sai 124 sem rodar quando o prazo já acabou.
run_capped() {
  local want="$1" t
  shift
  t="$(cap "$want")"
  if [ "$t" -lt 1 ]; then
    echo "[ci-install-ffmpeg] prazo total de ${DEADLINE}s esgotado; comando não iniciado: $*"
    return 124
  fi
  # shellcheck disable=SC2086 # SUDO vazio precisa sumir da linha de comando
  timeout --kill-after="$KILL_AFTER" "$t" $SUDO "$@"
}

# Desliga o repositório da Microsoft (#15796). Fail-soft: qualquer falha aqui
# vira aviso e a instalação segue como antes.
disable_microsoft_repo() {
  local dir="${FFMPEG_INSTALL_APT_DIR:-/etc/apt}" f content out line changed
  for f in "$dir"/sources.list.d/*.list "$dir"/sources.list.d/*.sources "$dir"/sources.list; do
    [ -f "$f" ] || continue
    content="$(<"$f")"
    case "$content" in *packages.microsoft.com*) ;; *) continue ;; esac
    case "$content" in
      *ubuntu.com*|*ubuntu-ports*)
        if [ "${f##*/}" = sources.list ] || [ "${f##*.}" = list ]; then
          out="" changed=0
          while IFS= read -r line || [ -n "$line" ]; do
            case "$line" in
              '#'*) ;;
              *packages.microsoft.com*) line="# (#15796) $line"; changed=1 ;;
            esac
            out+="$line"$'\n'
          done <<<"$content"
          if [ "$changed" = 1 ] && printf '%s' "$out" | $SUDO tee "$f" >/dev/null; then
            echo "[ci-install-ffmpeg] repositório da Microsoft comentado em $f (#15796)."
          else
            echo "[ci-install-ffmpeg] aviso: não consegui comentar a Microsoft em $f (#15796)."
          fi
        else
          echo "[ci-install-ffmpeg] aviso: $f mistura Microsoft e Ubuntu num .sources; deixado como está (#15796)."
        fi
        ;;
      *)
        if $SUDO mv "$f" "$f.disabled-15796"; then
          echo "[ci-install-ffmpeg] repositório da Microsoft desligado: $f (#15796)."
        else
          echo "[ci-install-ffmpeg] aviso: não consegui desligar $f (#15796)."
        fi
        ;;
    esac
  done
}

# Cache íntegro: o manifesto lista exatamente os .deb do diretório (nem a mais,
# nem a menos, sem caminho) e todos os sha256 conferem.
cache_intact() {
  local manifest="$CACHE_DIR/SHA256SUMS" hash name f
  local -A listed=()
  [ -f "$manifest" ] || return 1
  while read -r hash name || [ -n "$hash" ]; do
    case "$name" in */*) return 1 ;; *.deb) ;; *) return 1 ;; esac
    [ -f "$CACHE_DIR/$name" ] || return 1
    listed["$name"]=1
  done <"$manifest"
  [ "${#listed[@]}" -gt 0 ] || return 1
  for f in "$CACHE_DIR"/*.deb; do
    [ -n "${listed[${f##*/}]:-}" ] || return 1
  done
  (cd "$CACHE_DIR" && sha256sum --check --strict --quiet SHA256SUMS >/dev/null 2>&1)
}

# Instala do cache. Devolve 1 quando não deu; `cache_failed` marca que o apt
# chegou a rodar (e pode ter deixado o dpkg no meio).
cache_failed=0
cache_used_network=0
install_from_cache() {
  [ -n "$CACHE_DIR" ] || return 1
  if [ ! -f "$CACHE_DIR/SHA256SUMS" ]; then
    echo "[ci-install-ffmpeg] sem cache dos .deb; segue pelo apt."
    return 1
  fi
  if ! cache_intact; then
    echo "[ci-install-ffmpeg] cache recusado: SHA256SUMS não confere com os .deb (#16550); segue pelo apt."
    return 1
  fi
  # Índice isolado: só os arquivos locais existem para o apt. Dependência que
  # não esteja neles nem já instalada faz o apt recusar sem mexer em nada.
  # pkgcache vazio = índice só em memória, sem sobrescrever o do sistema.
  local lists="${CACHE_DIR%/}.lists" out rc
  if ! mkdir -p "$lists/partial"; then
    echo "[ci-install-ffmpeg] não consegui criar $lists; segue pelo apt."
    return 1
  fi
  out="$(run_capped "$CACHE_TIMEOUT" env DEBIAN_FRONTEND=noninteractive \
    apt-get "${APT_OPTS[@]}" \
    -o Dir::Etc::sourcelist=/dev/null -o Dir::Etc::sourceparts=/dev/null \
    -o "Dir::State::lists=$lists/" -o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache= \
    install -y --no-install-recommends "$CACHE_DIR"/*.deb 2>&1)"
  rc=$?
  printf '%s\n' "$out"
  # Só afirma que não baixou depois de olhar a saída do apt.
  local net=$'(^|\n)(Get|Ign|Err):[0-9]+ +(https?|mirror)'
  if [[ "$out" =~ $net ]]; then cache_used_network=1; fi
  if [ "$rc" = 0 ] && command -v ffmpeg >/dev/null 2>&1 && command -v ffprobe >/dev/null 2>&1; then
    return 0
  fi
  cache_failed=1
  echo "[ci-install-ffmpeg] instalação a partir do cache falhou; segue pelo apt."
  return 1
}

# Guarda os .deb que o apt acabou de baixar. Fail-soft: falhar aqui só deixa o
# cache sem gravar.
fill_cache() {
  local debs
  [ -n "$CACHE_DIR" ] || return 0
  debs=("$DOWNLOAD_DIR"/*.deb)
  [ -f "${debs[0]}" ] || {
    echo "[ci-install-ffmpeg] aviso: nenhum .deb em $DOWNLOAD_DIR; cache não gravado."
    return 0
  }
  if mkdir -p "$CACHE_DIR" && rm -f "$CACHE_DIR"/*.deb "$CACHE_DIR/SHA256SUMS" \
    && cp "${debs[@]}" "$CACHE_DIR"/ && (cd "$CACHE_DIR" && sha256sum -- *.deb >SHA256SUMS); then
    echo "[ci-install-ffmpeg] ${#debs[@]} .deb guardados em $CACHE_DIR para o cache."
    if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "save=true" >>"$GITHUB_OUTPUT"; fi
  else
    echo "[ci-install-ffmpeg] aviso: não consegui preparar o cache em $CACHE_DIR."
  fi
}

disable_microsoft_repo

if install_from_cache; then
  if [ "$cache_used_network" = 1 ]; then
    echo "::warning title=Cache do ffmpeg::o install a partir do cache baixou do espelho (ver linhas Get: acima)."
  else
    echo "[ci-install-ffmpeg] ffmpeg instalado a partir do cache, sem baixar do espelho."
  fi
  exit 0
fi

INSTALL_OPTS=()
if [ -n "$CACHE_DIR" ]; then
  # Diretório próprio de download: só o que este install baixar vai pro cache.
  DOWNLOAD_DIR="${CACHE_DIR%/}.download"
  if mkdir -p "$DOWNLOAD_DIR/partial"; then
    INSTALL_OPTS=(-o "Dir::Cache::archives=$DOWNLOAD_DIR/" -o APT::Keep-Downloaded-Packages=true)
  fi
fi
# `-f` só depois de um install do cache que falhou: conserta o que ele deixou.
if [ "$cache_failed" = 1 ]; then INSTALL_OPTS+=(-f); fi

attempt=1
while [ "$attempt" -le "$ATTEMPTS" ]; do
  if [ "$(remaining)" -lt 1 ]; then
    echo "[ci-install-ffmpeg] prazo total de ${DEADLINE}s esgotado antes da tentativa ${attempt}."
    break
  fi
  echo "[ci-install-ffmpeg] tentativa ${attempt}/${ATTEMPTS} (teto: update ${UPDATE_TIMEOUT}s, install ${INSTALL_TIMEOUT}s; restam $(remaining)s do prazo)"
  if [ "$attempt" -gt 1 ] || [ "$cache_failed" = 1 ]; then
    # Um install morto no meio deixa o dpkg interrompido (#15110). É inócuo
    # quando não há nada pendente, então roda antes de toda nova tentativa.
    if run_capped "$CONFIGURE_TIMEOUT" env DEBIAN_FRONTEND=noninteractive dpkg --configure -a; then
      echo "[ci-install-ffmpeg] dpkg --configure -a ok antes da tentativa ${attempt}."
    else
      echo "[ci-install-ffmpeg] dpkg --configure -a falhou (exit $?); a tentativa segue mesmo assim."
    fi
  fi
  if run_capped "$UPDATE_TIMEOUT" apt-get "${APT_OPTS[@]}" update \
    && run_capped "$INSTALL_TIMEOUT" env DEBIAN_FRONTEND=noninteractive \
      apt-get "${APT_OPTS[@]}" "${INSTALL_OPTS[@]}" install -y --no-install-recommends ffmpeg; then
    if command -v ffmpeg >/dev/null 2>&1 && command -v ffprobe >/dev/null 2>&1; then
      echo "[ci-install-ffmpeg] ffmpeg instalado na tentativa ${attempt}."
      fill_cache
      exit 0
    fi
    echo "[ci-install-ffmpeg] apt saiu 0 mas ffmpeg/ffprobe não estão no PATH."
  else
    echo "[ci-install-ffmpeg] tentativa ${attempt} falhou ou estourou o teto (exit $?)."
  fi
  if [ "$attempt" -lt "$ATTEMPTS" ]; then
    pause="$(cap $((BACKOFF * attempt)))"
    if [ "$pause" -gt 0 ]; then sleep "$pause"; fi
  fi
  attempt=$((attempt + 1))
done

echo "[ci-install-ffmpeg] ERRO: ffmpeg não instalado depois de ${ATTEMPTS} tentativas ou do prazo de ${DEADLINE}s (#15110)." >&2
infra="Falha de INFRAESTRUTURA, não de teste: o ffmpeg não foi instalado (espelho apt do runner ou cache). Nenhum teste rodou neste job; rode o job de novo."
echo "::error title=Infraestrutura: ffmpeg não instalado::$infra"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  printf '### Infraestrutura: ffmpeg não instalado\n\n%s\n' "$infra" >>"$GITHUB_STEP_SUMMARY"
fi
exit 1
