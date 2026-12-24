# Bug Heatmap — diar.ia.br

**Gerado em**: 2026-12-24T19:02:37.395Z
**Total de bugs analisados**: 1001 (50 open)
**Regressions detectadas**: 1

## ASCII Heatmap

```
Stage              | Bugs (■ ≈ proporcional ao máximo)
----------------------------------------------------------------------
stage-0            | ······························ 0 (open 0)
stage-1            | ······························ 11 (open 0)
stage-2            | ······························ 1 (open 0)
stage-3            | ······························ 1 (open 0)
stage-4            | ······························ 7 (open 0)
stage-5            | ······························ 5 (open 0)
stage-6            | ······························ 0 (open 0)
stage-publish      | ······························ 1 (open 0)
stage-research     | ······························ 0 (open 0)
(unlabeled)        | ■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■ 975 (open 50)
```

## Tabela detalhada

| Stage | Total | Open | Closed | MTTR | Regression | Examples |
|---|---|---|---|---|---|---|
| stage-0 | 0 | 0 | 0 | — | 0 | — |
| stage-1 | 11 | 0 | 11 | 10.5h | 0 | #16640, #16636, #16232, #16230, #16229 |
| stage-2 | 1 | 0 | 1 | 3.1h | 0 | #16253 |
| stage-3 | 1 | 0 | 1 | 5.1h | 0 | #14019 |
| stage-4 | 7 | 0 | 7 | 2.6h | 0 | #16644, #16255, #16254, #16225, #13860 |
| stage-5 | 5 | 0 | 5 | 1.2d | 0 | #14862, #14860, #14011, #14010, #13847 |
| stage-6 | 0 | 0 | 0 | — | 0 | — |
| stage-publish | 1 | 0 | 1 | 5.3h | 0 | #14012 |
| stage-research | 0 | 0 | 0 | — | 0 | — |
| (unlabeled) | 975 | 50 | 925 | 12.9h | 1 | #16865, #16863, #16858, #16856, #16848 |

## Como interpretar

- **Stage com maior count**: priorize Fase 2 (Zod) e pre-flight invariants ali primeiro.
- **MTTR alto**: falta cobertura de teste — bugs demoram a ser detectados.
- **Regressions**: indicam regra de #633 (PR de bugfix exige teste) não está sendo seguida em alguma área.
- **(unlabeled)**: issues sem stage-* — backfill de labels reduz esse bucket.