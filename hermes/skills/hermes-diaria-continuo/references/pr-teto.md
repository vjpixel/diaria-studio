# PR recusada pelo teto de PRs abertas (#16838)

O worker não usa o escape hatch: confirma o push, comenta na issue a frase
`PR pendente por teto` com a branch e o motivo, e para.

No tick seguinte, antes de reivindicar issue nova:

```bash
gh issue list --state open --search '"PR pendente por teto" in:comments' \
  --json number --jq '.[].number'
```

A que `check-continuo-coherence.ts --issue N` devolver com `exit 4` (branch
enviada sem PR) é a próxima: retomar a branch e abrir a PR (SKILL.md, seção 4,
passo 0).

O comentário leva a branch e o motivo. PR do contínuo aberta há 4h+ com
`reject` ou CI vermelho, e parada há 2h, é fechada pelo resolvedor.
