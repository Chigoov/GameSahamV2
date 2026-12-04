"""Exercise the approved screens with production assets and a fresh Java QA save."""
from argparse import ArgumentParser
from datetime import datetime
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import tempfile
import time
from urllib.error import URLError
from urllib.request import Request, urlopen

from playwright.sync_api import expect, sync_playwright

root = Path(__file__).resolve().parents[2]
evidence = root / "Artifacts/Perbaikan-Keseimbangan-2026-12-05"
parser = ArgumentParser()
parser.add_argument("--classes", type=Path, default=evidence / "integrated/classes")
args = parser.parse_args()
test_classes = args.classes.resolve()
assert test_classes.is_relative_to(root / "Artifacts") and test_classes.is_dir(), test_classes
evidence.mkdir(parents=True, exist_ok=True)
host_dir = Path(tempfile.mkdtemp(prefix="browser-", dir=evidence))
java = Path("C:/Program Files/Android/Android Studio/jbr/bin")
json_library = next((Path.home() / ".gradle/caches/modules-2/files-2.1/org.json/json/20240303").rglob("*.jar"))
android = Path(os.environ["LOCALAPPDATA"]) / "Android/Sdk/platforms/android-36/android.jar"
classpath = os.pathsep.join(map(str, [host_dir, test_classes, json_library, android]))
with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
url = f"http://127.0.0.1:{port}"
epoch = int(datetime.fromisoformat("2026-12-05T00:00:00+00:00").timestamp() * 1000)


def post(path, payload=None):
    body = json.dumps(payload).encode() if payload is not None else None
    request = Request(url + "/" + path, data=body, headers={"Content-Type": "application/json"})
    with urlopen(request, timeout=30 if body else 2) as response:
        return json.load(response)


def bridge(method, *args):
    return post("qa-bridge", {"method": method, "args": args})


def wait_host(process):
    for _ in range(45):
        assert process.poll() is None, (host_dir / "host.log").read_text()
        try:
            assert post("qa-meta")["platform"]["testFixture"]
            return
        except URLError:
            time.sleep(.2)
    raise AssertionError("Host QA tidak siap")


def check_browser():
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="msedge")
        page = browser.new_page(viewport={"width": 390, "height": 844})
        page.set_default_timeout(15000)
        page.add_init_script(f"Date.now = () => {epoch}")
        home = url + "/?no_welcome=1"

        def sizes(region):
            for width, height in [(320, 568), (360, 640), (390, 844), (412, 915), (430, 932), (768, 1024), (1440, 900)]:
                page.set_viewport_size({"width": width, "height": height})
                for scale in (100, 200):
                    page.evaluate("(s) => document.documentElement.style.setProperty('font-size', s+'%', 'important')", scale)
                    assert region.evaluate("el => el.scrollWidth <= el.clientWidth"), (width, height, scale, region.get_attribute("aria-label"))
            page.evaluate("document.documentElement.style.removeProperty('font-size')")
            page.set_viewport_size({"width": 390, "height": 844})

        page.goto(home)
        page.locator("#btn-career").click()
        expect(page.get_by_text("Gaji per hari game")).to_be_visible()
        expect(page.get_by_text("1 dari 2", exact=True)).to_be_visible()
        expect(page.get_by_text("20 dari 30", exact=True)).to_be_visible()
        page.screenshot(path=host_dir / "karier.png")
        sizes(page.get_by_role("region", name="Karier / misi"))
        page.get_by_role("button", name="Kembali", exact=True).click()
        page.get_by_role("button", name="Rincian sponsor", exact=True).click()
        expect(page.get_by_text("Pukul 00.00 WIB dunia nyata", exact=True)).to_be_visible()
        expect(page.get_by_text("Hari game · 1 hari game = 30 menit nyata", exact=True)).to_be_visible()
        expect(page.locator("#btn-sponsor-modal-claim")).to_have_text("Klaim Rp 25.000.000")
        page.locator("#btn-sponsor-modal-claim").click()
        expect(page.locator("#btn-sponsor-modal-claim")).to_be_disabled()
        expect(page.locator("#btn-claim-sponsor")).to_have_text(re.compile("^Klaim berikutnya "))
        expect(page.locator("#btn-sponsor-modal-claim")).to_have_text(page.locator("#btn-claim-sponsor").text_content())
        page.screenshot(path=host_dir / "sponsor.png")
        sizes(page.get_by_role("region", name="Hadiah Sponsor Harian"))
        page.get_by_role("button", name="Kembali", exact=True).click()

        page.goto(home + "&tab=firma")
        if not page.get_by_role("button", name="Dirikan Perusahaan Baru", exact=False).is_visible():
            page.locator("#firma-subtab-usaha").click()
        page.get_by_role("button", name="Dirikan Perusahaan Baru", exact=False).click()
        forecast = page.get_by_role("heading", name="Perkiraan sebelum pendirian")
        expect(forecast).to_be_visible()
        expect(page.get_by_text("Rp 6.000.000", exact=True)).to_be_visible()
        page.locator("#company-capital").fill("24999999")
        expect(page.get_by_role("button", name="Resmikan Pendirian Perusahaan")).to_be_disabled()
        page.locator("#company-capital").fill("25000000")
        before = bridge("getCompanies")
        assert before["companies"] == [], before
        page.screenshot(path=host_dir / "pendirian.png")
        sizes(page.get_by_role("region", name="Dirikan Perusahaan Baru"))
        page.locator("#company-name").fill("Jasa QA Browser")
        page.get_by_role("button", name="Resmikan Pendirian Perusahaan").click()
        expect(page.get_by_role("button", name="Kelola Usaha", exact=True)).to_be_visible()
        firms = bridge("getCompanies")["companies"]
        assert len(firms) == 1 and firms[0]["cash"] == "25000000", firms

        bridge("onAppLifecycleChanged", False)
        assert post("qa-action", {"action": "offsetRealClock", "elapsedMs": 12 * 1_800_000})["success"]
        bridge("onAppLifecycleChanged", True)
        snapshot = bridge("getSnapshot")
        balances = snapshot["offlineCatchupReport"]["companyOperations"]
        assert balances["businesses"][0]["arrears"] > 0 and balances["businesses"][0]["fundingShortfallSince"]
        page.reload()
        report = page.get_by_role("region", name="Laporan Ketidakhadiran", exact=True)
        expect(report.get_by_text("Kekayaan bersih", exact=True)).to_be_visible()
        expect(report.get_by_text("Tunggakan gaji", exact=True)).to_be_visible()
        expect(report.get_by_text("Kekurangan kas sejak", exact=True)).to_be_visible()
        page.screenshot(path=host_dir / "kembali-offline.png")
        sizes(report)
        report.get_by_role("button", name="Lihat keuangan usaha").click()
        detail = page.get_by_role("region", name="Jasa QA Browser")
        expect(detail.get_by_text("Tunggakan gaji", exact=True)).to_be_visible()
        detail.get_by_role("button", name="Ringkasan", exact=True).click()
        expect(detail.get_by_text("Dana tambahan untuk operasi berikutnya", exact=True)).to_be_visible()
        expect(detail.get_by_role("button", name="Tinjau pengajuan pailit")).to_be_visible()
        page.screenshot(path=host_dir / "kas-kurang.png")
        sizes(detail)
        page.get_by_role("button", name="Kembali", exact=True).click()

        page.goto(home + "&tab=riset")
        row = page.locator("#view-riset .hub-item-row").last
        expect(row).to_contain_text("Version")
        row.click()
        version = page.get_by_role("region", name="Version", exact=True)
        expect(version.get_by_text("Denda pinjaman dikenakan", exact=False)).to_be_visible()
        expect(version.get_by_text("Layar Karier menunjukkan", exact=False)).to_be_visible()
        version.get_by_role("button", name="Kembali", exact=True).click()
        expect(row).to_be_focused()
        page.close()


subprocess.run([str(java / "javac.exe"), "-encoding", "UTF-8", "-cp", classpath, "-d", str(host_dir),
                str(root / "Work/WireQaServer.java")], check=True)
with (host_dir / "host.log").open("w", encoding="utf-8") as log:
    process = subprocess.Popen(
        [str(java / "java.exe"), "-Xmx384m", f"-Dqa.fixedEpochMs={epoch}",
         "-cp", classpath, "com.tradingglobal3d.mobile.WireQaServer",
         str(root / "android/app/src/main/assets"), str(host_dir / "qa-save"), str(port)],
        stdout=log, stderr=subprocess.STDOUT, creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        wait_host(process)
        check_browser()
    finally:
        process.terminate()
        process.wait(timeout=10)
print(f"PASS: karier, sponsor, pendirian, laporan offline dan pemulihan, catatan Version. {host_dir}")
