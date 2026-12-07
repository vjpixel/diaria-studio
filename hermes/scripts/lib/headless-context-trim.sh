#!/usr/bin/env bash
# headless-context-trim.sh (#14950) — corte do contexto fixo nos `claude -p`
# do contínuo (claude-delegate.sh, continuo-pr-review.sh), o mesmo que o
# overnight agendado aplica desde o #14930 (`scripts/lib/headless-context-trim.ts`).
#
# Duas peças, as duas SÓ no spawn do `claude`, nunca em `export` persistente
# de shell (regra #6714/#5608 do CLAUDE.md):
#
#   - `ENABLE_CLAUDEAI_MCP_SERVERS=false` no ambiente do filho, escrito
#     LITERAL em cada call site (no `env -u ... claude -p`, ou num `export`
#     dentro do subshell do spawn), para o grep do teste achar. O CLI não
#     busca os conectores claude.ai (Gmail, Drive, Beehiiv, Granola...), que
#     nenhuma sessão do contínuo usa. Medido no 300 em 06/12/2026: ~39 mil
#     tokens de contexto fixo a menos por turno.
#   - HEADLESS_TRIM_SETTINGS_JSON (abaixo): valor do `--settings` que desliga
#     os plugins sincronizados da conta só naquela sessão (fonte `flag`, nunca
#     grava em disco). ~3 mil tokens por turno.
#
# Lista de plugins igual a `KNOWN_SYNCED_PLUGINS` do lado TS. Este arquivo não
# lê `~/.claude/plugins/synced/` (formato interno do CLI): plugin novo da conta
# entra nas duas listas, e `test/hermes-headless-context-trim-14950.test.ts`
# trava a paridade com `buildHeadlessTrimSettings`.
#
# Sourced pelos scripts; não define função nem roda nada.

# shellcheck disable=SC2034  # usado por quem dá source
HEADLESS_TRIM_SETTINGS_JSON='{"enabledPlugins":{"marketing@synced":false,"adobe-for-creativity@synced":false}}'
