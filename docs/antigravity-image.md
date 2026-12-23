# Backend de imagem Antigravity (#16011)

`image_generator: "antigravity"` usa `antigravity.model` e
`antigravity.timeout_seconds`. `antigravity.fallback` configura um único
fallback (o fallback do fallback nunca roda; sem a chave, `codex`). Também pode
ser escolhido em `codex.fallback`.

## Nenhuma imagem por API paga (#16277)

Regra do editor (22/12/2026): toda imagem sai por assinatura, `agy` ou Codex
(ou pelo ComfyUI local). `gemini`, `openai` e `cloudflare` são recusados como
gerador ou fallback no schema, no resolvedor, no preflight e no invariante
`image-generator-key-set`. Os scripts `gemini-image.js`, `openai-image.js` e
`cloudflare-image.js` só rodam à mão, com `--allow-paid-api`. Texto (tradução,
embeddings, monitor GEO) segue pela API.

| Uso | Gerador | Reserva |
|---|---|---|
| É IA? (`eia`) | `agy` | Codex |
| Destaque 2:1 (`2x1`) | Codex | `agy` |
| Card 4:5 (`4x5`) | Codex | nenhuma |
| `1x1` e `master` (manuais) | Codex | `agy` |

O Codex é o padrão do 2:1 porque entrega 1774x887 (reduz para 1600x800); o
`agy` entrega 1344x756, que vira 1344x672 e é ampliado cerca de 1,19x. No 4:5 o
`agy` fica abaixo de 1080x1350 e não entra de reserva: falhando o Codex, a etapa
para com erro. Os tamanhos do Codex (1774x887 no 2:1, 1122x1402 no 4:5) foram
medidos nos PNGs de `~/.codex/generated_images/` do 300 em 22/12/2026.

## Gerador por uso (#16125)

`image_generator` é o gerador global (`codex`). A chave opcional
`image_generator_by_use` escolhe outro por uso e herda o global quando o uso
não aparece:

```json
"image_generator": "codex",
"image_generator_by_use": { "eia": "antigravity" }
```

Usos válidos: `eia` (lado IA do É IA?, `eia-compose.ts`), `2x1` (hero dos
destaques e dos mensais, `image-generate.ts`) e `4x5` (card nativo,
`image-generate.ts --ratio 4x5`). Os formatos manuais `1x1` e `master` seguem
`image_generator`. Uso ou gerador desconhecido falha com mensagem clara.
Toda leitura passa por `resolveImageGenerator(cfg, uso)` em
`scripts/lib/image-backends.ts`; um teste barra leitura direta de
`.image_generator`.

O preflight do Stage 0 roda `agy usage` (mesmo ambiente reduzido da geração) e
`codex login status`, e só bloqueia um stage quando algum uso dele fica sem
gerador. O backend que de fato gerou fica no sidecar do hero
(`04-d{N}-generator.json`) e, no É IA?, em `ai_backend` do `01-eia-meta.json`.
Falha do gerador e da reserva é erro.

Contrato: `node scripts/antigravity-image.js <promptJson> <outJpg> [prefix] [--ref IMG ...]`.
O prefixo é aceito por compatibilidade. Cada execução cria um diretório
privado, exige JSON com `status: SUCCESS` e `image.png` regular nesse diretório,
converte com sharp para JPEG no tamanho final e remove o diretório temporário.
Timeout mata a árvore do subprocesso. O prompt e as flags são argumentos
literais, sem shell.

Instale o CLI oficial e autentique a conta Google da assinatura na máquina
que vai executar o pipeline; `agy` deve estar no PATH. O subprocesso remove
do ambiente tudo que não está em `ALLOWED_ENV_VARS`
(`scripts/lib/antigravity-env.js`, nenhuma chave do `.env` passa) e usa
`--sandbox`, porque o prompt leva texto de terceiros.

O subprocesso também recebe um HOME descartável (#16382), criado a cada
chamada com só a credencial do `agy` (`AGY_CREDENTIAL_FILES`, link para o
original; cópia 600 onde não dá para criar link) e apagado ao final, inclusive
em erro e sinal. Login no cofre do sistema não depende do HOME. Os nomes dos
arquivos de credencial vêm de relatos de terceiros e o isolamento ainda não foi
exercitado com o CLI real: se o `agy usage` do preflight passar a falhar numa
máquina logada, conferir onde o `agy` gravou o token. A falha cai no Codex.
HOME isolado não impede leitura por caminho absoluto; o alcance do `--sandbox`
segue sem medição.
Ausência de CLI/login, timeout ou falta de imagem falham com exit diferente
de zero, permitindo que os chamadores acionem seu fallback configurado.
Não configurar API key como solução para falha de autenticação.

## Limites da validação

Smoke test real no Neo em 22/12/2026, agy 1.6.1, sem GEMINI_API_KEY/GOOGLE_API_KEY
no subprocesso: três prompts do É IA? (261221, 261222 e 261223) em paralelo,
43 a 116 s cada, saída 800x450. O teste achou um defeito que a versão simulada
não via: `--print-timeout` lê duração Go e recusa `300` sem unidade (exit 2),
então o script passa a unidade (`180s`). Outras duas gerações reais confirmaram
o ambiente reduzido e o `--sandbox`. O alcance do `--sandbox` sobre leitura de
arquivos não foi verificado.

`--ref` e `reference_images` são reconhecidos mas falham explicitamente antes
de executar o CLI: o suporte a referências por caminho/`--add-dir` ainda
precisa de validação real no Neo. Isso permite usar o fallback Codex sem
ignorar silenciosamente uma referência de identidade ou outpaint.

Quota: o `agy usage` mostra a cota dos modelos de texto (cerca de 0,4 a 0,7
ponto da semana por imagem), mas **o gerador de imagem tem um limite próprio que
não aparece ali**. Em 22/12/2026, depois de umas 9 imagens na mesma janela de
5 h, ele respondeu `HTTP 429 RESOURCE_EXHAUSTED` com o `agy usage` em 89%. O CLI
sai com exit 0 e `SUCCESS` nesse caso; o script falha por não achar o arquivo,
mostra a causa e o fallback assume. O É IA? usa uma imagem por dia; destaques,
regenerações e testes dividem a mesma janela.
