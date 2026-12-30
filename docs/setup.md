# Setup completo (1x por máquina)

## rembg para capas de vídeo (#11071)

Premissa original: **Neo, Windows x64 do editor**, é a máquina de mídia/capas.
Desde o #11223 (viagem do editor, o Neo ligado poucas horas por dia) o mesmo
setup também roda no **300 (Linux x86_64)**, para o `/diaria-publica`
sair inteiro de lá, comandado do celular. Este patch só versiona o setup; não
instala dependências no host que implementa a issue. A instalação em cada
máquina fica pendente até executar os comandos abaixo.

Para saber o que falta numa máquina (ffmpeg, Codex CLI, Georgia, este venv),
sem instalar nada:

```bash
npx tsx scripts/check-video-env.ts
```

Exit 0 = a capa sai ali; exit 1 = o relatório diz, por item, o passo bloqueado
e o comando de setup. Em 27/10/2026, no 300, só o venv do rembg faltava.

Instalar CPython **3.11.9 x64** (python.org). Na raiz do checkout no Neo:

```powershell
py -3.11 scripts/setup-rembg.py
.\.venv-rembg\Scripts\python.exe scripts/setup-rembg.py --check
.\.venv-rembg\Scripts\python.exe scripts/setup-rembg.py --input retrato-original.png --output retrato.png
```

No **300 (Linux x86_64)**, a mesma versão exata, via `uv` (sem mexer no
Python do sistema). Na raiz do checkout:

```bash
uv python install 3.11.9
"$(uv python find 3.11.9)" scripts/setup-rembg.py
.venv-rembg/bin/python scripts/setup-rembg.py --check
.venv-rembg/bin/python scripts/setup-rembg.py --input retrato-original.png --output retrato.png
```

O lock (`scripts/rembg-requirements.txt`) é o mesmo das duas máquinas. Quando
ele muda, rode o setup de novo em cada uma (atualiza o `.venv-rembg/` no lugar);
até lá o `--check` e o recorte recusam a versão antiga. Se o `pip install
--only-binary=:all:` recusar alguma versão por falta de wheel Linux, o erro
aborta o setup (nada é trocado em silêncio): ajustar o pin com o editor.

Georgia no 300: a fonte é proprietária e não entra no repo (#4090). Em
27/10/2026 ela já resolvia no raster do 300; se o check acusar falta, copiar
`georgia*.ttf` do Neo (`C:\Windows\Fonts`) para `~/.local/share/fonts/` e
rodar `fc-cache -f`. Codex CLI: `docs/codex-image-setup.md`, login pela conta
ChatGPT.

O setup exige essa versão exata, cria `.venv-rembg/` na raiz deste checkout
(ignorado pelo git, fora de `data/`/Google Drive), fixa pip 25.0.1 e instala
`scripts/rembg-requirements.txt` (rembg 2.0.86, ONNX Runtime CPU 1.23.2 e
dependências transitivas pinadas). É repetível; não ativa venv nem depende
de `rembg` no PATH. Para recriar, apagar apenas `.venv-rembg/` e repetir.
O recorte usa `birefnet-portrait`, CPU, e cache `.venv-rembg/models/`;
a primeira execução baixa o modelo e requer rede. Falha de download/importação
ou versão divergente aborta com erro, sem substituição de modelo ou imagem.

Quem valida esse ambiente é o passo de recorte (`--input/--output` roda o
`--check` antes). `gen-youtube-thumb.ts` só consome o PNG já recortado, não
exige o venv (#11162: a capa horizontal sai em qualquer máquina com o retrato
em mãos) e recusa retrato sem transparência. O Short usa um frame via ffmpeg, sem rembg;
seu fluxo permanece independente. Composição/testes unitários não requerem
instalar Python ou baixar modelos. A validação real de DLLs/modelo e um recorte
de ponta a ponta devem ser feitos na máquina (Neo ou 300) após o setup.

**Teto de memória no 300 (#16803).** O modelo passa de 7 GB; no Linux,
`setup-rembg.py --input` se reexecuta pelo `scripts/run-heavy.ts`, que roda um
trabalho pesado por vez, só com 12 GB livres (teto de 10G + 2 GB, espera até 15
min) e num scope do systemd fora da sessão. Saída `137` = bateu no teto; `75` =
não iniciou por lock ou memória; `69` = falta `systemd-run`, `flock`, `choom`
ou `XDG_RUNTIME_DIR` (nunca roda sem teto). Requer `node_modules` no checkout
(`npm ci`). No Neo nada muda. Numa sessão do Claude, rodar em segundo plano: a
espera passa do limite do Bash do agente. O pico impresso inclui page cache.
Outro modelo local, ou venv de teste:

```bash
npx tsx scripts/run-heavy.ts [--max 10G] -- <comando>
```

## Vídeo: montagem (#11642)

`/diaria-video-montagem` roda no Neo (bruto em `I:/Meu Drive/diaria-studio-video`, Drive for desktop) e no
300 (pasta da edição pela API do Drive, #11639/#11640/#11641). Precisa de
ffmpeg, de um Python com faster-whisper e do modelo `large-v3-turbo` no cache do
Hugging Face: a transcrição roda com `HF_HUB_OFFLINE=1`, então o modelo tem de
estar baixado antes.

A pasta de vídeo é a `diaria-studio-video` da conta diaria.editor (#12578).
Duas máquinas precisam de um passo de setup para enxergá-la:

- **Neo:** adicionar a diaria.editor ao Drive for desktop. Ela monta como
  `I:` (a letra vem da ordem em que as contas entraram no app). Se sair outra
  letra, trocar `DEFAULT_DRIVE_ROOT` em `scripts/lib/diaria/video-montage-drive.ts`
  e `publishing.video.vinheta_logo.path` no `platform.config.json`. Sem o
  `I:`, a montagem cai sozinha no modo API.
- **Mac que importa o XML no Premiere:** adicionar a diaria.editor ao Drive
  for desktop e criar o symlink que `publishing.video.premiere_root` usa
  (o caminho real leva o e-mail da conta, que não entra no repo, #6753):

  ```bash
  ln -s "$HOME/Library/CloudStorage/GoogleDrive-<conta>/Meu Drive/diaria-studio-video" /Users/Shared/diaria-studio-video
  ```

  Sem o symlink, a mídia do XML chega offline. Para importar o XML no Premiere
  do Windows, gerar com `build --premiere-root off`.

O diagnóstico, que é o Passo 0 da skill:

```bash
npx tsx scripts/check-video-env.ts --montagem --edition AAMMDD
```

Setup do venv próprio (o `video-montagem.ts` usa `~/.venv-video-montagem`
sozinho quando ele existe; `DIARIA_VIDEO_PYTHON` aponta para outro). Linux (o 300):

```bash
uv venv --python 3.12 ~/.venv-video-montagem
VIRTUAL_ENV=~/.venv-video-montagem uv pip install -r scripts/video/montagem-requirements.txt
~/.venv-video-montagem/bin/python -c "from faster_whisper import WhisperModel; WhisperModel('large-v3-turbo', device='cpu', compute_type='int8')"
```

O último comando baixa o modelo (~1,6 GB, uma vez, com rede). No 300, em
29/10/2026, `python` resolvia para o venv do Hermes (que tinha faster-whisper
por acaso) e o cache só tinha os modelos `base` e `small`: daí o venv próprio. O
Neo segue com o Python do usuário (`python` do PATH); um `~/.venv-video-montagem`
criado lá passa a ter prioridade sobre ele.

Windows (PowerShell, sem `uv`, #17349). O mesmo venv e o ffmpeg servem ao
rodízio de formatos do carrossel do Instagram (`docs/carrossel-narrativo.md`),
que pede ainda o Codex CLI logado (vídeo) e o `agy` ou o Codex (ilustrado, #17645):

```powershell
winget install --id Gyan.FFmpeg -e   # abrir um terminal novo depois
python -m venv "$env:USERPROFILE\.venv-video-montagem"
& "$env:USERPROFILE\.venv-video-montagem\Scripts\python.exe" -m pip install -r scripts/video/montagem-requirements.txt
```

Para a montagem, baixar também o modelo de transcrição (o `python -c` do bloco Linux), trocando o
caminho do Python. O `run-edition-stages.ts --check-image-generators` avisa antes
da Etapa 1 quando falta algo para o rodízio.

GPU na transcrição (#13477). O `transcribe_words.py` tenta a CUDA e cai na CPU em
int8 com `[aviso]` se ela não carregar; `DIARIA_WHISPER_DEVICE=cpu` força a CPU. Na
GPU o compute type é o melhor que ela suporta (#13989): `int8_float16` no Neo,
`int8_float32` na GTX 1060 do 300 (Pascal não tem `int8_float16`);
`DIARIA_WHISPER_COMPUTE_TYPE` força outro, com `[aviso]` se a GPU não o suportar.
Conferir no 300: `~/.venv-video-montagem/bin/python scripts/video/transcribe_words.py
--probe-cuda large-v3-turbo` imprime `cuda-ok`. No Windows o CTranslate2 precisa das DLLs do cuBLAS 12 e do cuDNN 9,
que não vêm com o driver nem com o pip do faster-whisper (sem elas, o 1º `encode`
falha com `cublas64_12.dll is not found`). No Python que a montagem usa:

```bash
python -m pip install --user nvidia-cublas-cu12 "nvidia-cudnn-cu12>=9,<10"
```

O helper registra os `bin` desses pacotes com `os.add_dll_directory`; nada a pôr
no PATH. Conferido no Neo (RTX 4060 Laptop, driver 617.42) em 18/11/2026.
O veredito da sonda da GPU (~10 s) fica em cache em `diaria-whisper-cuda-probe.json`,
no diretório temporário do sistema (6 h se ok, 10 min se falho; falta de memória na GPU
ou timeout não entram), e só a 1ª chamada paga a sonda (#13504). A chave leva as versões
do CTranslate2 e dos pacotes `nvidia-*` e o mtime/tamanho do `nvcuda.dll`, então instalar
ou remover as DLLs pelo pip, ou atualizar o driver, já força a sonda de novo; para forçar
à mão, apagar o arquivo ou usar `DIARIA_WHISPER_PROBE_CACHE=0`. O
`npx tsx scripts/check-video-env.ts --montagem` diz numa linha `gpu` se a transcrição vai
rodar na GPU (`[ok]`) ou na CPU (`[info]`, com o motivo e o comando acima); a linha nunca
reprova o check (#13535).

Opcional (#13372): o `verify-xml` usa o OpenTimelineIO (adapter FCP7) como 2º
leitor do XML, conferindo clipes, in/out e duração contra o leitor próprio. Sem
ele, avisa "2º leitor indisponível" e segue; divergência nunca reprova o XML.
Para ligar, no venv da montagem ou num Python à parte apontado por
`DIARIA_OTIO_PYTHON`:

```bash
VIRTUAL_ENV=~/.venv-video-montagem uv pip install -r scripts/video/otio-requirements.txt
```

O lock fixa `av==18.0.0`: com o PyAV 19 (o que o `pip install faster-whisper`
puxava em 29/10/2026) o decode do áudio quebra com `TypeError: open() got an
unexpected keyword argument 'metadata_errors'`. Por isso o check do Passo 0
decodifica um áudio de teste em vez de só importar o pacote.

No 300 o bruto é baixado para `~/.cache/diaria-video-montagem/{AAMMDD}/bruto/`
e o work dir (áudio, clipes da prévia) fica em `.../{AAMMDD}/work/` (em disco: o
`/tmp` dele é tmpfs); o check pede 3x o tamanho do bruto livre nesse disco;
apagar a pasta da edição depois do `/diaria-publica` libera o espaço.
Auth: o OAuth do projeto (`~/.config/diaria/.credentials.json`), o mesmo do
`fetch-drive-video.ts`.

### Redução de ruído da faixa tratada: DeepFilterNet (#13234)

A faixa de áudio tratada do XML sai por padrão no ffmpeg (`afftdn` + `agate`,
#12102/#12262). O build também trata com o DeepFilterNet 3 (realce neural de
fala, local, CPU, sem custo recorrente) quando pedido: `build AAMMDD
--audio-denoise deepfilternet [--df-atten-db N]`, ou
`DIARIA_VIDEO_AUDIO_DENOISE=deepfilternet` (e `DIARIA_VIDEO_DF_ATTEN_DB`) no
`.env`. Sem o binário, ou se ele falhar, a faixa sai no ffmpeg com `[aviso]`.
O motor, a versão do binário e o teto da atenuação entram no nome da faixa
(`{AAMMDD}_audio_tratado-{chave}.wav`), então trocar qualquer um grava um WAV
novo. O padrão só muda depois do A/B de ouvido.

Instalação (Neo e 300): baixar o binário `deep-filter` da página de releases
do DeepFilterNet (`github.com/Rikorose/DeepFilterNet/releases`, o arquivo
`deep-filter-{versão}-{plataforma}`, ex. `x86_64-unknown-linux-musl` no 300 e
`x86_64-pc-windows-msvc.exe` no Neo), pôr no PATH com o nome `deep-filter`
(ou apontar `DIARIA_DEEP_FILTER` para o caminho) e conferir:

```bash
deep-filter --version
npx tsx scripts/check-video-env.ts --montagem --edition AAMMDD   # item deepfilter
```

Premissa a conferir na 1ª instalação: o binário de release já inclui o modelo
padrão (DeepFilterNet3), sem download à parte. O check confere a versão e as
flags que o build usa (`--compensate-delay`, `--atten-lim-db`,
`--output-dir`); faltando alguma, o item avisa e o build cai no ffmpeg.

A/B cego no mesmo trecho do bruto, com o export do Adobe Podcast como
referência (na linha do tempo do bruto):

```bash
npx tsx scripts/video-audio-denoise-ab.ts --src BRUTO --edition AAMMDD --dur 60 --reference ADOBE.wav --out DIR
```

Com `--edition` e sem `--start`, a janela é a de `--dur` com mais fala no
`transcript.json` da edição (só os trechos "usar" da decupagem, quando já
existe `blocks.json`), e o terminal mostra a janela e os segundos de fala. Fala
abaixo de metade da janela recusa o A/B; `--force` gera assim mesmo (#13611).

Sai `ab-A.wav`, `ab-B.wav`, ... embaralhados (áudio cru, tratamento atual,
DeepFilterNet sem teto e com teto de 18 dB, Adobe) e `ab-chave.json` com a
chave e as medidas (piso nas pausas, nível da fala, LUFS, energia acima de 5 kHz
na fala). Ouvir antes de abrir a chave.

## Envio como `@diar.ia.br` no Gmail (Cloudflare + Resend, #14725)

O envio pelo Gmail usando **Enviar como** com o alias `@diar.ia.br` sai pelo SMTP
da Resend (`smtp.resend.com:587`). Este registro traz o comportamento observado
do setup existente; credenciais ficam fora do repositório.

**Não usar esse caminho para envio com mais de ~10 destinatários de uma vez.**
Em 03/12/2026, um envio para 57 pessoas em Cco devolveu 42: o Gmail tentou
entregar aos destinatários no mesmo segundo e a Resend recusou o excedente com
`550 Too many requests. You can only make 10 requests per second.`
O limite observado é de **10 requisições por segundo**, não uma garantia de
entrega para qualquer mensagem com até 10 destinatários. A memória do setup
também registra **100 e-mails/dia no plano grátis**; considerar a cota diária
além do limite por segundo.

Para mais de ~10 destinatários, enviar pelo Gmail pessoal do editor, dividir em
lotes de **até 10 destinatários com intervalo de mais de 1 segundo entre
lotes** (sem outros envios simultâneos pelo mesmo caminho), ou usar um ESP
(Kit/Brevo). No incidente, os reenvios pelo Gmail pessoal para 12 e 30
destinatários saíram sem devoluções.

Ao investigar uma devolução, ler o **`Diagnostic-Code`** completo: o aviso do
Gmail pode dizer que o **Enviar como** está mal configurado (`CustomFromDenied`),
embora a causa real seja o limite da Resend. Os avisos podem chegar aos poucos;
reler a thread inteira após alguns minutos para contar as falhas, sem confiar
na primeira listagem. Para reenviar, identificar os destinatários que falharam
e usar uma das alternativas acima, evitando duplicar o envio aos demais.
Respostas por thread, com um destinatário por vez (#14713), não são afetadas
pelo problema de múltiplos destinatários simultâneos descrito aqui.

## Demais dependências

> Gerador de imagens via assinatura ChatGPT (Codex CLI, sem custo por uso): ver `docs/codex-image-setup.md` (#9088).

Movido do `CLAUDE.md` na rodada de enxugamento do #8228 — conteúdo de
instalação/troubleshooting não precisa estar no arquivo carregado
incondicionalmente em toda sessão e todo dispatch de subagente. `CLAUDE.md`
§"Como usar" mantém só a lista de passos + este ponteiro.

Se você está montando uma máquina do zero pela primeira vez, `docs/installation.md`
é o walkthrough mais didático (pré-requisitos em tabela, validação por seção);
este arquivo é o texto original que o `CLAUDE.md` carregava — mais denso,
mesmo conteúdo operacional, com achados ao vivo (#7106, #4823 etc.) que o
`installation.md` não repete.

1. Exportar `CLARICE_API_KEY` no ambiente do shell. **Uma key serve os dois caminhos** da Clarice: o MCP (`.mcp.json` manda no header `X-Clarice-Api-Key`, montado pelo `headersHelper` `scripts/mcp/clarice-headers.mjs`, que lê a key do `.env` do projeto, #11251 — o Claude Code tira do ambiente do helper as vars com `KEY` no nome, então a exportada no shell não chega a ele; ela só vale pelo `${CLARICE_API_KEY}` estático, que cobre pasta sem trust aceito, `claude -p` sem trust e máquina sem a key no `.env`, onde o helper devolve `{}`. Ponha a key no `.env` **e** no ambiente) e o REST fallback (`scripts/clarice-correct.ts` → `cortex.clarice.ai`). Pegue a sua em https://cortex.clarice.ai (cada usuário usa a própria — o servidor é passthrough, não tem key compartilhada). No Windows (persistente, requer reabrir o terminal):
   ```powershell
   [Environment]::SetEnvironmentVariable("CLARICE_API_KEY", "SEU_TOKEN_AQUI", "User")
   ```
   Sem ela o invariant `clarice-key-set` **halta a pipeline no Stage 0**. Veja `.env.example`.

   **`SELF_SIGNED_CERT_IN_CHAIN` (ou outro erro de certificado) na Clarice (#12693): não é configuração de CA.** Os dois hosts (`mcp.clarice.ai` do MCP, `cortex.clarice.ai` do REST) servem a cadeia normal da Let's Encrypt; o caso típico é a rede respondendo o HTTPS por conta própria enquanto o Wi-Fi reconecta (portal/roteador), e passa sozinho (diagnóstico de 12/11/2026 num comentário da issue #12693). Por isso **não** adicionar CA (`NODE_EXTRA_CA_CERTS`, `--use-system-ca`): confiar na cadeia de quem intercepta mascararia a interceptação. `NODE_TLS_REJECT_UNAUTHORIZED=0` está fora de questão. O que fazer: esperar a rede firmar, conferir com `openssl s_client -connect mcp.clarice.ai:443 -servername mcp.clarice.ai` (emissor `Let's Encrypt`, `Verify return code: 0`) e reconectar o servidor `clarice` em `/mcp`. (para o REST, o mesmo com `cortex.clarice.ai`). Se o erro persistir com a rede estável, aí sim suspeitar de inspeção TLS na máquina (antivírus novo, VPN corporativa, proxy) e ver quem emitiu o certificado no `openssl s_client`. Do lado do REST, desde o #12693 o `clarice-correct.ts` dá ao cert recusado as tentativas normais do retry, sem o fallback por parágrafo, e grava o motivo (`clarice_unavailable` no run-log, com o motivo em `details.reason`, desde o #14849; `{"failure"}` no stdout, `last_reason` no marcador `_internal/02-clarice-pending.json`), que os avisos `clarice-pending` (gate 4) e `clarice-pending-at-publish` (Stage 5) mostram.
1a. **Node ≥22.19 (recomendado: Node 24, `.nvmrc` do repo — mesma versão do CI).** O piso é o `engines.node` do `wrangler` (22.19, #17378), e cobre os dois menores: `node:sqlite` (`scripts/lib/clarice-db.ts`, usado pelo dashboard Clarice/Brevo e pelo Studio) é builtin a partir do 22.5; o **type-stripping nativo de TypeScript sem flag** só vem no 22.18 (#7106) — e a `statusLine` de `.claude/settings.json` roda `node scripts/overnight-statusline.ts` direto, sem transpiler, então abaixo disso a barra de progresso simplesmente não sobe. Node do sistema/distro costuma vir mais antigo (achado ao vivo #4823: Ubuntu com Node 20.20.2 via `apt` derrubou o Studio server com erro nativo opaco). Use `nvm use`/`fnm use`/`asdf install` antes de `npm install`.
1b. **(Opcional, recomendado) `.env` completo via Doppler em vez de copiar ~40 chaves à mão (#5149).** O vault do projeto (workspace `diar.ia.br`, plano Developer/grátis) já tem todas as secrets do `.env.example` sincronizadas. Instalar o CLI (https://docs.doppler.com/docs/install-cli), `doppler login` (1x por máquina — o `doppler.yaml` versionado neste repo já aponta pro projeto/config certo, sem precisar de `doppler setup` interativo), depois `npm run sync-env` sempre que precisar puxar o snapshot atual. Sem acesso ao workspace: seguir o passo 1 acima + preencher `.env.example` manualmente (fallback que sempre funcionou). Detalhes: `docs/doppler-env-sync.md`.
2. `npm install` no diretório.
   **Pacote instalado pela metade (#14070).** Sintoma: `ERR_MODULE_NOT_FOUND` apontando para um arquivo DENTRO do `node_modules` (no Neo, `npx knip` com `node_modules/formatly/lib/types.js`). Causa medida no Neo: em 08/11/2026 11:32 BRT os 9 arquivos de 0 byte do `node_modules` principal sumiram de uma vez, por um processo externo ao repo (os 9 estão em clone novo, e o lockfile está certo). Um `npm install` depois não repõe: o npm confia no `node_modules/.package-lock.json` e não confere arquivo por arquivo de pacote já instalado. Diagnóstico: `npx tsx scripts/check-node-modules-integrity.ts`. O check só lê e importa cada dependência direta num processo próprio. Sai com exit 1 e imprime o reparo quando falta arquivo interno de um pacote, quando falta a entrada que o pacote declara (`main`/`exports`), quando um binário nativo não carrega (inclusive o `.node` do sharp) ou quando um import derruba o processo. Reparo dirigido (reinstala só aquele pacote): `rm -rf node_modules/<pacote> && npm install` no bash/Git Bash, ou `Remove-Item -Recurse -Force node_modules\<pacote>; npm install` no PowerShell, o shell padrão do Neo; o check imprime as duas formas. Reparo completo: `npm ci`, que apaga o `node_modules` antes de reinstalar; no Neo, as worktrees `Projects/diaria-wt-*` têm junction para o `node_modules` do checkout principal e ficam sem dependência até o `npm ci` terminar. O check só alcança o que as dependências diretas importam; os outros 8 arquivos de 0 byte que sumiram no Neo (`@poppinss/dumper`, `youch-core`, `fast-xml-builder`, `fast-xml-parser`, `smart-buffer`, `undici`) só voltam com o reparo completo ou apagando esses pacotes também.
2a. `npm run setup-hooks` — instala o hook `pre-commit` (regenera `context/sources.md` automaticamente ao editar `seed/sources.csv`; **e, desde o #8878, também recusa `git commit` direto em `master`/`main` neste checkout** — ver `scripts/lib/master-commit-guard.ts`). No checkout compartilhado do `300` isto é especialmente importante: é o único guard que cobre commit feito pelo agente NATIVO do gateway Hermes/Telegram (fora do Claude Code inteiramente, então `.claude/hooks/block-continuo-master-commit.mjs` não o alcança) — reinstalar sempre que o checkout for recriado (hooks git não são versionados).
   O mesmo comando instala o `pre-push` (#16378), que recusa o push de segredo (formatos conhecidos e valores do `.env` local); o `npm install` também o instala.
2b. **`data/` mora no Google Drive da diaria.editor, não no repo (#12359, virada em 11/11/2026; antes era o OneDrive).** A pasta `data/` é um link local para a pasta `diaria-studio-data` da conta diaria.editor (sync entre máquinas; o que é business-sensitive não vai pro GH). Criar 1x por máquina, **antes de rodar qualquer skill** (`data/` não existe num clone fresco, e scripts que tentarem escrever ali vão falhar):
   - Linux (`300`): `ln -s /mnt/hd-sata/GoogleDrive-diaria/diaria-studio-data data`. É a cópia local do bisync dedicado de `data/` (#12478, `docs/scheduled-tasks-registry.md`, `diaria-gdrive-data-bisync`), fora do espelho do Drive inteiro da vjpixel em `/mnt/hd-sata/GoogleDrive`.
   - Windows (Neo): adicionar a diaria.editor ao Drive for desktop (monta em `I:`) e criar `New-Item -ItemType Junction -Path "data" -Target "I:\Meu Drive\diaria-studio-data"`. O junction aponta para a pasta da própria diaria.editor, **nunca** para um atalho no Meu Drive de outra conta: o que fosse gravado pelo atalho nasceria com outro dono, e o `300` não conseguiria apagar. Para manter os dados locais, no Explorador abra `I:\Meu Drive`, use **Shift + botão direito** na pasta (ou botão direito › **Mostrar mais opções**) › **Acesso off-line** › **Disponível off-line**. No Windows 11, o Drive for desktop só aparece nesse menu antigo; Configurações › Personalização › Menu de contexto não lista o Google Drive, mesmo após reiniciá-lo.
     - Marcar **`diaria-studio-data`**, destino de `diaria-studio\data`.
     - Marcar **`agente-ia`**, destino da junção do projeto `agente-ia`.
     - Marcar **`fluxo-criativo-data`**, destino das 5 junções do `fluxo-criativo`; o backup das 21h do `300` lê essas pastas por sftp.
     - Deixar **`diaria-studio-video` (102 GB) fora**: a montagem lê só o bruto do dia, sob demanda.
     - Aguardar o download e comparar o tamanho de `%LOCALAPPDATA%\Google\DriveFS\<conta>\content_cache` com o tamanho das três pastas marcadas para conferir se o conteúdo foi baixado. `attrib` e os atributos de cloud file do Windows não servem para essa verificação: o Drive for desktop monta um volume próprio e todos os arquivos aparecem sem flag.
   - macOS: o Mac não tem `data/` (#12366, decisão do editor de 08/11/2026).
   - **Depois de criar o link, liberar a pasta real (#17306), num terminal seu, fora da sessão do Claude:** `npx tsx scripts/setup-data-permission.ts`, e reabrir a sessão. Sem isso, em modo `auto`, o Claude Code pede aprovação para gravar em `data/`. O script inclui só a pasta `diaria-studio-data` em `permissions.additionalDirectories` do `.claude/settings.local.json`, que fica fora do git: rodar uma vez por máquina. `--check` só confere; o Stage 0 o roda e avisa. As credenciais continuam negadas à leitura pelo caminho real: o `.claude/settings.json` nega `Read(//**/.credentials*)` e `Read(//**/.fb-credentials*)` no disco todo, cópias incluídas, e o `--check` avisa se as regras faltarem. Isso cobre as ferramentas de arquivo e os comandos de leitura que o Claude Code reconhece no Bash, não um script que abra o arquivo por conta própria, nem busca recursiva no Bash (`grep -r`). No Windows, sessão aberta num worktree lê o settings local do próprio worktree, então continua pedindo aprovação.

   Toda `data/` está em `.gitignore` blanket: nada lá dentro vai pro repo. As duas máquinas precisam estar no **mesmo backend**: máquinas em backends diferentes quebram o merge lock e o `session-registry` em silêncio. Os arquivos locais por máquina (`run-log.jsonl`, `.mp4`, WAL/SHM) saem de uma lista única (`scripts/lib/data-sync-exclusions.ts`) que vira o filtro do bisync do `300`: eles não chegam ao HD do `300`. O Drive for desktop do Neo não tem esse filtro, então os do Neo sobem para a nuvem da diaria.editor (ocupam cota, mas não chegam ao `300`).
3. `npm run sync-sources` para gerar `context/sources.md`.
3a. **Instalar a skill `humanizador`** (repo separado, instalação global — não é vendorada aqui, ver #1676):
   ```bash
   git clone https://github.com/vjpixel/humanizador.git ~/.claude/skills/humanizador
   ```
   **Não é opcional:** o Stage 2 invoca `Skill("humanizador", …)` 2× (newsletter + social) e, por decisão do #1072, ausência/no-op = **abort do Stage 2** após 3 retries — nunca fallback silencioso. `verify-stage-2` também trata `02-humanized.md ≠ 02-normalized.md` como invariante. Confirme com `/humanizador` ou reabrindo o Claude Code.
3b. **Plugin `pr-review-toolkit`** (agentes do review automatizado, #4234). A habilitação já vem versionada em `.claude/settings.json` (`enabledPlugins`), mas os arquivos do plugin vêm do marketplace por máquina — na 1ª sessão de um clone novo, rodar:
   ```
   /plugin install pr-review-toolkit@claude-plugins-official
   /reload-plugins
   ```
   Confirme com `/agents`: `pr-review-toolkit:code-reviewer` deve aparecer. **É opcional de propósito** — sem ele o hook pós-PR e as Fases 1.5 caem no `general-purpose` com rubrico inline (review pior, nunca review nenhum). Diferente do `humanizador` (3a), que aborta o Stage 2 se faltar.
3c. **Plugin `memelab` (obrigatório, #16661).** Fornece `/memelab:encerra`, regras de trabalho e a guarda `block-secret-in-file`. `enabledPlugins` só habilita: cada máquina precisa instalar os arquivos. Recomendamos escopo `user` para funcionar também nos worktrees. Na raiz do clone:
   ```bash
   claude plugin marketplace add vjpixel/memelab
   claude plugin marketplace update memelab
   claude plugin install memelab@memelab --scope user
   claude plugin list
   ```
   Se o marketplace já estiver cadastrado, pule o `add`. Reabra a sessão e confirme `/memelab:encerra`. Para atualizar o plugin já instalado: `claude plugin update memelab@memelab --scope user`.

   O hook `SessionStart` compara `enabledPlugins` com o registro local `installed_plugins.json` e confere o diretório de instalação. Plugin ausente avisa com o comando de instalação; registro indisponível avisa que a conferência não pôde ser feita. É leitura local, sem rede, sem instalação automática e sem bloquear. Codex CLI não executa esses hooks: confira manualmente com `claude plugin list`. A conferência em Neo, Mac e `300` deve ser registrada na #16661; este passo não comprova o estado dessas máquinas.
4. Abrir Claude Code neste diretório: `cd diaria-studio && claude`.
5. Confirmar que os MCPs estão ativos: `/mcp` deve listar `clarice` (HTTP, de `.mcp.json` — header-auth via `headersHelper` que lê `CLARICE_API_KEY` do `.env`, #11251, **não** OAuth; a var do ambiente só entra pelo `${CLARICE_API_KEY}` estático, quando o helper não roda ou devolve `{}`; 401 com a key certa no `.env` = pasta do projeto sem trust aceito, o helper não roda), `claude.ai Beehiiv` e `claude.ai Gmail` (conectores nativos). Para Fase 2 (imagens), instalar ComfyUI local (ver `docs/comfyui-setup.md`). Para Fase 3 (publicação), instalar e logar a extensão `Claude in Chrome` em Beehiiv/LinkedIn/Facebook (ver `docs/browser-publish-setup.md`). Para o MCP `google-ads` (opcional): requer `pipx` (para instalar o servidor) + `GOOGLE_ADS_SERVICE_ACCOUNT_JSON` via Doppler materializada com `npx tsx scripts/materialize-google-ads-credentials.ts` — ver `docs/google-ads-api-setup.md` (#6450). **Instalar o servidor com `pipx install --force git+https://github.com/googleads/google-ads-mcp.git@70f2665fda9e56b067428222929b9195d8573e01`** (#8994; commit fixado no #16391, o mesmo de `GOOGLE_ADS_MCP_SPEC` em `scripts/mcp/mcp-wrapper-core.mjs`; reinstalar em toda máquina quando o SHA mudar, porque o wrapper prefere o binário já instalado): o wrapper `scripts/mcp/run-google-ads-mcp.mjs` usa o binário instalado quando existe e só cai em `pipx run --spec` (que re-resolve o repo git — medido 54,5s com cache frio no Neo, acima do timeout de 30s do harness; 9,3s com cache quente) se ele faltar, avisando em stderr.
5a. **MCP `doppler` (opcional, #8676) — consulta interativa de secrets dentro da sessão.** Distinto do `doppler run` (injeção de env vars em processos automatizados, inalterado) — este MCP é pra buscar/conferir um secret sem sair da sessão. `.mcp.json` já declara o server (wrapper `scripts/mcp/run-doppler-mcp.mjs`, que sobe com `--read-only` o `@dopplerhq/mcp-server` instalado com as dependências do projeto, devDependency com versão exata (#16391), e repassa `DOPPLER_MCP_TOKEN` como `DOPPLER_TOKEN` e, sem token, sai com erro claro em stderr em vez de subir o servidor vazio — #8994). Gerar um **Service Account Token dedicado, escopo SOMENTE LEITURA** no painel do Doppler (workspace `diar.ia.br` → Access → Service Tokens) — **não reusar** o token que autentica `doppler login`/`doppler run` nesta máquina, que tem escopo mais amplo do que uma sessão interativa precisa (princípio de menor privilégio; o pedido original da #8676 já sinalizava isso). Gravar como `DOPPLER_MCP_TOKEN=` no `.env` do projeto (o wrapper lê de lá, #8994; variável de ambiente exportada também vale e tem precedência) — nunca literal em `.mcp.json` nem em arquivo versionado. O `--read-only` no comando bloqueia os write tools no client, mas é defesa em profundidade — o escopo do token é a defesa real (docs.doppler.com/docs/mcp confirma: "all token permissions are ultimately validated by the Doppler API"). Confirmar com `/mcp`.
5b. **MCPs stdio `google-ads` e `doppler` sobem por wrapper Node (#8994).** O harness interpola `${VAR}` do `.mcp.json` só a partir do ambiente do próprio processo do Claude Code, que **não** carrega o `.env` do projeto — credencial que vive só no `.env` chegava vazia ao servidor. Por isso `.mcp.json` aponta `node scripts/mcp/run-{google-ads,doppler}-mcp.mjs`, que leem do `.env` só as chaves que o servidor usa (`GOOGLE_ADS_*`/`GOOGLE_APPLICATION_CREDENTIALS`; `DOPPLER_MCP_TOKEN`), sem sobrescrever var já presente e não vazia no ambiente. O servidor filho não herda o ambiente do harness inteiro (#16391): recebe só `PATH`, `HOME`, proxy/CA, as variáveis de sistema do Windows e as próprias (`buildChildEnv`). Basta a credencial estar no `.env` — não precisa exportar como variável de usuário do Windows. Os `args` do `.mcp.json` são caminhos relativos à raiz do repo: a sessão do Claude Code precisa começar na raiz do repo (não num subdiretório) para os wrappers serem encontrados.
6. **Inbox editorial** (endereço em `docs/gmail-inbox-setup.md`): nenhum setup necessário — o drain busca direto na pasta Enviados da conta pessoal. Isso permite enviar links/temas durante o dia que são considerados na próxima edição automaticamente.
7. Rodar `/diaria-atualiza-audiencia` para importar respostas de survey do Beehiiv em `data/audience-raw.json` (re-rodar semanalmente ou quando quiser recalibrar). O `context/audience-profile.md` é regenerado automaticamente no Stage 0, combinando CTR comportamental (primário) e survey (secundário).
8. **Config do Claude Code entre máquinas (#4804).** `~/.claude` (settings, comandos, agentes, CLAUDE.md global) é sincronizado via repo privado `github.com/vjpixel/claude-config`, não via OneDrive — nova máquina roda `git clone https://github.com/vjpixel/claude-config.git ~/claude-config && ~/claude-config/bootstrap.sh` (`bootstrap.ps1` no Windows). **A propagação é automática desde o #6310** — antes nada puxava, e config commitada valia só na máquina de origem, em silêncio. Conservador por padrão (nunca força, nunca resolve conflito sozinho); estado do último check em `~/claude-config/.sync-state.json`. Ver `docs/claude-config-sync.md` para o mecanismo completo, o que fica de fora de propósito (credenciais) e o estado pendente do rollout. **`memory/` NÃO fica mais de fora** — a política de "nunca commitar" foi revertida em 06/09/2026 (#7533): sincroniza via repo git próprio e privado (distinto do `claude-config`), `MEMORY.md` é regravado (relendo as linhas editadas à mão, #17939) por `scripts/extract-memory-index.ts`/`scripts/regenerate-memory-index.ts`, e `scripts/memory-sync.ts` faz o auto-commit + `pull --rebase` — ver `docs/claude-config-sync.md` §"Política de `memory/`" para o setup manual 1x do repo remoto.

   **⚠️ Máquina nova no Windows: ligar o Modo Desenvolvedor e RELOGAR ANTES do bootstrap** — o privilégio de symlink só entra no token no próximo logon, e sem ele o bootstrap cai num fallback de cópia que faz o `git pull` atualizar o repo sem o conteúdo nunca chegar a `~/.claude`. A falha é silenciosa: a máquina roda config velha indefinidamente (era o estado do Neo até 06/09). Conferir depois, sem confiar no "sucesso" que o bootstrap imprime — comando e diagnóstico em `docs/claude-config-sync.md`.

### Neo: exclusões do Microsoft Defender e medição de disco (#14525)

Passo manual do editor no Neo: em Segurança do Windows → Proteção contra vírus
e ameaças → Gerenciar configurações → Exclusões, avaliar e adicionar os caminhos
locais de `node_modules` deste checkout, do cache do tsx (`%TEMP%\tsx-*`,
selecionando os diretórios reais existentes) e do `content_cache` do Google
DriveFS (identificar o diretório da conta em `%LOCALAPPDATA%\Google\DriveFS`).
Exclusões reduzem a inspeção desses arquivos; o editor decide e aplica a mudança.
O custo é de segurança: o Defender deixa de inspecionar o que for baixado ou
executado nesses caminhos (pacote npm, código compilado pelo tsx, arquivo vindo
do Drive), então um arquivo malicioso ali não é barrado pela varredura em tempo
real (#14631).
Os scripts do projeto não alteram a configuração do Defender. Os logs continuam
em `data/`, sincronizados pelo Drive.

Depois do merge, o editor roda uma edição completa no Neo e compara os contadores
`ReadTransferCount` do GoogleDriveFS e MsMpEng (`Get-CimInstance Win32_Process`)
antes/depois, além do tempo ativo do disco durante os Stages 1 e 4 (meta: abaixo
de 50% sustentados). Não há medição Windows validada pelos testes Linux.
