"""pintura.py: recorta as folhas do carrossel narrativo e monta o slide animado (#16273).

Chamado por `scripts/carrossel-narrativo.ts`. Cada cena tem 16 pinturas a óleo
que só avançam, sem quadro interpolado: 2 s de ação e 2,5 s de final, em que as
quatro últimas pinturas, da mesma pose, se alternam para a tinta continuar viva.

Uso:
    python -P scripts/carrossel/pintura.py guias ROTEIRO.jpg PREFIXO
      ROTEIRO: folha 4x4 com as 16 poses. Grava PREFIXO-0.jpg a PREFIXO-3.jpg (2x2).
    python -P scripts/carrossel/pintura.py revisao ROTEIRO.jpg SAIDA.jpg
      A folha 4x4 das poses sem o pé que o quadro pronto pode perder, para o carrossel-revisor.
      O recorte das laterais e do topo não aparece nela.
    python -P scripts/carrossel/pintura.py montar ROTEIRO.jpg PREFIXO BASE.png SAIDA.mp4 FINAL.jpg PROVA.jpg
      PREFIXO-0.jpg a PREFIXO-3.jpg são as folhas 2x2 já pintadas; BASE é a camada de texto
      (PNG transparente de 1080x1350). Com CARROSSEL_LIMPA (pasta), as 16 pinturas sem texto
      vão para limpa-N.npy, para o vídeo único.
"""

import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np

W, H, FPS = 1080, 1350, 24
ARTE = (W, H)
AW, AH = 648, 810  # tamanho em que as pinturas são alinhadas
JX, JY, JW, JH = 5.4, 6.75, 637.2, 796.5  # janela de 1,35 dentro do alinhamento
ACAO = [(i, 3) for i in range(16)]  # 8 pinturas por segundo
FINAL = [(i, 6) for i in (14, 13, 15, 12, 14, 13, 15, 12, 14, 15)]  # 4 por segundo
ZOOM, ZOOM_MAX = 1.07, 1.15  # recorte do quadro pronto: o normal, e o teto quando falta pintura
PE_FOLGA = 0.06  # pé que o quadro pronto pode perder sem aviso (#17653); igual a PE_FOLGA em carrossel-rodizio.ts
PENA = 14  # px de mistura entre a pintura e a pose, na borda que a pintura não cobre
RECUSADA = 3  # exit do `revisao` quando a folha não serve (SHEET_REFUSED em carrossel-narrativo.ts)


class FolhaRecusada(SystemExit):
    """A folha das poses não serve; o ambiente está bom."""


FIOS = min(4, os.cpu_count() or 1)  # pinturas tratadas ao mesmo tempo: o OpenCV solta o GIL


def ler(f):
    im = cv2.imdecode(np.fromfile(f, np.uint8), cv2.IMREAD_COLOR)
    if im is None:
        raise SystemExit(f"imagem ilegível: {f}")
    return im


def ler_texto(f):
    """Camada de texto (RGBA) do slide."""
    im = cv2.imdecode(np.fromfile(f, np.uint8), cv2.IMREAD_UNCHANGED)
    if im is None or im.shape != (H, W, 4):
        raise SystemExit(f"base ilegível ou fora de {W}x{H} com transparência: {f}")
    return im


def sobrepor(im, texto):
    a = texto[..., 3:].astype(np.float32) / 255
    return np.clip(im * (1 - a) + texto[..., :3] * a, 0, 255).astype(np.uint8)


def sombra(im):
    """Escurecimento suave atrás do texto: 0,62 até 330 px, some em 700 (igual a SOMBRA em carrossel-narrativo.ts)."""
    a = 0.62 * np.clip((700 - np.arange(H, dtype=np.float32)) / 370, 0, 1)[:, None, None]
    return np.clip(im * (1 - a) + np.float32([36, 12, 8]) * a, 0, 255).astype(np.uint8)


def gravar(f, im, q=95):
    ok, buf = cv2.imencode(".jpg", im, [cv2.IMWRITE_JPEG_QUALITY, q])
    if not ok:
        raise SystemExit(f"não gravou {f}")
    buf.tofile(f)


def emenda_deslocada(saltos, d, a, b, i, t):
    """Confere o corte `i` (índice em `d`, o salto entre i e i+1) contra a emenda deslocada (#16772).

    A referência da nota é medida a partir da divisa ideal: com a emenda deslocada, ela cai ao lado da borda
    de cena, que leva o corte. Só troca `i` por outro pico `s` se a borda em `i` se repetir, coluna a coluna,
    no mesmo pixel à distância `s - i` do extremo da folha. Sem essa prova, `i` fica: em pintura, comparar só a
    força média aceita coincidência de pincelada e piora folhas que a nota acerta."""
    e = d - np.median(d[a:b])  # sem o piso de pincelada
    melhor = i
    for s in range(max(1, a), min(b, len(d) - 1)):
        dist = s - i
        if abs(dist) <= t or e[s] < max(d[s - 1] - d[s] + e[s], d[s + 1] - d[s] + e[s], 0.15 * e[i]):
            continue
        r = len(d) - dist if dist > 0 else -dist - 1
        if (melhor == i or e[s] > e[melhor]) and repete(saltos(i), saltos(r)):
            melhor = s
    return melhor


def repete(x, y):
    """Os dois saltos (colunas x canais, com sinal) são a mesma borda? A média móvel tira o grão da pincelada."""
    x, y = (cv2.blur(v, (1, 9)) for v in (x, y))
    return float(np.abs(x - y).mean()) <= 0.3 * float(np.abs(x).mean())


def linha_continua(deitada, a, b, i):
    """Troca o corte `i` quando ele caiu em pincelada solta e há uma linha contínua entre `a` e `b` (#17281).

    Cobertura é a fração das colunas que saltam mais que o dobro do entorno. A emenda atravessa a folha; um objeto
    que muda de painel pode anular a nota dela pela borda espelhada, e sobra a pincelada. Medido nas folhas da 261223
    e 261224: corte errado em pincelada cobre até 0,22, mas emenda real também desce a 0,20. O 0,25 sozinho não separa
    os dois. A emenda fraca se protege de duas formas: a troca pede uma linha com 0,35 ou mais, e recusa a linha que
    é borda de CENA (#17322): a mesma, à mesma distância de `i`, aparece junto ao extremo da folha, onde não há emenda."""
    topo = max(0, a - 12)
    d = np.abs(np.diff(deitada[topo : b + 14].astype(np.float32), axis=0)).mean(axis=2)

    def cobertura(s):
        s -= topo
        return float((d[s] > 2 * np.median(d[max(0, s - 12) : s + 13], axis=0) + 2).mean())

    if max(cobertura(s) for s in (i - 1, i, i + 1)) >= 0.25:
        return i
    melhor = max(range(a, b), key=cobertura)
    if cobertura(melhor) < 0.35:
        return i
    dist, fim = i - melhor, len(deitada) - 1  # `fim` = quantidade de saltos ao longo do eixo

    def salto(s):
        return deitada[s + 1].astype(np.float32) - deitada[s]

    r = fim - dist if dist > 0 else -dist - 1
    return i if dist and repete(salto(melhor), salto(r)) else melhor


def paineis(im, n, m):
    """Corta a folha n x n na emenda real, que o gerador desloca até ~2%."""
    h, w = im.shape[:2]

    def emendas(tam, eixo):
        d = np.abs(np.diff(im.astype(np.float32), axis=eixo)).mean(axis=(1 - eixo, 2))
        t = max(2, round(tam * 0.003))
        deitada = im if eixo == 0 else im.transpose(1, 0, 2)

        def saltos(i):
            return deitada[i + 1].astype(np.float32) - deitada[i]

        cortes = [0]
        for k in range(1, n):
            c = round(tam * k / n)
            a, b = int(c - tam * 0.022), int(c + tam * 0.022)
            nota = []
            for i in range(a, b):
                off, ref = i - c, 0.0
                # Câmera parada: borda da CENA (o tampo de uma mesa, mais forte que a própria emenda) se repete à
                # mesma distância do pé do último painel (ou do topo do primeiro), onde não há emenda nenhuma.
                if abs(off) > t:
                    r = i + tam - c if off < 0 else off
                    ref = d[max(0, r - t) : r + t + 1].max(initial=0)
                # O peso só desempata: emenda deslocada 2% ainda vale 0,4.
                nota.append(max(0.0, d[i] - ref) * np.exp(-((off / (tam * 0.015)) ** 2) / 2))
            j = int(np.argmax(nota))
            i = emenda_deslocada(saltos, d, a, b, a + j, t) if nota[j] > 0 else c - 1
            cortes.append(linha_continua(deitada, a, b, i) + 1)
        return cortes + [tam]

    y, x = emendas(h, 0), emendas(w, 1)
    ps = [im[y[r] + m : y[r + 1] - m, x[k] + m : x[k + 1] - m] for r in range(n) for k in range(n)]
    # O mesmo corte em todos os painéis: cortar só um faria a cena pular.
    c, b, e, d = np.max([filetes(p) for p in ps], axis=0)
    return [p[c : p.shape[0] - b, e : p.shape[1] - d] for p in ps]


def filetes(p):
    """Quanto cortar em cima, embaixo, à esquerda e à direita: o gerador às vezes risca um filete escuro entre os painéis."""
    cz = cv2.cvtColor(p, cv2.COLOR_BGR2GRAY).astype(np.float32)

    def lado(perfil):
        borda, vizinho = perfil[: len(perfil) // 25], np.median(perfil[len(perfil) // 25 : len(perfil) // 8])
        escuras = np.flatnonzero(borda < vizinho * 0.45)
        # Filete é fino; faixa escura mais larga é a própria cena (o tampo da mesa abaixo de um papel claro).
        return int(escuras[-1]) + 5 if len(escuras) and escuras[-1] < 10 else 0

    h, v = cz.mean(1), cz.mean(0)
    return lado(h), lado(h[::-1]), lado(v), lado(v[::-1])


def pontos(p):
    k, d = cv2.ORB_create(1500).detectAndCompute(cv2.cvtColor(p, cv2.COLOR_BGR2GRAY), None)
    return np.float32([q.pt for q in k]).reshape(-1, 2), d


def casar(a, b):
    """Pares de pontos iguais nos dois painéis: índices em cada um e o deslocamento."""
    if a[1] is None or b[1] is None:
        return np.zeros((0, 2), int), np.zeros((0, 2), np.float32)
    m = cv2.BFMatcher(cv2.NORM_HAMMING, crossCheck=True).match(a[1], b[1])
    ij = np.array([(q.queryIdx, q.trainIdx) for q in m], int).reshape(-1, 2)
    return ij, b[0][ij[:, 1]] - a[0][ij[:, 0]]


def cenario(p, vizinho):
    """Pontos de `p` parados em relação ao painel vizinho da MESMA linha, onde o enquadramento não muda:
    um personagem inteiro subindo contra a parede lisa somaria mais votos que o cenário."""
    p = pontos(p)
    ij, d = casar(p, pontos(vizinho))
    ij = ij[(np.abs(d[:, 0]) <= 4) & (np.abs(d[:, 1]) <= 1.5)]
    return (p[0][ij[:, 0]], p[1][ij[:, 0]]) if len(ij) else (p[0], None)


def desvio(antes, a, b, depois):
    """Quanto o cenário anda do painel `a` (fim de uma linha) para o `b` (começo da outra), em px,
    ou None se não houver consenso. De lado quase não há desvio: as colunas saem iguais."""
    _, d = casar(cenario(a, antes), cenario(b, depois))
    d = d[(np.abs(d[:, 1]) <= a.shape[0] * 0.12) & (np.abs(d[:, 0]) <= a.shape[1] * 0.015)]
    if len(d) < 8:
        return None
    perto = np.abs(d[:, None] - d[None]).max(axis=2) <= 2
    votos = perto.sum(axis=1)
    melhor = int(np.argmax(votos))
    return np.median(d[perto[melhor]], axis=0) if votos[melhor] >= max(8, len(d) * 0.5) else None


def estabilizar(ps, n=4):
    """Os painéis na mesma escala e com o cenário parado.

    O gerador faz uma linha da folha ~5% mais baixa que as outras, com a cena cortada em cima
    ou embaixo. Esticar cada painel até o tamanho final fazia o quadro saltar na troca de linha."""
    acum = [np.zeros(2)]
    for r in range(1, n):
        d = desvio(*ps[r * n - 2 : r * n + 2])
        if d is None:
            print(f"[aviso] linha {r + 1} do roteiro: não deu para conferir o enquadramento; pode haver salto")
            d = np.zeros(2)
        acum.append(acum[-1] + d)
    des = np.round(acum).astype(int)
    x0, y0 = (-des).max(axis=0).clip(0)
    x1 = min(p.shape[1] - des[i // n][0] for i, p in enumerate(ps))
    y1 = min(p.shape[0] - des[i // n][1] for i, p in enumerate(ps))
    w, h = x1 - x0, y1 - y0
    if min(w / ps[0].shape[1], h / ps[0].shape[0]) < 0.8:
        raise FolhaRecusada("o enquadramento do roteiro muda demais entre as linhas: refazer o roteiro")
    # Mesmo formato da arte, sem esticar. De lado a sobra sai por igual; na altura, só do topo, que é o fundo
    # reservado ao texto: no pé ficam as mãos e o objeto da ação (#17653).
    lw, lh = min(w, round(h * ARTE[0] / ARTE[1])), min(h, round(w * ARTE[1] / ARTE[0]))
    x0, y0 = x0 + (w - lw) // 2, y0 + (h - lh)
    return [p[y0 + dy : y0 + dy + lh, x0 + dx : x0 + dx + lw] for i, p in enumerate(ps) for dx, dy in [des[i // n]]]


def poses(roteiro):
    return [cv2.resize(p, ARTE, interpolation=cv2.INTER_LANCZOS4) for p in estabilizar(paineis(ler(roteiro), 4, 10))]


def grade(ims, col, tam):
    t = [cv2.resize(i, tam, interpolation=cv2.INTER_AREA) for i in ims]
    return np.vstack([np.hstack(t[k : k + col]) for k in range(0, len(t), col)])


def cinza(x):
    return cv2.GaussianBlur(cv2.cvtColor(x, cv2.COLOR_BGR2GRAY), (0, 0), 1.5)


def alinhar(p, ref):
    """Transformação que leva a pintura para o lugar da pose, e se é confiável.

    Medido em 5 cenas (#16273): par certo tem correlação de 0,78 a 0,96 e ajuste de até 0,09;
    pintura de outra cena fica abaixo de 0,35. Pose vizinha da mesma cena pode passar: a prova
    continua valendo."""
    q = cv2.resize(p, (AW, AH), interpolation=cv2.INTER_AREA if p.shape[1] >= AW else cv2.INTER_LANCZOS4)
    m = np.eye(2, 3, dtype=np.float32)
    try:
        cc, m = cv2.findTransformECC(cinza(ref), cinza(q), m, cv2.MOTION_AFFINE, (3, 150, 1e-6), None, 9)
    except cv2.error:
        return np.eye(2, 3, dtype=np.float32), False
    ok = cc >= 0.7 and np.abs(m[:, :2] - np.eye(2)).max() <= 0.12 and np.abs(m[:, 2]).max() <= AW * 0.12
    return (m, True) if ok else (np.eye(2, 3, dtype=np.float32), False)


def mapa(p, m):
    """Para cada pixel do quadro final: a posição no alinhamento (u, v) e na pintura (x, y)."""
    u, v = np.meshgrid(
        JX + (np.arange(ARTE[0]) + 0.5) * JW / ARTE[0] - 0.5, JY + (np.arange(ARTE[1]) + 0.5) * JH / ARTE[1] - 0.5
    )
    ph, pw = p.shape[:2]
    x = (m[0, 0] * u + m[0, 1] * v + m[0, 2]) * pw / AW
    y = (m[1, 0] * u + m[1, 1] * v + m[1, 2]) * ph / AH
    return u, v, x, y


def linhas_pintadas(p, m):
    """(topo, pé) das linhas do quadro que a pintura cobre sozinha, sem nada da pose."""
    y = mapa(p, m)[3]
    lado = round(ARTE[0] * (1 - 1 / ZOOM) / 2)  # as laterais saem no recorte
    cheias = np.flatnonzero(((y > 4) & (y < p.shape[0] - 5))[:, lado:-lado].all(axis=1))
    if not len(cheias):
        return 0, ARTE[1]  # nada a salvar com o recorte
    topo, pe = int(cheias[0]), int(cheias[-1]) + 1
    return topo + PENA if topo else 0, pe - PENA if pe < ARTE[1] else pe


def enquadre(faixas):
    """Matriz do recorte único das 16 pinturas, a partir das (topo, pé) pintadas de cada uma.

    Normalmente corta 7% a partir do pé. Se falta pintura no pé, a janela sobe para dentro dela; só amplia
    mais quando ela não cabe entre o topo e o pé pintados (#16771)."""
    topo, pe = max(f[0] for f in faixas), min(f[1] for f in faixas)
    s = max(ZOOM, min(ZOOM_MAX, H / max(pe - topo, 1)))
    ini = max(0.0, min(H - H / s, pe - H / s))
    return np.float32([[s, 0, -(s - 1) / 2 * W], [0, s, -s * ini]])


def pe_perdido(zoom):
    """Fração do pé das poses que o recorte de `enquadre` deixa de fora."""
    s = zoom[1, 1]
    return float(1 - (-zoom[1, 2] / s + H / s) / H)


def encaixar(p, m, pose):
    """Pintura no tamanho final, reamostrada uma vez; a borda que ela não cobre vem da pose."""
    u, v, x, y = mapa(p, m)
    ph, pw = p.shape[:2]
    tinta = cv2.remap(p, x.astype(np.float32), y.astype(np.float32), cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_REPLICATE)
    dentro = (x > 4) & (x < pw - 5) & (y > 4) & (y < ph - 5)
    if dentro.all():
        return tinta
    if not dentro.any():
        raise SystemExit("a pintura não cobre a pose")
    gx = ((u + 0.5) * ARTE[0] / AW - 0.5).astype(np.float32)
    gy = ((v + 0.5) * ARTE[1] / AH - 0.5).astype(np.float32)
    guia = cv2.remap(pose.astype(np.float32), gx, gy, cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_REPLICATE)
    ganho = np.clip(tinta[dentro].std(0) / np.maximum(guia[dentro].std(0), 1), 0.7, 1.5)
    guia = (guia - guia[dentro].mean(0)) * ganho + tinta[dentro].mean(0)
    dist = cv2.distanceTransform(np.pad(dentro.astype(np.uint8), 1, constant_values=1), cv2.DIST_L2, 5)[1:-1, 1:-1]
    a = np.clip(dist / PENA, 0, 1)[..., None]
    return np.clip(tinta * a + guia * (1 - a), 0, 255).astype(np.uint8)


def igualar_cor(pinturas, refs):
    """Cada folha sai com um tom; leva todas para a variação de luz das poses."""
    lab = [cv2.cvtColor(x.astype(np.float32) / 255, cv2.COLOR_BGR2Lab) for x in pinturas]
    med = lambda x: np.concatenate([x.reshape(-1, 3).mean(0), x.reshape(-1, 3).std(0)])
    tem = np.array([med(x) for x in lab])
    quer = np.array([med(cv2.cvtColor(x.astype(np.float32) / 255, cv2.COLOR_BGR2Lab)) for x in refs])
    alvo = quer + (tem - quer).mean(0)
    out = []
    for x, s, t in zip(lab, tem, alvo):
        z = (x - s[:3]) * np.clip(t[3:] / np.maximum(s[3:], 1e-3), 0.8, 1.25) + t[:3]
        out.append(np.clip(cv2.cvtColor(z.astype(np.float32), cv2.COLOR_Lab2BGR) * 255, 0, 255).astype(np.uint8))
    return out


def movimento(ref):
    """Máscara (0 a 1) do que está em outro lugar em relação à última pose."""
    cz = [cv2.GaussianBlur(cv2.cvtColor(x, cv2.COLOR_BGR2GRAY), (0, 0), 4).astype(np.float32) for x in ref]
    k = lambda n: cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (n, n))
    out = []
    for c in cz:
        m = (np.abs(c - cz[15]) > 9).astype(np.uint8)
        m = cv2.dilate(cv2.morphologyEx(m, cv2.MORPH_OPEN, k(15)), k(61)).astype(np.float32)
        out.append(cv2.GaussianBlur(m, (0, 0), 12)[..., None])
    return out


def passo(r, fim):
    """Quanto o quadro `r` do roteiro está deslocado em relação ao último: o que não se move dá a maioria dos votos.
    `None` = sem consenso."""
    _, d = casar(pontos(fim), pontos(r))
    d = d[np.abs(d).max(axis=1) <= 45]
    if len(d) >= 12:
        perto = np.abs(d[:, None] - d[None]).max(axis=2) <= 3
        votos = perto.sum(axis=1)
        k = int(np.argmax(votos))
        if votos[k] >= 12:
            return np.median(d[perto[k]], axis=0)
    return None


def fluxo(alvo, x):
    """Deslocamento suave que leva os contornos de `x` para os de `alvo`; a pincelada não entra na conta."""
    g = lambda z: cv2.GaussianBlur(cv2.cvtColor(z, cv2.COLOR_BGR2GRAY), (0, 0), 5)
    a, b = g(alvo), g(x)
    f = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM).calc(a, b, None)
    peso = np.hypot(cv2.Sobel(a, cv2.CV_32F, 1, 0), cv2.Sobel(a, cv2.CV_32F, 0, 1))
    peso = np.where(np.abs(f).max(2) > 16, 0, peso) ** 2 + 1e-3
    bl = lambda z: cv2.GaussianBlur(z, (0, 0), 18)
    return np.dstack([bl(f[..., c] * peso) / (bl(peso) + 0.5) for c in (0, 1)])


def firmar(out, ref):
    """A pincelada muda na tela toda; contorno e tom, não. Os dois mudando de lugar a cada pintura faziam a tela tremer.

    Devolve também quanto cada quadro foi deslocado, (dx, dy): a borda que entra é reflexo."""
    des = [passo(r, ref[15]) for r in ref]
    sem = sum(d is None for d in des)
    if sem:
        print(f"[aviso] {sem} quadro(s) do roteiro não deu para alinhar ao último; pode haver tremor")
    des = [np.zeros(2) if d is None else d for d in des]
    ref, out = ([cv2.warpAffine(x, np.float32([[1, 0, -d[0]], [0, 1, -d[1]]]), (W, H), flags=cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_REFLECT) for x, d in zip(xs, des)] for xs in (ref, out))
    ms = movimento(ref)
    gx, gy = np.meshgrid(np.arange(W, dtype=np.float32), np.arange(H, dtype=np.float32))

    def leva(x, alvo):
        for _ in range(2):
            f = fluxo(alvo, x)
            x = cv2.remap(x, gx + f[..., 0], gy + f[..., 1], cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_REFLECT)
        return x

    base = leva(out[15], ref[15])
    baixa = lambda z: cv2.GaussianBlur(z.astype(np.float32), (0, 0), 22)
    tom = baixa(base)
    # Silhueta (contorno forte depois de apagar a pincelada): ali a pintura parada pesa mais.
    c = cv2.GaussianBlur(cv2.cvtColor(base, cv2.COLOR_BGR2GRAY).astype(np.float32), (0, 0), 7)
    c = np.hypot(cv2.Sobel(c, 5, 1, 0), cv2.Sobel(c, 5, 0, 1))
    c = 0.65 * np.clip(cv2.GaussianBlur(np.clip(c / np.quantile(c, 0.97), 0, 1), (0, 0), 5) * 1.6, 0, 1)[..., None]
    def firme(x, r, m):
        # Onde nada se move, o alvo é a própria última pintura; no resto, a pose do roteiro.
        alvo = np.clip(base * (1 - m) + r * m, 0, 255).astype(np.uint8)
        x = leva(x, alvo).astype(np.float32)
        x += (tom - baixa(x)) * (1 - m)
        a = c * (1 - m)
        return np.clip(x * (1 - a) + base * a, 0, 255).astype(np.uint8)

    with ThreadPoolExecutor(FIOS) as fios:
        return list(fios.map(firme, out, ref, ms)), des


def guias(roteiro, prefixo):
    r = poses(roteiro)
    for k in range(4):
        gravar(f"{prefixo}-{k}.jpg", grade(r[4 * k : 4 * k + 4], 2, (640, 800)))


def revisao(roteiro, saida):
    """A folha das poses do `montar`, sem o pé que ele ainda pode cortar: é esta que o revisor aprova."""
    pe = round(H * (1 - PE_FOLGA))
    gravar(saida, grade([p[:pe] for p in poses(roteiro)], 4, (400, round(500 * pe / H))), 85)


def gravar_limpas(base, pinturas):
    """As pinturas sem texto, para o vídeo único bater o texto por cima. Só o vídeo pede: ~70 MB por cena."""
    pasta = os.environ.get("CARROSSEL_LIMPA")
    if pasta:
        nome = os.path.basename(base).replace("base-", "limpa-").replace(".png", ".npy")
        np.save(os.path.join(pasta, nome), np.stack(pinturas))


def montar(roteiro, prefixo, base, saida, final, prova):
    ref = poses(roteiro)
    pint = [p for k in range(4) for p in paineis(ler(f"{prefixo}-{k}.jpg"), 2, 18)]
    def assenta(p, r):
        m, ok = alinhar(p, cv2.resize(r, (AW, AH), interpolation=cv2.INTER_AREA))
        return encaixar(p, m, r), ok, linhas_pintadas(p, m)

    with ThreadPoolExecutor(FIOS) as fios:
        assentadas = list(fios.map(assenta, pint, ref))
    for i, (_, ok, _) in enumerate(assentadas):
        if not ok:
            print(f"[aviso] pintura {i + 1} não bate com a pose do roteiro: conferir a prova")
    out, des = firmar(igualar_cor([x for x, _, _ in assentadas], ref), ref)
    # Tira a faixa lisa das laterais e a do pé, onde a pintura não cobre a pose.
    faixas = [(f[0] - d[1], min(f[1] - d[1], H)) for (_, _, f), d in zip(assentadas, des)]
    zoom = enquadre(faixas)
    if min(f[1] for f in faixas) - max(f[0] for f in faixas) < H / ZOOM_MAX:
        print("[aviso] a pintura não cobre o quadro: pode sobrar faixa na borda; conferir a prova")
    if pe_perdido(zoom) > PE_FOLGA:
        print(f"[aviso] o quadro pronto corta {pe_perdido(zoom):.0%} do pé, mais do que o revisor viu: conferir a prova")
    out = [cv2.warpAffine(x, zoom, (W, H), flags=cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_REFLECT) for x in out]
    texto = ler_texto(base)
    out = [sombra(x) for x in out]

    def quadro(i):
        return sobrepor(out[i], texto)

    gravar_limpas(base, out)
    cmd = ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-"]
    cmd += ["-c:v", "libx264", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart", saida]
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    for i, n in ACAO + FINAL:
        b = quadro(i).tobytes()
        for _ in range(n):
            p.stdin.write(b)
    p.stdin.close()
    if p.wait():
        raise SystemExit(f"ffmpeg falhou ({p.returncode})")
    gravar(final, quadro(15), 92)
    gravar(prova, grade(out, 4, (320, 400)), 90)


if __name__ == "__main__":
    a = sys.argv[1:]
    if len(a) == 3 and a[0] == "guias":
        guias(*a[1:])
    elif len(a) == 3 and a[0] == "revisao":
        try:
            revisao(*a[1:])
        except FolhaRecusada as e:
            print(e, file=sys.stderr)
            sys.exit(RECUSADA)
    elif len(a) == 7 and a[0] == "montar":
        montar(*a[1:])
    else:
        raise SystemExit(__doc__)
