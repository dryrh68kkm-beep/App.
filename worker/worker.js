// FamilyMoney API (Cloudflare Worker + D1)
// - ทุกคำขอต้องมีรหัสครอบครัว (ตั้งเป็น secret ชื่อ FAMILY_PASSWORD ใน Cloudflare)
// - เก็บเฉพาะรายการรายรับรายจ่าย ไม่มี log ข้อมูลรายการ
//
// GET  /api/ping              ตรวจรหัส → { ok: true }
// GET  /api/tx?since=<ms>     รายการที่แก้หลังเวลานั้น → { items, now }
// POST /api/tx { items: [] }  บันทึก/แก้/ลบ (deleted: 1) → { saved, now }
// GET/POST /api/debt          หนี้สิน (ชื่อ ยอดหนี้ตั้งต้น ดอกเบี้ย ค่างวด) แบบเดียวกัน
// POST /api/slip { image, cats } อ่านสลิปด้วย Workers AI → { slip } (ไม่เก็บรูป)

const ALLOWED_ORIGINS = [
  "https://dryrh68kkm-beep.github.io",
  "http://127.0.0.1:8800",
  "http://localhost:8800",
];
const MAX_ITEMS = 500;
const MAX_SLIP_BYTES = 3_000_000;
export const SLIP_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Max-Age": "86400",
      Vary: "Origin",
    };
    const json = (body, status = 200) => new Response(JSON.stringify(body), {
      status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return json({ error: "not_found" }, 404);

    if (!env.FAMILY_PASSWORD) return json({ error: "no_password", message: "ยังไม่ได้ตั้งรหัสครอบครัว (FAMILY_PASSWORD)" }, 500);
    if (!env.DB) return json({ error: "no_db", message: "ยังไม่ได้ผูกฐานข้อมูล D1 ชื่อ DB" }, 500);
    const given = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    if (!(await sameSecret(given, env.FAMILY_PASSWORD))) {
      await new Promise((r) => setTimeout(r, 400)); // ชะลอการเดารหัส
      return json({ error: "unauthorized", message: "รหัสครอบครัวไม่ถูกต้อง" }, 401);
    }

    try {
      await ensureSchema(env.DB);
      if (url.pathname === "/api/ping" && request.method === "GET") return json({ ok: true, now: Date.now() });

      if (url.pathname === "/api/slip" && request.method === "POST") {
        if (!env.AI) return json({ error: "no_ai", message: "ยังไม่ได้เปิด Workers AI ให้เซิร์ฟเวอร์ (binding ชื่อ AI)" }, 501);
        if (Number(request.headers.get("Content-Length") || 0) > MAX_SLIP_BYTES) return json({ error: "too_large", message: "รูปใหญ่เกินไป" }, 413);
        const body = await request.json().catch(() => null);
        const image = typeof body?.image === "string" ? body.image : "";
        if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image) || image.length > MAX_SLIP_BYTES) {
          return json({ error: "bad_request", message: "รูปไม่ถูกต้อง" }, 400);
        }
        const cats = Array.isArray(body?.cats) ? body.cats.filter((c) => typeof c === "string").map((c) => c.slice(0, 40)).slice(0, 60) : [];
        try {
          return json({ slip: await readSlip(env, image, cats) });
        } catch {
          return json({ error: "ai", message: "อ่านสลิปไม่สำเร็จ (AI ขัดข้องหรือใช้โควตาวันนี้หมดแล้ว) ลองใหม่ภายหลัง" }, 502);
        }
      }

      const col = COLLECTIONS[url.pathname.slice(5)];
      if (col && request.method === "GET") {
        const since = Math.max(0, Number(url.searchParams.get("since")) || 0);
        const { results } = await env.DB
          .prepare(`SELECT * FROM ${col.table} WHERE updated_at >= ? ORDER BY updated_at LIMIT 5000`)
          .bind(since).all();
        return json({ items: results, now: Date.now() });
      }

      if (col && request.method === "POST") {
        const body = await request.json().catch(() => null);
        const items = Array.isArray(body?.items) ? body.items : null;
        if (!items || items.length > MAX_ITEMS) return json({ error: "bad_request", message: "รูปแบบข้อมูลไม่ถูกต้อง" }, 400);
        const clean = items.map(col.validate);
        const bad = clean.findIndex((x) => !x);
        if (bad >= 0) return json({ error: "bad_item", index: bad, message: "มีรายการที่ข้อมูลไม่ถูกต้อง" }, 400);
        const now = Date.now();
        const cols = [...col.fields, "created_at", "updated_at", "deleted"];
        const keep = new Set(["id", "created_at"]); // ไม่เปลี่ยนเมื่อแก้
        const stmt = env.DB.prepare(
          `INSERT INTO ${col.table} (${cols.join(", ")}) VALUES (${cols.map((_, i) => `?${i + 1}`).join(", ")})
           ON CONFLICT(id) DO UPDATE SET ${cols.map((c, i) => (keep.has(c) ? null : `${c} = ?${i + 1}`)).filter(Boolean).join(", ")}`,
        );
        if (clean.length) {
          await env.DB.batch(clean.map((t) => stmt.bind(...cols.map((c) => (c === "updated_at" ? now : t[c])))));
        }
        return json({ saved: clean.length, now });
      }

      return json({ error: "not_found" }, 404);
    } catch (e) {
      return json({ error: "server", message: "ฐานข้อมูลขัดข้อง ลองใหม่อีกครั้ง" }, 500);
    }
  },
};

// ---------------------------------------------------------------- อ่านสลิป

const SLIP_PROMPT = (cats) => `You read Thai bank transfer slips and e-payment receipts (PromptPay, K PLUS, SCB, Krungthai NEXT, TrueMoney, ShopeePay...).
Reply with ONLY one JSON object, no other text:
{"is_slip": true|false, "amount": number, "date": "YYYY-MM-DD", "time": "HH:MM", "from": "", "to": "", "bank": "", "memo": "", "ref": "", "type": "expense"|"income", "category": ""}
Rules:
- amount = the money transferred/paid in baht (not fee, not balance). Use a plain number like 1250.50.
- date: Thai slips use Buddhist years (2569 = 2026) and Thai month abbreviations (ม.ค. 01, ก.พ. 02, มี.ค. 03, เม.ย. 04, พ.ค. 05, มิ.ย. 06, ก.ค. 07, ส.ค. 08, ก.ย. 09, ต.ค. 10, พ.ย. 11, ธ.ค. 12). Output the Gregorian date.
- from / to = sender and receiver names exactly as printed (Thai is fine). memo = บันทึกช่วยจำ / note if printed. ref = reference number.
- type = "expense" unless the slip clearly shows money received.
- category = best guess from the receiver, one of: ${cats.join(", ") || "อื่น ๆ"}. Use "" if unsure.
- Use "" for anything you cannot read. If the image is not a payment slip, set is_slip to false.`;

export async function readSlip(env, image, cats) {
  const out = await env.AI.run(SLIP_MODEL, {
    messages: [{ role: "user", content: [{ type: "text", text: SLIP_PROMPT(cats) }, { type: "image_url", image_url: { url: image } }] }],
    max_tokens: 400,
    temperature: 0,
  });
  const raw = out?.response ?? out?.choices?.[0]?.message?.content ?? "";
  return parseSlip(raw, cats);
}

/** ข้อความจาก AI → ข้อมูลสลิปที่ตรวจแล้ว (ยอดเป็นสตางค์) หรือ { is_slip: false } */
export function parseSlip(raw, cats = []) {
  let o = raw;
  if (typeof raw === "string") {
    const m = raw.match(/\{[\s\S]*\}/);
    try { o = m ? JSON.parse(m[0]) : null; } catch { o = null; }
  }
  if (!o || typeof o !== "object") return { is_slip: false };
  const n = Number(String(o.amount ?? "").replace(/[,\s฿บาท]/g, ""));
  const amount = Number.isFinite(n) && n > 0 && n <= 1e11 ? Math.round(n * 100) : 0;
  let date = "";
  const d = String(o.date ?? "").match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (d) {
    let y = Number(d[1]);
    if (y > 2400) y -= 543; // พ.ศ. → ค.ศ.
    const iso = `${y}-${d[2].padStart(2, "0")}-${d[3].padStart(2, "0")}`;
    if (!Number.isNaN(Date.parse(iso)) && y >= 2000 && y <= 2100) date = iso;
  }
  const t = String(o.time ?? "").match(/^(\d{1,2})[:.](\d{2})/);
  const s = (v, n = 80) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
  return {
    is_slip: o.is_slip !== false && amount > 0,
    amount, date,
    time: t ? `${t[1].padStart(2, "0")}:${t[2]}` : "",
    from: s(o.from), to: s(o.to), bank: s(o.bank, 40), memo: s(o.memo, 100), ref: s(o.ref, 40),
    type: o.type === "income" ? "income" : "expense",
    category: cats.includes(o.category) ? o.category : "",
  };
}

// สร้าง/ปรับตารางครั้งแรก (ครั้งเดียวต่อ instance) — ตรงกับ worker/schema.sql
let schemaReady = null;
function ensureSchema(db) {
  schemaReady ||= (async () => {
    await db.batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS tx (
        id TEXT PRIMARY KEY, date TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('income', 'expense')),
        amount INTEGER NOT NULL, category TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '', member TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)`),
      db.prepare("CREATE INDEX IF NOT EXISTS tx_updated ON tx(updated_at)"),
      db.prepare(`CREATE TABLE IF NOT EXISTS debt (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, principal INTEGER NOT NULL,
        note TEXT NOT NULL DEFAULT '', member TEXT NOT NULL DEFAULT '',
        rate INTEGER NOT NULL DEFAULT 0, monthly INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)`),
      db.prepare("CREATE INDEX IF NOT EXISTS debt_updated ON debt(updated_at)"),
    ]);
    // รุ่นแรกไม่มีคอลัมน์ debt_id (รายจ่ายที่ตัดยอดหนี้)
    const { results } = await db.prepare("PRAGMA table_info(tx)").all();
    if (!results.some((c) => c.name === "debt_id")) {
      await db.prepare("ALTER TABLE tx ADD COLUMN debt_id TEXT NOT NULL DEFAULT ''").run();
    }
    // รุ่นที่ 2 ไม่มีดอกเบี้ย/ค่างวดของหนี้ (ใช้ในแผนปิดหนี้)
    const debtCols = (await db.prepare("PRAGMA table_info(debt)").all()).results.map((c) => c.name);
    for (const c of ["rate", "monthly"]) {
      if (!debtCols.includes(c)) await db.prepare(`ALTER TABLE debt ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`).run();
    }
  })().catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}

const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const okId = (id) => /^[A-Za-z0-9_-]{8,64}$/.test(id);
const okAmount = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 1e13;
const stamp = (t) => {
  const created = Number(t.created_at);
  return { created_at: Number.isSafeInteger(created) && created > 0 ? created : Date.now(), deleted: t.deleted ? 1 : 0 };
};

/** ตรวจและจัดรูปรายการที่ส่งมา (null = ไม่ถูกต้อง) */
export function validate(t) {
  if (!t || typeof t !== "object") return null;
  const id = str(t.id, 64);
  const date = str(t.date, 10);
  const amount = Number(t.amount);
  const category = str(t.category, 40);
  const debtId = str(t.debt_id, 64);
  if (!okId(id)) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  if (t.type !== "income" && t.type !== "expense") return null;
  if (!okAmount(amount)) return null;
  if (!category) return null;
  if (debtId && !okId(debtId)) return null;
  return {
    id, date, type: t.type, amount, category,
    note: str(t.note, 200),
    member: str(t.member, 30),
    debt_id: t.type === "expense" ? debtId : "",
    ...stamp(t),
  };
}

/** หนี้: ชื่อ + ยอดหนี้ตั้งต้น (ยอดคงเหลือ = ตั้งต้น − รายจ่ายที่ตัดยอดหนี้นี้)
 *  rate = ดอกเบี้ยต่อปี ×100 (25% = 2500) · monthly = ค่างวดต่อเดือน (สตางค์) — ไม่ส่งมา = 0 */
export function validateDebt(t) {
  if (!t || typeof t !== "object") return null;
  const id = str(t.id, 64);
  const name = str(t.name, 60);
  const principal = Number(t.principal);
  const rate = Number(t.rate ?? 0);
  const monthly = Number(t.monthly ?? 0);
  if (!okId(id) || !name || !okAmount(principal)) return null;
  if (!Number.isSafeInteger(rate) || rate < 0 || rate > 10000 || !okAmount(monthly)) return null;
  return { id, name, principal, note: str(t.note, 200), member: str(t.member, 30), rate, monthly, ...stamp(t) };
}

const COLLECTIONS = {
  tx: { table: "tx", validate, fields: ["id", "date", "type", "amount", "category", "note", "member", "debt_id"] },
  debt: { table: "debt", validate: validateDebt, fields: ["id", "name", "principal", "note", "member", "rate", "monthly"] },
};

/** เทียบรหัสแบบใช้เวลาเท่ากัน */
async function sameSecret(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", enc.encode(String(s)))));
  const ua = new Uint8Array(x), ub = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < ua.length; i++) diff |= ua[i] ^ ub[i];
  return diff === 0;
}
