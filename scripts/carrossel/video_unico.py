"""video_unico.py: junta os slides animados do carrossel narrativo num vídeo só (#16273).

Transição padrão de vídeo (aprovada pelo editor em 23/12/2026): embaixo,
pinceladas da cena nova cobrem a antiga; em cima, o papel sobe como numa máquina
de escrever e o texto novo é batido letra por letra. No fim, tinta cor de papel
cobre a pintura e o convite é batido na página inteira. Nunca corte seco.

Uso:
    python -P scripts/carrossel/video_unico.py juntar DIR CENAS SAIDA.mp4
      DIR tem slide-1.mp4 a slide-N.mp4 (de pintura.py montar) e convite.jpg.
"""

import os
import subprocess
import sys
import tempfile
import wave

import cv2
import numpy as np

W, H, FPS = 1080, 1350, 24
CENA, FECHO = 5.0, 5.2  # segundos por cena e do convite
TROCA, ACAO = 1.25, 0.55  # duração das pinceladas; quando a ação da cena começa
BATE0, BATE = 0.80, 0.90  # começo e duração da batida, já sobre a tinta nova
TEXTO = BATE0 + BATE + 0.45  # fim da troca do texto
CONV0, CONV = 1.10, 1.30  # começo e duração da batida do convite
MARCA = 84  # linhas de cima com o nome da marca: não se movem
QUADROS = 108  # quadros de cada slide (ACAO + FINAL de pintura.py)
TAMANHOS = ((380, 96), (190, 50), (150, 46), (820, 150))
PARTES = 3


def f32(x):
    return np.asarray(x, dtype=np.float32)


def ler_cena(pasta, n):
    """Camada de texto (alfa e cor) e as 16 pinturas da cena, sem texto."""
    at = lambda f: os.path.join(pasta, "pintura", f)
    texto = cv2.imdecode(np.fromfile(at(f"base-{n}.png"), np.uint8), cv2.IMREAD_UNCHANGED)
    pinturas = np.load(at(f"limpa-{n}.npy"))
    if texto is None or texto.shape != (H, W, 4) or pinturas.shape != (16, H, W, 3):
        raise SystemExit(f"cena {n}: texto ou pinturas fora do formato; rode montar")
    return (f32(texto[..., 3:]) / 255, f32(texto[..., :3])), pinturas


def sobrepor(x, texto, alfa=None):
    a = texto[0] if alfa is None else alfa
    return f32(x) * (1 - a) + texto[1] * a


def pose(pinturas, t):
    """Pintura t segundos depois de a ação começar: 8 por segundo, depois a tinta segue viva a 4."""
    if t < 0:
        return pinturas[0]
    if t < 2:
        return pinturas[int(t * 8)]
    return pinturas[(14, 13, 15)[int((t - 2) * 4) % 3]]


# --- pinceladas ---


def pincel(rng, comp, larg):
    """Máscara e relevo de uma pincelada, com cerdas."""
    y = np.linspace(-1, 1, larg)[:, None]
    x = np.linspace(0, 1, comp)[None]
    cerda = cv2.GaussianBlur(f32(rng.random((larg, 1))), (1, 5), 1.0)
    cerda = (cerda - cerda.min()) / np.ptp(cerda)
    onda = cv2.resize(f32(rng.random((3, 6))), (comp, larg), interpolation=cv2.INTER_CUBIC)
    a = np.clip((0.80 + 0.2 * cerda - x) * 14, 0, 1) * np.clip((x - 0.07 * (1 - cerda)) * 22, 0, 1)
    a = a * np.clip((1 - np.abs(y) - 0.12 * onda) * 6, 0, 1)
    a = a * np.clip(1.25 - 0.55 * (x > 0.55) * (cerda < 0.3), 0, 1)
    relevo = (cerda - 0.5) * 0.30 + (onda - 0.5) * 0.14 - y * 0.12
    return f32(a), f32(np.broadcast_to(relevo, (larg, comp)))


class Pinceis:
    def __init__(self, rng):
        self.p = {t: [pincel(rng, *t) for _ in range(8)] for t in TAMANHOS}

    def carimbo(self, tam, i, cx, cy, ang, prog, h, w):
        """Recorte da tela atingido, máscara e relevo; None fora da tela."""
        a, relevo = self.p[tam][i]
        comp, larg = tam
        if prog < 1:
            a = a * f32(np.clip((prog - np.linspace(0, 1, comp)[None]) * 9, 0, 1))
        r = int(np.hypot(comp, larg) / 2) + 2
        x0, y0 = max(0, int(cx) - r), max(0, int(cy) - r)
        x1, y1 = min(w, int(cx) + r), min(h, int(cy) + r)
        if x0 >= x1 or y0 >= y1:
            return None
        m = cv2.getRotationMatrix2D((comp / 2, larg / 2), -np.degrees(ang), 1)
        m[0, 2] += cx - comp / 2 - x0
        m[1, 2] += cy - larg / 2 - y0
        s = (x1 - x0, y1 - y0)
        return (slice(y0, y1), slice(x0, x1)), cv2.warpAffine(a, m, s), cv2.warpAffine(relevo, m, s)


def direcao(im):
    """Direção das formas da pintura, para a pincelada acompanhar."""
    g = cv2.GaussianBlur(f32(cv2.cvtColor(im, cv2.COLOR_BGR2GRAY)), (0, 0), 3)
    gx, gy = cv2.Sobel(g, 5, 1, 0), cv2.Sobel(g, 5, 0, 1)
    b = lambda z: cv2.GaussianBlur(z, (0, 0), 16)
    return 0.5 * np.arctan2(2 * b(gx * gy), b(gx * gx) - b(gy * gy)) + np.pi / 2


def radial(x0, y0):
    return lambda x, y: np.hypot(x - x0, (y - y0) * 1.15)


# De onde a tinta nova vem; as transições seguidas nunca repetem a mesma entrada.
ORIGENS = (
    lambda x, y: np.abs(x - W * 0.55) + 0.10 * y,  # do meio para os lados
    radial(W * 0.27, 460),
    lambda x, y: -np.hypot((x - W / 2) * 0.8, y - 420),  # das bordas para o centro
    lambda x, y: x + 0.35 * y,  # da esquerda para a direita
    radial(W * 0.92, 260),
    lambda x, y: -y + 0.35 * np.abs(x - W / 2),  # de baixo para cima
)


class Repintura:
    """Pinceladas em ordem sobre a cena antiga; avança a 12 passos por segundo."""

    def __init__(self, rng, pinceis, k, alvo):
        self.pinceis = pinceis
        self.h, self.w = alvo.shape[:2]
        cor = cv2.GaussianBlur(alvo, (0, 0), 9)
        th = direcao(alvo)
        ordem = ORIGENS[(k - 1) % len(ORIGENS)]
        self.fila = []
        camadas = ((TAMANHOS[0], 78, 0.0, 0.62, 0.20, True), (TAMANHOS[1], 44, 0.13, 0.62, 0.13, True), (TAMANHOS[2], 27, 0.32, 0.64, 0.11, False))
        for tam, passo, ini, dur, vida, pinta_cor in camadas:
            gx, gy = np.meshgrid(np.arange(0, self.w + passo, passo), np.arange(0, self.h + passo, passo))
            x = gx.ravel() + rng.uniform(-0.45, 0.45, gx.size) * passo
            y = gy.ravel() + rng.uniform(-0.45, 0.45, gx.size) * passo
            o = ordem(x, y)
            o = (o - o.min()) / np.ptp(o)
            t = ini + dur * np.clip(o + rng.normal(0, 0.045, o.size), 0, 1)
            for i in range(o.size):
                xi, yi = int(np.clip(x[i], 0, self.w - 1)), int(np.clip(y[i], 0, self.h - 1))
                tinta = f32(cor[yi, xi]) * rng.uniform(0.9, 1.12)
                self.fila.append((t[i], vida, pinta_cor, tam, int(rng.integers(8)), x[i], y[i], th[yi, xi] + rng.normal(0, 0.16), tinta))
        self.fila.sort(key=lambda q: q[0])
        self.i, self.vivas = 0, []
        self.pronto = (np.zeros((self.h, self.w, 3), np.float32), np.zeros((self.h, self.w, 1), np.float32), np.zeros((self.h, self.w, 1), np.float32))

    def _pinta(self, q, prog, cor, a, revela):
        c = self.pinceis.carimbo(q[3], q[4], q[5], q[6], q[7], prog, self.h, self.w)
        if c is None:
            return
        z, m, relevo = c
        m = m[..., None]
        if q[2]:
            cor[z] = cor[z] * (1 - m) + np.clip(q[8] * (1 + relevo[..., None]), 0, 255) * m
            a[z] = a[z] + m * (1 - a[z])
        else:  # a última camada revela a pintura nova
            revela[z] = np.maximum(revela[z], m)

    def avanca(self, t):
        while self.i < len(self.fila) and self.fila[self.i][0] <= t:
            self.vivas.append(self.fila[self.i])
            self.i += 1
        secas = [q for q in self.vivas if t - q[0] >= q[1]]
        self.vivas = [q for q in self.vivas if t - q[0] < q[1]]
        for q in secas:
            self._pinta(q, 1, *self.pronto)
        self.agora = [z.copy() for z in self.pronto]
        for q in self.vivas:
            self._pinta(q, max(0.12, (t - q[0]) / q[1]), *self.agora)
        self.fecha = np.clip((t - (TROCA - 0.17)) / 0.17, 0, 1)

    def compor(self, velha, nova):
        cor, a, revela = self.agora
        x = f32(velha) * (1 - a) + cor * a
        revela = np.maximum(revela, self.fecha)
        return x * (1 - revela) + f32(nova) * revela


# --- máquina de escrever ---


def letras(pagina, papel, cima=MARCA, fim=600, alt=12):
    """Caixas (y0, y1, x0, x1) de cada letra, na ordem de leitura. Faixa baixa até `alt` é acento da linha de baixo."""
    tinta = np.clip((papel - f32(pagina)).max(2) / 200, 0, 1)
    tinta[:cima] = 0
    tinta[tinta < 0.15] = 0
    com = tinta.sum(1) > 2.0
    faixas, solta, y = [], None, cima
    while y < fim:
        if not com[y]:
            y += 1
            continue
        a = y
        while y < fim and com[y]:
            y += 1
        if y - a > alt:
            # Acento separado do corpo entra na linha; senão ele só apareceria no fim.
            faixas.append([solta[0] if solta and a - solta[1] < 12 else a, y])
            solta = None
        elif faixas and a - faixas[-1][1] < 8:
            faixas[-1][1] = y
        else:
            solta = [a, y]
    caixas = []
    for a, b in faixas:
        col = tinta[a:b].max(0) > 0.25
        x = 0
        while x < W:
            if not col[x]:
                x += 1
                continue
            i = x
            while x < W and col[x]:
                x += 1
            caixas.append((max(a - 3, 3), min(b + 3, fim - 3), max(i - 2, 0), min(x + 2, W)))
    return caixas


class Batida:
    """Texto batido letra por letra, com leve desalinho e falha de tinta que se acertam no fim."""

    def __init__(self, rng, pagina, papel, **faixa):
        self.pagina, self.papel = f32(pagina), papel
        self.caixas = letras(pagina, papel, **faixa)
        self.dy = np.rint(rng.normal(0, 1.5, len(self.caixas))).astype(int)
        self.falha = rng.uniform(0, 0.16, len(self.caixas))

    def compor(self, x, t, assenta):
        """`t`: fração batida. `assenta`: 0 a 1, passa para a página limpa."""
        m = t * len(self.caixas)
        for i, (a, b, c, d) in enumerate(self.caixas):
            if i > m:
                break
            dy, f = (0, 0) if assenta > 0 else (self.dy[i], self.falha[i])
            if m - i < 4:
                f = -0.25  # letra recém-batida sai mais forte
            letra = np.clip(self.papel + (self.pagina[a:b, c:d] - self.papel) * (1 - f), 0, 255)
            alvo = x[a + dy : b + dy, c:d]
            alvo[:] = np.minimum(alvo, letra)
        return x * (1 - assenta) + self.pagina * assenta if assenta > 0 else x


class BatidaSobre:
    """O texto claro batido letra por letra sobre a pintura; a marca não se move."""

    def __init__(self, rng, texto):
        self.texto = texto
        papel = np.float32([255, 255, 255])
        self.caixas = letras(np.repeat(255 * (1 - texto[0]), 3, 2), papel)
        self.dy = np.rint(rng.normal(0, 1.5, len(self.caixas))).astype(int)
        self.falha = rng.uniform(0, 0.16, len(self.caixas))

    def compor(self, x, t, assenta):
        cheia = self.texto[0]
        if assenta >= 1:
            return sobrepor(x, self.texto)
        alfa = np.zeros_like(cheia)
        for i, (a, b, c, d) in enumerate(self.caixas):
            if i > t * len(self.caixas):
                break
            z = alfa[a + self.dy[i] : b + self.dy[i], c:d]
            z[:] = np.maximum(z, cheia[a:b, c:d] * (1 - self.falha[i]))
        alfa = alfa * (1 - assenta) + cheia * assenta
        alfa[:MARCA] = cheia[:MARCA]
        cor = np.broadcast_to(self.texto[1].max((0, 1)), self.texto[1].shape)
        return sobrepor(x, (cheia, cor), alfa)


def cor_do_papel(pagina):
    """O tom mais comum da página: margem e entrelinha sempre passam de metade."""
    return np.median(pagina.reshape(-1, 3), 0).astype(np.float32)


class Fecho:
    """Tinta cor de papel cobre a pintura, linha por linha, e o convite é batido por cima."""

    def __init__(self, rng, pinceis, convite):
        self.pinceis, self.papel = pinceis, cor_do_papel(convite)
        self.fila = []
        for r in range(14):
            for j in range(3):
                ida = r % 2 == 0
                x = 120 + j * 420 if ida else W - 120 - j * 420
                ang = (0 if ida else np.pi) + rng.normal(0, 0.035)
                self.fila.append((r * 0.052 + j * 0.05, x, 40 + r * 98 + rng.uniform(-7, 7), ang, int(rng.integers(8))))
        self.batida = Batida(rng, convite, self.papel, cima=0, fim=H, alt=2)

    def compor(self, velha, t):
        a, brilho = np.zeros((H, W, 1), np.float32), np.zeros((H, W, 1), np.float32)
        if t < 1.05:
            for ini, x, y, ang, i in self.fila:
                if t < ini:
                    continue
                c = self.pinceis.carimbo(TAMANHOS[3], i, x, y, ang, float(np.clip((t - ini) / 0.16, 0.1, 1)), H, W)
                if c is None:
                    continue
                z, m, relevo = c
                m = np.clip(m * 1.6, 0, 1)[..., None]
                a[z] = a[z] + m * (1 - a[z])
                brilho[z] = brilho[z] * (1 - m) + relevo[..., None] * m
        alisa = np.clip((t - 0.9) / 0.15, 0, 1)
        a, brilho = np.maximum(a, alisa), brilho * (1 - alisa)
        tinta = np.clip(self.papel * (1 + np.minimum(brilho, 0.02) * 0.55), 0, 255)
        x = f32(velha) * (1 - a) + tinta * a
        if t <= CONV0:
            return x
        return self.batida.compor(x, (t - CONV0) / CONV, np.clip((t - CONV0 - CONV - 0.15) / 0.25, 0, 1))


# --- vídeo ---


def quadros(pasta, cenas, ini, fim):
    """Gera os quadros das partes [ini, fim); a parte `cenas` é o convite."""
    ler = lambda k: ler_cena(pasta, k + 1)
    inicio = lambda k: ACAO if k else 0.35
    antes = ler(ini - 1) if ini else None
    for k in range(ini, fim):
        rng = np.random.default_rng(16273 + k)
        pinceis = Pinceis(rng)
        if k == cenas:
            convite = cv2.imdecode(np.fromfile(os.path.join(pasta, "convite.jpg"), np.uint8), cv2.IMREAD_COLOR)
            if convite is None or convite.shape != (H, W, 3):
                raise SystemExit(f"convite.jpg ausente ou diferente de {W}x{H}")
            fecho = Fecho(rng, pinceis, convite)
            for n in range(round(FECHO * FPS)):
                t = n / FPS
                if t > CONV0 + CONV + 0.45:
                    yield convite
                else:
                    velha = sobrepor(pose(antes[1], CENA + t - inicio(k - 1)), antes[0])
                    yield np.clip(fecho.compor(velha, t), 0, 255).astype(np.uint8)
            return
        texto, pinturas = ler(k)
        if k:
            batida = BatidaSobre(rng, texto)
            repintura = Repintura(rng, pinceis, k, pinturas[0])
        for n in range(round(CENA * FPS)):
            t = n / FPS
            arte = pose(pinturas, t - inicio(k))
            if k and t < TROCA:
                if n % 2 == 0:
                    repintura.avanca(t)
                arte = repintura.compor(sobrepor(pose(antes[1], CENA + t - inicio(k - 1)), antes[0]), arte)
            if k and t < TEXTO:
                x = batida.compor(arte, max(-1, (t - BATE0) / BATE), np.clip((t - TEXTO + 0.30) / 0.25, 0, 1))
            else:
                x = sobrepor(arte, texto)
            yield np.clip(x, 0, 255).astype(np.uint8)
        antes = (texto, pinturas)


def parte(pasta, cenas, ini, fim, saida):
    cmd = ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-"]
    cmd += ["-c:v", "libx264", "-crf", "26", "-preset", "medium", "-pix_fmt", "yuv420p", saida]
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    try:
        for q in quadros(pasta, cenas, ini, fim):
            p.stdin.write(np.ascontiguousarray(q).tobytes())
    except BaseException:
        p.kill()  # solto, ele seguraria o arquivo e a mensagem real se perderia na limpeza da pasta
        p.wait()
        raise
    p.stdin.close()
    if p.wait():
        raise SystemExit(f"ffmpeg falhou ({p.returncode})")


def som(cenas, saida):
    """Pincel, cliques do papel e teclas; sem música."""
    sr, rng = 44100, np.random.default_rng(16273)
    pista = np.zeros(int((cenas * CENA + FECHO) * sr), np.float32)

    def sopro(ini, dur, freq, vol):
        m = int(dur * sr)
        z = np.fft.rfft(rng.normal(0, 1, m))
        fq = np.maximum(np.fft.rfftfreq(m, 1 / sr), 1)
        z = np.fft.irfft(z * np.exp(-(np.log(fq / freq) ** 2) / 0.5), m)
        z = z / np.abs(z).max() * np.sin(np.pi * np.linspace(0, 1, m) ** 0.6) ** 2 * vol
        i = int(ini * sr)
        pista[i : i + m] += f32(z)[: max(0, len(pista) - i)]

    for k in range(1, cenas + 1):
        t = k * CENA
        for j in range(9):
            sopro(t + j * 0.1 + rng.uniform(0, 0.02), rng.uniform(0.13, 0.24), rng.uniform(1300, 2800), rng.uniform(0.10, 0.22))
        ini, dur = (BATE0, BATE) if k < cenas else (CONV0, CONV)
        for j in range(26):
            sopro(t + ini + j * dur / 26 + rng.uniform(0, 0.012), 0.028, rng.uniform(1500, 2300), rng.uniform(0.16, 0.30))
    with wave.open(saida, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes((np.clip(pista, -1, 1) * 32000).astype("<i2").tobytes())


def espera(p, prazo=600):
    """Código de saída; parte travada é encerrada e conta como falha."""
    try:
        return p.wait(prazo)
    except subprocess.TimeoutExpired:
        p.kill()
        return p.wait() or 1


def juntar(pasta, cenas, saida):
    cortes = [round(i * (cenas + 1) / PARTES) for i in range(PARTES + 1)]
    with tempfile.TemporaryDirectory() as tmp:
        at = lambda n: os.path.join(tmp, n)
        ps = [
            subprocess.Popen([sys.executable, "-P", os.path.abspath(__file__), "parte", pasta, str(cenas), str(a), str(b), at(f"{a}.mp4")])
            for a, b in zip(cortes, cortes[1:])
        ]
        # Espera todas antes de olhar o resultado: sair no meio apagaria a pasta das outras.
        if any([espera(p) for p in ps]):
            raise SystemExit("uma das partes do vídeo falhou")
        som(cenas, at("som.wav"))
        with open(at("lista.txt"), "w") as f:
            f.writelines(f"file '{a}.mp4'\n" for a in cortes[:-1])
        cmd = ["ffmpeg", "-v", "error", "-y", "-f", "concat", "-i", "lista.txt", "-i", "som.wav", "-map", "0:v", "-map", "1:a"]
        cmd += ["-c:v", "copy", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", os.path.abspath(saida)]
        if subprocess.run(cmd, cwd=tmp, timeout=120).returncode:
            raise SystemExit("ffmpeg falhou ao juntar as partes")
    # O concat sai com código 0 mesmo quando uma parte não abre: conta os quadros.
    c = cv2.VideoCapture(saida)
    n, esperado = int(c.get(cv2.CAP_PROP_FRAME_COUNT)), round(cenas * CENA * FPS) + round(FECHO * FPS)
    c.release()
    if n != esperado:
        raise SystemExit(f"{saida}: {n} quadros, esperado {esperado}")


if __name__ == "__main__":
    a = sys.argv[1:]
    if len(a) == 4 and a[0] == "juntar":
        juntar(a[1], int(a[2]), a[3])
    elif len(a) == 6 and a[0] == "parte":
        parte(a[1], int(a[2]), int(a[3]), int(a[4]), a[5])
    else:
        raise SystemExit(__doc__)
