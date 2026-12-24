"""#16584: parte travada encerra a árvore no Windows (python e o ffmpeg filho).

cv2 e numpy são trocados por módulos vazios: o que se testa não os usa, e assim
o teste roda em qualquer máquina com Python.

Uso: python video-unico-encerra-16584.py DIR_scripts_carrossel
"""

import subprocess
import sys
import types

sys.modules["cv2"] = types.ModuleType("cv2")
sys.modules["numpy"] = types.ModuleType("numpy")
sys.path.insert(0, sys.argv[1])

import video_unico  # noqa: E402

passos = []


class Travada:
    pid = 4321

    def wait(self, prazo=None):
        if prazo is not None:
            raise subprocess.TimeoutExpired("parte", prazo)
        return 0

    def kill(self):
        passos.append("kill")


def taskkill(cmd, **_):
    passos.append(" ".join(cmd))
    return types.SimpleNamespace(returncode=0)


def sem_taskkill(cmd, **_):
    raise FileNotFoundError("taskkill")


video_unico.subprocess.run = taskkill
video_unico.encerra(Travada(), "win32")
assert passos == ["taskkill /T /F /PID 4321", "kill"], passos

passos.clear()
video_unico.encerra(Travada(), "linux")
assert passos == ["kill"], passos

passos.clear()
video_unico.subprocess.run = sem_taskkill
video_unico.encerra(Travada(), "win32")
assert passos == ["kill"], passos

passos.clear()
assert video_unico.espera(Travada(), 1) == 1
assert passos[-1] == "kill", passos
