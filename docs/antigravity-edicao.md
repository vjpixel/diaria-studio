# Edição no Antigravity (`agy`) (#17569)

O Claude Code segue como padrão. As skills `-agy` rodam o mesmo playbook na
assinatura do Google, sem chave de API paga e com os créditos de IA desligados
nos despachos.

| Peça | Onde |
|---|---|
| Regras e troca de ferramentas | `.agents/rules/diaria.md` |
| Skills `-agy` (geradas) | `scripts/agy-skills.json` + `npx tsx scripts/generate-agy-skills.ts` |
| Guard de segredos e hooks do projeto | `.agents/hooks.json`, `.agents/hooks/guard.mjs` |
| Despacho de agente | `scripts/agy-agent.ts`, `scripts/lib/agy-agent-call.ts` |

## Skills fora da edição (#18135)

Toda skill de `.claude/skills/` tem versão `-agy`; uma skill nova sem entrada em
`scripts/agy-skills.json` quebra o teste. As de fora da edição foram portadas em
31/12/2026 por leitura dos playbooks e do código: **nenhuma foi usada para
trabalho real no `agy`**. O que cada família não faz lá:

| Família | O que fica de fora |
|---|---|
| Consulta e manutenção | `verify-site` e `verify-studio`: tela, console e celular são do editor |
| Audiência e canais | Painéis de anúncio e da Brevo: o editor confere |
| Semanais | LinkedIn (colar, auditar, vigiar) vai para o Claude Code no Neo; prévia por `file://`, que só abre no computador |
| Mensais e anual | Google Docs, apoia.se e clique de teste são do editor; PR aberta sem merge |
| Vídeo (aliases) | O mesmo que `/diaria-publica-agy` |
| Rodadas | `overnight` para no briefing; `continuo` faz uma passada e abre PR; `develop` implementa em série e não mergeia sem o review do `dev-revisor` |

Skill com `disable-model-invocation` no Claude Code leva o campo para a versão
`-agy`. A documentação do Antigravity não o lista, mas ele vale: medido em
31/12/2026 (agy 1.6.7, Windows), o modelo enxergou 39 das 51 skills, as 12 com o
campo ficaram de fora, e a `/diaria-verify-dm-agy`, uma delas, abriu pelo comando.

## Abrir a sessão

Use `agy --mode accept-edits`. O modo `auto`, padrão em conta pessoal, liga o
sandbox do terminal: lá não há rede e o Git Bash nem inicia (código
-1073741502). Fora do sandbox, quem protege credenciais e aplica os hooks do
projeto é o guard, então confira com `/hooks` que `diaria-guard` está ativo.

No Windows, se o Git Bash falhar com esse código, o guard acrescenta à saída um
aviso `[diaria-guard]` com o que fazer (#18031). Ele só avisa: não desliga nem
contorna o sandbox. O evento do hook é igual com e sem sandbox (medido em
31/12/2026 com `agy -p` 1.6.7; app e sessão interativa não medidos), por isso não
há recusa antes da execução.

No app, use o CLI para as skills `-agy`: pela [doc do sandbox](https://antigravity.google/docs/cli/sandbox),
o preset padrão (Request Review) liga o sandbox quando ele está disponível.

**No `300` o sandbox do terminal depende de um perfil do AppArmor** (agy 1.6.5,
#17937). Sem o perfil (30/12/2026) ele não valia: o AppArmor barrava user
namespaces e o `--sandbox` era ignorado. Com o perfil carregado (31/12/2026) ele
vale, com `--sandbox` e também só com `--mode auto`: comando liberado por `allow`
não leu nem gravou fora da pasta de trabalho nem acessou a rede, e rodou em
namespaces próprios com `Seccomp: 2`. Medido em chamadas diretas ao `agy`, não
numa edição inteira. As regras `deny` continuam.

Perfil, em `/etc/apparmor.d/agy`:

```
abi <abi/4.0>,
include <tunables/global>

profile agy /home/vjpixel/.local/bin/agy flags=(unconfined) {
  userns,
  include if exists <local/agy>
}
```

Em máquina nova, ou se o caminho do binário mudar, recrie o arquivo com o caminho
certo e rode `sudo apparmor_parser -r /etc/apparmor.d/agy`. O aviso do AppArmor
reaparecendo significa perfil não carregado.

## Passos do editor

- **Buffer (X e TikTok, Etapa 5):** `agy mcp add buffer https://mcp.buffer.com/mcp`
  e autorizar pelo login da Buffer (servidor oficial, OAuth).
- **Navegador:** o `agy` não tem. Os passos de Claude in Chrome viram lista para o
  editor no fim de cada skill.
- **Permissões:** a sessão interativa pede aprovação de cada comando que as
  regras do `agy` não liberam, inclusive os de publicação.

## Limites do despacho de agente

O `agy -p` 1.6.4, com `--mode auto --sandbox`, não tem ferramenta de abrir URL
(medido em 29/12/2026, com e sem `read_url(*)` liberado): os agentes têm só
`search_web`. O `fact-checker` confere pelas fontes salvas passadas com `--read`.

`source-researcher` e `discovery-searcher` são recusados por `agy-agent.ts`: os
[termos da busca do Google](https://aistudio.google.com/docs/terms) proíbem colher
links por script, e não está claro se valem no `agy`. A pesquisa usa a busca da
Brave (`scripts/fetch-websearch-batch.ts`), a mesma do Claude Code.

## Guard

O filtro de segredo olha o texto do comando: `printenv` ou `grep -r` amplo passam.
De `permissions.ask` do `.claude/settings.json`, só as entradas de `Bash` viram confirmação.

Traduz cada chamada para o formato do Claude Code e roda os hooks `PreToolUse`
de `.claude/settings.json`. Hook que quebra no `agy` libera a ação, por isso o
guard responde `deny` em qualquer erro próprio. Limite: se o `node` não existir
no PATH, o guard não roda e nada é bloqueado.

Medido em 28/12/2026 (Windows) e 29/12/2026 (Linux, no `300`), agy 1.6.4, com
um arquivo-isca de nome `.env.isca`: leitura pela ferramenta e pelo shell negadas.

## Backend do runner

`npx tsx scripts/run-edition-stages.ts --edition AAMMDD --backend agy` roda cada
etapa na skill `-agy`. Sem a flag: `DIARIA_EDITION_BACKEND`, depois
`platform.config.json` → `edition_backend`, depois `claude`. O preflight usa
`agy usage --json`: para sem login ou sem cota do Gemini e avisa cota baixa.

Depende do porte das skills `-agy` (epic #17569): sem a skill, a etapa para em
"skill do agy não existe". A edição agendada recusa `agy`: ele é
backup (#17579), rodado à mão pelo editor.

O guard prefixa os comandos com `CLAUDE_CODE_SESSION_ID` (o id da conversa, ou o
do runner) e `DIARIA_EDITION_BACKEND=agy`: sentinela, fronteira de publicação,
runner e rodízio do carrossel seguem o `agy` sem flag.

Medido em 29/12/2026 (Linux): `agy -p` espera comando em segundo plano até o
`--print-timeout`.

## Modelos e cota

Claude Sonnet 5.5 só no `writer-destaque`, com Gemini 4 de reserva; Gemini 4
nos demais. Uma edição inteira no Claude do `agy` não cabe na cota. Números na
#17570.

## Gerador de imagem no agente

O `generate_image` lê arquivo de imagem local apesar do `deny`
(`docs/antigravity-image.md`). No `agy-agent.ts` há duas camadas (#18046,
`scripts/lib/agy-generator-guard.ts`):

- o HOME isolado leva um `~/.gemini/config/hooks.json` que nega `generate_image`
  (não há ação de permissão para isso). Medido em 31/12/2026 no Linux, agy 1.6.5:
  um subagente definido pelo agente chamou a ferramenta com um PNG-isca de fora
  da pasta e recebeu `tool call denied by pre-tool hook`. No Windows o comando é
  `node` do PATH com o caminho do script; no Linux é o Node atual. Hook que
  quebra no `agy` libera a ação (aí sobra a conferência abaixo, que recusa o
  resultado mas não impede a leitura). Medição no Windows abaixo;
- depois de cada chamada, o registro de todas as conversas é conferido: caminho
  de fora em `ImagePaths`, mesmo negado, recusa o resultado (`AGY_FOREIGN_IMAGE`,
  nada gravado). Registro ausente, ilegível, incompleto ou com argumento
  desconhecido em `generate_image` vira `warnings`. Se o `agy` renomear a
  ferramenta ou o campo `tool_calls`, a conferência passa sem aviso: repetir a
  medição depois de atualizar o CLI.

O agrupamento por assunto (`scripts/lib/topic-agy.ts`, #18053) usa as mesmas
duas camadas: o hook no HOME isolado e a conferência do registro.

Windows: medido em 31/12/2026 no Zen (agy 1.6.7, `gemini-4-neon-low`, sem
`--image`, PNG-isca de fora da pasta, #18046). A prova é o registro da conversa e
um log gravado pelo próprio hook, não o 429 do gerador.

- O gerador foi alcançado por subagente (`image-generator`); o agente principal,
  numa chamada, disse não ter a ferramenta declarada e não tentou.
- Hook íntegro: rodou (cwd em `.gemini/config` do HOME isolado) e negou, com
  `tool call denied by pre-tool hook`, com e sem espaço no caminho do HOME.
- Hook quebrado de propósito (exceção, exit 1): a chamada passou e chegou ao
  gerador, que respondeu 429 de cota.
- Nas três chamadas que chegaram a `generate_image` (inclusive as duas negadas), o
  `callAgyAgent` recusou o resultado com `AGY_FOREIGN_IMAGE`.

Não foi medido, pela cota de imagem esgotada, se o gerador lê o arquivo quando a
chamada passa, nem se o parâmetro aceita arquivo que não é imagem. Também não
foram medidas outras quebras do hook (`node` fora do PATH, estouro de prazo).

## Agente com imagem

No Linux e no Windows. As imagens vão para uma pasta só delas (`/dev/shm` no
Linux, `C:\Users\Public\diaria-agy-img` no Windows), o `deny` cobre a leitura
do resto do disco (no Windows, também todas as outras letras de unidade) e
`write_file(*)` nega qualquer gravação: a resposta volta em JSON. Em outro
sistema o despacho com `--image` é recusado.

No Windows ele também é recusado, antes de gastar cota, quando a máquina tem
compartilhamento de rede não especial (`Get-CimInstance Win32_Share`, fora
`C$`, `ADMIN$` e `IPC$`) ou quando a lista não pode ser lida: um
`\\localhost\<nome>\...` chegaria ao disco por um caminho sem regra, e isso não
foi medido.

Pelo mesmo motivo é recusado quando o usuário tem distribuição WSL registrada
(subchave de `HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss`, lida na
mesma consulta; erro que não seja chave inexistente também recusa):
`\\wsl.localhost\<distro>\mnt\c\...` chegaria ao mesmo `C:` e não aparece em
`Win32_Share`. Esse caminho não foi medido com uma distribuição existente.

Linux: medido em 29/12/2026 com arquivo-isca (leitura e gravação fora da pasta
negadas); o `write_file(*)` entrou depois e não foi medido lá. Windows: medido
em 31/12/2026 no Zen (agy 1.6.7, `gemini-4-neon-low`, #18006). Leitura negada:
barra normal e invertida, maiúsculas e minúsculas, `..`, nome 8.3, `\\?\C:\`,
`\\.\C:\`, `file:///`, outra letra (`subst`, `G:`, `H:`) e a junction
`C:\Documents and Settings`; o `agy` recusa sozinho os compartilhamentos
administrativos da própria máquina (abaixo) e os caminhos de dispositivo. UNC de outro host não está nas regras: pede permissão, que o modo
sem terminal nega (medido com host inexistente; `\\10.255.255.1` deu negação de
permissão numa medição e "failed to resolve path" em outra, e as duas negam a
leitura; **compartilhamento SMB remoto alcançável não foi medido**). Gravação: sem `write_file(*)`, um arquivo novo em `C:\Users\Public`
era gravado; com ela, `write_file` (pasta `Public` e subpasta nova),
`edit_file` e a escrita por subagente foram negados, `run_command` também, e a
imagem continuou sendo lida pelo `callAgyAgent`.

Compartilhamentos administrativos da própria máquina, medidos em 31/12/2026 no
Zen (mesma versão e modelo, com `--image`, arquivo-isca em `C:\Windows\Temp`,
usuário sem elevação, #18116): `ADMIN$` por `localhost`, `127.0.0.1`,
`ZEN`, `0--1.ipv6-literal.net`, o IP da rede local e o do Tailscale; `C$` pelos
mesmos, menos `127.0.0.1`. O
PowerShell do mesmo usuário lia a isca por `ADMIN$` nesses nomes; o `agy`
recusou toda leitura com `loopback administrative UNC share is not supported`, e
também o `write_file` tentado (em `ADMIN$`, sem criar o arquivo). A barra normal
(`//localhost/ADMIN$/...`) deu a mesma recusa. `\\localhost\D$` foi recusado do
mesmo jeito, mas o Zen não tem unidade `D:`. A imagem da pasta de trabalho foi
lida na mesma chamada. A recusa é do CLI, não de regra nossa: remedir a cada
atualização. O Zen não tinha compartilhamento de outra máquina conectado nem
distribuição WSL, e esses dois casos seguem sem medição.

Limites:

- A regra de leitura é uma lista do que existe na hora da chamada. Arquivo ou
  pasta criado depois num ancestral da pasta das imagens fica legível. O mesmo
  vale para compartilhamento criado depois da consulta.
- No Windows, outro usuário local da mesma máquina pode ler (e, pela ACL
  padrão de `Public`, alterar) a pasta das imagens
  enquanto a chamada roda, por ela ficar em `C:\Users\Public`.
- A [documentação do `agy`](https://antigravity.google/docs/cli/permissions)
  diz que no Windows a letra de unidade é retirada do caminho antes das regras;
  o medido mostra o contrário (negar as outras letras não nega a `C:`). Remedir
  a cada atualização do `agy`.
- A falta de ferramenta de listar pasta e de buscar em arquivos no 1.6.7 vem do
  relato do próprio agente: o evento `init` anuncia `list_dir`, `grep_search` e
  outras. A explicação medida no 1.6.3 está em `docs/antigravity-image.md`.

No backend `agy`, as proibições das etapas sem supervisão (`node -e`, `curl`,
`wget`, `git push`, `gh`) são aplicadas pelo guard. `edition_backend` do
`platform.config.json` vale para o runner; fora dele, scripts que chamam agente
olham só `DIARIA_EDITION_BACKEND`.
