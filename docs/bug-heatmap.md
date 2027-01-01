# Bug Heatmap — diar.ia.br

**Gerado em**: 2027-01-01T17:55:26.232Z
**Total de bugs analisados**: 1001 (20 open)
**Regressions detectadas**: 4

## ASCII Heatmap

```
Stage              | Bugs (■ ≈ proporcional ao máximo)
----------------------------------------------------------------------
stage-0            | ······························ 0 (open 0)
stage-1            | ······························ 6 (open 0)
stage-2            | ······························ 1 (open 0)
stage-3            | ······························ 1 (open 0)
stage-4            | ······························ 5 (open 0)
stage-5            | ······························ 2 (open 0)
stage-6            | ······························ 0 (open 0)
stage-publish      | ······························ 0 (open 0)
stage-research     | ······························ 0 (open 0)
(unlabeled)        | ■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■ 986 (open 20)
```

## Tabela detalhada

| Stage | Total | Open | Closed | MTTR | Regression | Examples |
|---|---|---|---|---|---|---|
| stage-0 | 0 | 0 | 0 | — | 0 | — |
| stage-1 | 6 | 0 | 6 | 4.9h | 0 | #16640, #16636, #16232, #16230, #16229 |
| stage-2 | 1 | 0 | 1 | 3.1h | 0 | #16253 |
| stage-3 | 1 | 0 | 1 | 2.7h | 0 | #17670 |
| stage-4 | 5 | 0 | 5 | 3.0h | 0 | #17324, #16644, #16255, #16254, #16225 |
| stage-5 | 2 | 0 | 2 | 1.3d | 0 | #14862, #14860 |
| stage-6 | 0 | 0 | 0 | — | 0 | — |
| stage-publish | 0 | 0 | 0 | — | 0 | — |
| stage-research | 0 | 0 | 0 | — | 0 | — |
| (unlabeled) | 986 | 20 | 966 | 10.2h | 4 | #18204, #18200, #18197, #18194, #18192 |

## Como interpretar

- **Stage com maior count**: priorize Fase 2 (Zod) e pre-flight invariants ali primeiro.
- **MTTR alto**: falta cobertura de teste — bugs demoram a ser detectados.
- **Regressions**: indicam regra de #633 (PR de bugfix exige teste) não está sendo seguida em alguma área.
- **(unlabeled)**: issues sem stage-* — backfill de labels reduz esse bucket.