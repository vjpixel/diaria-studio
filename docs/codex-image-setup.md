# Codex como gerador de imagens (#9088)

`platform.config.json → image_generator = "codex"` gera as imagens (Stage 1 É IA? e Stage 3 destaques) pelo **Codex CLI**, que usa a **assinatura ChatGPT** — sem cobrança por uso (princípio "Zero custo recorrente"). Backend: `scripts/codex-image.js`, mesmo contrato dos outros (`sdPromptPath outJpgPath filenamePrefix`).

> **#16125: `image_generator_by_use` troca o gerador por uso (`eia`, `2x1`, `4x5`); ver `docs/antigravity-image.md`.** **O É IA? usa o `agy` com Codex de fallback; em máquina sem `agy`, o Codex é o único gerador dele.** **Desde #15090 (08/12/2026) o Codex é o FALLBACK do Gemini** (`image_generator = "gemini"`, `gemini.fallback = "codex"`): o setup abaixo continua necessário para o fallback funcionar, e o preflight do Stage 0 mostra o login sem bloquear (só vira bloqueio do Stage 1 se o `agy` também faltar). A legenda sai "Criada com ChatGPT" só nas imagens que o Codex gerou (sidecar do gerador efetivo, #9095).

## Setup (1x por máquina — Neo E `300`)

A edição diária hoje é rodada à mão (timer agendado do `300` cancelado em 19/08/2026), então o gerador precisa estar logado na máquina onde a sessão roda — o Neo. O `300` só precisa do Codex se uma sessão rodar lá (ou se o agendamento voltar). Nesta máquina e, se for usar, no `300`:

1. Instalar o Codex CLI (binário nativo ou `npm i -g @openai/codex`) — testado com 0.154.
2. `codex login` com a **conta ChatGPT** (nunca API key).
3. Conferir: `codex exec --skip-git-repo-check -m gpt-5.6-luna "reply ok"`.

**No `300` (#11532, conferido em 29/10/2026):** o Codex está instalado pelo npm global do usuário, em `~/.npm-global/bin/codex` (codex-cli 0.159.1), com o login em `~/.codex/auth.json`. Esse diretório entra no PATH só na shell interativa: `ssh 300 'codex --version'` (shell não interativa) não acha o binário, e foi isso que o diagnóstico de 28/10 viu. Não precisa reinstalar: `codex-image.js` e `check-video-env.ts` tentam `~/.npm-global/bin/codex` e `~/.local/bin/codex` quando `codex` não resolve no PATH. Para usar o `codex` direto numa sessão por SSH, `export PATH="$HOME/.npm-global/bin:$PATH"`. Os pré-requisitos da capa por máquina (ffmpeg, Codex, Georgia, rembg) saem de `npx tsx scripts/check-video-env.ts` e, sem capa pronta, no `cover_prerequisites` do `publish-youtube.ts --dry-run`. O venv do rembg (`.venv-rembg/`) fica no checkout principal; num worktree, a sonda o dá como ausente.

## Armadilhas

- **Modelo explícito.** O default do `~/.codex/config.toml` (`gpt-6-sol`), `gpt-6-luna` e `gpt-5.6` são **recusados** na conta ChatGPT. O backend sempre passa `-m` (`platform.config.json → codex.model`, default `gpt-5.6-luna`; `gpt-5.5` também funciona). O modelo de *imagem* é interno ao Codex e não é configurável.
- **Sem pay-per-token.** `OPENAI_API_KEY`/`CODEX_API_KEY`/`OPENAI_BASE_URL` são removidas do ambiente do subprocesso (mesma lógica do #5608 pro Claude). O `.env` pode ter a key sem contaminar o Codex.
- **Login ChatGPT forçado:** `-c forced_login_method="chatgpt"` faz o CLI recusar uma API key guardada em `~/.codex/auth.json`.
- **Lento:** ~2 min por imagem (timeout `codex.timeout_seconds`, default 300).
- **Falha barulhenta:** sem arquivo de saída, timeout ou proporção incompatível → exit ≠ 0. Nunca sucesso sem imagem. Com `codex.fallback` configurado (`gemini` no `platform.config.json`; sem a chave não há fallback), `image-generate.ts` e `eia-compose.ts` caem nesse gerador (limitação conhecida: a legenda de crédito segue "Criada com ChatGPT"; o fallback fica no run-log) e a edição não trava; o log traz `image-generate: codex falhou — fallback configurado`.

## Crédito da imagem

Legenda "Criada com ChatGPT" (`imageGeneratorCredit`, `scripts/lib/newsletter-render-html.ts`).

## Config

Vigente desde #15090 (Codex como fallback do Gemini):

```json
"image_generator": "gemini",
"gemini": { "model": "gemini-nano-banana-2.1", "fallback": "codex" },
"codex": { "model": "gpt-5.6-luna", "reasoning_effort": "low", "timeout_seconds": 300, "fallback": "gemini" }
```

Para voltar o Codex a gerador principal: `"image_generator": "codex"` (aí vale o `codex.fallback`; o fallback nunca encadeia).
