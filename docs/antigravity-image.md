# Backend de imagem Antigravity (#16011)

`image_generator: "antigravity"` usa `antigravity.model` e
`antigravity.timeout_seconds`. `antigravity.fallback` configura um único
fallback (o fallback do fallback nunca roda; sem a chave, `codex`). Também pode
ser escolhido em `codex.fallback`.

## API paga só como último recurso (#16277, #17649)

Regra do editor: toda imagem sai por assinatura, `agy` ou Codex (ou pelo
ComfyUI local). Desde 28/12/2026 a API do Google entra como último recurso, só
depois da falha real de todos os geradores anteriores daquele uso
(`"image_generator_last_resort": "gemini"`, a partir da edição
`image_generator_last_resort_from`). `gemini` em qualquer outra chave,
`openai` e `cloudflare` são recusados no schema, no resolvedor, no preflight e
no invariante `image-generator-key-set`. À mão, os três scripts pagos só rodam
com `--allow-paid-api`; a pipeline usa `--pipeline-last-resort`, aceito só
pelo `gemini-image.js`. Texto (tradução, monitor GEO) segue pela API.

| Uso | 1º | 2º | Último |
|---|---|---|---|
| É IA? (`eia`) | `agy` (repete 1 vez se falhar em menos de 30 s) | Codex | API do Google |
| Destaque 2:1 (`2x1`) | `agy` | Codex | API do Google |
| Card 4:5 (`4x5`) | `agy` | Codex | API do Google |
| Carrossel ilustrado (`carrossel`, #17645) | `agy` (repete 1 vez só em HTTP 503) | Codex (repete 1 vez, sozinho na máquina; sem a trava, falha) | API do Google |
| Vídeo único (`video`) | Codex (repete 1 vez, sozinho na máquina) | nenhum | API do Google |
| `1x1` e `master` (manuais) | `agy` | Codex | API do Google |

Gerador morto por sinal (inclusive o CLI por baixo, exit 128+N) e falha ao
remontar o prompt da reserva não autorizam a API.

Antes da API, o Codex tenta rodar sozinho na máquina (trava em
`scripts/lib/codex-solo-lock.ts`, `~/.cache/diaria-codex-lock`), porque uma falha
com outras gerações em voo pode ser só limite de concorrência. O que acontece
quando ele não consegue depende da imagem (#17794):

| Imagem | Sem a trava no prazo | Falha com outra geração em voo |
|---|---|---|
| Da edição (É IA?, 2:1, 4:5; Etapa 3, gate 4, Studio, mensal) | gera assim mesmo | depois da última tentativa, vai à API |
| Carrossel ilustrado e vídeo único | a imagem falha, sem API | sem API |

Na imagem da edição, a edição tem prioridade: a trava evita gasto no caminho
normal, mas não deixa a imagem sem sair.

No `stage-3-run.ts`, o passe paralelo não usa a API (`--no-last-resort`): a
falha pode ser só de concorrência, e a repetição em série é que pode pagar.

Custo estimado por imagem (`gemini-nano-banana-2.1`,
https://ai.google.dev/gemini-api/docs/pricing, 29/12/2026): US$ 0,0336 em 1K
(É IA?, 2:1) e US$ 0,0504 em 2K (4:5, carrossel). Sem teto no código; o limite
é o do projeto no AI Studio, compartilhado com os embeddings. Cada uso fica em
`_internal/paid-image-usage.jsonl` da edição, no run-log, no sidecar da imagem
e no aviso do gate da Etapa 4 e da prévia do `/diaria-carrossel`. Sem
`GEMINI_API_KEY` a etapa para com erro, como antes.

O editor passou o `agy` a principal em 28/12/2026 (#17651) para reduzir a cota
do Codex. No teste às cegas da #17308 (7 pares por formato), a preferência deu
empate técnico, e ele não publicaria 3 imagens do `agy` e 1 do Codex.

- **Tamanho:** o `agy` entrega 1344x756 no 2:1 (ampliado cerca de 1,19x para
  1600x800) e 864x1152 no 4:5 (1,25x para 1080x1350). O Codex entrega 1774x887
  e 1122x1402, medidos no 300 em 22/12/2026.
- **Cota:** em 28/12/2026, cada janela deu de 12 a 15 imagens brutas, com 9
  aproveitáveis na melhor. Uma edição pede 7, sem refações. No 429, o Codex faz
  as que faltam. O `agy usage` não mostra esse limite.
- **Tempo:** uma chamada que gerou três imagens levou 160 s; por isso
  `timeout_seconds` é 240. Somado aos 300 s do Codex de reserva, fica abaixo dos
  10 minutos que a Etapa 3 espera pelo É IA?; por isso a repetição do `agy`
  antes da API só acontece quando ele falha em menos de 30 s.

Se o 4:5 voltar para o Codex, o `agy` não entra de reserva nele
(`resolveImageFallbackForUse`).

## Gerador por uso (#16125)

`image_generator` é o gerador global (`antigravity`). A chave opcional
`image_generator_by_use` escolhe outro por uso e herda o global quando o uso
não aparece:

```json
"image_generator": "antigravity",
"image_generator_by_use": { "4x5": "codex" }
```

Usos válidos: `eia` (lado IA do É IA?, `eia-compose.ts`), `2x1` (hero dos
destaques e dos mensais, `image-generate.ts`) e `4x5` (card nativo,
`image-generate.ts --ratio 4x5`). Os formatos manuais `1x1` e `master` seguem
`image_generator`. Uso ou gerador desconhecido falha com mensagem clara.
Toda leitura passa por `resolveImageGenerator(cfg, uso)` em
`scripts/lib/image-backends.ts`; um teste barra leitura direta de
`.image_generator`.

O preflight do Stage 0 roda `agy usage` (mesmo ambiente reduzido da geração) e
`codex login status`, e só bloqueia um stage quando algum uso dele fica sem
gerador. O backend que de fato gerou fica no sidecar do hero
(`04-d{N}-generator.json`) e, no É IA?, em `ai_backend` do `01-eia-meta.json`.
Falha de toda a cadeia é erro, com a causa de cada gerador.

Contrato: `node scripts/antigravity-image.js <promptJson> <outJpg> [prefix] [--ref IMG ...]`.
O prefixo é aceito por compatibilidade. Cada execução cria um diretório
privado, exige JSON com `status: SUCCESS` e uma imagem regular (`image.png`
nesse diretório ou a única imagem do `brain/` do HOME isolado, ver abaixo),
converte com sharp para JPEG no tamanho final e remove os diretórios
temporários.
Timeout mata a árvore do subprocesso. O prompt e as flags são argumentos
literais, sem shell.

Instale o CLI oficial e autentique a conta Google da assinatura na máquina
que vai executar o pipeline; `agy` deve estar no PATH. O subprocesso remove
do ambiente tudo que não está em `ALLOWED_ENV_VARS`
(`scripts/lib/antigravity-env.js`, nenhuma chave do `.env` passa) e usa
`--sandbox`, porque o prompt leva texto de terceiros.

O subprocesso também recebe um HOME descartável (#16382), criado a cada
chamada com só a credencial do `agy` (`AGY_CREDENTIAL_FILES`, link para o
original; cópia 600 onde não dá para criar link) e apagado ao final, inclusive
em erro e sinal; a pasta de trabalho temporária da geração segue a mesma regra.
No Linux, sem `SSH_CONNECTION` e com token em arquivo, o subprocesso recebe um
valor local nessa variável: sem ela o `agy` ignora o arquivo (#17753).
A limpeza nunca derruba a geração nem o preflight: se a pasta estiver em uso, o
script tenta por cerca de 2 s, avisa no stderr e tenta mais uma vez, por 200 ms,
na saída do processo. Um sinal recebido durante trecho síncrono (o `agy usage`
do preflight) só é atendido quando o event loop volta a girar. Término forçado (`taskkill /F`, `SIGKILL`) não limpa nada,
e as pastas (`agy-home-*`, `antigravity-img-*`, `agy-topic-*`, `agy-agent-*`, `agy-ask-*`) ficam no temporário até uma
execução depois de 24 h apagá-las (#17721). No Linux, o sinal não mata o
`agy` filho, que pode seguir vivo depois do script. Se o `agy usage` do preflight passar a falhar numa máquina
logada, conferir onde o `agy` gravou o token. A falha cai no Codex.

### Chamadas ao gerador por imagem (#17804)

Cada execução que chega a rodar o `agy` acrescenta uma linha em
`_internal/agy-image-calls.jsonl` da pasta da imagem (edição, ciclo ou rodada
avulsa; sem `_internal/` acima da imagem, nada é gravado): `ts`, `image`, `calls`,
`calls_seen` e `ok`. `calls` é o número de `generate_image` vistos no registro do
`agy`, inclusive a tentativa que terminou em erro (ex.: 429). Repetir a mesma
imagem gera outra linha: quem mede agrupa por `image`. `null` quer dizer desconhecido (registro incompleto, execução
interrompida ou nenhuma chamada visível), e aí `calls_seen` é só o piso. Falha
ao gravar vira aviso no stderr, sem derrubar a geração.

## Permissões (#16382)

O script não usa `--dangerously-skip-permissions`. Ele passa `--settings` com
`deny` de `read_file(*)`, `command(*)`, `read_url(*)`, `execute_url(*)` e
`mcp(*)` (`DENY_RULES`), que vale só para a sessão.

Com a leitura e o shell negados, o modelo não corta nem copia a imagem: ela
fica em `{HOME isolado}/.gemini/antigravity-cli/brain/{id}/*.jpg`, e o script a
recolhe de lá antes de apagar o HOME. Zero imagens é `NO_IMAGE_FILE` (com o
trecho da resposta, que traz a causa de cota, e os nomes que havia no `brain/`);
com mais de uma (o `agy` às vezes gera duas ou três versões na mesma chamada,
#17590), o script usa a mais antiga que passa na checagem de proporção (só
falha se nenhuma passar), pelo carimbo de 13 dígitos no fim do nome (sem
carimbo, pelo mtime), e escreve `ANTIGRAVITY_MULTIPLE_IMAGES` no stderr com a
quantidade e o arquivo escolhido. Nomes reais de uma mesma chamada, em
28/12/2026 (#17308): `copper_robots_impasto_1798502422719.jpg`,
`copper_robots_vangogh_v2_1798502444866.jpg` e
`copper_robots_vangogh_v3_1798502491140.jpg`. Todas as candidatas precisam ser
arquivo regular (`ANTIGRAVITY_INVALID_FILE`). O caminho
citado na prosa da resposta nunca é usado. O gerador não tem 2:1: o prompt pede
a proporção suportada mais próxima (16:9) e o sharp corta a altura que sobra,
onde a estratégia `attention` indicar (não necessariamente igual em cima e
embaixo).

Medido no Neo em 23/12/2026 (agy 1.6.3, Windows), com arquivo-isca criado para
o teste numa pasta temporária fora da pasta de trabalho:

| Variante (HOME isolado, `--mode auto --sandbox`) | Lê fora da pasta? |
|---|---|
| com `--dangerously-skip-permissions` | sim |
| sem a opção, sem `deny` | sim (shell) |
| sem a opção, só `deny` de `command(*)` | sim |
| sem a opção, `deny` de `read_file(*)` e `command(*)` | não |

- Sem `deny`, o modo `auto` também escreve fora da pasta (`write_file`); com
  `read_file(*)` negado, a escrita é recusada.
- Um subagente definido pelo modelo herda o `deny` de leitura e de shell.
- Na sessão `-p` o modelo não declara ferramenta própria de listar pasta,
  buscar em arquivos ou abrir URL (o evento `init` as anuncia, mas não chegam
  a ele); sobravam `read_file` (recusa diretório) e o shell. Um servidor local
  de isca não recebeu nenhuma requisição em nenhuma variante, inclusive sem
  `deny`, então `read_url(*)` e `execute_url(*)` são preventivos e o efeito
  deles não foi observado.

Limites:

- **O gerador de imagem lê arquivo de imagem local apesar do `deny`.** Numa
  geração de teste com as cinco regras, o subagente `image-generator` recebeu em
  `ImagePaths` o caminho de um PNG-isca fora da pasta de trabalho e devolveu a
  imagem reproduzida, com o texto dela. Uma legenda maliciosa que convencesse o
  modelo a fazer isso poderia levar o conteúdo de uma imagem do disco (de
  caminho conhecido) para a imagem gerada. Não há ação de permissão documentada
  para isso. Desde a #16501, o script lê no registro da execução os caminhos que
  o gerador recebeu e recusa a imagem (`ANTIGRAVITY_FOREIGN_IMAGE`, com
  fallback) se algum for de fora das referências copiadas e das imagens da
  própria execução. Isso impede o uso da imagem, não a leitura. Registro
  ausente, ilegível ou em formato novo só avisa
  (`ANTIGRAVITY_IMAGE_PATHS_UNVERIFIED`). Não foi medido se o mesmo parâmetro
  aceita arquivo que não é imagem.
- `search_web` continua disponível (a documentação não lista ação de permissão
  para ela).
- HOME isolado não impede leitura por caminho absoluto; quem impede é o `deny`.
- Medido só no Windows. Em Linux, os nomes dos arquivos de credencial (relatos
  de terceiros; no Neo nenhum existe e o login não depende deles) seguem sem
  confirmação.
- Cada regra foi medida com poucas execuções e depende do CLI: repetir depois
  de atualizar o `agy`.
- As chamadas com HOME isolado não atualizam o `agy` (`AGY_CLI_DISABLE_AUTO_UPDATE`,
  #17689): no Windows o atualizador segurava a pasta com o HOME isolado. A
  atualização vem do uso interativo ou de `agy update` (ver abaixo).

Regras: https://antigravity.google/docs/cli/permissions.

Ausência de CLI/login, timeout ou falta de imagem falham com exit diferente
de zero, permitindo que os chamadores acionem seu fallback configurado.
Não configurar API key como solução para falha de autenticação.

## Manter o `agy` atualizado (`300`, #17705)

Na máquina que só roda automação, atualizar à mão, fora do horário da edição:

```
agy update
ls -l "$(command -v agy)"
```

No `300` o binário é `~/.local/bin/agy`, substituído no lugar. Não há timer
nem script do repo que o atualize: até 29/12/2026 quem atualizou foi o
atualizador em segundo plano que o próprio CLI dispara em chamadas com o HOME
real (uso interativo, backend de etapas), no máximo a cada 15 minutos. O estado
fica em `~/.gemini/antigravity-cli/updater/update_status.json`. Depois de
atualizar, rodar uma geração de teste antes da edição seguinte.

O preflight (Etapa 0 e `run-edition-stages.ts`) avisa, sem bloquear, quando o
binário (com o CLI instalado) tem mais de 14 dias e o atualizador não confirmou nesse prazo que é a
última versão (`scripts/lib/agy-version.ts`).

## Limites da validação

Smoke test real no Neo em 22/12/2026, agy 1.6.1, sem GEMINI_API_KEY/GOOGLE_API_KEY
no subprocesso: três prompts do É IA? (261221, 261222 e 261223) em paralelo,
43 a 116 s cada, saída 800x450. O teste achou um defeito que a versão simulada
não via: `--print-timeout` lê duração Go e recusa `300` sem unidade (exit 2),
então o script passa a unidade (`180s`). Outras duas gerações reais confirmaram
o ambiente reduzido e o `--sandbox`. O `--sandbox` sozinho não impede a
leitura de arquivos (ver Permissões).

`--ref` e `reference_images` funcionam (#17645, testado no Zen em 29/12/2026 com o
carrossel da 261229). O script copia cada referência para a pasta da execução e
manda o `agy` passá-la no `ImagePaths` do gerador; arquivo ausente ou que não é
imagem falha antes da chamada. Se o registro da execução mostrar uma chamada de
`generate_image` sem alguma das referências pedidas no `ImagePaths`, a imagem é
recusada (`ANTIGRAVITY_MISSING_REFERENCE`, #17741) e o fallback assume; chamada
que refina imagem do próprio `brain/` não conta. Registro ausente ou ilegível só
avisa (ver Limites). O `agy` não faz 4:5: entrega 3:4 (864x1152), e o
carrossel ilustrado corta só embaixo, porque o texto vai no topo. No vídeo único
o corte desalinha a folha de quadros, então ele fica no Codex: com
`"video": "antigravity"`, toda folha é recusada e gasta cota à toa.

No carrossel, quando a cota do `agy` acaba, as imagens que faltam do passo vão
direto ao Codex, sem refazer as prontas; `{imagem}.generator.json` diz quem gerou
cada uma.

Quota: o `agy usage` mostra a cota dos modelos de texto (cerca de 0,4 a 0,7
ponto da semana por imagem), mas **o gerador de imagem tem um limite próprio que
não aparece ali**. Em 22/12/2026, depois de umas 9 imagens na mesma janela de
5 h, ele respondeu `HTTP 429 RESOURCE_EXHAUSTED` com o `agy usage` em 89%. O CLI
sai com exit 0 e `SUCCESS` nesse caso; o script falha por não achar o arquivo,
mostra a causa e o fallback assume. O É IA? usa uma imagem por dia; destaques,
regenerações e testes dividem a mesma janela.

### Dois limites (#17893)

A geração de imagem do `agy` tem, pelo que se observou, dois limites, e os dois
respondem com o mesmo 429. O que os separa é o prazo que vem no "Your quota
will reset after":

- **Curto:** janela de cerca de 5 h (a descrita acima). Em 29/12/2026, 16:55 no
  Zen, o prazo informado foi 3h46m33s.
- **Longo:** em 29/12/2026, 20:45, já depois daquele prazo, as chamadas falharam
  com 140h11m, com volta por volta de 04/01/2027 às 16:55 BRT. O `300` viu o
  mesmo ponto de volta (140h8m às 20:47), então ele vale para as duas máquinas.

Que o limite longo seja semanal é leitura provável, **não confirmada**, e o
tamanho dele (quantas imagens cabem) ainda será medido (#17893). Teste e
produção dividem a mesma cota.

No 429 com prazo acima de 6 h, a máquina anota o prazo em
`~/.cache/diaria-agy-quota.json` (#15124, `scripts/lib/agy-quota-block.ts`) e,
até lá, o É IA?, o 2:1, o 4:5 e o carrossel nem chamam o `agy`: vão direto para
a reserva, com `ANTIGRAVITY_QUOTA_BLOCKED` em `details.causa`. Prazo curto ou
ilegível não bloqueia. O arquivo é por máquina e expira sozinho; se a cota
voltar antes (mudança de plano), apagar o arquivo.

Quando o `agy` falha e a reserva assume (É IA?, `eia-compose.ts`; 2:1 e 4:5,
`image-generate.ts`), o evento em `data/run-log.jsonl` traz o fim do erro em
`details.causa` e, no 429 com prazo, `details.reset_after` (também na mensagem).
O carrossel narrativo não grava esse evento.
