# Evidência do gate de eval — PR #14532

A run 46533600137 falhou porque o diff alterou o corpo de
`.claude/agents/writer-destaque.md` sem resultado de eval registrado
(label `agent-eval:passed` ausente). Nenhuma alteração no gate foi necessária.

Avaliação executada em 01/12/2026 sobre o candidato
`e7e600038f9f4903522df717fdde0ee19669d925`, com baseline `origin/master`
resolvido em `7cee237525def7f6cae93465563384ec06cbe91f`:

```sh
npx tsx scripts/run-agent-eval-for-pr.ts --pr 14532 --live --check-timeout-sec 1
npm run test:file -- test/check-agent-eval-required.test.ts test/stitch-newsletter.test.ts
```

(2º comando atualizado no #17865; na época rodou por `node --import tsx --test`.)

Os 141 testes passaram. O replay executou três repetições por lado nas
edições 261127, 261130 e 261201; o relatório abaixo foi registrado em
`data/reports/agent-eval/pr-14532.md`, publicado pelo harness na PR e a
label foi aplicada. O comando retornou 1 somente porque a confirmação do
novo CI não chegou dentro do limite de um segundo, após solicitar rerun.
Não se aguardou CI nem review. Os resultados inconclusivos abaixo não
constituem prova de ausência de regressões.

---

# Eval de regressão de prompt — PR #14532

PR: https://github.com/vjpixel/diaria-studio/pull/14532
Título: Remover Aprofunde dos destaques da newsletter
Modo: LIVE (agent real rodou, custo real)

**Este selo NÃO significa "sem regressão" — significa "o eval rodou e foi registrado". Ver vereditos por grader abaixo.**
0 regressão(ões) / 0 melhoria(s) / 12 inconclusive/unchanged encontrada(s).

## Agents que dispararam o eval

- **writer-destaque** — corpo do agent mudou (fora do frontmatter)

## writer-destaque

baseline_ref=origin/master repetitions=3 dry_run=false

### edição 261127

- banned-lexicon: **unchanged**
- carousel-text-overflow: **inconclusive**
- newsletter-lint-gate-blocking: **unchanged**
- title-length-52-chars: **inconclusive**
- custo: baseline=415460 candidato=495471 delta=+80011 tokens

### edição 261130

- banned-lexicon: **unchanged**
- carousel-text-overflow: **inconclusive**
- newsletter-lint-gate-blocking: **unchanged**
- title-length-52-chars: **inconclusive**
- custo: baseline=371495 candidato=366583 delta=-4912 tokens

### edição 261201

- banned-lexicon: **unchanged**
- carousel-text-overflow: **inconclusive**
- newsletter-lint-gate-blocking: **unchanged**
- title-length-52-chars: **inconclusive**
- custo: baseline=418376 candidato=575835 delta=+157459 tokens

## Grader anti-fabricação de MCP

não aplicável hoje — nenhum dos agents triados (`writer-destaque`, `social-writer`) declara ferramenta `mcp__*` no frontmatter `tools:` (conferido no conteúdo real, não hardcoded). Sem chamada de MCP, não há o que um grader anti-fabricação verificasse. TODO se isso mudar.

_Warning-only (#8144) — este relatório não bloqueia merge sozinho. Registrado em data/reports/index.jsonl (kind "agent-eval")._