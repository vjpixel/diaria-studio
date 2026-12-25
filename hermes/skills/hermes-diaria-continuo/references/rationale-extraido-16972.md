# Rationale extraído do SKILL.md (#16972, teto de 40 KB)

## §1 Parsear saída do `gh` com Python (§2)

Observado no 1º tick da v0.5.0 (28/08, 01:44–01:47): 3 tracebacks seguidos
(`'list' object has no attribute 'get'`, `KeyError: 'filename'`) de one-liners
Python adivinhando o schema do `gh` — cada palpite errado queima um turno e
uma chamada da cota free.

## §2 Label `continuo-rejeitado` (§3 passo 1)

Desde #7567, `gate=reject` de `continuo-pr-review.sh`
   labela a PR na 1ª vez que ela é rejeitada (mesmo mecanismo de
   `continuo-escalado`, #7446 item 2) — antes disso `reject` não tinha
   NENHUM sinal persistente além de um comentário que se deduplica sozinho a
   partir da 2ª vez.
