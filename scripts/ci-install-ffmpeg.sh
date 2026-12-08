#!/usr/bin/env bash
# scripts/ci-install-ffmpeg.sh (#15101)
#
# Instala o ffmpeg nos jobs do GitHub Actions que precisam dele (`ci.yml`,
# `weekly-e2e.yml`; #12903). Antes era `sudo apt-get update && sudo apt-get
# install -y ffmpeg` cru no workflow, sem teto: em 08/12/2026 o passo travou
# duas vezes no apt (~45 e ~37 min, runs 48092791543 e 48104086407) e segurou
# o shard até alguém cancelar à mão.
#
# O que este script garante:
# 1. ffmpeg e ffprobe já no PATH -> sai 0 sem tocar o apt.
# 2. Cada comando do apt roda sob `timeout` (FFMPEG_INSTALL_CMD_TIMEOUT
#    segundos, default 120), com timeouts de rede e de lock do próprio apt.
# 3. Até FFMPEG_INSTALL_ATTEMPTS tentativas (default 3), com espera crescente
#    entre elas (FFMPEG_INSTALL_BACKOFF segundos x tentativa, default 10).
# 4. Esgotadas as tentativas, sai 1 com mensagem clara: o job fica vermelho
#    no passo certo, em minutos, em vez de pendurado até o teto do job.
#
# O `timeout-minutes` do passo no workflow é o teto de fora; o pior caso
# deste script com os defaults (3 x 2 x 120 s + 10 + 20 s, ~12,5 min) cabe
# nele. Travado por `test/ci-install-ffmpeg-15101.test.ts`.
#
# SUDO (default `sudo`) existe para o teste rodar sem root: SUDO= roda o
# apt-get direto.
set -u

if command -v ffmpeg >/dev/null 2>&1 && command -v ffprobe >/dev/null 2>&1; then
  echo "[ci-install-ffmpeg] ffmpeg já presente no PATH; apt não é chamado."
  exit 0
fi

ATTEMPTS="${FFMPEG_INSTALL_ATTEMPTS:-3}"
CMD_TIMEOUT="${FFMPEG_INSTALL_CMD_TIMEOUT:-120}"
BACKOFF="${FFMPEG_INSTALL_BACKOFF:-10}"
SUDO="${SUDO-sudo}"
APT_OPTS=(
  -o Acquire::Retries=3
  -o Acquire::http::Timeout=30
  -o Acquire::https::Timeout=30
  -o DPkg::Lock::Timeout=60
)

attempt=1
while [ "$attempt" -le "$ATTEMPTS" ]; do
  echo "[ci-install-ffmpeg] tentativa ${attempt}/${ATTEMPTS} (teto de ${CMD_TIMEOUT}s por comando do apt)"
  # shellcheck disable=SC2086 # SUDO vazio precisa sumir da linha de comando
  if timeout --kill-after=10 "$CMD_TIMEOUT" $SUDO apt-get "${APT_OPTS[@]}" update \
    && timeout --kill-after=10 "$CMD_TIMEOUT" $SUDO env DEBIAN_FRONTEND=noninteractive \
      apt-get "${APT_OPTS[@]}" install -y --no-install-recommends ffmpeg; then
    if command -v ffmpeg >/dev/null 2>&1 && command -v ffprobe >/dev/null 2>&1; then
      echo "[ci-install-ffmpeg] ffmpeg instalado na tentativa ${attempt}."
      exit 0
    fi
    echo "[ci-install-ffmpeg] apt saiu 0 mas ffmpeg/ffprobe não estão no PATH."
  else
    echo "[ci-install-ffmpeg] tentativa ${attempt} falhou ou estourou o teto (exit $?)."
  fi
  if [ "$attempt" -lt "$ATTEMPTS" ]; then
    sleep "$((BACKOFF * attempt))"
  fi
  attempt=$((attempt + 1))
done

echo "[ci-install-ffmpeg] ERRO: ffmpeg não instalado depois de ${ATTEMPTS} tentativas (#15101)." >&2
exit 1
