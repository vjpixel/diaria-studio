# Bug Heatmap — diar.ia.br

**Gerado em**: 2026-12-12T03:00:34.172Z
**Total de bugs analisados**: 1000 (8 open)
**Regressions detectadas**: 2

## ASCII Heatmap

```
Stage              | Bugs (■ ≈ proporcional ao máximo)
----------------------------------------------------------------------
stage-0            | ······························ 0 (open 0)
stage-1            | ······························ 5 (open 0)
stage-2            | ······························ 0 (open 0)
stage-3            | ······························ 1 (open 0)
stage-4            | ······························ 3 (open 0)
stage-5            | ······························ 5 (open 0)
stage-6            | ······························ 0 (open 0)
stage-publish      | ······························ 1 (open 0)
stage-research     | ······························ 0 (open 0)
(unlabeled)        | ■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■ 985 (open 8)
```

## Tabela detalhada

| Stage | Total | Open | Closed | MTTR | Regression | Examples |
|---|---|---|---|---|---|---|
| stage-0 | 0 | 0 | 0 | — | 0 | — |
| stage-1 | 5 | 0 | 5 | 17.3h | 0 | #14022, #14021, #14020, #13846, #13844 |
| stage-2 | 0 | 0 | 0 | — | 0 | — |
| stage-3 | 1 | 0 | 1 | 5.1h | 0 | #14019 |
| stage-4 | 3 | 0 | 3 | 1.8h | 0 | #13860, #13856, #13848 |
| stage-5 | 5 | 0 | 5 | 1.2d | 0 | #14862, #14860, #14011, #14010, #13847 |
| stage-6 | 0 | 0 | 0 | — | 0 | — |
| stage-publish | 1 | 0 | 1 | 5.3h | 0 | #14012 |
| stage-research | 0 | 0 | 0 | — | 0 | — |
| (unlabeled) | 985 | 8 | 977 | 16.9h | 2 | #15344, #15337, #15333, #15332, #15330 |

## Como interpretar

- **Stage com maior count**: priorize Fase 2 (Zod) e pre-flight invariants ali primeiro.
- **MTTR alto**: falta cobertura de teste — bugs demoram a ser detectados.
- **Regressions**: indicam regra de #633 (PR de bugfix exige teste) não está sendo seguida em alguma área.
- **(unlabeled)**: issues sem stage-* — backfill de labels reduz esse bucket.