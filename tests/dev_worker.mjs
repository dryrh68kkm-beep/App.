// รัน Worker ในเครื่องสำหรับทดสอบ (ฐานข้อมูล SQLite ชั่วคราวในหน่วยความจำ ข้อมูลจำลองเท่านั้น)
// เปิดพอร์ต 8787 (เซิร์ฟเวอร์หลัก) และ 8788 (เซิร์ฟเวอร์ว่าง ไว้ทดสอบการย้ายเซิร์ฟเวอร์)
// node tests/dev_worker.mjs  → http://127.0.0.1:8787  รหัสครอบครัว: test-pass
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker/worker.js";

const sqlite = new DatabaseSync(":memory:");
// ไม่สร้างตารางล่วงหน้า: Worker ต้องสร้างเอง (ensureSchema)
// PORT=8788 เปิดอีกตัวเป็นเซิร์ฟเวอร์ว่าง (ไฟล์นี้เปิดให้เองตอนรันพอร์ตหลัก) ใช้ทดสอบการย้ายเซิร์ฟเวอร์
const PORT = Number(process.env.PORT) || 8787;
if (PORT === 8787) spawn(process.execPath, [process.argv[1]], { env: { ...process.env, PORT: "8788", OLD_SCHEMA: "" }, stdio: "inherit" });
// OLD_SCHEMA=1 จำลองฐานข้อมูลรุ่นแรก (ไม่มี debt_id / ตาราง debt) เพื่อทดสอบการอัปเกรด
if (process.env.OLD_SCHEMA) {
  sqlite.exec(`CREATE TABLE tx (id TEXT PRIMARY KEY, date TEXT NOT NULL, type TEXT NOT NULL CHECK (type IN ('income','expense')),
    amount INTEGER NOT NULL, category TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', member TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
    INSERT INTO tx VALUES ('oldrow0001','2026-01-05','expense',5000,'อาหาร','','',1,1,0);`);
}

// ตัวแทน D1 แบบย่อ (prepare/bind/all/run/batch)
const DB = {
  prepare(sql) {
    const make = (params) => ({
      bind: (...p) => make(p),
      all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
      run: async () => sqlite.prepare(sql).run(...params),
    });
    return make([]);
  },
  async batch(stmts) {
    sqlite.exec("BEGIN");
    try { const out = []; for (const s of stmts) out.push(await s.run()); sqlite.exec("COMMIT"); return out; }
    catch (e) { sqlite.exec("ROLLBACK"); throw e; }
  },
};
// AI จำลอง: ใบที่ 1, 3, 5… เป็นสลิป ใบที่ 2, 4… อ่านไม่ได้ (พ.ศ. ในวันที่ เพื่อทดสอบการแปลงปี)
let aiCalls = 0;
const AI = {
  async run() {
    aiCalls++;
    if (aiCalls % 2 === 0) return { response: "ขออภัย ภาพนี้ไม่ใช่สลิป" };
    return { response: '{"is_slip":true,"amount":"1,250.50","date":"2569-12-20","time":"9:05","to":"ร้านป้าแดง","memo":"ค่าข้าว","type":"expense","category":"อาหาร"}' };
  },
};
const env = { DB, AI, FAMILY_PASSWORD: "test-pass" };

createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const request = new Request(`http://127.0.0.1:${PORT}${req.url}`, { method: req.method, headers: req.headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : body });
  const r = await worker.fetch(request, env);
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(Buffer.from(await r.arrayBuffer()));
}).listen(PORT, "127.0.0.1", () => console.log(`dev worker on http://127.0.0.1:${PORT}`));
