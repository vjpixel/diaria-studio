"""#16273: a máquina de escrever bate todas as letras e termina na página limpa."""
import sys

import numpy as np

sys.path.insert(0, sys.argv[1])
import video_unico as v

papel = np.float32([246, 250, 251])
pagina = np.full((v.TOPO, v.W, 3), papel, np.uint8)
for x in (100, 150, 200):
    pagina[150:200, x : x + 30] = 20
pagina[138:145, 155:175] = 20  # acento separado do corpo da 2ª letra
for x in (100, 150):
    pagina[260:300, x : x + 30] = 20

assert np.allclose(v.cor_do_papel(pagina), papel, atol=1)
c = v.letras(pagina, papel)
assert len(c) == 5, c
assert [k[2] for k in c] == [98, 148, 198, 98, 148], c
assert c[1][0] <= 138, f"o acento ficou fora da linha: {c[1]}"

rng = np.random.default_rng(1)
b = v.Batida(rng, pagina, papel)
vazio = np.broadcast_to(papel, pagina.shape).astype(np.float32)
meio = b.compor(vazio.copy(), 0.5, 0)
assert meio[170, 110].max() < 80 and meio[280, 160].min() > 200, "letras fora de ordem"
assert np.array_equal(b.compor(vazio.copy(), 1.2, 1.0), pagina.astype(np.float32)), "não termina na página limpa"
assert np.array_equal(v.sobe(pagina.astype(np.float32), papel, 9.0), vazio), "o papel não sobe inteiro"
