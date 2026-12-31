# Codex como gerador de imagens (#9088)

O **Codex CLI** é a reserva do `agy` na geração de imagens (#17651; era o principal desde #16277). Ele usa a **assinatura ChatGPT**, sem cobrança por uso (princípio "Zero custo recorrente"). Backend: `scripts/codex-image.js`, mesmo contrato dos outros (`sdPromptPath outJpgPath filenamePrefix`).

> **Quem gera o quê (#16125, #16277), tabela em `docs/antigravity-image.md`:** `agy` nas imagens, com o Codex de reserva (#17651); o vídeo único do Instagram sai só pelo Codex (#17645). A API paga é só o último recurso (#17649), então o setup abaixo é obrigatório em toda máquina que gera imagem. A legenda sai "Criada com ChatGPT" nas imagens que o Codex gerou (sidecar do gerador efetivo, #9095).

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
- **Falha barulhenta:** sem arquivo de saída, timeout ou proporção incompatível → exit ≠ 0. Nunca sucesso sem imagem. O Codex é a reserva do `agy` (`antigravity.fallback`); depois dos dois vem a API do Google, último recurso (#17649, ver `docs/antigravity-image.md`).

## Codex como backend de agente (#18007), ainda desligado

`DIARIA_AGENT_BACKEND=codex` faz `askProjectAgent` (`scripts/lib/claude-agent-call.ts`; hoje o carrossel narrativo) chamar `codex exec`, sem ferramenta e com as imagens anexadas. A chamada é **recusada** enquanto a plataforma não estiver em `CODEX_ISOLATION_MEASURED` (`scripts/lib/codex-agent-call.ts`), porque `--sandbox read-only` deixa um comando do modelo ler o disco inteiro.

Antes de incluir uma plataforma, medir nela, com o CLI real (gasta cota), os args de `buildCodexAgentArgs`:

1. O CLI aceita todas as flags e chaves (com `--strict-config`, chave desconhecida em `config.toml` é erro; conferir se isso vale para `-c`).
2. Um arquivo-canário fora da pasta de trabalho não é lido quando o prompt pede por shell, por `view_image` e por `apply_patch`, e a lista de ferramentas que o modelo vê não traz nenhuma que leia disco. `features.unified_exec=false` é **ignorado** pelo Codex (referência de configuração: "User opt-outs are ignored", #18087): a chave vai nos args mas não bloqueia nada. A medição precisa provar que `exec_command` não aparece na lista, contando só com `features.shell_tool=false`.
3. Toda ferramenta que rodar aparece como item no `--json` (é o que `parseCodexEvents` usa para descartar a resposta).
4. `/etc/codex/` (ou config gerenciada) da máquina não religa ferramenta nem adiciona servidor MCP.

No Windows falta ainda abrir o `codex.cmd` da instalação npm (exige shell, com as aspas dos `-c`).

## Crédito da imagem

Legenda "Criada com ChatGPT" (`imageGeneratorCredit`, `scripts/lib/newsletter-render-html.ts`).

## Config

Vigente desde #17651:

```json
"image_generator": "antigravity",
"antigravity": { "model": "gemini-4-neon-low", "timeout_seconds": 240, "fallback": "codex" },
"codex": { "model": "gpt-5.6-luna", "reasoning_effort": "low", "timeout_seconds": 300, "fallback": "antigravity" }
```
