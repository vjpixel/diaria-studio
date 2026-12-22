# Backend de imagem Antigravity (#16011)

`image_generator: "antigravity"` usa `antigravity.model` e
`antigravity.timeout_seconds`. `antigravity.fallback` configura um único
fallback (o fallback do fallback nunca roda). Também pode ser escolhido em
`codex.fallback` ou `gemini.fallback`. O gerador global continua
o Gemini pela API, com Codex de fallback; o É IA? sai pelo `agy` desde 22/12/2026
(#16125). Tirar a API paga de todas as imagens é a #16277.

## Gerador por uso (#16125)

`image_generator` é o gerador global. A chave opcional `image_generator_by_use`
escolhe outro por uso e herda o global quando o uso não aparece:

```json
"image_generator": "gemini",
"image_generator_by_use": { "eia": "antigravity" }
```

Usos válidos: `eia` (lado IA do É IA?, `eia-compose.ts`), `2x1` (hero dos
destaques e dos mensais, `image-generate.ts`) e `4x5` (card nativo,
`image-generate.ts --ratio 4x5`). Os formatos manuais `1x1` e `master` seguem
`image_generator`. Uso ou gerador desconhecido falha com mensagem clara
(schema, preflight, invariante `image-generator-key-set` e o resolvedor).
Toda leitura passa por `resolveImageGenerator(cfg, uso)` em
`scripts/lib/image-backends.ts`; um teste barra leitura direta de
`.image_generator`.

Fallback: se o gerador do uso é o `agy` e ele não está instalado, não está
logado, falha ou devolve arquivo inválido, a geração segue pelo
`antigravity.fallback`, hoje `codex` (sem a chave, o padrão do código ainda é
`gemini`, a API paga: #16277). O preflight do Stage 0 roda `agy usage`; sem o
`agy`, um Codex sem login aparece como bloqueio do Stage 1 no aviso. O backend
que de fato gerou fica no sidecar do hero (`04-d{N}-generator.json`) e, no
É IA?, em `ai_backend` do `01-eia-meta.json`. Falha dos dois é erro.

**Ligado no É IA? desde 22/12/2026:** `image_generator_by_use.eia` é
`antigravity`, com `antigravity.fallback: "codex"`, para o É IA? nunca cair na
API paga de imagem. Máquina sem `agy` logado (o 300) gera pelo Codex. Um teste
trava os dois valores (`test/image-generator-por-uso-16125.test.ts`).

Contrato: `node scripts/antigravity-image.js <promptJson> <outJpg> [prefix] [--ref IMG ...]`.
O prefixo é aceito por compatibilidade. Cada execução cria um diretório
privado, exige JSON com `status: SUCCESS` e `image.png` regular nesse diretório,
converte com sharp para JPEG no tamanho final e remove o diretório temporário.
Timeout mata a árvore do subprocesso. O prompt e as flags são argumentos
literais, sem shell.

Instale o CLI oficial e autentique a conta Google da assinatura na máquina
que vai executar o pipeline; `agy` deve estar no PATH. O subprocesso remove
do ambiente tudo que não está em `ALLOWED_ENV_VARS` (nenhuma chave do `.env`
passa) e usa `--sandbox`, porque o prompt leva texto de terceiros.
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
