# Pedido de exclusão de dados (LGPD)

Runbook de quando alguém pede para ter os dados apagados (#16384). Para quem só quer parar de receber, o link de cancelamento do rodapé resolve.

## Prazo

- Responder em até **15 dias** da data do pedido. É o prazo interno: a LGPD (Lei 13.709/2018) fixa 15 dias para a declaração de acesso (art. 19, II) e, para eliminação, manda atender de imediato ou responder com as razões (art. 18, §4º), nos prazos do regulamento (§5º). Fonte: <https://www.planalto.gov.br/ccivil_03/_ato2015-2018/2018/lei/l13709.htm>.
- A Resolução CD/ANPD nº 2/2022 (art. 14) dá prazo em dobro a agentes de pequeno porte. O enquadramento do projeto não foi avaliado; não contar com ele. <https://www.gov.br/anpd/pt-br/acesso-a-informacao/institucional/atos-normativos/regulamentacoes_anpd/resolucao-cd-anpd-no-2-de-27-de-janeiro-de-2022>
- A [página de privacidade](https://arquivo.diar.ia.br/privacidade) promete o direito de pedir exclusão pelo e-mail de contato e não cita prazo.

## Passos

Rodar fora do horário das tasks agendadas (`docs/scheduled-tasks-registry.md`), que escrevem nos mesmos arquivos.

Variáveis necessárias no `.env`: `KIT_API_KEY`, `KIT_CURSOS_API_KEY`, `BREVO_CLARICE_API_KEY`, `BREVO_DIARIA_API_KEY`, `BEEHIIV_API_KEY` (e a publicação, `BEEHIIV_PUBLICATION_ID` ou `platform.config.json`), `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `POLL_SECRET`, `ADMIN_SECRET`, `FB_ACCESS_TOKEN_PERMANENTE` (token da Meta com `ads_management`; `META_ADS_ACCESS_TOKEN` só lista e a remoção é recusada); `LGPD_FORGET_KEY` é opcional. Sem alguma, o store sai `[nao_verificado]` (a Meta é a exceção: `meta-publicos` sai `[conferir]`, ver abaixo).

1. Confirmar que o pedido veio do próprio endereço. Se não, responder pedindo que escreva dele.
2. Na máquina com `data/` e `.env` completo, simular:

   ```bash
   npx tsx scripts/lgpd-forget.ts
   ```

   O comando pede o e-mail no prompt. Se a pessoa usa mais de um, redirecionar um arquivo com um por linha e apagar o arquivo depois. Não há opção `--email`, de propósito.
3. **Ler a saída da simulação antes de aplicar**: quais stores têm o endereço, o que seria limpo e o que já falha. Resolver o que falhar. Se `quiz-nivel` sair `[conferir]`, conferir as chaves listadas **agora, antes do `--execute`** (ver "Como conferir as linhas `[conferir]`"): a execução limpa no Kit os campos que permitem a comparação.
4. Aplicar, em até 24 horas, **na mesma máquina e com os mesmos endereços**:

   ```bash
   npx tsx scripts/lgpd-forget.ts --execute
   ```

   O endereço é pedido duas vezes (num arquivo redirecionado, cada um aparece duas vezes).
5. Ler o código de saída (vale também para a simulação):
   - **0**: seguir.
   - **1**: algum store falhou ou não foi verificado. Resolver cada `[falhou]` e `[nao_verificado]` e rodar de novo (repetir é seguro). Enquanto houver falha remota, os arquivos locais não são tocados; se a descoberta nos stores locais falhar, nada é apagado.
   - **2**: nada foi feito: argumento ou e-mail inválido, endereço digitado diferente nas duas vezes, `data/` ausente ou sem simulação recente para o endereço.
   - **3**: nenhum store tem o endereço; conferir a digitação. Se houver linhas `[conferir]`, abrir o que elas apontam.
   - **4**: o endereço foi achado e há o que conferir à mão nas linhas `[conferir]`. Ver "Como conferir as linhas `[conferir]`".

   O evento de cancelamento do Kit pode chegar depois: se `kv-kit-events` pedir nova rodada, **esperar alguns minutos** antes de repetir (sem ver o evento, o comando só libera 10 minutos depois do cancelamento; o comprovante dessa espera fica em `data/lgpd/`, sem dado pessoal, e se estiver ilegível a espera recomeça). Uma "possível menção em binário" **não se resolve repetindo**: abrir o arquivo.
6. Se `meta-publicos` sair `[falhou]`, resolver e rodar de novo (os stores locais esperam; com token de escrita, a remoção recusada pela Meta na execução também sai `[falhou]`, salvo versão descontinuada). Se sair `[conferir]`, fazer o passo manual dele, **de preferência já depois da simulação e antes do `--execute`** (ver o item 6a). Fazer à mão também o que é `[retido]` e cabe fazer: painel do Stripe (no cliente, acrescentar o metadata `lgpd_esquecido` = `1`, que tira o e-mail do relatório de cupons), apoia.se, MillionVerifier, correspondência no Gmail. O `run-log` que o comando olha é só o da máquina atual: nas outras, conferir à parte.
6a. Passo manual da Meta: no Gerenciador de Anúncios, em Públicos, tirar de cada público de lista de clientes **todos** os endereços da pessoa (ou recriar a lista sem eles). O relatório diz quantos são, sem imprimir; as variantes estão nos registros que a simulação aponta. O `--execute` apaga esses registros mesmo com `meta-publicos` em `[conferir]`: foi a escolha para o pedido não ficar parado enquanto falta token de escrita. O comando também tira os hashes da pessoa de `data/meta-publicos/removidos.json`.
7. Informar o pedido a quem recebeu os dados, para repetir a exclusão (LGPD, art. 18, §6º).
8. Responder à pessoa: o que foi apagado, o que ficou retido e por quê (inclusive o resultado do quiz, ver "Quiz de nível de IA"). Dizer também que, **para não voltar a receber**, o endereço fica bloqueado (blacklist) na Brevo, como cancelado no Kit e, para quem recebia a Clarice News, no store e na lista de esquecimento dela. O comando não apaga backups nem versões antigas no Drive: **não dizer que foram apagados**.

## Quiz de nível de IA

O resultado do quiz (`/quiz/nivel-ia`) fica no KV `CURSOS_SUBSCRIBERS` sem nome nem e-mail. O comando o acha por dois caminhos gravados no Kit: a sessão do quiz (`quiz_sessao`, de quem se inscreveu na aula) e o código da visita (`origem_external_id`, de quem se cadastrou no mesmo navegador). O passo `quiz-nivel` apaga o que achar e só então os passos do Kit limpam os dois campos (#17250). Se o passo não der certo, os campos ficam no Kit: resolver e rodar de novo.

O comentário opcional do fim do quiz (#17995, chaves `quiz:nivel-ia-comentario:{sessao}` no mesmo KV) é texto livre e sai no mesmo passo: pelos dois caminhos acima, pela sessão dos resultados achados e quando o texto cita um dos endereços da pessoa. Só o endereço isolado leva a apagar. Citação incerta (`endereço.palavra`, `endereço-palavra`, `texto...endereço`, `_endereço`, símbolo incomum colado) não é apagada: sai `[conferir]`. Endereço grudado em letra ou número, ou depois de `palavra.`, `palavra-`, `palavra_`, `palavra+` ou `palavra%`, conta como outro endereço e não é avisado. A linha conta "comentário(s) do quiz" à parte. Comentário que identifica a pessoa só por nome ou telefone, sem nenhum desses elos, não é localizado pelo comando: se ela disser que escreveu um, procurar no painel da Cloudflare pelo prefixo e apagar a chave à mão. O prazo é o mesmo, 400 dias depois de enviado. Para o editor, os comentários saem na mesma leitura autenticada dos resultados (`GET /quiz/nivel-ia/resultados`, campos `comentarios` e `comentarios_do_dono`).

Limite: quem usou o link da aula recebido de outra pessoa, ou um navegador compartilhado, pode ter no cadastro a sessão ou o código de outra pessoa. O comando apaga o que o cadastro aponta.

Os 400 dias valem só para o registro do quiz no KV. Quem se inscreveu na aula pode ter uma cópia no Kit dos cursos (`quiz_nivel`, `quiz_autoavaliacao`, `quiz_sessao`), sem prazo: quem a limpa é o passo `kit-cursos`. Em inscrições anteriores à correção do #17271 (dezembro de 2026) feitas pelo link do resultado, o endereço de origem (`referrer`) leva o nível, a autoavaliação e o código do quiz. O comando não o apaga, e a API do Kit não permite alterá-lo: o caminho é apagar o registro no painel do Kit da conta dos cursos, no pedido de exclusão, depois do `--execute`. Apagar o registro leva junto o estado de cancelado dessa conta. Inscrições feitas depois da correção não mandam esses dados no `referrer`.

Pela linha `kit-cursos`, quando ela não sair `[nada]`:

- Saiu `[ok]` numa execução, sem "mantido até": "Limpamos os campos do seu cadastro da aula, inclusive o nível e a autoavaliação do quiz, se estavam lá."
- Saiu `[ok]` com "mantido até o passo quiz-nivel dar certo": "Limpamos o nível e a autoavaliação do quiz, se estavam lá. O código do quiz e o da visita ainda estão no seu cadastro." Resolver o `quiz-nivel` e rodar de novo.
- Saiu `[falhou]` ou `[nao_verificado]`: não dizer que foram limpos. Resolver e rodar de novo.
- Para inscrição anterior à correção do #17271, enquanto o registro não for apagado no painel do Kit: "O endereço de origem da sua inscrição, guardado no Kit, pode levar o nível, a autoavaliação e o código do quiz e não foi apagado."

O que dizer à pessoa (no passo 8), pela linha `quiz-nivel`. Guardar a saída da simulação e de cada execução.

- **Apagado**: a linha saiu `[ok]` numa execução. Vale também quando a simulação mostrou resultados `a apagar`, ou uma execução `[falhou]` dizendo que já tinha apagado, e a última disse `[nada]`. Uma repetição depois de apagado diz `[nada]` ou `não localizável`. Resposta: "Apagamos o que encontramos do quiz de nível de IA ligado a você. Pode haver registros de outras ocasiões que não conseguimos ligar a você: o das respostas e do resultado não leva nome nem e-mail, e o comentário, se você escreveu um, leva o que você escreveu nele. Cada um é apagado automaticamente 400 dias depois de gravado."
- **Não localizado**: `[nada]` ou `[retido]`, sem nenhum dos casos acima. "Não localizamos registro do quiz de nível de IA ligado a você. Se você fez o quiz, o registro das respostas e do resultado não leva nome nem e-mail, e o comentário, se você escreveu um, leva o que você escreveu nele. Cada um é apagado automaticamente 400 dias depois de gravado."
- **Não verificado**: `[falhou]` ou `[nao_verificado]`. Não dizer que foi apagado nem que não havia. Resolver e rodar de novo antes de responder; se não der, dizer: "Ainda não conseguimos conferir se há um resultado do quiz ligado a você."
- **`[conferir]`**: há registro que não pôde ser lido, ou comentário com citação incerta do endereço, e não foi apagado. Dizer o que foi apagado, sem afirmar que não sobrou nenhum: esse registro é apagado automaticamente 400 dias depois de gravado.

## Como conferir as linhas `[conferir]`

**`quiz-nivel`** (registro do quiz que não pôde ser lido, ou comentário com citação incerta): fazer logo depois da simulação, **antes do `--execute`**, que limpa `quiz_sessao` e `origem_external_id` no Kit. A linha lista os nomes das chaves (até 10, com "mais N"). As chaves têm dois prefixos, no KV `CURSOS_SUBSCRIBERS`: `quiz:nivel-ia:` (resultado) e `quiz:nivel-ia-comentario:` (comentário). No painel da Cloudflare, abrir cada uma e comparar com o cadastro da pessoa: a sessão no nome da chave com `quiz_sessao` (conta dos cursos), o `vid` dentro do valor, se der para ler, com `origem_external_id` (diária ou cursos) e, no comentário, o endereço escrito no texto com os endereços da pessoa. Se bater, apagar a chave à mão. Endereço que é de outra pessoa (mais longo, ou de outro domínio): deixar. Se houver "mais N", conferir as demais no painel pelos dois prefixos. Não copiar valores para a resposta nem para fora do painel.

Para as linhas `arquivos-data` e `varredura`:

A saída lista todos os nomes, em dois grupos. `arquivos-data` (também na simulação) olha as pastas tratadas; `varredura` (só na execução) olha o resto de `data/`, menos o que é retido.

- **`arquivo com o endereço que precisa de mão`**: o comando achou a pessoa e não sabe reescrever o formato (`.patch`, `.yaml`, `.svg`...), ou trocou o endereço e deixou o registro. Abrir o arquivo, buscar a parte antes do `@`, apagar a linha ou o registro e rodar a simulação de novo. Sobra marcada como `possível menção em binário` pode ser de outro endereço: conferir abrindo.
- **`formato que não consigo ler (N arquivos, sempre os mesmos)`**: binário, compactado, UTF-16, PDF, planilha antiga (`.xls`), ZIP com conteúdo binário ou grande demais. O comando não sabe se a pessoa está ali, e a linha aparece em todo pedido (enquanto houver um desses arquivos, o código é 4). Conferir a lista inteira a cada pedido:
  1. Gravar os endereços, um por linha, num arquivo temporário fora do repositório e de `data/` (não digitar o endereço na linha de comando). Sem linhas vazias: casariam com tudo.
  2. Extrair o texto conforme o formato e buscar com `grep -a -i -F -f <arquivo-de-endereços>`: `pdftotext arquivo.pdf -` (pacote poppler), `unzip -p arquivo.zip`, `tar -xzOf arquivo.tar.gz`, `zcat arquivo.gz`, `iconv -f UTF-16 -t UTF-8 arquivo`.
  3. Achou: limpar à mão. Não conseguiu abrir: registrar no retorno ao pedido que o arquivo não foi conferido. Apagar o arquivo temporário.

## O que o comando faz

A lista dos stores, com a ação e o motivo de cada um, é `scripts/lib/lgpd-stores.ts`. Store novo com e-mail entra lá; o teste `test/lgpd-forget-16384.test.ts` cobra tabelas SQLite, bindings KV, funções de chave e contas configuradas, e a varredura final do comando aponta arquivo de `data/` que ainda cite a pessoa.

O `run-log` não é alterado: o comando só avisa onde a pessoa aparece.

## Públicos de anúncio da Meta

Decisão do editor (23/12/2026): quem cancela a newsletter **ou** pede exclusão sai das listas de público enviadas à Meta (#16533).

- **Quais públicos:** os que a conta de anúncios lista como `subtype` `CUSTOM` (lista enviada), mais os ids de `meta_ads.publicos_lista` em `platform.config.json`. Públicos de pixel e de regra não são tocados: expiram pela janela de retenção de cada um. Origem não reconhecida vira pendência no relatório; se o público não for lista nossa (ou for compartilhado de outra conta), pôr o id em `meta_ads.publicos_ignorados`. Id posto ali deixa de receber remoções.
- **Como:** `DELETE /{id}/users` da Marketing API, com o e-mail em SHA-256 ([guia](https://developers.facebook.com/docs/marketing-api/audiences/guides/custom-audiences)). Só conta como feito com `num_received` cobrindo o lote. A Meta não devolve os membros: pedido aceito não prova que a pessoa estava lá.
- **Pedido de exclusão:** o passo `meta-publicos` do `lgpd-forget.ts`.
- **Cancelamento:** `scripts/meta-publicos-remove-cancelados.ts`, último passo da task `Diaria-Kit-Roster-Ingest`, ligado em 23/12/2026 por `meta_ads.remocao_cancelados.enabled` (`false` desliga). A task roda todo dia, mas cada público recebe no máximo um envio a cada **7 dias**, contados da última remoção confirmada (`data/meta-publicos/ultima-remocao.json`): o [guia da Meta](https://developers.facebook.com/docs/marketing-api/audiences/guides/custom-audiences) avisa que adicionar ou remover pessoas pode reiniciar a fase de aprendizado de um conjunto de anúncios ativo que usa o público. Quem cancela pode, portanto, levar até 7 dias para sair (mais, se o envio falhar; falha é repetida na rodada seguinte). O pedido de exclusão não espera: o `lgpd-forget.ts` remove na hora. Quem pediu exclusão tem a remoção reenviada a cada envio do job e o hash nunca é gravado. Sem `--write` só simula. Quem segue assinando (Kit ativo ou com confirmação pendente; ou, para quem não cancelou no Kit, Brevo diária ativa) nunca é removido. Quem volta a assinar não é recolocado: entra na próxima lista que o editor subir.
- **Subir lista:** o repositório não envia lista à Meta; quem sobe é o editor, à mão. A lista leva **só assinantes ativos**, sem quem cancelou ou pediu exclusão. Depois de subir ou acrescentar endereços num público **que já existia**, rodar `npx tsx scripts/meta-publicos-remove-cancelados.ts --write --reenviar`: o job não repete quem já pediu para tirar, e `--reenviar` também ignora o intervalo de 7 dias. Público novo (id novo) é tratado sozinho.

## Registro e novo cadastro

O pedido fica em `data/lgpd/forget-ledger.jsonl` como HMAC do e-mail normalizado (minúsculas, sem espaços; no Gmail, sem pontos e sem `+alias`; nos demais domínios o `+alias` é outro endereço). A chave é `LGPD_FORGET_KEY` ou, na falta dela, `POLL_SECRET`. **Antes de rotacionar o `POLL_SECRET`, gravar o valor antigo em `LGPD_FORGET_KEY`** em todas as máquinas; com a chave errada os syncs que consultam o registro param com erro.

O 1º pedido grava também `data/lgpd-forget-ledger-existe.json` (sem dado pessoal), fora da pasta do registro. Se esse arquivo está na máquina e o `forget-ledger.jsonl` não, os caminhos abaixo param com "o registro de exclusões (LGPD) sumiu": conferir se o Drive sincronizou `data/lgpd/`. Não apagar o sinal para destravar um envio. Sem nenhum dos dois arquivos, nada é consultado e não há aviso.

**Se o registro se perdeu de vez**, nesta ordem:

1. Recuperar o `forget-ledger.jsonl` pelo histórico de versões ou pela lixeira do Drive.
2. Copiar o arquivo de outra máquina que ainda o tenha.
3. Só se nada disso existir, recriar de forma consciente: apagar o sinal (`data/lgpd-forget-ledger-existe.json` e cópias `.conflict*`) e registrar de novo cada pedido conhecido com `lgpd-forget.ts`. Quem não for registrado de novo volta a poder receber envio.

Limite: registro presente mas vazio ou desatualizado não é detectado. O sinal só diz que o registro existe, não quantos pedidos ele tem.

Se a própria pessoa voltar a se cadastrar, retirar o pedido. Primeiro a simulação, que não grava nada; depois a escrita (o endereço é pedido duas vezes):

```bash
npx tsx scripts/lgpd-forget.ts --desfazer
npx tsx scripts/lgpd-forget.ts --desfazer --execute
```

A retirada gravada fica em `data/lgpd/forget-undo.jsonl`: data, hash do endereço, o que saiu e o desfecho.

O comando tira o pedido desse registro e da lista de esquecimento da Clarice (tabela, cópias do store e ledger), e apaga a linha mínima suprimida para o próximo rebuild reimportar a pessoa. Linha com bounce ou reclamação fica. A supressão nas plataformas de envio é à parte: liberar a blacklist no painel da Brevo e o cancelamento no Kit, senão o próximo sync volta a marcar a pessoa como suprimida.

Antes de enviar ou importar, estes caminhos consultam o registro e pulam quem pediu (registro ilegível interrompe o envio): onboarding (e-mails 1, 2 e 3, follow-ups e convite da base), reenvio de DOI e ativação da diária Brevo, syncs Brevo, tags de apoio e campo `apoio_nivel`, lembrete do voto do tema, importações da Clarice e a criação de assinante no Kit. Cadastro que a própria pessoa faz num formulário do site não é barrado.

Os geradores de allowlist e de token em KV também consultam (#16499): `build-apoiador-allowlist.ts`, `apoiador-tokens.ts`, `apoio-gate-tokens.ts`, `apoio-preferencias-tokens.ts`, `voto-tema-open.ts` (cédula inclusive), o test-send do voto, `inject-poll-token-brevo.ts`, `sync-artigos-apoio-kv.ts`, `apoiador-nucleo-desde.ts` e `sync-cursos-subscribers-kv.ts`. O pedido vence o nível de apoio, e o que já estava no KV sai na rodada seguinte de cada um, desde que a fonte dele (apoia.se, Kit ou lista da Brevo) ainda mostre a pessoa: o registro guarda só o HMAC. O relatório de cupons (`coupons:usage`) é regravado pela CI, sem acesso ao registro: ele só omite o e-mail de quem tem o metadata `lgpd_esquecido` no cliente da Stripe (passo manual acima), a partir do refresh seguinte.

A diária pela Brevo tira da lista de envio quem pediu exclusão, na criação da campanha e no agendamento; se o registro não puder ser lido, ou a releitura da lista ainda mostrar a pessoa depois da remoção, nada novo é criado nem agendado. O test-send do voto recusa a tag que tenha alguém com pedido.

## Limites

- A API v4 do Kit não apaga assinante: para apagar o registro inteiro, usar o painel.
- A varredura final procura os endereços como informados e achados. Arquivo de extensão desconhecida que é UTF-8 sem byte nulo é lido como texto, mas não é reescrito. ZIP, XLSX, DOCX, ODT e TAR (inclusive `.tar.gz`) são lidos por dentro e não são reescritos; se houver entrada binária, cifrada ou compactada de novo, o arquivo inteiro aparece como `[conferir]`. Binário, `.db.gz`, PDF, XLS/DOC antigos e UTF-16 também aparecem como `[conferir]`.
- Variante de endereço (pontos e `+alias` do Gmail) em binário ou em arquivo acima de 300 MB é procurada nos bytes e vai para o remoto; dentro de compactado que não se lê, não.
- A saída 3 só vale para o que o comando consulta: ele lista onde não olha (Stripe, apoia.se, MillionVerifier, abandono de carrinho, plataformas de anúncio, resultado do quiz, Gmail, vendas ainda não espelhadas).
- Arquivo que perderia mais de 100 registros, que não é UTF-8 ou que tem inteiro grande demais não é reescrito e sai como falha, já na simulação.
- Backups e versões antigas (inclusive no Drive) não são apagados pelo comando.
