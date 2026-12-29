"""#16273: folha com uma linha mais baixa (cena cortada em cima) e um objeto em movimento.

Uso: python pintura-estabilizar-16273.test.py PASTA_DO_PINTURA_PY
"""

import sys

import cv2
import numpy as np

sys.path.insert(0, sys.argv[1])
import pintura as p


def cenario(semente):
    rng = np.random.default_rng(semente)
    c = np.full((390, 520, 3), 60, np.uint8)
    for _ in range(260):
        x, y, w, h = (int(v) for v in rng.integers([0, 0, 8, 8], [500, 370, 60, 45]))
        cv2.rectangle(c, (x, y), (x + w, y + h), rng.integers(30, 255, 3).tolist(), -1)
    return c


def paineis(corte):
    ps = []
    for i in range(16):
        c = FUNDO.copy()
        cv2.circle(c, (90 + 22 * i, 200), 45, (20, 220, 240), -1)  # a ação da cena
        ps.append(c[corte:] if i // 4 == LINHA else c)
    return ps


def salto(ps):
    """Diferença média do cenário parado (faixa de baixo, longe da ação) nas trocas de linha."""
    # Abaixo de 1000: no recorte 4:5 o círculo vai até perto de y=870.
    q = [cv2.resize(x, p.ARTE).astype(np.float32)[1000:] for x in ps]
    return max(np.abs(q[4 * r] - q[4 * r - 1]).mean() for r in (1, 2, 3))


FUNDO = cenario(1)
for LINHA in range(4):
    crus = paineis(22)
    antes = salto(crus)
    firmes = p.estabilizar(crus)
    assert len({x.shape for x in firmes}) == 1, "painéis de tamanhos diferentes"
    depois = salto(firmes)
    assert antes > 8 and depois < 1, f"linha {LINHA + 1}: diferença {antes:.1f}, depois {depois:.1f}"

# Folha regular, parede quase lisa e um personagem texturizado subindo por igual: nada a compensar.
parede = np.full((390, 520, 3), 60, np.uint8)
parede[:130] = FUNDO[:130]
figura = cenario(3)[:180, :200]
for passo in (3, 6, 10):
    ps = []
    for i in range(16):
        c = parede.copy()
        y = 205 - passo * i // 2
        c[y : y + 180, 160:360] = figura
        ps.append(c)
    firmes = p.estabilizar(ps)
    q = [x.astype(np.float32)[:100, :150] for x in firmes]
    assert max(np.abs(q[4 * r] - q[4 * r - 1]).mean() for r in (1, 2, 3)) < 1, f"o personagem (passo {passo}) moveu o cenário"

pose = cv2.resize(FUNDO, (p.AW, p.AH))
# Ampliada 9% e fora do centro, como o gerador devolve: o limite antigo (8%) descartava.
m = np.float32([[1.09, 0, -30], [0, 1.09, -40]])
assert p.alinhar(cv2.warpAffine(pose, m, (p.AW, p.AH), borderMode=cv2.BORDER_REFLECT), pose)[1], "pintura certa recusada"
assert not p.alinhar(cv2.resize(cenario(2), (p.AW, p.AH)), pose)[1], "pintura de outra cena aceita"

# #16669: a borda de uma mesa perto da divisa, mais forte que ela, não leva o corte.
folha = np.full((400, 400, 3), 120, np.uint8)
folha[200:] = 170  # divisa exata
folha[207:] = 250  # borda da mesa
assert [x.shape[0] for x in p.paineis(folha, 2, 0)] == [200, 200, 200, 200], "o corte saiu fora da divisa"


def alturas(folha, n=4):
    return [x.shape[0] for x in p.paineis(folha, n, 0)][::n]


# Folha 4x4 de câmera parada: o tampo da mesa, a 1% do pé de todo painel, é mais forte que a emenda.
painel = np.full((400, 400, 3), 40, np.uint8)
painel[320:384] = 200  # a mesa
painel[384:] = 70  # o chão sob ela, emenda fraca com a parede do painel de baixo
assert alturas(np.tile(painel, (4, 4, 1))) == [400] * 4, "a borda da mesa levou o corte"

# Emenda deslocada 1,5% e 2%, com pincelada na própria divisa exata.
ruido = np.random.default_rng(5)
for desvio in (24, -24, 32, -32):
    cortes = [0, 400 + desvio, 800 + desvio, 1200 + desvio, 1600]
    folha = np.zeros((1600, 1600, 3), np.uint8)
    for a, b in zip(cortes, cortes[1:]):
        folha[a : a + 120] = 40
        folha[a + 120 : b] = 170
    folha = np.clip(folha.astype(int) + ruido.integers(-20, 21, folha.shape), 0, 255).astype(np.uint8)
    assert alturas(folha) == list(np.diff(cortes)), f"desvio {desvio}: {alturas(folha)}"

# #16772: emenda deslocada E borda de mesa mais forte, nos dois eixos e sentidos.
for desvio in (24, -24, 32, -32):
    cortes = [0, 400 + desvio, 800 + desvio, 1200 + desvio, 1600]
    folha = np.full((1600, 1600, 3), 40, np.uint8)
    for a, b in zip(cortes, cortes[1:]):
        folha[a + 120 : b - 16] = 200
        folha[b - 16 : b] = 70
    for imagem in (folha, folha[::-1].copy()):
        esperado = list(np.diff(cortes)) if imagem is folha else list(np.diff(cortes))[::-1]
        assert alturas(imagem) == esperado, f"mesa e desvio {desvio}: {alturas(imagem)}, esperado {esperado}"
        ps = p.paineis(imagem.transpose(1, 0, 2).copy(), 4, 0)
        assert [x.shape[1] for x in ps[:4]] == esperado, f"mesa horizontal e desvio {desvio}"

# #16772: bordas nos dois extremos devem compartilhar o deslocamento da emenda.
for desvio in (0, 24, -24, 32, -32):
    cortes = [0, 400 + desvio, 800 + desvio, 1200 + desvio, 1600]
    folha = np.full((1600, 1600, 3), 100, np.uint8)
    for a, b in zip(cortes, cortes[1:]):
        folha[a + 10 : b - 16] = 200
        folha[b - 16 : b] = 40
        folha[a + 130 : b - 130] = 90
    for imagem in (folha, folha[::-1].copy()):
        esperado = list(np.diff(cortes)) if imagem is folha else list(np.diff(cortes))[::-1]
        assert alturas(imagem) == esperado, f"duas bordas e desvio {desvio}: {alturas(imagem)}, esperado {esperado}"
        ps = p.paineis(imagem.transpose(1, 0, 2).copy(), 4, 0)
        assert [x.shape[1] for x in ps[:4]] == esperado, f"duas bordas horizontais e desvio {desvio}"

# #16772: emenda mais forte que a mesa, inclusive desvios pequenos de 6–15 px.
for desvio in (0, 6, -6, 10, -10, 15, -15, 24, -24, 32, -32):
    cortes = [0, 400 + desvio, 800 + desvio, 1200 + desvio, 1600]
    folha = np.full((1600, 1600, 3), 150, np.uint8)
    for a, b in zip(cortes, cortes[1:]):
        folha[a : a + 120] = 200
        folha[b - 16 : b] = 50
    for imagem in (folha, folha[::-1].copy()):
        esperado = list(np.diff(cortes)) if imagem is folha else list(np.diff(cortes))[::-1]
        assert alturas(imagem) == esperado, f"emenda forte e desvio {desvio}: {alturas(imagem)}, esperado {esperado}"
        ps = p.paineis(imagem.transpose(1, 0, 2).copy(), 4, 0)
        assert [x.shape[1] for x in ps[:4]] == esperado, f"emenda forte horizontal e desvio {desvio}"

# #17281: cena pintada, emenda deslocada e um objeto que só na última linha chega perto do pé da folha. A borda
# dele fica à mesma distância do pé que a emenda fica da divisa ideal, anulava a nota e o corte ia para a pincelada.
for desvio in (-14, -24, -32):
    tinta = np.random.default_rng(17281)
    cortes = [0, 400 + desvio, 800 + desvio, 1200 + desvio, 1600]
    folha = np.zeros((1600, 1600, 3), np.float32)
    for linha, (a, b) in enumerate(zip(cortes, cortes[1:])):
        folha[a:b] = 110
        folha[a : a + 120] = 170
        if linha == 3:
            folha[1600 + desvio :, 100:1500] = 230  # o objeto que desceu
    traco = np.zeros((1600, 1600), np.float32)
    for x, y, v in tinta.uniform([0, 0, -30], [1600, 1600, 30], (15000, 3)):
        cv2.line(traco, (int(x), int(y)), (int(x) + 60, int(y) - 12), float(v), 4)
    grao = tinta.integers(-25, 26, folha.shape)  # o grão da tinta: nenhuma linha dele atravessa a folha
    folha = np.clip(folha + traco[..., None] + grao, 0, 255).astype(np.uint8)
    esperado = list(np.diff(cortes))
    assert alturas(folha) == esperado, f"objeto e desvio {desvio}: {alturas(folha)}, esperado {esperado}"
    larguras = [x.shape[1] for x in p.paineis(folha.transpose(1, 0, 2).copy(), 4, 0)[:4]]
    assert larguras == esperado, f"objeto na horizontal e desvio {desvio}: {larguras}"

# #17322: emenda certa e fraca (visível em parte da largura) e um tampo de mesa a 18 px do pé de todo painel. O
# tampo atravessa a folha, mas é borda da cena: a troca por linha contínua não pode levar o corte para ele.
# `tampo` diz a borda do painel onde a mesa está: no pé, ou no topo (o corte iria para mais, não para menos).
for n in (2, 4):
    for tampo in ("pé", "topo"):
        for visivel in (0.2, 0.12):
            tinta = np.random.default_rng(0)
            lado = 1200 // n
            folha = np.full((1200, 1200, 3), 170, np.float32)
            for a in range(0, 1200, lado):
                if tampo == "pé":
                    folha[a + lado - 18 : a + lado] = 60
                    emenda = folha[a : a + int(lado * 0.3)]
                else:
                    folha[a : a + 18] = 60
                    emenda = folha[a + lado - int(lado * 0.3) : a + lado]
                emenda[:] = 62  # quase a cor do tampo: ali a emenda some
                emenda[:, : int(1200 * visivel)] = 90
            traco = np.zeros((1200, 1200), np.float32)
            for x, y, v in tinta.uniform([0, 0, -30], [1200, 1200, 30], (8000, 3)):
                cv2.line(traco, (int(x), int(y)), (int(x) + 60, int(y) - 12), float(v), 4)
            folha = np.clip(folha + traco[..., None] + tinta.integers(-15, 16, folha.shape), 0, 255).astype(np.uint8)
            caso = f"tampo no {tampo}, {n}x{n}, emenda em {visivel:.0%}"
            assert alturas(folha, n) == [lado] * n, f"{caso}: {alturas(folha, n)}"
            larguras = [x.shape[1] for x in p.paineis(folha.transpose(1, 0, 2).copy(), n, 0)[:n]]
            assert larguras == [lado] * n, f"{caso}, na horizontal: {larguras}"

# #17281 numa folha 2x2 (a pintura): a regra da linha contínua continua valendo, com a emenda para menos e para mais.
for desvio in (-18, 18):
    tinta = np.random.default_rng(0)
    corte = 600 + desvio
    folha = np.full((1200, 1200, 3), 110, np.float32)
    for a, b in ((0, corte), (corte, 1200)):
        folha[a : a + 180] = 170
    if desvio < 0:
        folha[1200 + desvio :, 100:-100] = 230  # o objeto no pé do último painel
    else:
        folha[:desvio, 100:-100] = 230  # ou no topo do primeiro
    traco = np.zeros((1200, 1200), np.float32)
    for x, y, v in tinta.uniform([0, 0, -30], [1200, 1200, 30], (8000, 3)):
        cv2.line(traco, (int(x), int(y)), (int(x) + 60, int(y) - 12), float(v), 4)
    folha = np.clip(folha + traco[..., None] + tinta.integers(-15, 16, folha.shape), 0, 255).astype(np.uint8)
    achado = alturas(folha, 2)
    assert abs(achado[0] - corte) <= 1, f"2x2 com objeto e desvio {desvio}: {achado}, esperado {corte}"

# #16669: poses do roteiro deslocadas na horizontal (até 37 px na 261224).
rng = np.random.default_rng(4)
fim = np.full((p.H, p.W, 3), 60, np.uint8)
for _ in range(500):
    x, y, w, h = (int(v) for v in rng.integers([0, 0, 16, 16], [p.W - 40, p.H - 40, 120, 90]))
    cv2.rectangle(fim, (x, y), (x + w, y + h), rng.integers(30, 255, 3).tolist(), -1)
for dx in (37, -20):
    movido = cv2.warpAffine(fim, np.float32([[1, 0, dx], [0, 1, 0]]), (p.W, p.H), borderMode=cv2.BORDER_REFLECT)
    d = p.passo(movido, fim)
    assert np.abs(d - [dx, 0]).max() <= 1, f"deslocamento {d}, esperado ({dx}, 0)"

# Sem consenso é None, não um zero calado.
assert p.passo(np.full((p.H, p.W, 3), 60, np.uint8), fim) is None

# #16772: a última linha enquadrada diferente; sem emenda no candidato, o corte não pode ir para o liso.
folha = np.full((1600, 1600, 3), 150, np.uint8)
for a, s in zip((0, 400, 800, 1200), (30, 30, 30, 16)):
    folha[a : a + 120] = 110
    folha[a + 400 - s : a + 400] = 50
assert alturas(folha) == [400] * 4, f"linhas desiguais: {alturas(folha)}"
assert [x.shape[1] for x in p.paineis(folha.transpose(1, 0, 2).copy(), 4, 0)[:4]] == [400] * 4

# #16772: pincelada que muda de painel a painel. A nota que somava o perfil em toda a janela cortava em
# [393, 387, 413, 407]: a soma da textura vencia a emenda.
pincel = np.random.default_rng(16772)
traco = np.zeros((1600, 1600), np.float32)
for x, y, v in pincel.uniform([0, 0, -45], [1600, 1600, 45], (15000, 3)):
    cv2.line(traco, (int(x), int(y)), (int(x) + 60, int(y) - 3), float(v), 4)
folha = np.full((1600, 1600, 3), 150, np.float32)
for a in (0, 400, 800, 1200):
    folha[a : a + 120] = 165
folha = np.clip(folha + traco[..., None], 0, 255).astype(np.uint8)
assert alturas(folha) == [400] * 4, f"pincelada: {alturas(folha)}"

# #16771: pintura que não cobre o pé: o recorte sobe para dentro dela em vez de mostrar a pose.
normal = p.enquadre([(0, p.H)])
assert np.allclose(normal, [[1.07, 0, -0.035 * p.W], [0, 1.07, -0.07 * p.H]], atol=1e-3), "recorte de sempre mudou"

tinta = np.zeros((p.AH, p.AW, 3), np.uint8)
tinta[..., 1] = 200  # verde
# Pose verde como a tinta, com o pé vermelho: a igualação de cor do preenchimento não apaga o vermelho.
pose_vermelha = tinta[0, 0] * np.ones((p.H, p.W, 3), np.uint8)
pose_vermelha[1270:] = (0, 0, 200)
curta = np.float32([[1.055, 0, -12], [0, 1.052, -20]])  # a transformação medida na capa da 261224
quadro = p.encaixar(tinta, curta, pose_vermelha)
faixa = p.linhas_pintadas(tinta, curta)
assert faixa[1] < p.H - 40, faixa
def recorte(x, m):
    return p.cv2.warpAffine(x, m, (p.W, p.H), borderMode=p.cv2.BORDER_REFLECT)
assert recorte(quadro, normal)[-20:, 100:-100, 2].max() > 100, "o cenário do teste não reproduz a faixa"
m = p.enquadre([faixa, (0, p.H)])
assert recorte(quadro, m)[faixa[0] + 100 :, 40:-40, 2].max() == 0, "sobrou pose no pé"
assert 1.07 <= m[0, 0] < 1.09, f"ampliou demais: {m[0, 0]}"
assert p.enquadre([(300, p.H - 300)])[0, 0] == np.float32(p.ZOOM_MAX), "o teto da ampliação não vale"

# #16773: as pinturas sem texto só são gravadas quando quem chama pede a pasta.
import os
import tempfile

with tempfile.TemporaryDirectory() as tmp:
    base = os.path.join(tmp, "base-1.png")
    os.environ.pop("CARROSSEL_LIMPA", None)
    p.gravar_limpas(base, [pose_vermelha])
    assert not os.listdir(tmp), "gravou sem CARROSSEL_LIMPA"
    os.environ["CARROSSEL_LIMPA"] = tmp
    p.gravar_limpas(base, [pose_vermelha])
    assert os.listdir(tmp) == ["limpa-1.npy"]

# #17653: painel mais estreito que 4:5 (a margem tirada de todos os lados deixa assim): a sobra de altura sai do
# topo, e o objeto no pé do quadro fica inteiro.
base = np.full((520, 400, 3), 60, np.uint8)
base[:500] = cv2.resize(FUNDO, (400, 500))
base[500:] = (0, 0, 220)  # o objeto no pé
firme = p.estabilizar([base.copy() for _ in range(16)])[0]
assert firme.shape[:2] == (500, 400), firme.shape
assert np.array_equal(firme, base[20:]), "a sobra de altura saiu do pé"

# A folha do revisor é a das poses, sem o pé que o quadro pronto ainda pode perder.
with tempfile.TemporaryDirectory() as tmp:
    ida, volta = os.path.join(tmp, "roteiro.png"), os.path.join(tmp, "revisao.jpg")
    painel = np.full((500, 400, 3), 60, np.uint8)
    # Cenário em cinza: o vermelho é só o do objeto.
    painel[:470] = cv2.resize(cv2.cvtColor(cv2.cvtColor(FUNDO, cv2.COLOR_BGR2GRAY), cv2.COLOR_GRAY2BGR), (400, 470))
    painel = cv2.copyMakeBorder(painel, 10, 10, 10, 10, cv2.BORDER_REPLICATE)
    painel[-35:-10] = (0, 0, 220)  # só nos últimos 5% do painel útil
    cv2.imwrite(ida, np.tile(painel, (4, 4, 1)))
    p.revisao(ida, volta)
    folha = p.ler(volta)
    assert folha.shape[:2] == (4 * 470, 4 * 400), folha.shape
    vermelho = (folha[..., 2] > 180) & (folha[..., 1] < 60) & (folha[..., 0] < 60)
    assert not vermelho.any(), "o pé que some no vídeo ainda aparece para o revisor"

# #17653: o pé que o recorte final deixa de fora é medido, e passa da folga quando a pintura acaba cedo.
assert abs(p.pe_perdido(p.enquadre([(0, p.H)]))) < 1e-6
assert abs(p.pe_perdido(p.enquadre([(0, 1215)])) - 0.1) < 1e-3
assert p.pe_perdido(p.enquadre([(0, 1215)])) > p.PE_FOLGA
