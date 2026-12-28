---
name: diaria-manual-bolso
description: Rotina mensal do Manual de Bolso e da Hora Prática (#14545) — produz o guia do tema do mês, publica atrás do gate de apoio R$ 25+, posta no apoia.se, avisa por e-mail Kit, convida o Núcleo e grava os boxes das duas recompensas. Gate único antes de publicar. Standalone, não encadeia; requer a máquina do editor. Uso — `/diaria-manual-bolso [AAMM] [--skip pagina,email,apoiase,hora-pratica,box] [--dry-run]`.
---

# /diaria-manual-bolso

O **Manual de Bolso** (guia mensal com prompts, fluxos e modelos) é a
recompensa de Conselho (R$ 25) e Núcleo (R$ 50); a **Hora Prática** (oficina
ao vivo de 1h por mês) é do Núcleo. Os dois estrearam em 01/12/2026, feitos à
mão (#14545); esta skill é a rotina mensal. O tema do mês sai da votação de
Conselho e Núcleo (`/diaria-voto-tema`; a troca dela do Artigo Especial para o
tema do mês está em andamento na #14533), ou do editor quando não há votação.

## Classificação de execução

`windows` → **Develop**, nunca Overnight (mesma regra de
`/diaria-mensal-apoiadores`, #5751). O post no apoia.se exige Claude in Chrome
com o editor logado, a produção do guia e a Hora Prática dependem dele. Sem
navegador, a skill só fecha de ponta a ponta com `--skip apoiase`.

## Decisões já tomadas (não reabrir)

| Pergunta | Decisão |
|---|---|
| Onde o guia fica | **Atrás do gate de apoio R$ 25+, no molde da Retrospectiva** (editor, 01/12/2026, #14545), não mais PDF no Drive com "qualquer pessoa com o link". URL: `https://retrospectiva.diar.ia.br/manual-de-bolso/{AAMM}` (HTML) e `.../{AAMM}.pdf`. AAMM = mês de ENTREGA (`2612` = dezembro de 2026). |
| Mecanismo do gate | O MESMO da Retrospectiva: Worker `workers/retrospectiva`, allowlist de e-mails no KV `ALLOWLIST`, fail-closed (`gate-apoio.ts`). Chave própria `emails-manual-de-bolso` (Conselho + Núcleo), porque a da Retrospectiva (`emails`) é Clube+ e entregaria o guia a quem paga R$ 10. Paths/chaves: `scripts/lib/shared/manual-de-bolso.ts`. |
| Quem lê | `MANUAL_DE_BOLSO_NIVEIS` (`scripts/lib/shared/manual-de-bolso.ts`) = `mantenedor`/`patrono`. E-mails de `apoio_gate_editor_emails` entram sempre (o editor confere a página). |
| Post apoia.se | **Restrito a R$ 25+** (`Quem pode ver?` = `25`). Chamada curta, URL do guia no `Link externo`, nunca o guia inteiro. Fluxo em `context/publishers/apoia-se.md` §"Manual de Bolso". |
| E-mail | Kit, audiência por **TAG** (`kit_manual_de_bolso.audience_tag`), nunca segmento (#6126: filtro não resolvido = base inteira). Sempre rascunho; test send e disparo pelo editor no painel. |
| Hora Prática | Só o Núcleo (`patrono`), tag `kit_manual_de_bolso.hora_pratica_audience_tag`. |

**O que a issue NÃO decidiu e a skill pergunta no gate (Passo 4):** formato e
texto do e-mail do guia; canal do convite da Hora Prática (e-mail Kit ao
Núcleo, post no apoia.se restrito a `50`, ou os dois); data, horário e link da
sala da Hora Prática. Nunca escolher sozinho.

## Argumentos

- `AAMM` — mês de entrega. **Sem data explícita**: assumir o mês corrente
  (BRT) e imprimir o banner `Mês não informado — assumindo {AAMM}. Passe AAMM
  explicitamente para outro mês.` (#5321; nunca parar pra confirmar a data).
- `--skip pagina,email,apoiase,hora-pratica,box` — pula canal(is). Token
  desconhecido é erro, nunca "não pulou nada".
- `--dry-run` — roda preflight, produz/mostra tudo no gate e **para no gate**.

## Pré-requisitos

1. `CLOUDFLARE_ACCOUNT_ID`/`CLOUDFLARE_WORKERS_TOKEN` (página e allowlist),
   `KIT_API_KEY` (e-mail), credenciais da apoia.se (allowlist, via
   `buildApoiosData`).
2. O Worker `retrospectiva` com a rota `/manual-de-bolso/` no ar (sai no
   deploy automático do merge da #14545, `deploy-retrospectiva.yml`).
3. Python e o `gerar.py` da pasta do curso (fora deste repo e sem caminho
   versionado; o editor indica o caminho a cada execução, e o resumo do
   Passo 9 o registra).

## Passo 0 — preflight

1. **Banner de data** (acima). O diretório do mês só é criado no fim do
   Passo 1, quando o tema dá o slug.
2. **Navegador:** `npx tsx scripts/lib/browser-capability.ts`.
   `unavailable`/`unknown` sem `--skip apoiase` → halt banner:
   ```
   npx tsx scripts/render-halt-banner.ts \
     --stage "diaria-manual-bolso — Passo 0" \
     --reason "sem navegador utilizável nesta máquina" \
     --action "rode na máquina do editor (Claude in Chrome logado), ou passe --skip apoiase"
   ```
   Aguardar resposta explícita (#738/#3938).
3. **O que já existe do mês:** pasta `data/manual-de-bolso/{AAMM}-*`
   (md/html/PDF), estado do Kit em `data/manual-de-bolso/_state/{AAMM}.json`
   (rascunhos já criados por público) e o guia no KV, conferido direto na
   chave (como o `/diaria-mensal-apoiadores` faz com `article:{AAMM}`):
   `npx tsx scripts/publish-manual-de-bolso.ts --aamm {AAMM} --check` (exit 0 =
   `manual-de-bolso:{AAMM}` e `:pdf` presentes; exit 1 = falta o Passo 5.2).
   Mês só com link (#15910, sem PDF no KV): acrescentar `--sem-pdf`, que confere
   só o HTML; sem a flag o `--check` dá falso "falta o Passo 5.2" por causa do
   `:pdf` ausente de propósito (#15932).
   A allowlist é conferida à parte: pedir o link no form da página com um e-mail
   de `apoio_gate_editor_emails`. A resposta na tela é sempre a mesma; se o
   e-mail não chega, a causa mais provável é allowlist ainda não publicada
   (Passo 5.1), mesmo com o guia no KV.
4. **Mural do apoia.se ANTES de criar post** (`Posts no Mural`): se já há post
   do Manual de Bolso do mês (o de dezembro foi feito à mão), o Passo 7
   **edita** aquele, nunca cria outro.

## Passo 1 — tema do mês

Critério: a votação do mês é a de **ciclo == AAMM**, com o resultado em
`data/artigo-especial/votacao/{AAMM}/result.json` (gravado por
`voto-tema-close.ts`; os paths seguem com o nome antigo). Existe → é o tema.
Votação do ciclo ainda aberta → `npx tsx scripts/voto-tema-stats.ts --ciclo
{AAMM}` e levar o placar parcial ao gate. Em qualquer dúvida (outro ciclo
recente, empate, resultado que não parece tema de guia), o editor confirma o
tema no gate do Passo 4.

**Sem votação registrada para o mês: o editor informa o tema** (pergunta
legítima, critério 4 de "Perguntar é exceção": sem tema não há guia). Registrar
no resumo de onde o tema veio (votação {AAMM} ou "informado pelo editor").

Com o tema definido, criar a pasta do mês `data/manual-de-bolso/{AAMM}-{slug}/`
(slug curto do tema; o de dezembro é `2612-guia-de-prompts`). O tema de cada
mês fica registrado pelo nome dessa pasta.

## Passo 2 — produção do guia

O guia é escrito com o editor nesta sessão; a fonte é o **markdown**
(`{slug}.md` na pasta do mês), no padrão do primeiro guia
(`data/manual-de-bolso/2612-guia-de-prompts/guia-de-prompts.md`): o que é,
como usar, prompts/fluxos/modelos prontos para copiar, exemplos com resultado
real (dizer qual modelo, quando e com que configuração saiu cada resposta) e
checklist. Texto ao leitor passa pelo **humanizador** antes do gate.

**Selo "Plano gratuito" (#14538).** Regra e formato:
`context/selo-plano-gratuito.md` §"Manual de Bolso: formato no guia".

- **Topo do guia** (antes da primeira seção `##`): `Plano gratuito: sim` ou,
  no lugar de "não", os planos que a fonte nomeia, em ordem de preço
  (`Planos: Pro e Max`, `Plano: Enterprise`; #15501, o mesmo formato do
  Claude em Dia e do Atualiza AI), dizendo se o guia inteiro roda no plano
  gratuito da ferramenta. A linha `Plano gratuito: não` é recusada pelo lint. **Só quando o guia usa uma única ferramenta e a frase da fonte
  cobre todos os passos**; guia com várias ferramentas, ou com passo que a
  frase não cobre, fica sem selo no topo e leva selo por passo.
- **Cada passo que pede recurso pago**: o selo do passo numa linha própria e,
  quando houver caminho gratuito, a linha `Alternativa gratuita: {o que
  fazer}. Plano gratuito: sim`.
- Cada selo leva o link da página oficial do fabricante e, entre aspas, a
  frase **literal** dessa página que o sustenta, numa linha `Fonte:` logo
  abaixo (ou na linha do selo, depois do link). Ler a página antes de
  escrever; nunca supor ("é recurso novo, deve ser pago") nem resumir a frase.
- **A fonte é do fabricante da ferramenta DAQUELE passo (#14679 item 4).** O
  lint aceita a página oficial de qualquer fabricante da lista: um selo do
  Gemini com fonte em `claude.com` passa nele. Essa conferência é humana,
  feita por quem escreve e de novo no gate do Passo 4.
- **Qualquer afirmação sobre plano gratuito vai no formato do selo**, nunca
  em paráfrase no texto corrido ("funciona no gratuito", "só no Pro"): o gate
  não vê a paráfrase. Sem fonte, a afirmação sai do guia.
- **Sem fonte oficial que confirme: sem selo** (no topo e no passo). A
  ausência não quer dizer "não". O guia sem selo no topo só gera aviso.
- Conferir o `.md` antes de gerar o HTML/PDF:
  `npx tsx scripts/check-plano-gratuito-selo.ts --file data/manual-de-bolso/{AAMM}-{slug}/{slug}.md`
  (exit 1 = selo sem link oficial, sem trecho, com trecho na direção errada
  ou que não está na página; corrigir ou tirar o selo). O mesmo lint é o gate
  do Passo 5.2.

Geração (como foi o de dezembro):

1. **Automático:** `python {pasta do curso}/gerar.py` com o `.md` do mês gera
   o `.html` (A4, tipografia Georgia/Geist e teal `#00A0A0` da marca) e o
   `.pdf` na pasta do mês. Conferir que saiu **exatamente 1 `.html` e 1
   `.pdf`** (o publisher do Passo 5 recusa outra coisa).
2. **Manual (ainda):** o cabeçalho e o rodapé do `gerar.py` são os do curso;
   no de dezembro foram trocados pelos da diar.ia.br com um script ad-hoc, que
   não ficou no repo. Até virar parâmetro do `gerar.py` ou script versionado,
   a troca é feita à mão (ou por script de sessão) e conferida no PDF antes do
   gate. O HTML precisa manter `</body>`: o Worker injeta ali o link do PDF.
3. Abrir o PDF e o HTML e conferir página a página (quebras, blocos de prompt
   cortados, cabeçalho/rodapé).

## Passo 3 — textos de divulgação (agente)

Na pasta do mês, `divulgacao/`:

- `apoiase.md` — título na 1ª linha + 2 parágrafos curtos de CHAMADA para
  quem já apoia (o que o guia resolve, sem CTA de conversão). A URL vai no
  `Link externo`, nunca no corpo.
- `email-guia.html` — aviso aos apoiadores R$ 25+. **Formato decidido no gate**
  (ex.: chamada curta com link; ou chamada + sumário do guia). Sempre leva a
  URL do guia; nunca anexa o PDF (anexo vazaria o guia para fora do gate).
- `convite-hora-pratica.md`/`.html` — convite ao Núcleo com data, horário,
  link da sala e o tema (o mesmo do guia). Só se o editor já informou os
  dados; senão o gate pergunta.

Passada do humanizador em todos. Sem seta `→`/`←` em copy ao leitor.

### Passo 3b — boxes das recompensas (canal `box`, #16279)

Pulado com `--skip box`. Cada recompensa do mês vira um box para quem ainda
não apoia (regra: `context/snippets/README.md` §"Boxes de recompensa de
apoio"). Escrever `--tema`, `--leva` (uma frase sobre o que a pessoa leva) e
`--hora-leva`, passar os três pelo **humanizador** e pelo `mcp__clarice__correct_text`
(Clarice fora do ar: halt banner, #738) e só então gerar a prévia:

```bash
npx tsx scripts/update-recompensa-box.ts --aamm {AAMM} --tema '{tema}' \
  --leva '{o que a pessoa leva com o guia}' \
  --hora-data {AAAA-MM-DD} --hora {19h} --hora-leva '{o que a pessoa leva da oficina}' \
  --dry-run
```

Sem data da Hora Prática, omitir as três flags `--hora*`: o box dela não é
gerado e o Passo 9 avisa. Destino padrão: diar.ia.br
(`--destino-manual`/`--destino-hora` = `diaria`, `clarice` ou `ambos`). O link
é sempre o do apoia.se (UTM por canal), nunca o guia nem a sala.

## Passo 4 — gate humano único

Critério 1 de "Perguntar é exceção": o post no apoia.se publica **na hora**
para terceiros. Um `AskUserQuestion` só, com tudo junto:

```
📘 Manual de Bolso de {mês} — tema: {tema} ({votação {ciclo} | informado pelo editor})
Guia: {pasta}/{arquivo}.pdf + .html ({N} páginas) — URL: https://retrospectiva.diar.ia.br/manual-de-bolso/{AAMM}
Plano gratuito (topo): {sim | Planos: … | sem selo, sem fonte oficial} — {N} alternativa(s) gratuita(s) nos passos — gate do selo: {ok | recusado: …} — fonte de cada selo é do fabricante do passo: {conferido | divergente: …}
Página (Passo 5): {guia no KV | vai publicar} — allowlist R$ 25+: {N} e-mails (dry-run do Passo 5.1; o diff contra o KV só sai no --push)

E-mail do guia (Kit, tag {audience_tag}, rascunho):
  formato? {opções propostas}   assunto: {…}   corpo: divulgacao/email-guia.html

Apoia.se (R$ 25+, {criar | editar post existente}; aprovado, o editor dá o clique final no Passo 7):
{apoiase.md}

Hora Prática ({data} {hora}, sala {link | faltando}) — convite ao Núcleo por:
  {e-mail Kit (tag {hora_pratica_audience_tag}) | post apoia.se R$ 50+ | os dois}
{convite}

Boxes das recompensas (Passo 3b), com destino e validade:
{saída do dry-run: cada arquivo, texto, audiencia: e expires:}
Diária, slot 1: {dias do pin | sem dia} — datas puladas (slot já de outra
caixa): {datas e motivo | nenhuma} — Clarice News: segue o produto de
monthly_produto_box{, trocar pelo box de recompensa? | destino não inclui}

Defaults assumidos: {banner}
Aprovar? sim / ajustar {canal} / abortar
```

`AskUserQuestion` falhando → halt banner (#3938), nunca prosseguir sem
resposta. **`--dry-run` para aqui.**

## Passo 5 — página atrás do gate (canal `pagina`)

Pulado com `--skip pagina`.

1. **Allowlist R$ 25+** (o gate web não lê tag do Kit):
   ```bash
   npx tsx scripts/build-apoiador-allowlist.ts --manual-de-bolso            # dry-run (rodar já no Passo 4): só conta, sem diff
   npx tsx scripts/build-apoiador-allowlist.ts --manual-de-bolso --push     # lê a chave atual, imprime o diff e grava
   ```
   Mesmos guards da Retrospectiva: dado faltando ou falha transiente recusam
   o push (`--allow-partial` só por decisão do editor), queda >30% recusa
   (`--force-blast-radius`), e zero apoiadores também recusa (no 1º push a
   chave não existe e o blast radius não teria contra o que comparar). Rodar
   a cada mês: quem desceu do Conselho perde o acesso.
2. **Guia no KV** (só KV, sem deploy):
   ```bash
   npx tsx scripts/publish-manual-de-bolso.ts --aamm {AAMM} --dir data/manual-de-bolso/{AAMM}-{slug}          # dry-run
   npx tsx scripts/publish-manual-de-bolso.ts --aamm {AAMM} --dir data/manual-de-bolso/{AAMM}-{slug} --push
   ```
   Grava `manual-de-bolso:{AAMM}` (HTML) e `manual-de-bolso:{AAMM}:pdf`
   (base64) no KV `ARTICLES` e confere por releitura (exit 1 se divergir).
   Antes de gravar, no dry-run e no `--push`, roda o gate do selo de plano
   gratuito (#14538) sobre o `.md` da pasta (no máximo 1): busca a página de
   cada fonte e recusa com exit 2, sem tocar o KV, selo sem fonte, fonte que
   não abre (com a URL e o motivo), trecho que não está na página ou HTML
   cujos selos (sequência sim/não) não batem com os do `.md` (selo escrito à
   mão no HTML). Recusa → corrigir o `.md`, gerar o HTML/PDF de novo e voltar
   ao gate do Passo 4. Rodar o dry-run já no Passo 4 para o gate mostrar o
   resultado.
3. **Guia novo na página do apoiador (#16286):** acrescentar `{AAMM}` em
   `MANUAL_DE_BOLSO_PUBLICADOS` e o título em `MANUAL_DE_BOLSO_TITULOS`
   (`scripts/lib/shared/manual-de-bolso.ts`), por PR; o deploy sai no merge. O
   `--push` e o `--check` avisam enquanto faltar. Não bloqueia os passos seguintes.
4. **Conferir de fora:** sem token → form de entrada; pedir o link nele
   com um e-mail de `apoio_gate_editor_emails` e abrir o que chegar (vale 30
   dias) → o guia, com "Baixar o guia em PDF" no fim; o `.pdf` abre. Página que
   não abre **bloqueia os Passos 6-8** (todos levam até ela). O `?email=` está
   desligado e não abre nada (#16508).

## Passo 6 — e-mail do guia (canal `email`, Kit)

Pulado com `--skip email`.

```bash
npx tsx scripts/sync-apoio-nivel-kit.ts --push                                    # apoia.se → apoio_nivel (se ainda não rodou no mês)
npx tsx scripts/sync-apoio-manual-de-bolso-tag-kit.ts --publico guia              # dry-run
npx tsx scripts/sync-apoio-manual-de-bolso-tag-kit.ts --publico guia --push
npx tsx scripts/apoio-gate-tokens.ts                                              # dry-run (#14576)
npx tsx scripts/apoio-gate-tokens.ts --push                                       # token do link mágico: KV + custom field apoio_token
npx tsx scripts/publish-manual-de-bolso-kit.ts --aamm {AAMM} --publico guia \
  --assunto '{assunto aprovado}' --corpo data/manual-de-bolso/{AAMM}-{slug}/divulgacao/email-guia.html          # dry-run
npx tsx scripts/publish-manual-de-bolso-kit.ts --aamm {AAMM} --publico guia \
  --assunto '{assunto aprovado}' --corpo data/manual-de-bolso/{AAMM}-{slug}/divulgacao/email-guia.html --push
```

Link mágico (#14576): o publisher reescreve todo link do corpo para
`retrospectiva.diar.ia.br/manual-de-bolso/…` (ou `/AAMM`) com
`?t={{ subscriber.apoio_token }}`, no lugar de `?email=` ou de URL seca. O
`apoio-gate-tokens.ts --push` antes dele preenche esse campo para quem entrou
no nível desde o último mês; sem ele, o link sai com o token vazio e cai no form.

Trava do guia (#15907): o `--push` lê o KV e recusa (exit 2) criar o rascunho se
`manual-de-bolso:{AAMM}` ou `:pdf` faltarem, com o Passo 5.2 como saída; mês só
com link (#15910): publicar o Passo 5.2 com `--sem-pdf` e acrescentar `--sem-pdf`
ao `--push` do publisher do Kit aqui e no Passo 8; a trava confere só o HTML.
Sem a flag num mês só com link, o `--push` recusa por falta do `:pdf`. Vale para
os dois públicos (guia e Hora Prática), que levam à mesma página.

O publisher resolve a tag por nome (nunca cria), recusa tag vazia, cria
**rascunho** `public: false` e relê o `subscriber_filter` (audiência não
confirmada = exit 1, conferir no painel antes de qualquer envio). Rascunho já
registrado para o público recusa um 2º sem `--force`. Test send e
Send/Schedule: o editor, no painel do Kit. O sync na 1ª vez cria a tag.

## Passo 7 — apoia.se (Claude in Chrome, top-level)

Pulado com `--skip apoiase`. Seguir `context/publishers/apoia-se.md`
§"Manual de Bolso": `Posts no Mural` → criar (ou editar o do mês);
`Quem pode ver?` = `25`; `Link externo` = URL do guia. Clique final do editor.
Registrar a URL estável do post no resumo (Passo 9). Falha aqui não derruba os
outros canais.

## Passo 8 — convite da Hora Prática (canal `hora-pratica`)

Pulado com `--skip hora-pratica`. Pelo canal escolhido no gate:

- **E-mail ao Núcleo:** a mesma sequência do Passo 6, dry-run → `--push` em
  cada script, com `--publico hora-pratica`:
  `sync-apoio-manual-de-bolso-tag-kit.ts --publico hora-pratica` (dry-run) e
  `--push`; depois `publish-manual-de-bolso-kit.ts --aamm {AAMM} --publico
  hora-pratica --assunto … --corpo …/divulgacao/convite-hora-pratica.html`
  (dry-run) e o mesmo com `--push`.
- **Post no apoia.se:** fluxo do Passo 7 com `Quem pode ver?` = `50`.

Agenda: a entrada no calendário do editor é manual (em 01/12/2026 o MCP
`cornelia` recusou a chave, HTTP 401); a skill só lembra no resumo.

## Passo 8b — gravar os boxes (canal `box`, #16279)

Pulado com `--skip box`. O mesmo comando do Passo 3b, com o texto aprovado no
gate e **sem** `--dry-run`. Grava os arquivos em `data/snippets/` e os dias do
slot 1 em `boxes_divulgacao_auto.scheduled_pins` do `platform.config.json`
(commit por PR, como os outros pins de box). Dia útil sim, dia útil não, do
dia 16 até o vencimento; `--no-pin` deixa sem pin, `--pin-de AAAA-MM-DD`
antecipa (e toma o slot 1 da Retrospectiva nesses dias). Data em que o slot 1
já é de outra caixa (agendada, ou fixada e não vencida) fica sem pin e sai
listada com o motivo. Recompensa que passa a ser só da Clarice News perde os
pins da diária; o arquivo antigo fica em `data/snippets/` e o script avisa para
movê-lo a `_arquivo/`. Recusa por texto do
mês já editado à mão: não passar `--force` sem o editor pedir.

Clarice News, só se o editor escolheu no gate: acrescentar em
`monthly_produto_box.schedule` uma entrada `{"snippet":
"manual-de-bolso-clarice.md" | "hora-pratica-clarice.md", "until":
"{AAAA-MM-DD}"}`. Sem escolha, o produto configurado continua.

## Passo 9 — resumo

**Primeiro, o aviso de recompensa sem box** (roda mesmo com `--skip box`):
`npx tsx scripts/update-recompensa-box.ts --check --aamm {AAMM}`. Exit 1 = há
recompensa sem box, ou pin de recompensa por cima de caixa fixada no slot 1:
copiar cada linha `AVISO:` para o resumo.

Imprimir: AAMM, tema e origem, arquivos do guia, URL da página (conferida),
allowlist (quantos e-mails), rascunhos Kit (ids, tag, membros), URL do post no
apoia.se, convite da Hora Prática (canal, data), premissas assumidas e o que
ficou manual (cabeçalho/rodapé do `gerar.py`, disparo no Kit, agenda).

## Casos de borda

- **Dezembro de 2026 (transição):** o guia saiu no Drive por link e no post
  `Manual-de-Bolso-de-dezembro:-guia-de-prompts-p2C5Cm7gL`. Para seguir a
  decisão, publicar o 2612 pelo Passo 5, **editar** esse post trocando o
  `Link externo` pela URL do gate e propor no gate desligar o
  compartilhamento por link do PDF no Drive (ação do editor no Drive).
- **Apoiador barrado na página:** conferir se o `--push` da allowlist rodou no
  mês e se a pessoa está em Conselho/Núcleo na apoia.se; e-mail diferente do
  cadastrado na apoia.se não passa (o gate é por e-mail).
- **PDF grande:** o KV guarda o base64 (~1,35× o PDF); o limite do valor no KV
  é 25 MiB, folgado para um guia de dezenas de páginas.

## Escopo explícito

Esta skill não publica nada sem o gate do Passo 4, não envia e-mail (só cria
rascunho) e não faz deploy de Worker. O conteúdo do guia é decisão editorial
do mês, feita com o editor.
