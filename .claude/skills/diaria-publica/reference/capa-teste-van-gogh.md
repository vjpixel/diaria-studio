# Teste de capa no lançamento: as 3 variantes e o "Testar e comparar" (#13192)

Referência de `/diaria-publica`, lida sob demanda (#14040). Gatilho: o Passo A2 ou o Passo A3b no período de teste da #13192 (issue aberta). Citada no Passo A2 (geração das variantes) e no Passo A3b (teste no Studio) do SKILL.md.

**Período de teste:** enquanto a #13192 estiver aberta (`gh issue view 13192 --json state`). Decisão do editor de 01/12/2026: os testes nos horizontais já publicados (#13237: senhas `xW7F_84f4Pc` e Nvidia `lyh6IZux4FE`, 16/11 a 30/11) terminaram **sem vencedor**, "Não há impressões suficientes para declarar uma opção vencedora", porque o vídeo antigo recebe poucas impressões. O teste passa a subir no lançamento de cada horizontal, quando ele recebe a maior parte das impressões. Com a #13192 fechada (o editor decidiu o padrão, item 3 dela), a capa volta a ser só a padrão e o Passo A3b não sobe teste novo; o passo 0 (releitura dos testes ainda `active`) continua até não sobrar nenhum. Ao fechar a #13192, rodar o `due` e ler os testes ativos que já venceram.

## Passo A2: as 3 variantes, por padrão

No período de teste, o A2 gera **três capas** com o mesmo gancho e o mesmo retrato (itens 1 a 4 do A2), salvas com nomes estáveis em `{edição}/capa-teste-13192/` (o mesmo nome e os mesmos arquivos da #13237):

| Variante | Arquivo | Como sai |
|---|---|---|
| `atual` | `capa-teste-13192/capa-atual.jpg` | a capa padrão, `04-youtube-thumb.jpg` (itens 5 e 6 do A2), copiada pelo `plan --copy-atual` (abaixo). É ela que sobe no upload. |
| `van-gogh` | `capa-teste-13192/capa-van-gogh.jpg` | fórmula Van Gogh (#13235): fundo de capa + gancho grande |
| `van-gogh-logo` | `capa-teste-13192/capa-van-gogh-logo.jpg` | a Van Gogh com o logo do protagonista abaixo do gancho; **só quando há logo** |

**Fórmula Van Gogh (#13235):** o retrato é o mesmo; mudam o fundo e o gancho. Fundo: `npx tsx scripts/gen-youtube-thumb.ts {AAMMDD} --background-prompt-capa --scene "{um objeto do D1}" [--layout right]` grava o prompt em `_internal/youtube-thumb-capa-bg/prompt-capa.json` (pintura escura, um objeto iluminado no lado oposto ao do retrato, sem pessoas, sem texto, sem Noite Estrelada) e imprime o comando `node scripts/codex-image.js` que gera `fundo-capa.jpg`. Composição: o item 6 com `--background {edição}/_internal/youtube-thumb-capa-bg/fundo-capa.jpg --hook-style grande` põe o gancho em Anton (fonte OFL versionada em `assets/fonts/anton/`, não depende de Georgia), caixa alta, em 2 linhas com a última numa tarja teal, no canto superior direito (à esquerda com `--layout right`). Com `--logo logo.png`, o logo do protagonista vai logo abaixo do gancho (`--logo` só com `--hook-style grande`).

**O upload não espera as variantes.** A `04-youtube-thumb.jpg` é aprovada e sobe no A3 como sempre, e o link entra no D1 (A4) sem esperar a geração: a Etapa 5 exige o link (`check-video-before-publish.ts`), não as variantes. Só o A3b, depois do Stage 6, usa as Van Gogh, então elas podem ser geradas depois do A3/A4, em background (`publica-phase.ts run … --phase capa --part horizontal --background --task-id capa-teste-13192`). O `--task-id` fixo separa essa tarefa da `capa/horizontal` do A2, já encerrada na mesma sessão: é por ele que o A3b sabe qual fim esperar (#14582). O `codex-image.js` mata a geração do fundo em 300 s (`timeout_seconds`); estourou ou falhou, o A3b registra `failed` e o vídeo segue com a capa padrão. Variante gerada assim não passou pelo item 7: a aprovação dela é no passo 1b do A3b.

Comandos, depois de a capa padrão estar pronta (o mesmo `--hook` do item 6, ou nenhum quando o gancho vem do roteiro; o mesmo `--layout`):

```bash
npx tsx scripts/gen-youtube-thumb.ts {AAMMDD} --background-prompt-capa --scene "{um objeto do D1}" [--layout right]
# rodar o comando node scripts/codex-image.js que ele imprime (gera fundo-capa.jpg)
npx tsx scripts/gen-youtube-thumb.ts {AAMMDD} --portrait retrato.png --background {edição}/_internal/youtube-thumb-capa-bg/fundo-capa.jpg --enhance-portrait --hook-style grande [--hook "..."] [--layout right] --out {edição}/capa-teste-13192/capa-van-gogh.jpg
npx tsx scripts/gen-youtube-thumb.ts {AAMMDD} --portrait retrato.png --background {edição}/_internal/youtube-thumb-capa-bg/fundo-capa.jpg --enhance-portrait --hook-style grande [--hook "..."] [--layout right] --logo {edição}/capa-teste-13192/logo.png --out {edição}/capa-teste-13192/capa-van-gogh-logo.jpg
npx tsx scripts/youtube-thumb-ab-test.ts plan {AAMMDD} --copy-atual
```

O `--out` é obrigatório nas duas variantes: sem ele a composição sobrescreve `04-youtube-thumb.jpg`, a capa que sobe no upload.

**Logo do protagonista:** só quando o D1 tem um protagonista com marca reconhecível (empresa, produto, modelo: Claude, Nvidia, Mistral) e há um logo oficial (kit de imprensa ou página de marca da empresa), salvo como `capa-teste-13192/logo.png`, de preferência com transparência. Pessoa, governo ou tema sem marca: sem logo, e o teste sai com **2 capas** (atual e Van Gogh). Nunca desenhar ou gerar o logo por IA.

**`plan`** confere os arquivos (existência e o limite de 2 MB da miniatura) e copia a capa padrão para `capa-atual.jpg`. Exit 0 = pronto (`variants` e `upload_paths` no JSON); exit 1 = falta a atual ou a Van Gogh, ou uma delas vazia ou acima de 2 MB (`[pendente]` com o motivo). O logo grande demais ou vazio só sai do teste (`[premissa]`), que segue com 2 capas. Sem o Codex na máquina (fundo de capa não gerado) ou com o `plan` em exit 1, o A3b registra `failed` com o motivo; o vídeo já subiu com a capa padrão.

**Aprovação, em um de dois momentos:** variante pronta antes do upload vai ao editor junto com a capa padrão (item 7 do A2, ou a pergunta do "pode publicar" do A3); variante gerada depois do upload (em background) vai a ele no início do A3b (passo 1b), antes de subir no Studio. Nenhuma variante sobe sem aprovação. O que ele recusar sai do teste: apagar o arquivo e rodar o `plan` de novo. A capa que sobe no upload continua sendo a `04-youtube-thumb.jpg`.

## Passo A3b: "Testar e comparar" no Studio (Chrome logado)

O "Testar e comparar" (A/B nativo de miniatura do YouTube) só existe no Studio web: a Data API não o expõe e endpoint interno está fora (regra de ToS do CLAUDE.md). O agente aplica pelo Chrome logado no canal `@diariabr`, como o Passo B3a faz com a capa vertical do Short. Ação editorial de baixo volume, que não sobe arquivo de vídeo (a proibição do Passo A5 não vale aqui).

**Quando:** depois do upload do horizontal (A3) e do link (A4). No fluxo inteiro, **depois do Stage 6**, antes dos passos guiados do vertical (o Chrome tem um dono só, e a Etapa 5 não espera por isso). Com `--so horizontal` ou `--sem-publicacao`, logo depois do A4. O passo fica fora das fases do `publica-phase.ts`, como a tela final: não rodar com uma fase que segura o Chrome aberta (`vertical-guiado`).

**Pular os passos 1 a 5 (o passo 0 roda sempre)** quando: fora do período de teste, edição sem vídeo, upload pelo Studio (fallback A5) com capa só do editor, ou capa vinda do Drive (#11542: sem `retrato.png` não sai Van Gogh), sem registrar nada. Com o `plan` em exit 1 nos outros casos, registrar `failed`.

**0. Releituras primeiro, sempre.** Rodar `npx tsx scripts/youtube-thumb-ab-test.ts due` no início do A3b, sem depender do Chrome, do período de teste nem das condições acima. Saída: `due` (teste ativo com a releitura vencida), `pending` (teste que o Studio não ofereceu no dia), `expired` (pendente com mais de 7 dias, já regravado como `failed` com "expirou sem aplicar": relatar) e `unreadable` (registro ou pasta ilegível; exit 1: relatar os caminhos, nunca ignorar). Sem Chrome, os vencidos vão para o relato como "releitura pendente". Com Chrome, para cada item em `due`: abrir `studio_url`, Detalhes → Miniatura → menu ⋮ da miniatura → **"Abrir relatório do teste"**, ler o resultado (a capa vencedora e a participação de cada uma no tempo de exibição, ou a mensagem "Não há impressões suficientes para declarar uma opção vencedora") e gravar:

Texto lido no Studio vai por arquivo gravado com Write (`{scratchpad}/arg-capa-detail-{AAMMDD-do-teste}.txt`: porcentagens ou mensagem do Studio e período), nunca na linha de comando (#16732):

```bash
npx tsx scripts/youtube-thumb-ab-test.ts result {AAMMDD-do-teste} --winner atual|van-gogh|van-gogh-logo|none --detail-file {scratchpad}/arg-capa-detail-{AAMMDD-do-teste}.txt
```

e comentar na #13192 o `issue_comment` do JSON (`gh issue comment 13192 --body-file -` com heredoc `<<'EOF'`). Para cada `pending`: os passos 1 a 5 com `{AAMMDD}` = a `edition` do item e o `studio_url` dele, depois de conferir que o vídeo está público (estado relido e normalizado pelo `resolveYouTubeState`, `scripts/lib/publish-state.ts`, #573); ainda agendado, deixar pendente. A decisão do padrão (item 3 da #13192) segue com o editor: o relato traz os resultados, não muda a capa padrão. O placar de todos os testes (vencedora, detalhe do Studio e a taxa de cliques da capa medida no snapshot #12075) sai em `npx tsx scripts/youtube-analytics-snapshot.ts --report`, seção "Teste de capa no lançamento (#13192)", que lê o mesmo `_internal/youtube-thumb-ab-test.json` de cada edição: é ali que o editor compara as vencedoras antes de decidir.

**1.** `npx tsx scripts/youtube-thumb-ab-test.ts status {AAMMDD}`: registro já `active` (retomada da `/diaria-publica`), pular os passos 2 a 5; o teste já está rodando e o `record` recusa sobrescrevê-lo. Com a geração das variantes em background (fase `capa --part horizontal --background --task-id capa-teste-13192`), esperar ela terminar antes do `plan`: a última linha de `_internal/publica-phases.jsonl` com `"task_id":"capa-teste-13192"` tem de ser `end`, `error` ou `interrupted`. Tarefa órfã (wrapper e filho mortos sem gravar o fim: a linha segue em `start`/`spawned`, e o `publica-phase.ts report`/`join` mostra a tarefa `capa-teste-13192` como `orphaned`) também encerra a espera, como falha: `record {AAMMDD} --status failed --reason "geração das variantes órfã"`, e o vídeo segue com a capa padrão; nunca esperar sem fim pela linha que não vem. O `end` da `capa/horizontal` do A2 (outra `task_id`: a `pid-N` do wrapper, ou nenhuma) não conta: a sessão tem as duas tarefas, e ler só a fase deixa o `plan` rodar no meio da geração (#14582); com `--so horizontal`/`--sem-publicacao` o A3b vem logo depois do A4 e pode pegar a geração no meio. Depois `npx tsx scripts/youtube-thumb-ab-test.ts plan {AAMMDD}`: com exit 0, os caminhos em `upload_paths`.

**1b. Aprovação das variantes geradas tarde.** Variante que não foi ao editor no item 7 do A2 (gerada depois do upload) vai a ele agora, antes do passo 2, com a capa padrão ao lado. Só sobem as aprovadas: a recusada sai do teste (apagar o arquivo e rodar o `plan` de novo; sobrando só a atual, `record --status failed --reason "variantes recusadas pelo editor"`). Sem resposta, `failed` com o motivo "sem aprovação do editor"; se ele pedir para mais tarde, `pending` com esse motivo. Nunca subir variante não aprovada.

**2.** Abrir `https://studio.youtube.com/video/{VIDEO_ID}/edit` (o `videoId` de `_internal/05-youtube-published.json`) no Chrome logado no canal certo. Em **Detalhes → Miniatura**, escolher **"Testar e comparar"**, no modo **"Somente miniatura"** (o da #13237).

**3.** Pôr as capas na ordem atual → Van Gogh → Van Gogh + logo: no `<input type="file">` de cada vaga do diálogo, `file_upload` com o caminho local do `upload_paths`. Se a 1ª vaga já vier com a capa do upload (a atual), mantê-la e subir só as variantes. O layout do diálogo não ficou registrado na #13237 além dessas referências: conferir na tela antes de cada clique, e não mexer no título nem na visibilidade.

**4.** Clicar **Salvar**, esperar a conclusão, **recarregar** a página de Detalhes e conferir que a miniatura mostra as capas em mosaico com o status **"Em andamento…"** e que o menu ⋮ da miniatura traz "Abrir relatório do teste" (as duas referências que funcionaram na #13237). Preservar visibilidade e horário de agendamento.

**5. Registrar**, só com a persistência conferida no reload:

```bash
npx tsx scripts/youtube-thumb-ab-test.ts record {AAMMDD} --status active --variants {as capas que o mosaico mostrou no reload, ex. atual,van-gogh,van-gogh-logo}
```

O `--variants` é o que o Studio mostrou, não o que está no disco (uma vaga pode não ter subido). Transições: sobre um `active`, `pending`/`failed` são recusados (exit 1: o teste segue rodando no Studio) e um 2º `active` só com `--force`, que troca as variantes sem refazer as datas; `read` é final. Grava `_internal/youtube-thumb-ab-test.json` (vídeo, variantes, `started_at`, `read_after` = 14 dias depois, em BRT) e imprime o `issue_comment`: postar na #13192 (`gh issue comment 13192 --body-file -`, heredoc `<<'EOF'`). Esse comentário e o `due` do passo 0 são o agendamento da releitura: a próxima `/diaria-publica` depois da data lê o relatório no mesmo Studio, e a #13192 aberta no track develop mostra a data a quem pegar a issue. Não criar task agendada para isso.

**Se o Studio não oferecer o "Testar e comparar"** (por exemplo, para vídeo agendado ou privado, que é o estado do horizontal logo depois do upload; ainda não medido): não trocar a capa por outro caminho. `record {AAMMDD} --status pending --reason-file {scratchpad}/arg-capa-pending-reason-{AAMMDD}.txt` (a mensagem do Studio, gravada com Write) e postar o `issue_comment`; o passo 0 da próxima `/diaria-publica` com o vídeo já público aplica o teste; pendente com mais de 7 dias o `due` grava como `failed` ("expirou sem aplicar"), porque o lançamento já passou. **Falha do Chrome** (sem Chrome na sessão, rodada no `300`, o diálogo não salvou, o reload não mostrou o teste): `record {AAMMDD} --status failed --reason-file {scratchpad}/arg-capa-failed-reason-{AAMMDD}.txt` (o que aconteceu, via Write). Nos dois casos o vídeo segue com a capa padrão, que já subiu no A3: a publicação nunca para por causa do teste.

**Relato:** uma linha no bloco do horizontal: "teste de capa: ativo com N capas, releitura a partir de {read_after}", "teste de capa: pendente ({motivo})" ou "teste de capa: não aplicado ({motivo}); vídeo com a capa padrão", mais as releituras feitas no passo 0 (edição, vencedora ou "sem vencedor"). Nunca dizer que o teste está ativo sem o reload do passo 4.
