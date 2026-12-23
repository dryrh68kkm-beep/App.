"""ทดสอบแอปรายรับรายจ่าย 2 เครื่อง (ข้อมูลจำลองเท่านั้น)

    node tests/dev_worker.mjs                         # Worker จำลอง พอร์ต 8787 รหัส test-pass
    python -m http.server 8800 --bind 127.0.0.1      # รันที่โฟลเดอร์หลักของ repo
    python tests/e2e_test.py
"""
import base64
import os

from playwright.sync_api import sync_playwright

URL = os.environ.get("APP_URL", "http://127.0.0.1:8800/")
API = os.environ.get("API_URL", "http://127.0.0.1:8787")
CHROMIUM = os.environ.get("CHROMIUM_PATH")


def device(browser, errors):
    ctx = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True)
    page = ctx.new_page()
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" and "401" not in m.text and "INTERNET_DISCONNECTED" not in m.text else None)
    page.goto(URL)
    return ctx, page


def add(page, kind, amount, cat, note=""):
    page.click("#btn-add")
    page.click(f"#type-{kind}")
    page.fill("#f-amount", amount)
    if page.locator(f'#f-cats .chip:text-is("{cat}")').count():
        page.click(f'#f-cats .chip:text-is("{cat}")')
    else:
        page.click("#f-cats .chip.add")
        page.fill("#f-cat-new", cat)
    page.fill("#f-note", note)
    page.click("#tx-save")
    page.wait_for_selector("#tx-dialog[open]", state="detached")


def connect(page, name, password="test-pass"):
    page.click("#btn-settings")
    page.fill("#s-url", API)
    page.fill("#s-pass", password)
    page.fill("#s-member", name)
    page.click("#set-save")


def sync(page):
    page.click("#btn-settings")
    page.click("#btn-sync")
    page.wait_for_timeout(600)
    page.click("#set-cancel")


def main():
    errors = []
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=CHROMIUM) if CHROMIUM else p.chromium.launch()
        ctx_a, a = device(browser, errors)
        ctx_b, b = device(browser, errors)

        # เครื่อง A ใช้แบบไม่เชื่อมต่อก่อน
        assert "ยังไม่เชื่อมต่อ" in a.inner_text("#sync-status")
        add(a, "income", "25,000", "เงินเดือน")
        add(a, "expense", "120.50", "อาหาร", "ข้าวเที่ยง (จำลอง)")
        add(a, "expense", "80", "ค่าขนมแมว")  # หมวดใหม่
        assert a.inner_text("#sum-income") == "25,000", a.inner_text("#sum-income")
        assert a.inner_text("#sum-expense") == "200.5", a.inner_text("#sum-expense")
        assert a.inner_text("#sum-balance") == "24,799.5"

        # พับ/กางการ์ดรายวัน
        a.click(".day .day-head")
        assert a.locator(".day .tx").count() == 0 and "3 รายการ" in a.inner_text(".day-head")
        a.reload()
        assert a.locator(".day.folded").count() == 1  # จำไว้หลังเปิดใหม่
        a.click(".day .day-head")
        assert a.locator(".day .tx").count() == 3

        # รหัสผิด
        connect(a, "พ่อ", "wrong")
        a.wait_for_selector('#set-msg:has-text("ไม่ถูกต้อง")', timeout=5000)
        a.click("#set-cancel")

        # เชื่อมต่อ A แล้วรายการเดิมต้องขึ้นเซิร์ฟเวอร์
        connect(a, "พ่อ")
        a.wait_for_selector("#set-dialog[open]", state="detached", timeout=8000)
        assert "ซิงก์แล้ว" in a.inner_text("#sync-status"), a.inner_text("#sync-status")

        # B เปิดลิงก์ชวน แล้วใส่รหัส
        b.goto(f"{URL}#join={API}")
        b.wait_for_selector("#set-dialog[open]")
        assert b.input_value("#s-url") == API
        b.fill("#s-pass", "test-pass")
        b.fill("#s-member", "แม่")
        b.click("#set-save")
        b.wait_for_selector("#set-dialog[open]", state="detached", timeout=8000)
        assert b.inner_text("#sum-balance") == "24,799.5", b.inner_text("#sum-balance")

        # B เพิ่มและแก้ A ต้องเห็น
        add(b, "expense", "1,500", "น้ำ-ไฟ-เน็ต")
        b.click('.tx:has-text("ค่าขนมแมว")')
        b.fill("#f-amount", "100")
        b.click("#tx-save")
        b.wait_for_timeout(500)
        sync(a)
        assert a.inner_text("#sum-expense") == "1,720.5", a.inner_text("#sum-expense")
        assert "แม่" in a.inner_text("#tx-list")

        # A ออฟไลน์ เพิ่มรายการ → รอส่ง → กลับมาออนไลน์ส่งเอง
        ctx_a.set_offline(True)
        add(a, "expense", "60", "เดินทาง")
        a.wait_for_selector('#sync-status:has-text("รอส่ง 1")', timeout=5000)
        ctx_a.set_offline(False)
        a.evaluate("dispatchEvent(new Event('online'))")
        a.wait_for_selector('#sync-status:has-text("ซิงก์แล้ว")', timeout=5000)

        # ลบที่ A แล้ว B ต้องหาย
        a.once("dialog", lambda d: d.accept())
        a.click('.tx:has-text("เดินทาง")')
        a.click("#tx-delete")
        a.wait_for_timeout(500)
        sync(b)
        assert "เดินทาง" not in b.inner_text("#tx-list")
        assert b.inner_text("#sum-expense") == "1,720.5", b.inner_text("#sum-expense")

        # มุมมองตามหมวด
        b.click("#tab-cats")
        assert "น้ำ-ไฟ-เน็ต" in b.inner_text("#cat-list")
        assert "แม่" in b.inner_text("#member-list")

        # 6 โถ: รายรับ 25,000 → จำเป็น 55% = 13,750 · อาหาร+น้ำไฟ นับในโถจำเป็น · หมวดใหม่ยังไม่มีโถ
        b.click("#tab-jars")
        jars = b.inner_text("#jar-list")
        assert "13,750" in jars and "ใช้ไป 1,620.5" in jars and "1,250" in jars, jars
        assert "ค่าขนมแมว 100" in b.inner_text("#jar-unassigned")
        b.click('#jar-unassigned .chip:has-text("ค่าขนมแมว")')
        b.click('#pick-jars .btn:has-text("ใช้เล่น")')
        b.wait_for_selector("#pick-dialog[open]", state="detached")
        assert b.inner_text("#jar-unassigned") == ""
        assert "เหลือใช้ได้ 2,400" in b.inner_text(".jar:has-text('ใช้เล่น')")
        assert "ปกติ:" in b.inner_text("#jar-mode-note")  # ยังไม่มีหนี้ → โหมดปกติ
        b.click("#jm-debt")
        assert "17,500" in b.inner_text(".jar:has-text('จำเป็น')"), b.inner_text("#jar-list")
        assert "ช่วงปลดหนี้:" in b.inner_text("#jar-mode-note")
        b.click("#jm-normal")
        assert "13,750" in b.inner_text(".jar:has-text('จำเป็น')")
        b.click(".jar:has-text('ให้')")
        b.fill("#j-pct", "7")
        b.click("#jar-form button[type=submit]")
        b.wait_for_selector("#jar-dialog[open]", state="detached")
        assert "สัดส่วนรวม 102%" in b.inner_text("#jar-sum"), b.inner_text("#jar-sum")
        b.click(".jar:has-text('ให้')")
        b.fill("#j-pct", "5")
        b.click("#jar-form button[type=submit]")
        b.click("#tab-list")

        # หนี้สิน: ย้ายรายการที่เป็นยอดหนี้ทั้งก้อนไปหนี้สิน แล้วผ่อนด้วยรายจ่ายที่ตัดยอดหนี้
        b.click("#tab-list")
        add(b, "expense", "1,000,000", "บ้าน/ค่าเช่า", "สินเชื่อบ้าน (จำลอง)")
        assert b.inner_text("#sum-expense") == "1,001,720.5", b.inner_text("#sum-expense")
        b.once("dialog", lambda d: d.accept())
        b.click('.tx:has-text("สินเชื่อบ้าน")')
        b.click("#tx-to-debt")
        b.wait_for_selector("#tx-dialog[open]", state="detached")
        assert b.inner_text("#sum-expense") == "1,720.5", b.inner_text("#sum-expense")
        assert b.inner_text("#sum-debt") == "1,000,000"
        b.click("#tab-debt")
        b.click("#btn-add-debt")
        b.fill("#d-name", "บัตรเครดิต (จำลอง)")
        b.fill("#d-principal", "20000")
        b.click("#debt-form button[type=submit]")
        b.wait_for_selector("#debt-dialog[open]", state="detached")
        assert b.inner_text("#debt-total") == "1,020,000", b.inner_text("#debt-total")
        b.click("#btn-add")
        b.click("#type-expense")
        b.fill("#f-amount", "5000")
        b.click('#f-cats .chip:text-is("ผ่อน/หนี้")')
        b.select_option("#f-debt", label="บัตรเครดิต (จำลอง) (เหลือ 20,000)")
        b.click("#tx-save")
        b.wait_for_selector("#tx-dialog[open]", state="detached")
        b.click("#tab-debt")
        assert b.inner_text("#debt-total") == "1,015,000", b.inner_text("#debt-total")
        assert "จ่ายแล้ว 5,000" in b.inner_text("#debt-list")
        sync(a)
        a.click("#tab-debt")
        assert a.inner_text("#debt-total") == "1,015,000", a.inner_text("#debt-total")
        assert a.inner_text("#sum-expense") == "6,720.5", a.inner_text("#sum-expense")
        # แผนปิดหนี้: ใส่ดอกเบี้ย/ค่างวด แล้วคำนวณ
        b.click("#tab-debt")
        assert b.is_visible("#plan")
        b.click('.debt-item:has-text("บัตรเครดิต (จำลอง)")')
        b.fill("#d-rate", "18")
        b.fill("#d-monthly", "2000")
        b.click("#debt-form button[type=submit]")
        b.wait_for_selector("#debt-dialog[open]", state="detached")
        assert "ยังไม่ได้ใส่ค่างวด: บ้าน/ค่าเช่า · สินเชื่อบ้าน" in b.inner_text("#p-result"), b.inner_text("#p-result")
        b.fill("#p-budget", "")
        b.type("#p-budget", "20000")
        assert b.input_value("#p-budget") == "20,000", b.input_value("#p-budget")
        res = b.inner_text("#p-result")
        assert "ปลอดหนี้" in res and "เกิน 50 ปี" not in res and "ค่างวดรวม 2,000" in res, res
        b.fill("#p-budget", "1000")
        assert "ไม่พอจ่ายค่างวด" in b.inner_text("#p-result")
        b.click("#p-snowball")
        assert "ก้อนที่เหลือน้อยที่สุด" in b.inner_text("#p-strategy")

        # นำเข้าหลายรายการ: ชื่อซ้ำ = อัปเดต (ยอดคงเหลือตามที่ใส่), ชื่อใหม่ = เพิ่ม
        b.click("#btn-import-debt")
        b.fill("#i-text", "ชื่อ\tคงเหลือ\nบัตรเครดิต (จำลอง) | 12,000 | 20% | 1,500\nรถ (จำลอง) | 100,000.50 | - | 5,000 | รวมดอกแล้ว")
        b.fill("#i-member", "แฟน")
        b.once("dialog", lambda d: d.accept())
        b.click("#import-form button[type=submit]")
        b.wait_for_selector("#import-dialog[open]", state="detached")
        assert b.inner_text("#debt-total") == "1,112,000.5", b.inner_text("#debt-total")
        assert "ของ แฟน" in b.inner_text("#debt-list")
        b.click('#p-who .chip:text-is("หนี้ของ แฟน")')
        res = b.inner_text("#p-result")
        assert "รถ (จำลอง)" in res and "สินเชื่อบ้าน" not in res, res
        assert "ที่ แฟน บันทึก" in b.inner_text("#p-hint")
        b.click('#p-who .chip:text-is("ทุกคน")')
        assert "สินเชื่อบ้าน" in b.inner_text("#p-result")
        b.click("#btn-import-debt")
        b.fill("#i-text", "แค่ชื่อ")
        b.click("#import-form button[type=submit]")
        assert "บรรทัด 1" in b.inner_text("#import-error")
        b.click("#import-cancel")
        sync(a)
        a.click("#tab-debt")
        assert a.inner_text("#debt-total") == "1,112,000.5", a.inner_text("#debt-total")
        a.click('.debt-item:has-text("บัตรเครดิต (จำลอง)")')
        assert a.input_value("#d-rate") == "20" and a.input_value("#d-monthly") == "1,500", (a.input_value("#d-rate"), a.input_value("#d-monthly"))
        a.click("#debt-cancel")
        b.click("#tab-list")

        # เปิดใหม่แบบออฟไลน์ยังเห็นข้อมูล
        a.reload()
        ctx_a.set_offline(True)
        a.reload()
        assert a.inner_text("#sum-expense") == "6,720.5"
        assert a.inner_text("#sum-debt") == "1,112,000.5"
        ctx_a.set_offline(False)

        # ย้ายไปเซิร์ฟเวอร์ใหม่ (ว่าง): ครั้งแรกเชื่อมต่อไม่ผ่าน ครั้งที่สองต้องส่งข้อมูลเดิมทั้งหมดขึ้นไป
        API2 = API.replace("8787", "8788")
        a.click("#btn-settings")
        a.fill("#s-url", API2)
        a.fill("#s-pass", "wrong")
        a.click("#set-save")
        a.wait_for_selector('#set-msg:has-text("ไม่ถูกต้อง")', timeout=5000)
        a.fill("#s-pass", "test-pass")
        a.click("#set-save")
        a.wait_for_selector("#set-dialog[open]", state="detached", timeout=8000)
        auth = {"Authorization": "Bearer test-pass"}
        tx2 = [t for t in a.request.get(f"{API2}/api/tx?since=0", headers=auth).json()["items"] if not t["deleted"]]
        debt2 = [d for d in a.request.get(f"{API2}/api/debt?since=0", headers=auth).json()["items"] if not d["deleted"]]
        assert len(tx2) == a.evaluate("JSON.parse(localStorage['money.tx']).filter(t => !t.deleted).length"), len(tx2)
        assert {d["name"] for d in debt2} >= {"บัตรเครดิต (จำลอง)", "รถ (จำลอง)"}, debt2
        assert a.inner_text("#sum-debt") == "1,112,000.5"

        # อ่านจากสลิป: 2 รูป (AI จำลอง: ใบแรกอ่านได้ ใบสองไม่ใช่สลิป)
        png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
        before = a.evaluate("JSON.parse(localStorage['money.tx']).length")
        a.click("#btn-add")
        a.set_input_files("#slip-file", [{"name": "s1.png", "mimeType": "image/png", "buffer": png}, {"name": "s2.png", "mimeType": "image/png", "buffer": png}])
        a.wait_for_selector('#slip-progress:has-text("อ่านได้ 1 จาก 2")', timeout=8000)
        assert a.locator(".slip.bad").count() == 1 and a.locator(".slip:not(.bad)").count() == 1
        assert a.input_value(".slip:not(.bad) input.money") == "1,250.5"
        assert a.input_value('.slip:not(.bad) input[type=date]') == "2026-12-20"
        assert a.input_value('.slip:not(.bad) select[aria-label="หมวด"]') == "อาหาร"
        assert "ร้านป้าแดง · ค่าข้าว" == a.input_value('.slip:not(.bad) input[aria-label="บันทึก"]')
        assert "รวมรายจ่าย" in a.inner_text("#slip-sum") and "1,250.5" in a.inner_text("#slip-sum")
        assert "null" not in a.inner_text("#slip-sum")
        a.click("#slip-save")
        a.wait_for_selector("#slip-dialog[open]", state="detached")
        assert a.evaluate("JSON.parse(localStorage['money.tx']).length") == before + 1
        # อ่านสลิปเดิมซ้ำ → เตือนว่าอาจซ้ำ และไม่ติ๊กไว้
        a.click("#btn-add")
        a.set_input_files("#slip-file", [{"name": "s1.png", "mimeType": "image/png", "buffer": png}])
        a.wait_for_selector('#slip-progress:has-text("อ่านได้ 1 จาก 1")', timeout=8000)
        assert "อาจซ้ำ" in a.inner_text("#slip-list") and a.is_disabled("#slip-save")
        a.click("#slip-cancel")
        sync(a)

        # ส่งออก CSV
        b.click("#btn-settings")
        with b.expect_download() as d:
            b.click("#btn-export")
        csv = open(d.value.path(), encoding="utf-8-sig").read()
        assert "น้ำ-ไฟ-เน็ต" in csv and "บัตรเครดิต (จำลอง)" in csv and "12000.00" in csv and "1500.00" in csv, csv

        browser.close()
    assert not errors, errors
    print("ผ่านทั้งหมด")


if __name__ == "__main__":
    main()
