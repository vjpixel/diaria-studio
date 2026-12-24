import { it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

// #11162: a capa horizontal só consome o --portrait já recortado, então não
// pode exigir o venv do rembg (que só existe no Neo). Sem o venv, o script
// segue até validar os insumos — aqui chega no "não existe" do retrato.
it("capa horizontal não exige o venv do rembg para consumir o retrato já recortado", {
  // #11223: o venv também pode existir no 300 (Linux, bin/python).
  skip: existsSync(new URL("../.venv-rembg/Scripts/python.exe", import.meta.url))
    || existsSync(new URL("../.venv-rembg/bin/python", import.meta.url)),
}, () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/gen-youtube-thumb.ts",
    "261025", "--hook", "IA ladra?", "--portrait", "inexistente.png",
    "--background", "inexistente-fundo.jpg"], { encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  assert.doesNotMatch(result.stderr, /rembg/);
  assert.match(result.stderr, /inexistente\.png não existe/);
});

const python = process.platform === "win32" ? "python" : "python3";
const available = spawnSync(python, ["--version"]).status === 0;

// #11370: no Neo o --output sob data/ (junction do OneDrive) morria com um
// `[Errno 2]` cru. Agora o PNG nasce no temporário do sistema e só depois vai
// pro destino; pasta inacessível vira erro com a causa e o contorno.
it("recorte grava via temporário e explica destino inacessível em data/ (#11370)", { skip: !available }, () => {
  const result = spawnSync(python, ["-c", String.raw`
import os, runpy, tempfile
from pathlib import Path
m = runpy.run_path('scripts/setup-rembg.py')
write_output = m['write_output']
before = set(os.listdir(tempfile.gettempdir()))
with tempfile.TemporaryDirectory() as d:
    missing = Path(d) / 'data' / 'editions' / '2610' / '261028' / 'retrato.png'
    try:
        write_output(missing, b'png')
        raise AssertionError('gravou em pasta inexistente')
    except RuntimeError as e:
        msg = str(e)
        assert 'inacessível pelo Python' in msg, msg
        assert str(missing.parent) in msg, msg
        assert 'fora de data/' in msg, msg
    ok = Path(d) / 'retrato.png'
    write_output(ok, b'png-bytes')
    assert ok.read_bytes() == b'png-bytes'
leftover = [n for n in set(os.listdir(tempfile.gettempdir())) - before if n.startswith('rembg-')]
assert not leftover, leftover
`], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});
it("setup recusa venv errado e versão divergente sem instalar pacotes", { skip: !available }, () => {
  const result = spawnSync(python, ["-c", String.raw`
import runpy, sys
from unittest.mock import patch
m = runpy.run_path('scripts/setup-rembg.py')
check = m['check']
with patch.object(sys, 'version_info', (3,11,9)), patch.object(sys, 'prefix', '/wrong-venv'):
    try:
        check()
        raise AssertionError('aceitou Python global')
    except RuntimeError as e:
        assert 'venv' in str(e) and 'py -3.11' in str(e)
with patch.object(sys, 'version_info', (3,11,9)), patch.object(sys, 'prefix', str(m['VENV'])), patch('importlib.metadata.version', return_value='0.0.0'):
    try:
        check()
        raise AssertionError('aceitou versão divergente')
    except RuntimeError as e:
        assert 'Versão incorreta' in str(e)
with patch.object(sys, 'argv', ['setup-rembg.py']), patch.object(sys, 'platform', 'darwin'), patch('subprocess.run') as run:
    try:
        m['main']()
        raise AssertionError('instalou no macOS')
    except RuntimeError as e:
        assert 'Neo' in str(e) and '300' in str(e)
    run.assert_not_called()
# #11223: Linux x86_64 (o 300) passa a ser suportado, mas a versão exata segue exigida.
sp = m['supported_platform']
assert sp('linux', 'x86_64') and sp('win32', 'AMD64')
assert not sp('linux', 'aarch64') and not sp('darwin', 'x86_64')
with patch.object(sys, 'argv', ['setup-rembg.py']), patch.object(sys, 'platform', 'linux'), patch('platform.machine', return_value='x86_64'), patch.object(sys, 'version_info', (3,12,3)), patch('subprocess.run') as run:
    try:
        m['main']()
        raise AssertionError('instalou com Python errado no Linux')
    except RuntimeError as e:
        assert '3.11.9' in str(e) and 'uv python' in str(e)
    run.assert_not_called()
`], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

// #16803: no Linux o recorte se reexecuta sob o teto de memória do run-heavy.
it("--input reexecuta pelo run-heavy só no Linux e sem laço (#16803)", { skip: !available }, () => {
  const result = spawnSync(python, ["-c", String.raw`
import os, runpy, sys
from types import SimpleNamespace
from unittest.mock import patch
m = runpy.run_path('scripts/setup-rembg.py')
main, glob = m['main'], m['main'].__globals__

class Checked(Exception):
    pass

def fail_check():
    raise Checked()

class Replaced(Exception):
    pass

def run_main(plat, argv, env, ceiling=True):
    calls = []
    def fake_execv(path, cmd):
        calls.append((path, cmd))
        raise Replaced()
    def fake_run(cmd, **kw):
        raise AssertionError('o python tem de ser substituido, nao esperar um filho')
    with patch.dict(os.environ, env, clear=False), patch.object(sys, 'platform', plat), \
         patch.object(sys, 'argv', ['setup-rembg.py', *argv]), patch('subprocess.run', fake_run), patch('os.execv', fake_execv), \
         patch('shutil.which', return_value='/usr/bin/node'), patch.dict(glob, {'check': fail_check, 'has_memory_ceiling': lambda: ceiling}):
        if 'DIARIA_HEAVY_JOB' not in env:
            os.environ.pop('DIARIA_HEAVY_JOB', None)
        try:
            main()
        except SystemExit as e:
            return calls, ('exit', e.code)
        except Replaced:
            return calls, ('exec', None)
        except Checked:
            return calls, ('local', None)
    return calls, ('fim', None)

args = ['--input', 'in.png', '--output', 'out.png']
calls, end = run_main('linux', args, {})
assert end == ('exec', None), end
path, cmd = calls[0]
assert path == cmd[0], (path, cmd)
assert cmd[0] == '/usr/bin/node' and cmd[1].endswith('cli.mjs') and cmd[2].endswith('run-heavy.ts'), cmd
assert cmd[3] == '--' and cmd[4] == sys.executable and cmd[5].endswith('setup-rembg.py'), cmd
assert cmd[6:] == args, cmd
# DIARIA_HEAVY_JOB=1 sem teto no cgroup não vale: reexecuta
assert run_main('linux', args, {'DIARIA_HEAVY_JOB': '1'}, ceiling=False)[0], 'sem teto tem de reexecutar'
# erro de uso sai antes de reexecutar
for bad in (['--input', 'in.png'], ['--output', 'out.png'], ['--input', 'a.png', '--output', 'a.png']):
    calls, end = run_main('linux', bad, {})
    assert calls == [] and end == ('exit', 2), (bad, calls, end)
# teto lido do próprio cgroup
ceil = m['has_memory_ceiling']
files = {'/proc/self/cgroup': '0::/diaria-heavy-1.scope', '/sys/fs/cgroup/diaria-heavy-1.scope/memory.max': '100'}
assert ceil(files.__getitem__)
assert not ceil({**files, '/sys/fs/cgroup/diaria-heavy-1.scope/memory.max': 'max'}.__getitem__)
# teto de outro scope (sessao, servico) nao vale
assert not ceil({'/proc/self/cgroup': '0::/a.scope', '/sys/fs/cgroup/a.scope/memory.max': '100'}.__getitem__)
def missing(path):
    raise OSError(path)
assert not ceil(missing)
# já dentro do job (sem laço), no Windows e no --check: segue local
for plat, argv, env in [('linux', args, {'DIARIA_HEAVY_JOB': '1'}), ('win32', args, {}), ('linux', ['--check'], {})]:
    calls, end = run_main(plat, argv, env)
    assert calls == [] and end == ('local', None), (plat, argv, calls, end)
`], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});
