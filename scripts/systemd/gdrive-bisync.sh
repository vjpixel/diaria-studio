#!/bin/sh
# gdrive-bisync.sh (#12356, épica #12353)
#
# Sincroniza o Google Drive inteiro (remote rclone `gdrive:`) com
# /mnt/hd-sata/GoogleDrive no `300`, por `rclone bisync` (decisão do editor
# em #12354). Roda a cada 2 min pela unit diaria-gdrive-bisync.timer.
#
# Trava contra pasta vazia (o risco nº 1 da épica): se o HD estiver
# desmontado, o diretório local some ou fica vazio, e um sync ingênuo lê
# "tudo apagado" e propaga a deleção pra nuvem e pras outras máquinas.
# Três camadas no script, cada uma suficiente sozinha (o RequiresMountsFor=
# da unit de USUÁRIO só ordena, não impede — o user manager não vê a mount
# unit do fstab):
#   1. `mountpoint -q` no ponto de montagem;
#   2. arquivo-sentinela dos dois lados (`--check-access`), que o rclone
#      exige antes de qualquer mudança;
#   3. `--max-delete` baixo (percentual), que aborta deleção em massa.
#
# Exit 75 (EX_TEMPFAIL) = pré-condição ausente (HD/sentinela/filtros): a unit
# fica `failed` e o Diaria-Systemd-Failed-Units-Alarm acusa — nunca sai 0
# calado.
#
# Carimbos pro alarme (#12357, `scripts/gdrive-sync-alarm.ts`): toda rodada
# grava `$STATE_DIR/last-run.json` (`{"at": ISO, "exit": N}`), e a rodada que
# sai 0 grava também `$STATE_DIR/last-success.json`. Rodada com `--dry-run`
# não carimba NADA, nem `last-run.json`: um teste manual não é a rodada do
# timer, e um dry-run que saísse 75 ou de erro deixaria o alarme achando que
# o sync está travado/falhando. O exit code do rclone é o do script, sem
# mudança. Tentativa cujo log traz `Bisync aborted` grava também
# `$STATE_DIR/last-abort.json` (mesmo formato, #13614), que o alarme do
# bisync de `data/` cruza com edição em curso.
#
# Exit 7 por 401/authError (token OAuth vencendo no meio de uma listagem
# longa) ganha um resync automático (#12412), que pode ressuscitar arquivo
# apagado durante a rodada (#12444) — ver o bloco antes da chamada do rclone.
# Resync automático que falha fica pendente e a próxima rodada do timer o
# retoma, com teto (#12590).
#
# `--force` (o destrave do "too many deletes") roda antes uma pré-checagem
# `--dry-run` e recusa (exit 75, sem carimbo) se for apagar do Drive arquivo
# de outro dono; `--allow-foreign-deletes` libera (#12979).
#
# O bisync DEDICADO de data/ (#12478) roda este mesmo script pelo wrapper
# `gdrive-data-bisync.sh`, que troca remote, pasta local, filtro, state dir e
# workdir do rclone por env. Sem esse env (a unit diaria-gdrive-bisync), a
# invocação do rclone é a mesma de antes da #12478: o `--workdir` só entra
# na linha de comando quando GDRIVE_WORKDIR vem preenchido
# (test/gdrive-data-bisync-12478.test.ts trava a linha inteira).
#
# Conflito sem vencedor (#16585): o rclone renomeia as duas versões e o nome
# original some. Com GDRIVE_RESTORE_CONFLICTS=1 (só o wrapper de data/ liga),
# a rodada recria o original por CÓPIA da `.conflictN` mais nova; ver
# restore_orphan_conflicts.
#
# `--resync` com sessão gravando em `sessions/` (#17221): arquivo que muda
# entre as duas cópias faz o rclone sair 7. Com GDRIVE_SESSIONS_RETRY_MAX > 0
# (só o wrapper de data/ liga), o `--resync` é repetido enquanto TODA a falha
# for de `sessions/`; ver sessions_only_divergence.
#
# Janela do `--resync` manual (#17221): com GDRIVE_RESYNC_WINDOW=1 (só o
# wrapper de data/ liga), o `--resync` pedido na linha só começa sem rodada
# ativa e depois de GDRIVE_RESYNC_QUIET_SECS sem gravação na pasta local; ver
# wait_resync_window. Exit 76 = prazo vencido (rodada ativa ou gravação), exit
# 77 = registro de sessões ilegível. Nos dois o resync não começou e nada é
# carimbado.
#
# Testável sem tocar produção: GDRIVE_* e RCLONE_BIN sobrescrevíveis por env.

set -u

MOUNT="${GDRIVE_MOUNT:-/mnt/hd-sata}"
LOCAL="${GDRIVE_LOCAL:-$MOUNT/GoogleDrive}"
REMOTE="${GDRIVE_REMOTE:-gdrive:}"
SENTINEL="${GDRIVE_SENTINEL:-.diaria-bisync-sentinel}"
FILTERS_SRC="${GDRIVE_FILTERS:-$(dirname "$0")/gdrive-bisync-filters.txt}"
# Filtro INSTALADO (#12396): o bisync roda sempre com a cópia em
# `$STATE_DIR/filters.txt`, nunca com o arquivo do checkout. Ele grava o MD5
# dos filtros em `{arquivo}.md5` ao lado dele e recusa toda rodada cujo filtro
# mudou até alguém rodar `--resync`. Por isso a cópia só é (re)instalada numa
# rodada `--resync` real (ou quando ainda não existe): uma troca de branch no
# checkout compartilhado do `300`, um `--dry-run` manual ou o merge de uma PR
# que mexa em `DATA_LOCAL_ONLY_PATTERNS` não trocam mais o filtro embaixo do
# sync. Fora do `--resync`, filtro do checkout diferente do instalado vira só
# aviso no log, e a rodada segue com o instalado.
STATE_DIR="${GDRIVE_STATE_DIR:-$HOME/.cache/diaria/gdrive-bisync}"
FILTERS="$STATE_DIR/filters.txt"
MAX_DELETE="${GDRIVE_MAX_DELETE:-5}"
RCLONE_BIN="${RCLONE_BIN:-$HOME/.local/bin/rclone}"
MOUNTPOINT_CMD="${GDRIVE_MOUNTPOINT_CMD:-mountpoint -q}"
# Workdir do rclone bisync (listagens + lock), opcional (#12478). Vazio = o
# default do rclone (~/.cache/rclone/bisync), sem `--workdir` na linha.
WORKDIR="${GDRIVE_WORKDIR:-}"

# `--dry-run=1` e `-vn` passam pelo `case` abaixo como rodada real, mas o rclone
# os entende como simulação: carimbaria sucesso de um sync que não aconteceu e,
# com `--resync`, trocaria o filtro instalado (#17730). Recusa antes de tudo.
for a in "$@"; do
  case "$a" in
    -n) ;;
    --dry-run=*|-n=*)
      echo "gdrive-bisync: $a recusado — para simular passe só --dry-run ou -n. Nada foi feito (#17730)" >&2
      exit 2
      ;;
    # Valor de outra flag (`--filter "- *.json"`) começa com `-` e não é grupo.
    -*[!A-Za-z0-9]*) ;;
    -[!-]*n*|-n?*)
      echo "gdrive-bisync: $a recusado — para simular passe só --dry-run ou -n. Nada foi feito (#17730)" >&2
      exit 2
      ;;
  esac
done

DRY_RUN=0
RESYNC=0
FORCE=0
ALLOW_FOREIGN=0
# Modo pedido na linha (vazio = nenhum); a nova tentativa do #17221 o respeita.
RESYNC_MODE=""
prev_arg=""
ALLOW_UNREADABLE=0
IGNORE_SESSIONS=""
# `--allow-foreign-deletes` (#12979), `--allow-unreadable-registry` e
# `--ignore-session=ID` (#17221) são deste script, nunca do rclone: saem da
# lista de argumentos antes de qualquer chamada. O resto segue igual.
for a in "$@"; do
  shift
  if [ "$prev_arg" = --resync-mode ]; then RESYNC_MODE="$a"; fi
  prev_arg="$a"
  case "$a" in
    --resync-mode=*) RESYNC_MODE="${a#*=}"; RESYNC=1 ;;
    --allow-foreign-deletes) ALLOW_FOREIGN=1; continue ;;
    --allow-unreadable-registry) ALLOW_UNREADABLE=1; continue ;;
    --ignore-session=*) IGNORE_SESSIONS="$IGNORE_SESSIONS $a"; continue ;;
    --dry-run|-n) DRY_RUN=1 ;;
    --resync|-1|--resync-mode) RESYNC=1 ;;
    --force|--force=true) FORCE=1 ;;
  esac
  set -- "$@" "$a"
done

# `RCLONE_DRY_RUN` no ambiente faz o rclone simular sem este script saber, e a
# rodada carimbaria sucesso (#17747). Recusa em vez de limpar: quem exportou a
# variável pode estar esperando um ensaio.
# Definida e vazia o rclone aborta ("invalid value"); sem ela o comportamento é o mesmo (#17747).
if [ -z "${RCLONE_DRY_RUN:-}" ]; then unset RCLONE_DRY_RUN; fi
if [ "$DRY_RUN" -eq 0 ]; then
  case "${RCLONE_DRY_RUN:-}" in
    ''|0|f|F|false|FALSE|False) ;;
    *)
      echo "gdrive-bisync: RCLONE_DRY_RUN=$RCLONE_DRY_RUN no ambiente recusado — para simular passe --dry-run. Nada foi feito (#17747)" >&2
      exit 2
      ;;
  esac
fi

# Grava um carimbo de forma atômica (tmp + mv). Falha de escrita só avisa:
# o carimbo é sinal pro alarme, nunca motivo pra mudar o exit do sync.
stamp() {
  if mkdir -p "$STATE_DIR" 2>/dev/null &&
    printf '{"at":"%s","exit":%s}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$2" > "$STATE_DIR/$1.tmp" &&
    mv "$STATE_DIR/$1.tmp" "$STATE_DIR/$1"; then
    :
  else
    echo "gdrive-bisync: aviso — nao consegui gravar $STATE_DIR/$1" >&2
  fi
}

# Encerra carimbando a rodada (e o sucesso, se for o caso). `--dry-run`
# nunca carimba.
finish() {
  if [ "$DRY_RUN" -eq 0 ]; then
    stamp last-run.json "$1"
    if [ "$1" -eq 0 ]; then stamp last-success.json 0; fi
  fi
  exit "$1"
}

if ! $MOUNTPOINT_CMD "$MOUNT"; then
  echo "gdrive-bisync: $MOUNT nao esta montado — sync abortado (#12356)" >&2
  finish 75
fi
if [ ! -f "$LOCAL/$SENTINEL" ]; then
  echo "gdrive-bisync: sentinela $LOCAL/$SENTINEL ausente — sync abortado (#12356)" >&2
  finish 75
fi
if [ ! -f "$FILTERS_SRC" ]; then
  echo "gdrive-bisync: arquivo de filtros $FILTERS_SRC ausente" >&2
  finish 75
fi
if ! mkdir -p "$STATE_DIR"; then
  echo "gdrive-bisync: nao consegui criar $STATE_DIR — sync abortado (#12396)" >&2
  finish 75
fi

# Copia o filtro do checkout pra $1, conferindo o retorno: um `cp` que falha
# (disco cheio, permissão) nunca deixa a rodada seguir com outro filtro.
install_filters() {
  if ! cp "$FILTERS_SRC" "$1.tmp" || ! mv "$1.tmp" "$1"; then
    echo "gdrive-bisync: falha ao instalar o filtro em $1 — sync abortado (#12396)" >&2
    finish 75
  fi
}

RCLONE_LOG="$STATE_DIR/last-rclone.log"
RCLONE_RC="$STATE_DIR/last-rclone.rc"

# Filtro trocado pelo `--resync` (#13688): só fica se o resync saiu 0. Na
# falha (inclusive a recusa do guard do --force), volta o par anterior
# (filtro + `.md5`), que é o que bate com as listagens que o rclone ainda
# guarda; o filtro novo entra no próximo `--resync` que terminar bem.
FILTERS_PREV_SAVED=0
restore_prev_filters() {
  [ "$FILTERS_PREV_SAVED" -eq 1 ] || return 0
  FILTERS_PREV_SAVED=0
  if [ "$1" -eq 0 ]; then
    rm -f "$FILTERS.prev" "$FILTERS.md5.prev"
    return 0
  fi
  restored=1
  mv "$FILTERS.prev" "$FILTERS" || restored=0
  if [ -f "$FILTERS.md5.prev" ]; then
    mv "$FILTERS.md5.prev" "$FILTERS.md5" || restored=0
  else
    rm -f "$FILTERS.md5" || restored=0
  fi
  if [ "$restored" -eq 1 ]; then
    echo "gdrive-bisync: --resync saiu $1; filtro anterior restaurado em $FILTERS, o novo fica para o proximo --resync (#13688)" >&2
  else
    echo "gdrive-bisync: aviso — --resync saiu $1 e nao consegui restaurar o filtro anterior em $FILTERS; rode --resync de novo (#13688)" >&2
  fi
}

# Morte no meio do `--resync` (#13724): stop timeout, SIGTERM do systemd ou
# reboot chegam com o rclone rodando, e o `restore_prev_filters` do fim nunca
# rodava, deixando o filtro novo instalado sem o estado do bisync que o
# acompanha (o mesmo defeito do #13688). Os traps chamam o restore enquanto o
# par anterior está guardado; fora dessa janela (`FILTERS_PREV_SAVED=0`, antes
# do backup ou depois do restore/limpeza) não fazem nada. O sinal chega ao
# shell e o trap só roda quando o pipeline do rclone termina: se a última
# tentativa dele chegou a gravar exit 0 em $RCLONE_RC, o resync terminou bem e
# o filtro novo fica. SIGKILL não tem trap: o par antigo fica em `.prev`.
# O EXIT cobre o `finish 75` de uma instalação que falha depois do backup.
# Depois do restore o script morre pelo MESMO sinal, com a ação default (como
# antes dos traps): o systemd conta morte por SIGTERM/SIGINT/SIGHUP como
# parada limpa, mas um `exit 143` deixaria a unit `failed` a cada stop.
on_signal() {
  sig_done=$(cat "$RCLONE_RC" 2>/dev/null)
  if [ "$sig_done" = 0 ]; then
    restore_prev_filters 0
  else
    restore_prev_filters "$1"
  fi
  trap - EXIT "$2"
  kill -s "$2" "$$"
  exit "$1"
}
trap 'restore_prev_filters $?' EXIT
trap 'on_signal 129 HUP' HUP
trap 'on_signal 130 INT' INT
trap 'on_signal 143 TERM' TERM

# Janela do `--resync` manual (#17221): com rodada ativa gravando em data/, o
# resync sai 7 no meio; melhor esperar e, vencido o prazo, nem começar. Só o
# `--resync` da LINHA: os automáticos (401 e pendente) seguem sem espera. As
# rodadas não sabem da espera: uma que abra depois do início ainda grava. A
# pausa sem gravação cobre o que o registro não mostra (watchdog, task
# agendada, sessão interativa) e o arquivo gravado há menos de 1s (#17403).
window_check() {
  if [ -n "${GDRIVE_RESYNC_WINDOW_CMD:-}" ]; then
    $GDRIVE_RESYNC_WINDOW_CMD "$@"
  else
    (cd "$(dirname "$0")/../.." && npx tsx scripts/resync-window-check.ts "$@")
  fi
}

count_slashes() {
  s_only=$(printf '%s' "$1" | tr -cd /)
  echo "${#s_only}"
}

# 0 = o bisync desta rodada não copia $1 (caminho relativo), então gravar nele
# não segura a janela. Lê o filtro do checkout, que é o que este `--resync`
# instala. Cobre só `- padrão` de nome (`*.stderr.log`) e ancorado sem `**`
# (`/overnight/*.log`); regra que não se entende não exclui, e qualquer `+`/`!`
# encerra a leitura (o rclone para na 1ª regra que casa): na dúvida, conta.
excluded_by_filter() {
  rel=$(printf '%s' "$1" | tr 'A-Z' 'a-z')
  while IFS= read -r rule || [ -n "$rule" ]; do
    case "$rule" in
      ''|'#'*|';'*) continue ;;
      '- '*) pat=$(printf '%s' "${rule#- }" | tr 'A-Z' 'a-z') ;;
      *) return 1 ;;
    esac
    case "$pat" in
      *'**'*|*'['*|*'{'*|*\\*) continue ;;
      /*)
        pat=${pat#/}
        # com o mesmo número de barras, o `*` do `case` não atravessa pasta
        [ "$(count_slashes "$pat")" = "$(count_slashes "$rel")" ] || continue
        subject=$rel
        ;;
      */*) continue ;;
      *) subject=${rel##*/} ;;
    esac
    case "$subject" in $pat) return 0 ;; esac
  done < "$FILTERS_SRC"
  return 1
}

# Põe em $recent o 1º arquivo gravado depois de $marker que o bisync copiaria.
# Falha se não deu para listar.
find_recent_write() {
  recent=""
  list="$STATE_DIR/resync-recent.txt"
  find -H "$LOCAL" -type f -newer "$marker" -print > "$list" || return 1
  while IFS= read -r f; do
    if ! excluded_by_filter "${f#"${LOCAL%/}"/}"; then
      recent=$f
      break
    fi
  done < "$list"
  rm -f "$list"
}

wait_resync_window() {
  max_wait="${GDRIVE_RESYNC_WINDOW_MAX_WAIT:-300}"
  poll="${GDRIVE_RESYNC_WINDOW_POLL:-30}"
  quiet="${GDRIVE_RESYNC_QUIET_SECS:-2}"
  case "$max_wait" in ''|*[!0-9]*) max_wait=300 ;; esac
  case "$poll" in ''|*[!0-9]*|0) poll=30 ;; esac
  case "$quiet" in ''|*[!0-9]*) quiet=2 ;; esac
  marker="$STATE_DIR/resync-quiet-marker"
  deadline=$(($(date +%s) + max_wait))
  last_report=""
  while :; do
    # shellcheck disable=SC2086 — um argumento por `--ignore-session=ID`
    report=$(window_check $IGNORE_SESSIONS)
    wrc=$?
    code=0
    hint=""
    if [ "$wrc" -eq 10 ]; then
      code=76
      why="ha rodada ativa"
      hint="espere a rodada encerrar; para a sua propria sessao, --ignore-session=ID"
    elif [ "$wrc" -ne 0 ]; then
      if [ "$ALLOW_UNREADABLE" -eq 1 ]; then
        echo "gdrive-bisync: aviso — --allow-unreadable-registry: seguindo sem saber se ha rodada ativa (exit $wrc): $report (#17221)" >&2
      else
        code=77
        why="nao sei se ha rodada ativa (exit $wrc); --allow-unreadable-registry segue mesmo assim"
        hint="confira data/sessions/ no checkout deste script"
      fi
    fi
    if [ "$code" -eq 0 ]; then
      if touch "$marker" && sleep "$quiet" && find_recent_write; then
        if [ -z "$recent" ]; then
          rm -f "$marker"
          [ -z "$report" ] || printf '%s\n' "$report" >&2
          return 0
        fi
        code=76
        why="ainda ha gravacao na pasta local (ex.: ${recent#"${LOCAL%/}"/})"
        hint="espere a gravacao nesse arquivo parar"
      else
        code=76
        why="nao consegui conferir se ha gravacao recente em $LOCAL"
        hint="confira o acesso a essa pasta"
      fi
    fi
    left=$((deadline - $(date +%s)))
    if [ "$left" -le 0 ]; then
      rm -f "$marker"
      echo "gdrive-bisync: --resync NAO comecou: prazo de ${max_wait}s vencido, $why (#17221)" >&2
      [ -z "$report" ] || printf '%s\n' "$report" >&2
      echo "gdrive-bisync: $hint (ou aumente GDRIVE_DATA_RESYNC_WINDOW_MAX_WAIT, em segundos). O watchdog e as sessoes interativas tambem gravam em data/ (#17221)" >&2
      exit "$code"
    fi
    if [ "$why $report" != "$last_report" ]; then
      echo "gdrive-bisync: --resync esperando janela (ate mais ${left}s): $why (#17221)" >&2
      [ -z "$report" ] || printf '%s\n' "$report" >&2
      last_report="$why $report"
    fi
    if [ "$poll" -lt "$left" ]; then sleep "$poll"; else sleep "$left"; fi
  done
}

if [ "${GDRIVE_RESYNC_WINDOW:-0}" = 1 ] && [ "$RESYNC" -eq 1 ] && [ "$DRY_RUN" -eq 0 ]; then
  wait_resync_window
fi

if [ ! -f "$FILTERS" ]; then
  # 1ª rodada nesta máquina: não há filtro instalado a preservar. Sem
  # `--resync` o bisync recusa mesmo assim (não há listagem nem `.md5`).
  if [ "$DRY_RUN" -eq 1 ]; then
    FILTERS="$STATE_DIR/filters.dry-run.txt"
  fi
  install_filters "$FILTERS"
elif ! cmp -s "$FILTERS_SRC" "$FILTERS"; then
  if [ "$RESYNC" -eq 1 ] && [ "$DRY_RUN" -eq 0 ]; then
    # Guarda o par instalado (filtro + `.md5` do bisync) antes de trocar
    # (#13688): se o resync não sair 0 (lock de outra rodada, 401, rede), o
    # par antigo volta no fim e o timer segue com o filtro que bate com o
    # estado gravado, em vez de cair em "filters changed, must --resync".
    if ! cp "$FILTERS" "$FILTERS.prev"; then
      echo "gdrive-bisync: falha ao guardar o filtro instalado em $FILTERS.prev — sync abortado (#13688)" >&2
      finish 75
    fi
    rm -f "$FILTERS.md5.prev"
    if [ -f "$FILTERS.md5" ] && ! cp "$FILTERS.md5" "$FILTERS.md5.prev"; then
      echo "gdrive-bisync: falha ao guardar $FILTERS.md5 — sync abortado (#13688)" >&2
      finish 75
    fi
    # Exit de rodada anterior não pode passar por sucesso deste resync no
    # trap de sinal (#13724): daqui em diante só o run_bisync grava o arquivo.
    rm -f "$RCLONE_RC"
    FILTERS_PREV_SAVED=1
    echo "gdrive-bisync: --resync instala o filtro de $FILTERS_SRC (#12396)" >&2
    install_filters "$FILTERS"
  elif [ "$RESYNC" -eq 1 ]; then
    # `--resync --dry-run`: pré-visualiza com o filtro novo numa cópia à
    # parte, sem tocar o instalado (que o timer segue usando).
    FILTERS="$STATE_DIR/filters.dry-run.txt"
    install_filters "$FILTERS"
  else
    echo "gdrive-bisync: aviso — $FILTERS_SRC difere do filtro instalado ($FILTERS); seguindo com o instalado. Pra adotar o novo, rode uma vez com --resync, timer parado (#12396)" >&2
  fi
fi

# Retry em erro de autenticação (#12412). Quando a listagem do Drive passa
# de 1h, o access token OAuth vence no meio dela e algumas listagens
# concorrentes levam `Error 401: Invalid Credentials, authError` antes de o
# rclone renovar o token. O bisync aborta com exit 7 ("Must run --resync to
# recover") e, sem isto, o sync ficava parado até alguém rodar o resync à mão.
# Regra: SÓ exit 7 com `Error 401`/`authError` no log da tentativa dispara um
# resync automático, até GDRIVE_AUTH_RETRY_MAX vezes (default 1), depois de
# GDRIVE_AUTH_RETRY_DELAY segundos (default 60). Qualquer outro exit, ou exit 7
# sem erro de autenticação (too many deletes, filtro mudado, sentinela), segue
# como antes: sai com o exit do rclone, sem retry. O resync automático mantém
# o `--check-access` e usa o filtro INSTALADO (nunca adota o do checkout,
# #12396), com `--resync-mode newer` para não sobrescrever um arquivo local
# mais novo com a versão do Drive. O `--max-delete` segue na linha de comando,
# mas não protege nada aqui: resync não apaga, só une os dois lados (#12444).
# O risco do resync é o inverso: ele descarta as listagens anteriores, e um
# arquivo apagado de um lado durante a rodada longa volta copiado do outro,
# com exit 0 (o `--resync-mode newer` só decide arquivo presente nos dois
# lados). Por isso cada resync automático termina com um aviso no stderr.
# `--dry-run` nunca retenta.
AUTH_RETRY_MAX="${GDRIVE_AUTH_RETRY_MAX:-1}"
AUTH_RETRY_DELAY="${GDRIVE_AUTH_RETRY_DELAY:-60}"
# Valor não numérico no env cai no default: um `[ -ge ]` com lixo daria erro
# (falso) e o teto deixaria de valer.
case "$AUTH_RETRY_MAX" in ''|*[!0-9]*) AUTH_RETRY_MAX=1 ;; esac
case "$AUTH_RETRY_DELAY" in ''|*[!0-9]*) AUTH_RETRY_DELAY=60 ;; esac

# Roda o bisync com as travas fixas + "$@", espelhando a saída no journal e
# em $RCLONE_LOG (lido pelo detector de 401). O exit do rclone volta em
# $RC; sem arquivo de exit legível, RC=1 (nunca 0 por falha de leitura).
bisync_cmd() {
  "$RCLONE_BIN" bisync "$REMOTE" "$LOCAL" \
    --check-access --check-filename "$SENTINEL" \
    --max-delete "$MAX_DELETE" \
    --filters-file "$FILTERS" --ignore-case \
    --drive-skip-gdocs --drive-skip-dangling-shortcuts \
    --create-empty-src-dirs \
    --resilient --recover --max-lock 15m \
    --conflict-resolve newer --conflict-loser num \
    --log-level NOTICE "$@"
}

run_bisync() {
  rm -f "$RCLONE_RC"
  {
    bisync_cmd "$@" 2>&1
    echo $? > "$RCLONE_RC"
  } | tee "$RCLONE_LOG"
  RC=$(cat "$RCLONE_RC" 2>/dev/null)
  case "$RC" in
    ''|*[!0-9]*) RC=1 ;;
  esac
  # Aborto no meio da rodada (#13614): `Bisync aborted` no log quer dizer
  # que o rclone renomeou/copiou e saiu sem salvar a listagem, e a rodada
  # seguinte (com `--recover`) pode transformar em `.conflictN` tudo o que a
  # outra máquina mexeu nesse meio-tempo (#13545). Carimbo próprio, porque a
  # rodada seguinte costuma sair 0 e o `last-run.json` não guarda o aborto;
  # o alarme de `data/` o cruza com edição em curso. Carimbado aqui, por
  # tentativa, porque o retry de 401 reescreve o $RCLONE_LOG.
  if [ "$DRY_RUN" -eq 0 ] && grep -q 'Bisync aborted' "$RCLONE_LOG" 2>/dev/null; then
    stamp last-abort.json "$RC"
  fi
}

auth_error_in_log() {
  grep -E -q 'Error 401|authError' "$RCLONE_LOG" 2>/dev/null
}

SESSIONS_RETRY_MAX="${GDRIVE_SESSIONS_RETRY_MAX:-0}"
case "$SESSIONS_RETRY_MAX" in ''|*[!0-9]*) SESSIONS_RETRY_MAX=0 ;; esac

# 0 só quando a tentativa abortou E cada linha ERROR do log dela é de arquivo
# sob `sessions/` (#17221). Qualquer linha não reconhecida, inclusive formato
# que uma versão nova do rclone mude, dá 1: a rodada falha como antes.
# Formatos (rclone v1.75.2, cmd/bisync/operations.go `checkSync`, listing.go
# `fileInfoEqual`, log.go `indent`):
#   - listagem: `- {msg} - {arquivo}` + "path1 and path2 are out of sync";
#   - cópia: `{arquivo}: Failed to copy: ...` / `{arquivo}: corrupted on
#     transfer: ...`, e o "Bisync critical error:" repete o texto do erro.
# Caminho com caractere de controle ou aspas sai entre aspas no log e não casa.
sessions_only_divergence() {
  sed "s/$(printf '\033')\[[0-9;]*m//g" "$RCLONE_LOG" 2>/dev/null | awk '
    BEGIN {
      t = "[0-9]+-[0-9]+-[0-9]+ [0-9:.]+ [+-][0-9]+ [A-Za-z0-9+-]+"
      listing_re = "^- +(Size not equal in listing[.] Path1: -?[0-9]+, Path2: -?[0-9]+" \
        "|Modtime not equal in listing[.] Path1: " t ", Path2: " t \
        "|Checksum not equal in listing[.] Path1: [0-9A-Za-z]*, Path2: [0-9A-Za-z]*" \
        "|Path1 file not found in Path2|Path2 file not found in Path1) +- sessions/"
    }
    /^panic|^[Ff]atal error|CRITICAL/ { bad = 1 }
    !/^[0-9\/]+ [0-9:.]+ ERROR *: / { next }
    { sub(/^[0-9\/]+ [0-9:.]+ ERROR *: /, "") }
    $0 ~ listing_re { listing = 1; next }
    /^sessions\/[^:]+: corrupted on transfer: / {
      msg = $0; sub(/^sessions\/[^:]+: /, "", msg); copy[msg] = 1; next
    }
    /^sessions\/[^:]+: Failed to copy: .*source file is being updated [(].*[)]$/ ||
    /^sessions\/[^:]+: Failed to copy: .*lstat [^:]*\/sessions\/[^:]+: no such file or directory$/ {
      msg = $0; sub(/^sessions\/[^:]+: Failed to copy: /, "", msg); copy[msg] = 1; next
    }
    /^Bisync aborted[.] Must run --resync to recover[.]$/ { aborted = 1; next }
    /^Bisync critical error: / {
      msg = $0; sub(/^Bisync critical error: /, "", msg)
      if (msg == "path1 and path2 are out of sync, run --resync to recover") {
        if (listing) cause = 1; else bad = 1
      } else if (msg in copy) cause = 1
      else bad = 1
      next
    }
    { bad = 1 }
    END { exit (!bad && aborted && cause) ? 0 : 1 }
  '
}

# `--workdir` entra antes dos argumentos do chamador, e o retry de 401
# abaixo o herda pelo "$@".
if [ -n "$WORKDIR" ]; then
  set -- --workdir "$WORKDIR" "$@"
fi

# Guard do --force (#12979). O "too many deletes" do `--max-delete` é a
# única barreira contra uma pasta sumida do espelho virar exclusão em massa
# no Drive, e o `--force` é justamente o que a desliga. Na sessão de
# 12/11/2026 a pasta `Work/Mentoria Fluxo／VTSD/YouTube` saiu inteira do
# espelho, e um `--force` teria apagado do Drive 57 arquivos (29 GiB) de
# OUTRA conta, compartilhados com a vjpixel. Por isso, `--force` sem
# `--dry-run` roda antes a mesma rodada com `--dry-run`, lê as exclusões
# planejadas do lado do Drive (Path1: o remote é sempre o 1º argumento do
# bisync) e confere o dono de cada uma (`owner` do `lsjson -M`). A conta do
# remote é a dona da sentinela do Drive (criada por ela com `rclone touch`),
# ou `GDRIVE_ACCOUNT_OWNER` se vier no ambiente. Exclusão de arquivo de
# outro dono, ou de dono que não se lê, recusa a rodada (exit 75, sem
# carimbo: nada rodou) e lista os arquivos; só passa com
# `--allow-foreign-deletes`. Mais de GDRIVE_FORCE_OWNER_CHECK_MAX exclusões
# (default 200) no Drive recusa sem consultar dono por dono. Pré-checagem que
# falha também recusa: sem a lista, nada garante o que o --force apagaria.
ESC=$(printf '\033')
PRECHECK_LOG="$STATE_DIR/force-precheck.log"
DRIVE_DELETES="$STATE_DIR/force-precheck-drive-deletes.txt"
FOREIGN_DELETES="$STATE_DIR/force-precheck-foreign-deletes.txt"
OWNER_CHECK_MAX="${GDRIVE_FORCE_OWNER_CHECK_MAX:-200}"
case "$OWNER_CHECK_MAX" in ''|*[!0-9]*) OWNER_CHECK_MAX=200 ;; esac

# Dono (e-mail, minúsculo) de um caminho do remote; vazio se não se lê.
owner_of() {
  "$RCLONE_BIN" lsjson -M --stat "$1" 2>/dev/null |
    sed -n 's/.*"owner" *: *"\([^"]*\)".*/\1/p' | head -n 1 | tr 'A-Z' 'a-z'
}

refuse_force() {
  echo "gdrive-bisync: --force RECUSADO, nada foi aplicado (#12979): $1" >&2
  echo "gdrive-bisync: confira com --dry-run --force; se a pasta sumiu do espelho por engano, devolva os arquivos ao espelho (rclone copy) antes do --force; se apagar do Drive arquivos de outro dono for intencional, rode de novo com --allow-foreign-deletes" >&2
  restore_prev_filters 75
  exit 75
}

force_guard() {
  rm -f "$PRECHECK_LOG" "$DRIVE_DELETES" "$FOREIGN_DELETES"
  bisync_cmd "$@" --dry-run > "$PRECHECK_LOG" 2>&1
  prc=$?
  if [ "$prc" -ne 0 ]; then
    refuse_force "a pre-checagem (a mesma rodada com --dry-run) saiu $prc. Log: $PRECHECK_LOG"
  fi
  sed "s/${ESC}\[[0-9;]*m//g" "$PRECHECK_LOG" |
    grep -E 'Path1 +Queue delete +- ' |
    sed 's/.*Queue delete *- //' > "$DRIVE_DELETES"
  ndel=$(grep -c . "$DRIVE_DELETES")
  # Formato do log que mudou numa versão nova do rclone não pode virar "zero
  # exclusões" e liberar o --force: o dry-run diz quantas exclusões pulou, e
  # se houve alguma sem nenhuma linha "Queue delete" reconhecida, recusa.
  nskip=$(grep -c 'Skipped delete as --dry-run is set' "$PRECHECK_LOG")
  nqueue=$(sed "s/${ESC}\[[0-9;]*m//g" "$PRECHECK_LOG" | grep -c -E 'Path[12] +Queue delete +- ')
  if [ "$nskip" -gt 0 ] && [ "$nqueue" -eq 0 ]; then
    refuse_force "o dry-run pulou $nskip exclusao(oes), mas nenhuma linha 'Queue delete' foi reconhecida no log (formato do rclone mudou?). Log: $PRECHECK_LOG"
  fi
  if [ "$ndel" -eq 0 ]; then
    echo "gdrive-bisync: pre-checagem do --force: nenhuma exclusao no Drive (#12979)" >&2
    return 0
  fi
  echo "gdrive-bisync: pre-checagem do --force: $ndel exclusao(oes) no Drive planejada(s), lista em $DRIVE_DELETES (#12979)" >&2
  if [ "$ALLOW_FOREIGN" -eq 1 ]; then
    echo "gdrive-bisync: --allow-foreign-deletes: seguindo sem conferir o dono (#12979)" >&2
    return 0
  fi
  if [ "$ndel" -gt "$OWNER_CHECK_MAX" ]; then
    refuse_force "$ndel exclusoes no Drive, acima do teto de $OWNER_CHECK_MAX para conferir o dono uma a uma (GDRIVE_FORCE_OWNER_CHECK_MAX). Lista: $DRIVE_DELETES"
  fi
  account="${GDRIVE_ACCOUNT_OWNER:-}"
  if [ -z "$account" ]; then
    case "$REMOTE" in
      *:|*/) account=$(owner_of "$REMOTE$SENTINEL") ;;
      *) account=$(owner_of "$REMOTE/$SENTINEL") ;;
    esac
  fi
  account=$(printf '%s' "$account" | tr 'A-Z' 'a-z')
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    o=$(owner_of "$p")
    if [ -z "$account" ] || [ "$o" != "$account" ]; then
      printf '%s\t%s\n' "${o:-dono-ilegivel}" "$p" >> "$FOREIGN_DELETES"
    fi
  done < "$DRIVE_DELETES"
  if [ -s "$FOREIGN_DELETES" ]; then
    nfor=$(grep -c . "$FOREIGN_DELETES")
    echo "gdrive-bisync: exclusoes no Drive de arquivo de outro dono (dono, caminho), conta do remote: ${account:-ilegivel}:" >&2
    head -n 20 "$FOREIGN_DELETES" >&2
    [ "$nfor" -le 20 ] || echo "gdrive-bisync: ... e mais $((nfor - 20)); lista completa em $FOREIGN_DELETES" >&2
    refuse_force "$nfor de $ndel exclusoes no Drive sao de arquivo de outro dono ou de dono ilegivel"
  fi
  echo "gdrive-bisync: as $ndel exclusoes no Drive sao de arquivos da conta do remote ($account); seguindo (#12979)" >&2
}

if [ "$FORCE" -eq 1 ] && [ "$DRY_RUN" -eq 0 ]; then
  force_guard "$@"
fi

# Resync automático pendente (#12590). O resync automático do 401 (#12412)
# pode falhar ele mesmo (na rodada de 13/11/2026 a rede caiu no meio dele:
# 1.324 listagens com `dial tcp`). O rclone já descartou as listagens, e
# toda rodada seguinte do timer só reverte ao backup antigo, falha o check
# de sincronia e sai 7, sem nunca se recuperar: ficou ~5h travado até um
# resync manual. Por isso o resync automático que não sai 0 deixa o marcador
# `$STATE_DIR/resync-pending`, e a próxima rodada do timer (sem `--dry-run`,
# `--resync` ou `--force` na linha) roda ela mesma o resync, com as mesmas
# travas do #12412 (`--check-access`, filtro instalado, `--resync-mode
# newer`), até GDRIVE_PENDING_RESYNC_MAX tentativas (default 3; `0` desliga).
# Esgotadas, o marcador fica, a rodada segue normal (e falha) e o alarme
# continua aceso até o resync manual. Qualquer rodada que sai 0 apaga o
# marcador. O mesmo trade-off do #12444 vale aqui: resync une os dois lados
# e pode trazer de volta arquivo apagado.
PENDING_RESYNC="$STATE_DIR/resync-pending"
PENDING_MAX="${GDRIVE_PENDING_RESYNC_MAX:-3}"
case "$PENDING_MAX" in ''|*[!0-9]*) PENDING_MAX=3 ;; esac
PENDING_RUN=0
if [ -f "$PENDING_RESYNC" ] && [ "$DRY_RUN" -eq 0 ] && [ "$RESYNC" -eq 0 ] && [ "$FORCE" -eq 0 ]; then
  pending_n=$(sed -n 's/^attempts=\([0-9][0-9]*\)$/\1/p' "$PENDING_RESYNC" | head -n 1)
  [ -n "$pending_n" ] || pending_n=0
  if [ "$pending_n" -lt "$PENDING_MAX" ]; then
    pending_n=$((pending_n + 1))
    printf 'attempts=%s\n' "$pending_n" > "$PENDING_RESYNC"
    echo "gdrive-bisync: resync automatico pendente de rodada anterior que falhou — tentativa $pending_n/$PENDING_MAX (#12590)" >&2
    PENDING_RUN=1
  else
    echo "gdrive-bisync: resync automatico pendente esgotou $PENDING_MAX tentativas — rode --resync a mao, timer parado (#12590)" >&2
  fi
fi

# Restauração do original sumido em conflito sem vencedor (#16585). "Novo
# nesta rodada" = `.conflictN` que não estava na listagem de ANTES do rclone
# (o mtime não serve: a cópia guarda o da versão antiga). Cópia antiga nunca
# restaura nada (o original pode ter sido apagado de propósito), e original
# existente nunca é sobrescrito. Só "sem vencedor" conta: DUAS ou mais cópias
# novas do mesmo arquivo. Uma só é o perdedor de um conflito com vencedor (o
# rclone renomeia só ele): original ausente aí é apagamento ou download que
# falhou, e restaurar traria a versão perdedora. Entre as cópias novas vence o
# mtime mais recente; no empate, o menor N (`.conflict1` é a do Path1, o
# Drive). `*.db`/`*.sqlite*` não são recriados (o `-wal` local não sincroniza e
# misturaria estados). As cópias ficam onde estão. O arquivo recriado guarda o mtime
# (`cp -p`) e só existe deste lado, então a rodada seguinte apenas o sobe.
CONFLICTS_BEFORE="$STATE_DIR/conflicts-before.txt"
CONFLICTS_AFTER="$STATE_DIR/conflicts-after.txt"
CONFLICTS_NEW="$STATE_DIR/conflicts-new.txt"

# Listagem ordenada das cópias em $1; falha do find não vira lista parcial.
list_conflicts() {
  # -H: a raiz pode ser um symlink
  find -H "$LOCAL" -type d -name '_conflitos-*' -prune -o -type f -name '*.conflict[0-9]*' -print > "$1.tmp" &&
    LC_ALL=C sort "$1.tmp" > "$1"
}

restore_orphan_conflicts() {
  if ! list_conflicts "$CONFLICTS_AFTER" ||
    ! LC_ALL=C comm -13 "$CONFLICTS_BEFORE" "$CONFLICTS_AFTER" > "$CONFLICTS_NEW"; then
    echo "gdrive-bisync: aviso — nao consegui listar as copias de conflito; nada restaurado (#16585)" >&2
    return 0
  fi
  while IFS= read -r c; do
    orig="${c%.conflict*}"
    n="${c#"$orig".conflict}"
    case "$n" in ''|*[!0-9]*) continue ;; esac
    # cópia de cópia: o "original" seria outra .conflictN
    case "${orig##*/}" in *.conflict[0-9]*) continue ;; esac
    if [ -e "$orig" ] || [ -L "$orig" ]; then continue; fi
    best="$c"
    best_n="$n"
    copies=0
    while IFS= read -r o; do
      m="${o#"$orig".conflict}"
      [ "$m" != "$o" ] || continue
      case "$m" in ''|*[!0-9]*) continue ;; esac
      copies=$((copies + 1))
      if [ "$o" -nt "$best" ] || { [ ! "$best" -nt "$o" ] && [ "$m" -lt "$best_n" ]; }; then
        best="$o"
        best_n="$m"
      fi
    done < "$CONFLICTS_NEW"
    [ "$copies" -ge 2 ] || continue
    case "$orig" in
      *.[dD][bB]|*.[sS][qQ][lL][iI][tT][eE]*)
        # uma linha por arquivo, não por cópia
        [ "$c" != "$best" ] ||
          echo "gdrive-bisync: aviso — conflito sem vencedor em banco: ${orig#"$LOCAL"/} NAO recriado; conferir as copias a mao (#16585)" >&2
        continue
        ;;
    esac
    tie=""
    while IFS= read -r o; do
      m="${o#"$orig".conflict}"
      [ "$m" != "$o" ] && [ "$o" != "$best" ] || continue
      case "$m" in ''|*[!0-9]*) continue ;; esac
      if [ ! "$o" -nt "$best" ] && [ ! "$best" -nt "$o" ]; then
        tie=" (empate, usada a do Drive; conferir)"
      fi
    done < "$CONFLICTS_NEW"
    # `.tmp` está fora do filtro do sync; `mv -n` não sobrescreve um original
    # que outra escrita tenha criado nesse meio-tempo.
    tmp="$orig.restore.tmp"
    if cp -p "$best" "$tmp" && mv -n "$tmp" "$orig" && [ ! -e "$tmp" ]; then
      echo "gdrive-bisync: conflito sem vencedor: ${orig#"$LOCAL"/} recriado a partir de ${best##*/}; as copias .conflict ficam$tie (#16585)" >&2
    else
      rm -f "$tmp"
      echo "gdrive-bisync: aviso — nao recriei ${orig#"$LOCAL"/} a partir de ${best##*/}; conferir a mao (#16585)" >&2
    fi
  done < "$CONFLICTS_NEW"
}

if [ "$PENDING_RUN" -eq 1 ]; then
  run_bisync "$@" --resync --resync-mode newer
  echo "gdrive-bisync: resync automatico pendente terminou com exit $RC (#12590)" >&2
  echo "gdrive-bisync: aviso — o resync automatico une os dois lados e nao apaga nada: arquivo apagado em um lado durante a rodada pode ter voltado do outro (#12444)" >&2
else
  # Nunca em --resync (ele une os dois lados e pode trazer cópia antiga, que
  # pareceria nova) nem em --dry-run. Roda antes dos retries, que são resync.
  restore=0
  if [ "${GDRIVE_RESTORE_CONFLICTS:-0}" = 1 ] && [ "$DRY_RUN" -eq 0 ] && [ "$RESYNC" -eq 0 ]; then
    if list_conflicts "$CONFLICTS_BEFORE"; then
      restore=1
    else
      echo "gdrive-bisync: aviso — nao consegui listar as copias de conflito; a rodada nao restaura nada (#16585)" >&2
    fi
  fi
  run_bisync "$@"
  if [ "$restore" -eq 1 ]; then restore_orphan_conflicts; fi
fi
attempt=0
sessions_attempt=0
while [ "$RC" -eq 7 ] && [ "$DRY_RUN" -eq 0 ]; do
  if ! auth_error_in_log; then
    # Nova tentativa do `--resync` manual (#17221). Nunca na rodada do timer:
    # outro `--resync` completo não cabe no TimeoutStartSec da unit.
    [ "$RESYNC" -eq 1 ] && [ "$SESSIONS_RETRY_MAX" -gt 0 ] && sessions_only_divergence || break
    if [ "$sessions_attempt" -ge "$SESSIONS_RETRY_MAX" ]; then
      echo "gdrive-bisync: so sessions/ divergiu e as $SESSIONS_RETRY_MAX nova(s) tentativa(s) do --resync se esgotaram — rode de novo com menos sessoes ativas (#17221)" >&2
      break
    fi
    sessions_attempt=$((sessions_attempt + 1))
    # Sem modo na linha, a nova tentativa usa `newer`: o default (path1)
    # sobrescreveria com o Drive o que a sessão acabou de gravar. O `--resync`
    # já está na linha (é o que ligou RESYNC). O `set --` roda uma vez só e
    # vale para o resto da rodada (inclusive um retry de 401).
    if [ -z "$RESYNC_MODE" ]; then
      set -- "$@" --resync-mode newer
      RESYNC_MODE=newer
    fi
    echo "gdrive-bisync: --resync saiu 7 e so arquivos de sessions/ divergiram (mudaram durante a copia) — nova tentativa $sessions_attempt/$SESSIONS_RETRY_MAX, com --resync-mode $RESYNC_MODE (#17221)" >&2
    echo "gdrive-bisync: aviso — a nova tentativa une os dois lados: em arquivo diferente vale o --resync-mode $RESYNC_MODE, e arquivo apagado em um lado desde a tentativa anterior pode voltar do outro (#12444)" >&2
    run_bisync "$@"
    echo "gdrive-bisync: nova tentativa $sessions_attempt/$SESSIONS_RETRY_MAX terminou com exit $RC (#17221)" >&2
    continue
  fi
  if [ "$attempt" -ge "$AUTH_RETRY_MAX" ]; then
    echo "gdrive-bisync: rclone saiu 7 com erro de autenticacao (401/authError) e os $AUTH_RETRY_MAX resync(s) automatico(s) se esgotaram — rode --resync a mao (#12412)" >&2
    break
  fi
  attempt=$((attempt + 1))
  echo "gdrive-bisync: rclone saiu 7 com erro de autenticacao (401/authError) no log — resync automatico $attempt/$AUTH_RETRY_MAX em ${AUTH_RETRY_DELAY}s (#12412)" >&2
  sleep "$AUTH_RETRY_DELAY"
  if [ "$RESYNC" -eq 1 ]; then
    run_bisync "$@"
  else
    run_bisync "$@" --resync --resync-mode newer
  fi
  echo "gdrive-bisync: resync automatico $attempt/$AUTH_RETRY_MAX terminou com exit $RC (#12412)" >&2
  echo "gdrive-bisync: aviso — o resync automatico une os dois lados e nao apaga nada: arquivo apagado em um lado durante a rodada pode ter voltado do outro (#12444)" >&2
done
# Marcador do resync pendente (#12590): some com qualquer rodada que sai 0;
# nasce quando o resync automático do 401 não terminou bem.
if [ "$DRY_RUN" -eq 0 ]; then
  if [ "$RC" -eq 0 ]; then
    rm -f "$PENDING_RESYNC"
  elif [ "$attempt" -gt 0 ] && [ ! -f "$PENDING_RESYNC" ]; then
    if printf 'attempts=0\n' > "$PENDING_RESYNC"; then
      echo "gdrive-bisync: resync automatico nao terminou bem; a proxima rodada do timer tenta de novo (#12590)" >&2
    else
      echo "gdrive-bisync: aviso — nao consegui gravar $PENDING_RESYNC; rode --resync a mao (#12590)" >&2
    fi
  fi
fi
restore_prev_filters "$RC"
finish "$RC"
