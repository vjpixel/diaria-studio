# Aulas do Delegue ao Claude: atualizar os artefatos

Dois artefatos acompanham cada aula: a página de inscritos e o ranking de
anúncios. Os scripts que os alimentam vivem em
`scripts/aula-delegue/` (#15346); a lógica pura está em
`scripts/lib/aula-delegue.ts`.

## Um comando

Da raiz do diaria-studio (a `KIT_CURSOS_API_KEY` vem do `.env`; `doppler run --`
só se esta máquina não a tiver):

```
npx tsx scripts/aula-delegue/atualizar.ts
```

Gera, em `data/aula-delegue/` (fora do git):

| Arquivo | Conteúdo | Vai para |
|---|---|---|
| `inscritos.html` | página completa de inscritos, com dado pessoal | artefato de inscritos da aula (republicar o HTML inteiro) |
| `ads.json` | anúncios, insights, posicionamentos e inscrições pagas no Kit | entrada do ranking |
| `ranking.txt` | linhas `<tr>` por grupo, `<dl>` por anúncio e totais | artefato do ranking (colar nas seções correspondentes) |

`--so inscritos` ou `--so anuncios` roda só uma parte. Tudo é leitura: nada
pausa anúncio nem muda orçamento.

## Uma aula por vez (#16356, #16346)

O form 10285964 recebe a aula de 17/12 e a de 14/01. O que separa é o campo
personalizado `aula`: `2027-01-14` na de 14/01, sem valor (`sem-campo`) na de
17/12. O campo guarda só o último valor, então quem se inscreveu nas duas
aparece só na de 14/01.

A turma padrão (lista, task, Studio e ranking) é a da próxima aula pelos
produtos `inscricao_kit` do form em `data/anuncios/produtos.json`;
`--turma sem-campo|AAAA-MM-DD` (ou `?turma=` no Studio) escolhe outra. Os
arquivos de `sem-campo` são os sem sufixo; os das outras turmas levam
`-AAAA-MM-DD` (`inscritos-2027-01-14.json`, `grupo-whatsapp-2027-01-14.json`,
`ads-2027-01-14.json`).

Depois do dia da aula, a lista gravada dela não é buscada de novo: a contagem
histórica de 17/12 é o snapshot de dezembro, que uma nova busca reduziria.

- Lista por turma: `npx tsx scripts/list-kit-cursos-inscritos.ts --turma 2027-01-14`
  (ou `--turma sem-campo`). A saída traz `por_turma` com o form inteiro.
- Contagem por UTM: `npx tsx scripts/count-subscriptions-by-utm.ts --turma 2027-01-14`.
- Painel de anúncios: um produto por aula em `data/anuncios/produtos.json`, cada um
  com `kit.turma` (`sem-campo` e `2027-01-14`), início, fim e prefixo de campanha.
- Envio e lembrete: nenhum script deste repo envia para esse form. Envio feito
  no Kit para uma aula não pode usar o form inteiro como público: filtre pelo
  campo `aula` (tag ou segmento).

## Inscritos: sozinho, no terminal e no Studio (#15447, #15438)

A lista de inscritos não depende mais de rodar o script à mão:

- **Agendado:** as tasks `Diaria-Aula-Inscritos` (08:10) e
  `Diaria-Aula-Inscritos-Noite` (20:10) rodam `inscritos.ts --agendado` no
  `300` até o `teste.fim` do produto da aula em `data/anuncios/produtos.json`
  (depois disso a rodada não chama o Kit). Registro, arme e retirada em
  `docs/scheduled-tasks-registry.md`.
- **Terminal:** `npm run inscritos` (a `KIT_CURSOS_API_KEY` vem do `.env`;
  `doppler run --` só é preciso se o `.env` desta máquina estiver sem ela).
- **Studio:** `/painel/anuncios/inscritos` mostra a última lista salva sem
  chamar o Kit; "Atualizar agora" busca ao vivo, com cache de 5 minutos e
  uma atualização por vez. O checkbox "No grupo" de cada inscrito grava
  `data/aula-delegue/grupo-whatsapp.json`.

Toda atualização grava, em `data/aula-delegue/`, `inscritos.json` (o
snapshot do Studio), `inscritos.html` e `inscritos-status.json` (hora da
última tentativa, do último dado bom e o erro, se houve). Falha não apaga a
última lista boa: o erro vai para o status, para o banner da página e para o
`data/run-log.jsonl`.

## Arquivos de dados (fora do git)

- `data/aula-delegue/grupo-whatsapp.json` (obrigatório para a página de
  inscritos): quem entrou no grupo de avisos do WhatsApp, no formato
  `{ "<id do inscrito no Kit>": true }`. Exemplo fictício em
  `scripts/aula-delegue/grupo-whatsapp.example.json`. É montado à mão a
  partir dos prints da comunidade. Sem ele, o script para; `--sem-grupo`
  gera a página com todo mundo fora do grupo.
- `data/aula-delegue/rotulos-anuncios.json` (opcional): rótulo curto de cada
  anúncio no ranking, `{ "<id do anúncio>": "AD41 · Pare de repetir" }`. Sem
  rótulo, vale o nome do anúncio no Meta.

## Config

`platform.config.json`:

- `kit_cursos.utm_forms`: o form da aula no Kit dos cursos (10285964). Outro
  form: `--form ID` no `inscritos.ts`.
- `aula_delegue.campanhas`: campanhas Meta do ranking, por turma. Outras: `--campanhas A,B`
  no `ads-coleta.ts`.
- `aula_delegue.conversao_meta`: `action_type` da inscrição no Meta
  (`--conversao`).
- `aula_delegue.fora_do_principal`: anúncios fora do total "principal" (o post
  de engajamento; `--fora-do-principal` no `ads-calc.ts`).

A equipe (ids do Kit fora da contagem de inscrição paga) vem da linha
`EQUIPE = {...}` de `fluxo-criativo/scripts/delegue-ao-claude/relatorio_quiz.py`,
procurado no clone irmão do diaria-studio. Em outro lugar: `--equipe PATH`;
sem equipe: `--sem-equipe`.

## Scripts avulsos

| Script | Faz | Escreve no Meta? |
|---|---|---|
| `inscritos.ts [--agendado]` | lê o form no Kit (`fetchKitCursosInscritos`, o mesmo de `list-kit-cursos-inscritos.ts`), grava o snapshot do Studio e monta a página | não |
| `ads-coleta.ts` | lê anúncios, insights e inscrições pagas | não |
| `ads-calc.ts` | ranqueia: Poisson 85% no custo por inscrição, Wilson 85% no CTR, cortes de R$ 5, R$ 10 e R$ 25 | não |
| `orcamento.ts --adset ID [--centavos N] [--aplicar]` | lê o `daily_budget`; com `--aplicar`, grava o novo e relê | só com `--aplicar` |
| `pausar.ts --ad ID [--aplicar]` | mostra o ad set do anúncio; com `--aplicar`, pausa e relê | só com `--aplicar` |

`orcamento.ts` e `pausar.ts` mexem em campanha ao vivo: sem `--aplicar` são
dry-run.
