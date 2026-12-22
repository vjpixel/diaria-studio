# Alarme diário de diff pendente do sync de apoio

Issue: [#4485](https://github.com/vjpixel/diaria-studio/issues/4485) (item 2).

Fecha a lacuna do #4485: a cadência de `/diaria-apoios-sync` era zero — só
invocação manual. Sem alarme, um diff pendente entre o nível de apoio no
apoia.se e o custom field `apoio_nivel` no Kit (fonte desde o #11225; antes, Beehiiv) podia ficar dias sem
ninguém notar.

## O que ele faz

Task `Diaria-Apoios-Diff-Alarm` (`scripts/lib/scheduled-tasks.ts`) → `scripts/apoios-diff-alarm.ts`, rodando
diariamente às 09:45 via systemd (o antigo wrapper `.ps1` do Windows foi removido no #5115, cutover final). Computa o MESMO diff do dry-run, com os overrides de `data/apoio-overrides.json`, de
`scripts/sync-apoio-nivel-kit.ts` (apoia.se × custom field `apoio_nivel`
no Kit) — se houver diff pendente (adições/trocas/remoções), alarma o
editor por e-mail (Gmail).

**Nunca aplica `--push`** — o gate humano de `/diaria-apoios-sync` (Passo 2)
continua sendo a única forma de gravar de verdade.

## Apoiador pago sem assinante ativo (#16067)

Segundo achado da mesma task, separado do diff: contato do apoia.se com nível
de apoio cujos e-mails não casam com nenhum assinante ATIVO do Kit
(`diff.notSubscribed`; antes só no stderr do dry-run). Nenhum `--push` resolve:
o editor confirma o endereço que a pessoa lê, adiciona ao `emails` do contato
(painel Apoios) e roda `/diaria-apoios-sync --push`. Gera issue própria
(`apoios-sem-assinante`, P2) e e-mail próprio; a issue, pública, leva só
contagem e `contactId`, o nome vai só no e-mail. Contato sem nível não entra.
Casamento por `+` não é feito (candidatos só no stderr do sync, #16067 item 3).

## Idempotência

Fingerprint do diff (`data/apoios-diff-alarm-state.json`,
`scripts/lib/apoios-diff-alarm.ts`) — não reenvia o mesmo e-mail todo dia
enquanto o editor não agir, mas RE-ARMA (volta a alarmar) assim que o diff
limpar e reaparecer depois.

## Log

`data/apoia-se/.diff-alarm.log` (append-only).

## Setup (ação local one-time do editor)

`local` — precisa do junction `data/` (OneDrive) + credencial do Kit (`resolveKitConfig`) +
`APOIA_SE_API_KEY`/`APOIA_SE_API_SECRET`/`APOIA_SE_CAMPAIGN` +
`data/.credentials.json` com o scope `gmail.send`.

```bash
npx tsx scripts/setup-systemd-timers.ts --task Diaria-Apoios-Diff-Alarm
systemctl --user daemon-reload
systemctl --user enable --now diaria-apoios-diff-alarm.timer
```

Isso registra a task `Diaria-Apoios-Diff-Alarm` (diária, 09:45). Idempotente
— re-executar regenera os units. Remover: `systemctl --user disable --now diaria-apoios-diff-alarm.timer`.

Armado em `300` desde 12/08/2026. A migração para o Kit (#11225) não muda o
unit: mesmo nome, mesmo script, só a credencial usada.
