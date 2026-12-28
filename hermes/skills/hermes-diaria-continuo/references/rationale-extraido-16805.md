# Narrativa extraída do SKILL.md (#16805, teto de 40 KB)

## 1. Claim por tick, não por job (#6443)

Regra dura de 28/08/2026. Incidente recorrente antes do #6443: o contínuo acumulava claims sem PR nenhum e travava as issues para o develop indefinidamente, porque o session-id do cron era por JOB (fixo entre ticks) e o heartbeat renovava a MESMA entrada a cada tick — a sessão nunca ficava stale, então claim órfão nunca expirava sozinho. Corrigido pelo session-id por TICK do passo 1.3 — usar sempre `$SESSION_ID` (a variável gerada naquele passo), nunca mais o literal fixo.

## 2. Falha do wrapper depois de já haver PR ou worktree (#6712)

o wrapper pode estourar `--max-budget-usd` (ou outro erro classificado
   como falha) **DEPOIS** de já ter commitado e aberto PR — o relatório do
   tick então lê "nada foi feito" quando na real o trabalho existe,
   `unclaim-issue` libera a issue de volta pra fila, e o próximo tick (ou o
   overnight/develop) refaz trabalho que já tem PR aberto. 1ª ocorrência:
   #6702 desfeito por engano (PR #6713 já existia). 2ª forma, mais sutil,
   no mesmo dia: um WORKTREE criado durante o próprio tick (`.claude/worktrees/`,
   não commitado) foi relatado como "trabalho de OUTRA sessão em curso" —
   verificado que o worktree nascera dentro da janela do tick.

## 3. Renovador de heartbeat durante a delegação (#6885)

A delegação do §4 item 2 é uma chamada ÚNICA e BLOQUEANTE de até `--timeout 2400` (40min) — durante esse tempo inteiro, `session-registry.ts heartbeat` (passo 1.3) não roda de novo, porque esta sessão está travada esperando o subprocesso. Um tick vivo rodando há 30min fica com o MESMO heartbeat "velho" que um tick morto há 30min — indistinguíveis pro guard de merge (#5716), que só sabe ler idade de heartbeat.
