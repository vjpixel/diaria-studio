# Repetição de estudo: fato novo (#14530)

O sinal exige duas contagens com unidades compartilhadas. Aplica-se de 1 a
`minDays` dias (30 por padrão), dentro de `windowDays`. Acima de `minDays`,
seguem os sinais de URL/incidente de 31–84 dias. Até 14 dias o gate 4 bloqueia;
de 15 a 30 dias emite aviso para conferência editorial.

Para acompanhamento legítimo, o editor registra o fato novo no texto e em
`_internal/study-repeat-overrides.json` da edição:

```json
[
  {
    "url": "https://fonte.example/acompanhamento",
    "matched_edition": "261127",
    "new_fact": "A investigação resultou em decisão judicial publicada hoje."
  }
]
```

A URL deve ser a do destaque final e a edição deve corresponder à cobertura
mais recente apontada pelo guard. O motivo deve ser não vazio. O registro
rebaixa somente esse sinal de estudo a warning e mantém a correspondência e
a justificativa visíveis no gate. Não dispensa outros guards nem impede o
rebaixamento preventivo no Stage 1; uma promoção editorial posterior é
reavaliada pelo gate 4. URL diferente ou novo recorte do mesmo estudo, sem
fato novo, não justificam override.
