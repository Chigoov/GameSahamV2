"""Launcher server live game interaktif di port 8794 dengan TradingNativeBridge."""
from pathlib import Path
import argparse, hashlib, json, os, socket, subprocess, time, urllib.request, uuid

root = Path(__file__).resolve().parent.parent
parser = argparse.ArgumentParser()
parser.add_argument('--compiled', type=Path, default=Path('Artifacts/Stabilisasi-Kalender-Native-2026-11-12/full-final-02'))
args = parser.parse_args()
baseline = (root / args.compiled).resolve()
assert baseline.is_relative_to(root / 'Artifacts')
out = root / 'Artifacts/LiveGamePreview' / uuid.uuid4().hex[:12]
classes = out / 'classes'
save_dir = out / 'qa-save'
classes.mkdir(parents=True, exist_ok=True)
save_dir.mkdir(parents=True, exist_ok=True)

for entry in json.loads((baseline / 'source-hashes.json').read_text(encoding='utf-8-sig')):
    if hashlib.sha256(Path(entry['Path']).read_bytes()).hexdigest().upper() != entry['Hash'].upper():
        raise SystemExit('Source berubah; kompilasi ulang domain sebelum membuka preview: ' + entry['Path'])

json_jar = next((Path.home() / '.gradle/caches/modules-2/files-2.1/org.json/json/20240303').rglob('*.jar'))
android_jar = Path(os.environ['LOCALAPPDATA']) / 'Android/Sdk/platforms/android-36/android.jar'
cp = os.pathsep.join(map(str, [classes, baseline / 'classes', json_jar, android_jar]))
jbin = Path('C:/Program Files/Android/Android Studio/jbr/bin')

# Compile WireQaServer
subprocess.run([str(jbin/'javac.exe'), '-encoding', 'UTF-8', '-cp', cp, '-d', str(classes), str(root/'Work/WireQaServer.java')], check=True)

port = "8794"
with socket.socket() as probe:
    probe.bind(('127.0.0.1', int(port)))
assets_path = root / 'android/app/src/main/assets'
socket_dir = root / '.socket-qa'
socket_dir.mkdir(parents=True, exist_ok=True)

cmd = [
    str(jbin/'java.exe'),
    f"-Djdk.net.unixdomain.tmpdir={socket_dir}",
    "-cp", cp,
    "com.tradingglobal3d.mobile.WireQaServer",
    str(assets_path),
    str(save_dir),
    port
]

print(f"Starting WireQaServer on port {port}; isolated save: {save_dir}", flush=True)
proc = subprocess.Popen(cmd, cwd=str(root), creationflags=subprocess.CREATE_NO_WINDOW)
(out / 'host.json').write_text(json.dumps({'pid': proc.pid, 'url': f'http://127.0.0.1:{port}', 'save': str(save_dir)}), encoding='utf-8')

# Wait for server ready
ready = False
for _ in range(30):
    if proc.poll() is not None:
        raise SystemExit(f'Preview gagal dimulai: exit {proc.returncode}')
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/qa-meta", timeout=2) as req:
            meta = json.load(req)
        assert meta['platform']['testFixture'] is True
        for name in ('app.js', 'style.css'):
            with urllib.request.urlopen(f'http://127.0.0.1:{port}/{name}', timeout=2) as req:
                assert req.read() == (assets_path / 'www' / name).read_bytes(), name
        ready = True
        print(f"Server READY at http://127.0.0.1:{port}/; source assets verified", flush=True)
        break
    except (OSError, ValueError):
        time.sleep(.2)
if not ready:
    proc.terminate()
    raise SystemExit('Preview belum siap; proses milik launcher dihentikan')

# Keep process alive
proc.wait()
