# Restaurar arquivos da edição após `.conflictN` do sync (#13545)

O sync de `data/` (rclone bisync, `scripts/systemd/gdrive-data-bisync.sh`, que chama o `gdrive-bisync.sh`) roda com `--conflict-resolve newer --conflict-loser num`: quando um arquivo muda dos dois lados, a versão mais nova fica no nome original e a perdedora vira `{nome}.conflictN`. Quando o `newer` não decide (tamanhos diferentes com o mesmo mtime, o caso `sizes differ` do log), as DUAS versões são renomeadas e o original some. Na edição 261118 isso aconteceu com `02-reviewed.md`, `_internal/01-approved.json`, `06-public-images.json`, o sentinel do Stage 4 e imagens.

## rclone mínimo no `300`: 1.76.0 (#14678)

Até a 1.75.2, quando o conflito é vencido pelo Path2 (no `300`, a pasta local), o `rclone bisync` copia o vencedor e em seguida o tira das duas listagens. Na rodada seguinte o arquivo parece novo dos dois lados e, se já foi regravado, vira conflito outra vez: um registro de sessão viva ganhou 10 cópias em 10 rodadas seguidas (30/12/2026). Corrigido na 1.76.0 ("Fix conflict winner missing from listings when Path2 wins"). Com a versão instalada menor, o corpo do `Diaria-Data-Conflict-Alarm` avisa quando o conjunto de cópias muda.

Atualizar no `300` (o mesmo binário serve os dois bisyncs):

1. `systemctl --user stop diaria-gdrive-bisync.timer diaria-gdrive-data-bisync.timer`.
2. Esperar as rodadas em curso terminarem, porque parar o timer não as encerra: `systemctl --user is-active diaria-gdrive-bisync.service diaria-gdrive-data-bisync.service` precisa dizer `inactive` ou `failed` nos dois (`activating` é rodada em andamento; a do Drive inteiro leva mais de 20 min).
3. `~/.local/bin/rclone selfupdate`.
4. `~/.local/bin/rclone version`: 1.76.0 ou mais.
5. `systemctl --user start diaria-gdrive-bisync.timer diaria-gdrive-data-bisync.timer`.
6. Conferir a primeira rodada de cada um: `journalctl --user -u diaria-gdrive-data-bisync.service` (e `-u diaria-gdrive-bisync.service`) e o `exit` em `~/.cache/diaria/gdrive-data-bisync/last-run.json` (e `~/.cache/diaria/gdrive-bisync/last-run.json`).

`--resync` não é passo de rotina: ele une os dois lados e pode trazer de volta arquivo apagado (#12444). Se a primeira rodada sair 7, seguir a receita de `docs/scheduled-tasks-registry.md`, na entrada do bisync que falhou (`diaria-gdrive-data-bisync` ou `diaria-gdrive-bisync`): timer parado, `--dry-run` antes, `--resync --resync-mode newer`.

## Como o pipeline acusa

Invariante `edition-sync-conflicts` (Stage 4, `error`): roda em `check-invariants.ts --stage 4` (passo 5 do §4b do playbook, depois do upload das imagens e do pré-render, antes do gate) e no `pipeline-sentinel.ts write --step 4` (fim, recusa o sentinel). Acusa:

- qualquer `*.conflictN` dentro da pasta da edição, fora de `_conflitos-*`, exceto as cópias de `stage-status.md` e `_internal/stage-status.json` (status derivados, #14551);
- ausência de `02-reviewed.md`, `_internal/01-approved.json` ou `06-public-images.json`.

Aviso antecipado (#13614): um aborto do bisync de `data/` no meio de uma rodada (`Bisync aborted`) com edição em curso vira o achado `alarm-data-bisync-aborted-during-edition` do `Diaria-GDrive-Sync-Alarm` (issue P1 + e-mail), porque é a rodada seguinte ao aborto que gera os `.conflictN`. Ao receber esse aviso, rode a invariante acima na edição em curso antes de seguir.

## Restaurar com segurança

1. Pare a escrita na edição (nenhuma outra sessão ou máquina rodando Stage 2-4 nela).
2. Liste: `npx tsx scripts/triage-conflict-copies.ts --root data/editions/{AAMM}/{AAMMDD} --out /tmp/plano.json` (dry-run, grava o plano, não move nada).
3. Original presente e válido: compare com a cópia (`diff`, mtime). Se a cópia é a versão boa, guarde o original em `_conflitos-{AAMMDD}/` ao lado e só então ponha a cópia no nome original. Se o original é o bom, arquive a cópia. O `--apply --plan /tmp/plano.json` do mesmo script só move as entradas que o plano marcou `archive` (cópia idêntica, inválida, ou mais velha que um original válido); cópia mais nova que difere do original sai `review` (ou `keep`) e nunca é movida, então o gate segue bloqueado. Para `review`/`keep`, depois de decidir, arquive à mão: `mkdir -p {pasta-da-cópia}/_conflitos-{AAMMDD}` e `mv {cópia} {pasta-da-cópia}/_conflitos-{AAMMDD}/` (a checagem ignora qualquer pasta `_conflitos-*`).
4. Original ausente: escolha pela data de modificação e pelo conteúdo, nunca pelo N. O número não é ordem temporal: num mesmo evento o rclone numera pelo lado de origem (a cópia do Drive vira `.conflict1` e a local `.conflict2`, log de 17/11/2026 da 261116), então "maior N" pode restaurar justo a versão defasada. Os helpers `conflictCopiesOf`/`chooseConflictCopy` de `scripts/lib/sync-conflict-copy.ts` ordenam por mtime e dizem quando as mais novas empatam (`tie`): no empate a escolha é sua, pelo conteúdo (`diff` entre as cópias). Confira o conteúdo antes de copiar (`cp`, nunca `mv`) e deixe a cópia em `_conflitos-{AAMMDD}/`.
5. Depois de restaurar `02-reviewed.md` ou `06-public-images.json`, refaça o que dependia deles (pré-render, embed do mapa de imagens, preview do social) e rode `npx tsx scripts/check-invariants.ts --stage 4 --edition-dir data/editions/.../{AAMMDD}/`.

Nunca apague uma cópia `.conflictN`: ela pode ser a única versão de algo (#9732).

## Limite do diagnóstico

São duas perguntas. A repetição do conflito a cada rodada é explicada pela versão do rclone (seção acima). Já a causa do primeiro conflito continua sem confirmação: qual escritor concorrente o gera (Drive/bisync no Neo, outra sessão ou o `sync-code`) não é observável a partir deste repositório, porque depende do log do bisync e do histórico de revisões do Drive. Fica pendente na issue.

## Ajuste editorial depois do gate 4 (#14551)

Após confirmar que o conteúdo local é o ajuste intencional do editor (e não uma versão antiga ainda sincronizando), use `npx tsx scripts/pipeline-sentinel.ts refresh-hashes --edition AAMMDD --step 4 --reason "ajuste editorial confirmado: descrição"`. O comando exige um gate existente e válido, outputs não vazios, ausência de conflitos editoriais e, como o `write`, nenhuma violação `error` dos invariantes da Etapa 4 (placeholder de swap, título provisório etc.; `--bypass-reason` só para falso-positivo conhecido, #14653). Grava o hash do `03-social.md` com a URL da edição revertida a `{edition_url}`, a forma que a Etapa 5 confere. Atualiza os hashes, registra motivo e horário em `hash_refresh` e guarda nele os hashes do gate original, mesmo depois de vários refreshes, preservando `session_id`, `completed_at` e a lista de outputs do gate original. Não reexecuta o gate nem os efeitos de `write`. Depois, rode `stage5-freshness.ts` novamente.
