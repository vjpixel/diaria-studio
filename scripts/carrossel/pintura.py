"""pintura.py: recorta as folhas do carrossel narrativo e monta o slide animado (#16273).

Chamado por `scripts/carrossel-narrativo.ts`. Cada cena tem 16 pinturas a óleo
que só avançam, sem quadro interpolado: 2 s de ação e 2,5 s de final, em que as
três últimas pinturas se alternam para a tinta continuar viva.

Uso:
    python -P scripts/carrossel/pintura.py guias ROTEIRO.jpg PREFIXO
      ROTEIRO: folha 4x4 com as 16 poses. Grava PREFIXO-0.jpg a PREFIXO-3.jpg (2x2).
    python -P scripts/carrossel/pintura.py montar ROTEIRO.jpg PREFIXO BASE.png SAIDA.mp4 FINAL.jpg PROVA.jpg
      PREFIXO-0.jpg a PREFIXO-3.jpg são as folhas 2x2 já pintadas; BASE é o fundo com o texto.
"""

import subprocess
import sys

import cv2
import numpy as np

W, H, TOPO, FPS = 1080, 1350, 550, 24
ARTE = (W, H - TOPO)
AW, AH = 810, 600  # tamanho em que as pinturas são alinhadas
JX, JY, JW, JH = 6.75, 5.0, 796.5, 590.0  # janela de 1,35 dentro do alinhamento
ACAO = [(i, 3) for i in range(16)]  # 8 pinturas por segundo
FINAL = [(i, 6) for i in (14, 13, 15, 14, 13, 15, 14, 13, 15, 14)]  # 4 por segundo


def ler(f):
    im = cv2.imdecode(np.fromfile(f, np.uint8), cv2.IMREAD_COLOR)
    if im is None:
        raise SystemExit(f"imagem ilegível: {f}")
    return im


def gravar(f, im, q=95):
    ok, buf = cv2.imencode(".jpg", im, [cv2.IMWRITE_JPEG_QUALITY, q])
    if not ok:
        raise SystemExit(f"não gravou {f}")
    buf.tofile(f)


def paineis(im, n, m):
    """Corta a folha n x n na emenda real, que o gerador desloca até ~2%."""
    h, w = im.shape[:2]

    def emendas(tam, eixo):
        d = np.abs(np.diff(im.astype(np.float32), axis=eixo)).mean(axis=(1 - eixo, 2))
        cortes = [0]
        for k in range(1, n):
            a, b = int(tam * k / n - tam * 0.022), int(tam * k / n + tam * 0.022)
            cortes.append(a + int(np.argmax(d[a:b])) + 1)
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
        return int(escuras[-1]) + 5 if len(escuras) else 0

    h, v = cz.mean(1), cz.mean(0)
    return lado(h), lado(h[::-1]), lado(v), lado(v[::-1])


def poses(roteiro):
    return [cv2.resize(p, ARTE, interpolation=cv2.INTER_LANCZOS4) for p in paineis(ler(roteiro), 4, 10)]


def grade(ims, col, tam):
    t = [cv2.resize(i, tam, interpolation=cv2.INTER_AREA) for i in ims]
    return np.vstack([np.hstack(t[k : k + col]) for k in range(0, len(t), col)])


def cinza(x):
    return cv2.GaussianBlur(cv2.cvtColor(x, cv2.COLOR_BGR2GRAY), (0, 0), 1.5)


def alinhar(p, ref):
    """Transformação que leva a pintura para o lugar da pose, e se é confiável."""
    q = cv2.resize(p, (AW, AH), interpolation=cv2.INTER_AREA if p.shape[1] >= AW else cv2.INTER_LANCZOS4)
    m = np.eye(2, 3, dtype=np.float32)
    try:
        _, m = cv2.findTransformECC(cinza(ref), cinza(q), m, cv2.MOTION_AFFINE, (3, 150, 1e-6), None, 9)
    except cv2.error:
        return np.eye(2, 3, dtype=np.float32), False
    ok = np.abs(m[:, :2] - np.eye(2)).max() <= 0.08 and np.abs(m[:, 2]).max() <= AW * 0.08
    return (m, True) if ok else (np.eye(2, 3, dtype=np.float32), False)


def encaixar(p, m, pose):
    """Pintura no tamanho final, reamostrada uma vez; a borda que ela não cobre vem da pose."""
    u, v = np.meshgrid(
        JX + (np.arange(ARTE[0]) + 0.5) * JW / ARTE[0] - 0.5, JY + (np.arange(ARTE[1]) + 0.5) * JH / ARTE[1] - 0.5
    )
    ph, pw = p.shape[:2]
    x = (m[0, 0] * u + m[0, 1] * v + m[0, 2]) * pw / AW
    y = (m[1, 0] * u + m[1, 1] * v + m[1, 2]) * ph / AH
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
    a = np.clip(dist / 14, 0, 1)[..., None]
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


def guias(roteiro, prefixo):
    r = poses(roteiro)
    for k in range(4):
        gravar(f"{prefixo}-{k}.jpg", grade(r[4 * k : 4 * k + 4], 2, (724, 536)))


def montar(roteiro, prefixo, base, saida, final, prova):
    ref = poses(roteiro)
    pint = [p for k in range(4) for p in paineis(ler(f"{prefixo}-{k}.jpg"), 2, 18)]
    out = []
    for i, (p, r) in enumerate(zip(pint, ref)):
        m, ok = alinhar(p, cv2.resize(r, (AW, AH), interpolation=cv2.INTER_AREA))
        if not ok:
            print(f"[aviso] pintura {i + 1} não bate com a pose do roteiro: conferir a prova")
        out.append(encaixar(p, m, r))
    out = igualar_cor(out, ref)
    fundo = ler(base)
    if fundo.shape[:2] != (H, W):
        raise SystemExit(f"base com {fundo.shape[1]}x{fundo.shape[0]}, esperado {W}x{H}")

    def quadro(i):
        f = fundo.copy()
        f[TOPO:] = out[i]
        return f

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
    gravar(prova, grade(out, 4, (480, 356)), 90)


if __name__ == "__main__":
    a = sys.argv[1:]
    if len(a) == 3 and a[0] == "guias":
        guias(*a[1:])
    elif len(a) == 7 and a[0] == "montar":
        montar(*a[1:])
    else:
        raise SystemExit(__doc__)
