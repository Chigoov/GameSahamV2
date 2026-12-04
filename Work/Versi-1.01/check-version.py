"""Exercise the production Version candidate through Lainnya on the isolated host."""
from pathlib import Path
from runpy import run_path
from playwright.sync_api import expect, sync_playwright

here = Path(__file__).resolve().parent
root = here.parents[1]
production = (root / "android/app/src/main/assets/www/app.js").read_text(encoding="utf8")
if "function openVersionHistory()" in production:
    candidate = production
else:
    candidate = run_path(str(here / "prepare-preview.py"))["add_version"](production)
url = "http://127.0.0.1:21655/?no_welcome=1&dismiss_absence=1&tab=riset"

with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="msedge")
    for width, scale in [(390, 100), (320, 200)]:
        page = browser.new_page(viewport={"width": width, "height": 844}, is_mobile=True, has_touch=True)
        page.set_default_timeout(7000)
        page.route("**/app.js*", lambda route: route.fulfill(
            content_type="application/javascript; charset=utf-8", body=candidate))
        page.goto(url)
        page.evaluate("(scale) => document.documentElement.style.setProperty('font-size', scale+'%', 'important')", scale)
        rows = page.locator("#view-riset .hub-item-row")
        row = rows.last
        expect(row).to_contain_text("Version")
        row.scroll_into_view_if_needed()
        if width == 390:
            page.screenshot(path=here / "menu-version.png")
        row.click()
        panel = page.get_by_role("region", name="Version", exact=True)
        expect(panel.get_by_role("heading", name="Version", exact=True)).to_be_visible()
        headings = panel.locator("h2").all_text_contents()
        assert headings[:2] == ["Versi 1.01", "Versi 1.0"], headings
        expect(panel.get_by_text("Kandidat", exact=True)).to_be_visible()
        expect(panel.get_by_text("Riwayat IPO punya subtab sendiri.", exact=False)).to_be_visible()
        assert panel.evaluate("el => el.scrollWidth <= el.clientWidth"), (width, scale)
        if width == 390:
            page.screenshot(path=here / "catatan-version.png")
        panel.get_by_role("button", name="Kembali", exact=True).click()
        expect(row).to_be_focused()
        page.close()
print("PASS: posisi menu, urutan versi, catatan kandidat, kembali/fokus, 390/100% dan 320/200%.")
