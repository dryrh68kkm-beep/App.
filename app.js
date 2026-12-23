// รายรับรายจ่ายครอบครัว — บันทึกในเครื่องก่อนเสมอ แล้วซิงก์กับ Cloudflare Worker ของครอบครัว
// ใช้ได้แม้ไม่มีเน็ต รายการที่ยังส่งไม่ได้จะส่งเองเมื่อกลับมาออนไลน์

const $ = (id) => document.getElementById(id);
const KEY = {
  tx: "money.tx", pending: "money.pending", pull: "money.lastPull",
  debt: "money.debt", pendingDebt: "money.pendingDebt", pullDebt: "money.lastPullDebt",
  cfg: "money.cfg", cats: "money.cats", plan: "money.plan", jars: "money.jars", fold: "money.fold", server: "money.server",
};
const DEFAULT_CATS = {
  expense: ["อาหาร", "เดินทาง", "บ้าน/ค่าเช่า", "น้ำ-ไฟ-เน็ต", "ของใช้", "ลูก/การศึกษา", "สุขภาพ", "ผ่อน/หนี้", "ช้อปปิ้ง",
    "เที่ยว/บันเทิง", "เรียน/หนังสือ", "ทำบุญ/ให้", "ออมเงิน", "ลงทุน", "อื่น ๆ"],
  income: ["เงินเดือน", "ค่าล่วงเวลา", "ขายของ", "โบนัส", "ดอกเบี้ย/ปันผล", "อื่น ๆ"],
};
const SYNC_EVERY = 60_000;

// ---------------------------------------------------------------- เก็บข้อมูลในเครื่อง

function read(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v ?? fallback;
  } catch { return fallback; }
}

function write(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { toast("พื้นที่ในเครื่องเต็ม บันทึกไม่ได้"); }
}

const txs = new Map(read(KEY.tx, []).map((t) => [t.id, t]));
const pending = new Set(read(KEY.pending, []));
const debts = new Map(read(KEY.debt, []).map((d) => [d.id, d]));
const pendingDebt = new Set(read(KEY.pendingDebt, []));
let cfg = read(KEY.cfg, { url: "", pass: "", member: "" });
let customCats = read(KEY.cats, { expense: [], income: [] });

function persist() {
  write(KEY.tx, [...txs.values()]);
  write(KEY.pending, [...pending]);
  write(KEY.debt, [...debts.values()]);
  write(KEY.pendingDebt, [...pendingDebt]);
}

/** หนี้ที่ยังไม่ลบ พร้อมยอดจ่ายแล้ว / คงเหลือ (คงเหลือ = ตั้งต้น − รายจ่ายที่ตัดยอดหนี้นี้) */
function debtRows() {
  const paid = new Map();
  for (const t of txs.values()) {
    if (!t.deleted && t.type === "expense" && t.debt_id) paid.set(t.debt_id, (paid.get(t.debt_id) || 0) + t.amount);
  }
  return [...debts.values()].filter((d) => !d.deleted)
    .map((d) => ({ ...d, paid: paid.get(d.id) || 0, left: Math.max(0, d.principal - (paid.get(d.id) || 0)) }))
    .sort((a, b) => b.left - a.left);
}

// ---------------------------------------------------------------- ตัวช่วย

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => ymd(new Date());
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`);
const money = new Intl.NumberFormat("th-TH", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const baht = (satang) => money.format(satang / 100);

/** "1,234.5" → 123450 (สตางค์) หรือ null ถ้าไม่ถูกต้อง */
export function parseAmount(text) {
  const v = String(text).replace(/[,\s฿]/g, "");
  if (!/^\d+(\.\d{0,2})?$/.test(v)) return null;
  const n = Math.round(parseFloat(v) * 100);
  return n > 0 && n <= 1e13 ? n : null;
}

/** ดอกเบี้ย "25", "25%", "-" หรือว่าง → 2500 / 0 (×100) หรือ null ถ้าไม่ถูกต้อง */
export function parseRate(text) {
  const v = String(text ?? "").replace(/[%\s]|ต่อปี/g, "");
  if (v === "" || v === "-") return 0;
  if (!/^\d+(\.\d{0,2})?$/.test(v)) return null;
  const n = Math.round(parseFloat(v) * 100);
  return n <= 10000 ? n : null;
}

/** ช่องเงิน: ใส่จุลภาคให้เองขณะพิมพ์ โดยเคอร์เซอร์ไม่กระโดด */
function commaInput(input) {
  const pos = input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, pos).replace(/[^\d.]/g, "").length;
  let raw = input.value.replace(/[^\d.]/g, "");
  const dot = raw.indexOf(".");
  if (dot > -1) raw = raw.slice(0, dot + 1) + raw.slice(dot + 1).replace(/\./g, "").slice(0, 2);
  raw = raw.replace(/^0+(?=\d)/, "");
  let out = "";
  if (raw) {
    const [i, f] = raw.split(".");
    out = (i ? Number(i).toLocaleString("en-US") : "0") + (f !== undefined ? `.${f}` : "");
  }
  if (out === input.value) return;
  input.value = out;
  let n = 0, c = 0;
  while (c < out.length && n < before) { if (/[\d.]/.test(out[c])) n++; c++; }
  try { input.setSelectionRange(c, c); } catch { /* ช่องที่ไม่รองรับ */ }
}
const amountText = (satang) => (satang ? money.format(satang / 100) : "");

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c != null) node.append(c);
  return node;
}

let toastTimer = 0;
function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}

// ---------------------------------------------------------------- หน้าจอ

let month = today().slice(0, 7);
let view = "list";
let catType = "expense";

function monthItems() {
  return [...txs.values()].filter((t) => !t.deleted && t.date.startsWith(month));
}

function render() {
  const [y, m] = month.split("-").map(Number);
  $("month-label").textContent = new Intl.DateTimeFormat("th-TH", { month: "long", year: "numeric" }).format(new Date(y, m - 1, 1));
  const items = monthItems();
  const sum = (type) => items.filter((t) => t.type === type).reduce((s, t) => s + t.amount, 0);
  const inc = sum("income"), exp = sum("expense");
  $("sum-income").textContent = baht(inc);
  $("sum-expense").textContent = baht(exp);
  $("sum-balance").textContent = baht(inc - exp);
  $("sum-balance").parentElement.classList.toggle("neg", inc - exp < 0);
  const rows = debtRows();
  $("sum-debt-card").hidden = rows.length === 0;
  $("sum-debt").textContent = baht(rows.reduce((s, d) => s + d.left, 0));
  for (const v of ["list", "cats", "jars", "debt"]) {
    $(`view-${v}`).hidden = view !== v;
    $(`tab-${v}`).classList.toggle("active", view === v);
    $(`tab-${v}`).setAttribute("aria-selected", String(view === v));
  }
  if (view === "list") renderList(items);
  else if (view === "cats") renderCats(items);
  else if (view === "jars") renderJars(items);
  else { renderDebts(rows); renderPlan(rows); }
}

function renderDebts(rows) {
  const total = rows.reduce((s, d) => s + d.left, 0);
  $("debt-total").textContent = baht(total);
  $("debt-count").textContent = rows.length ? `${rows.length} รายการ · จ่ายไปแล้วรวม ${baht(rows.reduce((s, d) => s + d.paid, 0))}` : "";
  $("debt-empty").hidden = rows.length > 0;
  $("debt-list").replaceChildren(...rows.map((d) => {
    const pct = d.principal ? Math.min(100, (d.paid / d.principal) * 100) : 0;
    const fill = el("div", { class: "bar-fill" });
    fill.style.width = `${Math.max(pct, 1)}%`;
    return el("li", {},
      el("button", { class: `debt-item${d.left === 0 ? " done" : ""}`, type: "button", onclick: () => openDebt(d) },
        el("div", { class: "bar-head" }, el("b", { text: d.name }), el("b", { class: "debt-left", text: d.left === 0 ? "ปิดแล้ว ✓" : baht(d.left) })),
        el("div", { class: "bar-track" }, fill),
        el("small", { text: `${d.member ? `ของ ${d.member} · ` : ""}ยอดตั้งต้น ${baht(d.principal)} · จ่ายแล้ว ${baht(d.paid)} (${Math.round(pct)}%)${d.note ? ` · ${d.note}` : ""}` }),
        cfg.url && pendingDebt.has(d.id) ? el("span", { class: "wait", title: "รอส่ง", text: "•" }) : null));
  }));
}

/** วันที่ผู้ใช้พับไว้ (จำในเครื่อง) */
let folded = new Set(read(KEY.fold, []));
function toggleDay(date) {
  folded.has(date) ? folded.delete(date) : folded.add(date);
  folded = new Set([...folded].sort().slice(-400));
  write(KEY.fold, [...folded]);
  render();
}

function renderList(items) {
  const byDay = new Map();
  items.sort((a, b) => b.date.localeCompare(a.date) || b.created_at - a.created_at)
    .forEach((t) => { if (!byDay.has(t.date)) byDay.set(t.date, []); byDay.get(t.date).push(t); });
  $("empty").hidden = items.length > 0;
  const dayFmt = new Intl.DateTimeFormat("th-TH", { weekday: "short", day: "numeric", month: "short" });
  $("tx-list").replaceChildren(...[...byDay].map(([date, list]) => {
    const [y, m, d] = date.split("-").map(Number);
    const net = list.reduce((s, t) => s + (t.type === "income" ? t.amount : -t.amount), 0);
    const isFolded = folded.has(date);
    return el("section", { class: `day${isFolded ? " folded" : ""}` },
      el("button", { class: "day-head", type: "button", "aria-expanded": String(!isFolded), onclick: () => toggleDay(date) },
        el("span", { class: "day-name", text: `${date === today() ? "วันนี้" : dayFmt.format(new Date(y, m - 1, d))}${isFolded ? ` · ${list.length} รายการ` : ""}` }),
        el("span", { class: "day-right" },
          el("span", { class: net < 0 ? "neg" : "pos", text: `${net < 0 ? "−" : "+"}${baht(Math.abs(net))}` }),
          el("span", { class: "chev", "aria-hidden": "true", text: "›" }))),
      ...(isFolded ? [] : list).map((t) => el("button", { class: `tx ${t.type}`, type: "button", onclick: () => openTx(t) },
        el("span", { class: "dot", "aria-hidden": "true" }),
        el("span", { class: "tx-main" },
          el("b", { text: t.category }),
          el("small", { text: [t.debt_id && debts.get(t.debt_id) ? `ตัดหนี้: ${debts.get(t.debt_id).name}` : "", t.note, t.member].filter(Boolean).join(" · ") || " " })),
        el("span", { class: "tx-amt", text: `${t.type === "income" ? "+" : "−"}${baht(t.amount)}` }),
        cfg.url && pending.has(t.id) ? el("span", { class: "wait", title: "รอส่ง", text: "•" }) : null)));
  }));
}

function renderCats(items) {
  const group = (key, list) => {
    const m = new Map();
    list.forEach((t) => m.set(t[key] || "ไม่ระบุ", (m.get(t[key] || "ไม่ระบุ") || 0) + t.amount));
    return [...m].sort((a, b) => b[1] - a[1]);
  };
  const ofType = items.filter((t) => t.type === catType);
  const total = ofType.reduce((s, t) => s + t.amount, 0) || 1;
  const bars = (rows) => rows.map(([name, amt]) => el("li", { class: `bar ${catType}` },
    el("div", { class: "bar-head" }, el("span", { text: name }), el("b", { text: baht(amt) })),
    el("div", { class: "bar-track" }, fill(Math.max(2, (amt / total) * 100))),
    el("small", { text: `${Math.round((amt / total) * 100)}%` })));
  const fill = (pct) => {
    const node = el("div", { class: "bar-fill" });
    node.style.width = `${pct}%`; // ตั้งผ่าน CSSOM เพราะ CSP ไม่อนุญาต style แบบ inline
    return node;
  };
  const cats = group("category", ofType);
  $("cat-list").replaceChildren(...(cats.length ? bars(cats) : [el("li", { class: "empty", text: "ยังไม่มีรายการ" })]));
  $("member-list").replaceChildren(...bars(group("member", ofType)));
}

// ---------------------------------------------------------------- 6 โถ (6 Jars ของ T. Harv Eker)

const JAR_PRESETS = {
  normal: { nec: 55, ffa: 10, ltss: 10, edu: 10, play: 10, give: 5 },
  debt: { nec: 70, ffa: 5, ltss: 10, edu: 5, play: 5, give: 5 }, // ช่วงปลดหนี้: ค่างวดอยู่ในโถจำเป็น
};
const JARS = [
  { id: "nec", name: "จำเป็น", pct: 55, save: false, color: "#22A9E6", desc: "ค่าใช้จ่ายที่ต้องจ่ายทุกเดือน: กิน อยู่ เดินทาง น้ำไฟ ผ่อนหนี้" },
  { id: "ffa", name: "อิสรภาพการเงิน", pct: 10, save: true, color: "#169B75", desc: "ลงทุนให้เงินทำงาน สร้างรายได้แบบไม่ต้องทำงาน ห้ามถอนมาใช้" },
  { id: "ltss", name: "ออมระยะยาว", pct: 10, save: true, color: "#20C5BE", desc: "เก็บไว้ใช้ก้อนใหญ่ในอนาคต เช่น เงินฉุกเฉิน ซื้อรถ ซื้อบ้าน เที่ยวไกล" },
  { id: "edu", name: "การศึกษา", pct: 10, save: false, color: "#7B6CD9", desc: "ลงทุนในตัวเอง: คอร์สเรียน หนังสือ สัมมนา ฝึกทักษะ" },
  { id: "play", name: "ใช้เล่น", pct: 10, save: false, color: "#D89A2B", desc: "ให้รางวัลตัวเองโดยไม่รู้สึกผิด ควรใช้ให้หมดทุกเดือน" },
  { id: "give", name: "ให้", pct: 5, save: false, color: "#D9614F", desc: "ทำบุญ บริจาค ช่วยเหลือ ให้ของขวัญคนอื่น" },
];
const DEFAULT_JAR_MAP = {
  "อาหาร": "nec", "เดินทาง": "nec", "บ้าน/ค่าเช่า": "nec", "น้ำ-ไฟ-เน็ต": "nec", "ของใช้": "nec",
  "ลูก/การศึกษา": "nec", "สุขภาพ": "nec", "ผ่อน/หนี้": "nec",
  "ช้อปปิ้ง": "play", "เที่ยว/บันเทิง": "play", "เรียน/หนังสือ": "edu", "ทำบุญ/ให้": "give", "ออมเงิน": "ltss", "ลงทุน": "ffa",
};
let jarCfg = read(KEY.jars, {});
jarCfg = { mode: jarCfg.mode || "", pct: jarCfg.pct || {}, map: jarCfg.map || {} };
/** ยังไม่เลือกโหมด: มีหนี้ค้าง = ช่วงปลดหนี้ */
const jarMode = () => jarCfg.mode || (debtRows().some((d) => d.left > 0) ? "debt" : "normal");
const jarPct = (j) => jarCfg.pct[j.id] ?? JAR_PRESETS[jarMode()][j.id];

function setJarMode(mode) {
  jarCfg = { ...jarCfg, mode, pct: {} }; // เปลี่ยนโหมด = ใช้สัดส่วนของโหมดนั้น
  saveJarCfg();
}
/** โถของหมวด: ที่ผู้ใช้ตั้ง → ค่าเริ่มต้น · รายจ่ายที่ตัดยอดหนี้นับในโถจำเป็นถ้าหมวดยังไม่มีโถ */
function jarOf(t) {
  const set = jarCfg.map[t.category];
  if (set !== undefined) return set || (t.debt_id ? "nec" : "");
  return DEFAULT_JAR_MAP[t.category] || (t.debt_id ? "nec" : "");
}

function renderJars(items) {
  const inc = items.filter((t) => t.type === "income").reduce((s, t) => s + t.amount, 0);
  const used = new Map(JARS.map((j) => [j.id, 0]));
  const loose = new Map();
  for (const t of items) {
    if (t.type !== "expense") continue;
    const j = jarOf(t);
    if (j) used.set(j, used.get(j) + t.amount);
    else loose.set(t.category, (loose.get(t.category) || 0) + t.amount);
  }
  const totalPct = JARS.reduce((s, j) => s + jarPct(j), 0);
  const mode = jarMode();
  $("jm-normal").classList.toggle("active", mode === "normal");
  $("jm-debt").classList.toggle("active", mode === "debt");
  const custom = Object.keys(jarCfg.pct).length > 0;
  const debtPaid = items.filter((t) => t.type === "expense" && (t.debt_id || t.category === "ผ่อน/หนี้")).reduce((s, t) => s + t.amount, 0);
  $("jar-mode-note").textContent = (mode === "debt"
    ? "ช่วงปลดหนี้: จำเป็น 70 · อิสรภาพ 5 · ออมระยะยาว 10 · การศึกษา 5 · ใช้เล่น 5 · ให้ 5 — ค่างวดอยู่ในโถจำเป็น เงินที่เหลือในโถจำเป็นเอาไปโปะหนี้ตามแผนปิดหนี้"
    : "ปกติ: จำเป็น 55 · อิสรภาพ 10 · ออมระยะยาว 10 · การศึกษา 10 · ใช้เล่น 10 · ให้ 5")
    + (custom ? " (มีโถที่แก้ % เอง)" : "");
  $("jar-income").textContent = baht(inc);
  const nec = inc ? Math.round((used.get("nec") / inc) * 100) : 0;
  $("jar-sum").textContent = inc
    ? `ใช้จ่ายจำเป็น ${nec}% ของรายรับ (แนะนำไม่เกิน ${jarPct(JARS[0])}%)${debtPaid ? ` · จ่ายหนี้เดือนนี้ ${baht(debtPaid)}` : ""}${totalPct !== 100 ? ` · สัดส่วนรวม ${totalPct}% ควรเป็น 100%` : ""}`
    : "";
  $("jar-empty").hidden = inc > 0;
  $("jar-list").replaceChildren(...JARS.map((j) => {
    const budget = Math.round((inc * jarPct(j)) / 100);
    const u = used.get(j.id);
    const pct = budget ? (u / budget) * 100 : (u ? 100 : 0);
    const fill = el("div", { class: "bar-fill" });
    fill.style.width = `${Math.min(100, Math.max(pct, u ? 2 : 0))}%`;
    let state = "", line;
    if (j.save) {
      line = u >= budget && budget ? "ครบเป้าแล้ว ✓" : `ต้องเก็บอีก ${baht(Math.max(0, budget - u))}`;
      state = u >= budget && budget ? "ok" : "";
    } else {
      line = u > budget ? `เกินงบ ${baht(u - budget)}` : `เหลือใช้ได้ ${baht(budget - u)}`;
      state = u > budget ? "over" : "";
    }
    const card = el("button", { class: `jar ${state}`, type: "button", onclick: () => openJar(j) },
      el("span", { class: "jn" }, el("span", { text: j.name }), el("small", { text: `${jarPct(j)}%` })),
      el("span", { class: "jb", text: baht(budget) }),
      el("span", { class: "js", text: `${j.save ? "เก็บแล้ว" : "ใช้ไป"} ${baht(u)}` }),
      el("div", { class: "bar-track" }, fill),
      el("span", { class: "jl", text: line }));
    card.style.setProperty("--jar", j.color);
    return card;
  }));
  const rows = [...loose].sort((a, b) => b[1] - a[1]);
  $("jar-unassigned").replaceChildren(...(rows.length ? [el("div", { class: "jar-unassigned" },
    el("b", { text: `หมวดที่ยังไม่ได้จัดเข้าโถ ${baht(rows.reduce((s, r) => s + r[1], 0))} · แตะเพื่อเลือกโถ` }),
    el("div", { class: "chips" }, ...rows.map(([c, amt]) => el("button", { class: "chip", type: "button", text: `${c} ${baht(amt)}`, onclick: () => pickJar(c) }))))] : []));
}

function saveJarCfg() { write(KEY.jars, jarCfg); render(); }

let pickCat = "";
function pickJar(category) {
  pickCat = category;
  $("pick-title").textContent = `"${category}" ใช้เงินจากโถไหน`;
  $("pick-jars").replaceChildren(...JARS.map((j) => {
    const b = el("button", { class: "btn secondary", type: "button", text: `${j.name} (${jarPct(j)}%)`, onclick: () => {
      jarCfg.map[pickCat] = j.id;
      $("pick-dialog").close();
      saveJarCfg();
      toast(`จัด ${pickCat} เข้าโถ${j.name}แล้ว`);
    } });
    b.style.setProperty("--jar", j.color);
    return b;
  }));
  $("pick-dialog").showModal();
}

let editJar = null, jarSel = new Set();
function openJar(j) {
  editJar = j;
  $("jar-title").textContent = `โถ${j.name}`;
  $("jar-desc").textContent = j.desc;
  $("j-pct").value = String(jarPct(j));
  $("jar-error").hidden = true;
  const cats = catsFor("expense");
  jarSel = new Set(cats.filter((c) => jarOf({ category: c }) === j.id));
  const draw = () => $("j-cats").replaceChildren(...cats.map((c) => {
    const other = jarOf({ category: c });
    const name = other && other !== j.id ? JARS.find((x) => x.id === other)?.name : "";
    return el("button", { class: `chip${jarSel.has(c) ? " active" : ""}`, type: "button", text: name && !jarSel.has(c) ? `${c} · ${name}` : c,
      onclick: () => { jarSel.has(c) ? jarSel.delete(c) : jarSel.add(c); draw(); } });
  }));
  draw();
  $("jar-dialog").showModal();
}

function saveJar(event) {
  event.preventDefault();
  const v = $("j-pct").value.replace(/[%\s]/g, "");
  if (!/^\d+(\.\d)?$/.test(v) || parseFloat(v) > 100) { $("jar-error").textContent = "ใส่เปอร์เซ็นต์ 0–100"; $("jar-error").hidden = false; return; }
  jarCfg.pct[editJar.id] = parseFloat(v);
  for (const c of catsFor("expense")) {
    const now = jarOf({ category: c });
    if (jarSel.has(c)) jarCfg.map[c] = editJar.id;
    else if (now === editJar.id) jarCfg.map[c] = ""; // เอาออกจากโถนี้ → ยังไม่จัดโถ
  }
  $("jar-dialog").close();
  saveJarCfg();
}

function resetJars() {
  if (!confirm("คืนค่าเริ่มต้นของ 6 โถทั้งหมด (สัดส่วนตามโหมด และการจัดหมวด)?")) return;
  jarCfg = { mode: jarCfg.mode, pct: {}, map: {} };
  $("jar-dialog").close();
  saveJarCfg();
}

// ---------------------------------------------------------------- อ่านจากสลิป (Workers AI ที่เซิร์ฟเวอร์ครอบครัว)

let slips = [];

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("เปิดรูปไม่ได้"));
    reader.onload = () => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("เปิดรูปไม่ได้ (ลองถ่ายภาพหน้าจอสลิปแทน)"));
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function shrink(img, max, quality) {
  const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(img.naturalWidth * k));
  c.height = Math.max(1, Math.round(img.naturalHeight * k));
  const g = c.getContext("2d");
  g.fillStyle = "#fff";
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", quality);
}

async function readSlips(fileList) {
  const files = [...fileList].slice(0, 20);
  $("slip-file").value = "";
  if (!files.length) return;
  $("tx-dialog").close();
  if (!cfg.url || !cfg.pass) { toast("ต้องเชื่อมต่อครอบครัวก่อน (แตะ ⚙︎)"); return; }
  slips = [];
  renderSlips();
  $("slip-dialog").showModal();
  const cats = [...new Set([...catsFor("expense"), ...catsFor("income")])];
  for (let i = 0; i < files.length; i++) {
    if (!$("slip-dialog").open) return; // ยกเลิกระหว่างอ่าน
    $("slip-progress").textContent = `กำลังอ่านสลิป ${i + 1}/${files.length}…`;
    const it = { id: newId(), thumb: "", ok: false, msg: "" };
    try {
      const img = await loadImage(files[i]);
      it.thumb = shrink(img, 160, 0.7);
      const { slip } = await api("/api/slip", { method: "POST", body: JSON.stringify({ image: shrink(img, 1600, 0.85), cats }) });
      if (!slip?.is_slip) it.msg = "ไม่ใช่สลิป หรืออ่านยอดเงินไม่ได้";
      else {
        const type = slip.type === "income" ? "income" : "expense";
        Object.assign(it, {
          ok: true, use: true, type, time: slip.time,
          amountText: amountText(slip.amount),
          date: slip.date || today(),
          category: catsFor(type).includes(slip.category) ? slip.category : "อื่น ๆ",
          note: [type === "income" ? slip.from : slip.to, slip.memo].filter(Boolean).join(" · ").slice(0, 200),
        });
      }
    } catch (e) {
      it.msg = e.message || "อ่านไม่สำเร็จ";
    }
    slips.push(it);
    markDups(it);
    renderSlips();
  }
  const okCount = slips.filter((s) => s.ok).length;
  $("slip-progress").textContent = `อ่านได้ ${okCount} จาก ${files.length} ใบ · ตรวจแล้วกดบันทึก`;
}

/** อาจซ้ำ: ยอด วันที่ ประเภทตรงกับรายการที่มีแล้ว หรือกับสลิปใบก่อนหน้าในชุดนี้ */
function markDups(it) {
  if (!it.ok) return;
  const amount = parseAmount(it.amountText);
  const same = (t) => t.amount === amount && t.date === it.date && t.type === it.type;
  it.dup = [...txs.values()].some((t) => !t.deleted && same(t))
    || slips.some((s) => s !== it && s.ok && parseAmount(s.amountText) === amount && s.date === it.date && s.time === it.time);
  if (it.dup) it.use = false;
}

function renderSlips() {
  $("slip-list").replaceChildren(...slips.map((it) => {
    const thumb = it.thumb ? el("img", { class: "slip-thumb", src: it.thumb, alt: "สลิป" }) : el("span");
    if (!it.ok) return el("div", { class: "slip bad" }, thumb, el("p", { class: "slip-err", text: it.msg }));
    const card = el("div", { class: `slip${it.use ? "" : " off"}` });
    const use = el("input", { type: "checkbox", onchange: (e) => { it.use = e.target.checked; card.classList.toggle("off", !it.use); slipSummary(); } });
    use.checked = it.use;
    const amt = el("input", { class: "money", type: "text", inputmode: "decimal", autocomplete: "off", "aria-label": "จำนวนเงิน", value: it.amountText,
      oninput: (e) => { it.amountText = e.target.value; slipSummary(); } });
    const date = el("input", { type: "date", "aria-label": "วันที่", value: it.date, onchange: (e) => { it.date = e.target.value; slipSummary(); } });
    const cat = el("select", { "aria-label": "หมวด", onchange: (e) => { it.category = e.target.value; slipSummary(); } },
      ...catsFor(it.type).map((c) => { const o = el("option", { value: c, text: c }); o.selected = c === it.category; return o; }));
    const type = el("select", { "aria-label": "ประเภท", onchange: (e) => {
      it.type = e.target.value;
      if (!catsFor(it.type).includes(it.category)) it.category = "อื่น ๆ";
      renderSlips();
    } }, ...[["expense", "รายจ่าย"], ["income", "รายรับ"]].map(([v, t]) => { const o = el("option", { value: v, text: t }); o.selected = v === it.type; return o; }));
    const note = el("input", { type: "text", maxlength: "200", "aria-label": "บันทึก", placeholder: "บันทึก", value: it.note, oninput: (e) => { it.note = e.target.value; } });
    card.append(thumb, el("div", { class: "slip-fields" },
      el("label", { class: "slip-use" }, use, el("span", { text: `บันทึกใบนี้${it.time ? ` · เวลา ${it.time}` : ""}` })),
      el("div", { class: "r2" }, amt, date),
      el("div", { class: "r2" }, type, cat),
      note,
      it.dup ? el("p", { class: "slip-dup", text: "⚠︎ อาจซ้ำกับรายการที่มีแล้ว จึงยังไม่ติ๊กไว้" }) : null));
    return card;
  }));
  slipSummary();
}

function slipSummary() {
  const chosen = slips.filter((s) => s.ok && s.use && parseAmount(s.amountText) !== null && s.date);
  $("slip-save").disabled = chosen.length === 0;
  $("slip-save").textContent = chosen.length ? `บันทึก ${chosen.length} รายการ` : "บันทึก";
  if (!chosen.length) { $("slip-sum").replaceChildren(); return; }
  const total = { income: 0, expense: 0 };
  const byCat = new Map();
  for (const s of chosen) {
    const a = parseAmount(s.amountText);
    total[s.type] += a;
    const k = `${s.type === "income" ? "รับ" : "จ่าย"} · ${s.category}`;
    byCat.set(k, (byCat.get(k) || 0) + a);
  }
  $("slip-sum").replaceChildren(...[
    el("b", { text: `สรุป ${chosen.length} รายการ` }),
    total.expense ? el("div", { class: "line" }, el("span", { text: "รวมรายจ่าย" }), el("span", { text: baht(total.expense) })) : null,
    total.income ? el("div", { class: "line" }, el("span", { text: "รวมรายรับ" }), el("span", { text: baht(total.income) })) : null,
    ...[...byCat].sort((a, b) => b[1] - a[1]).map(([k, v]) => el("div", { class: "line" }, el("span", { text: k }), el("span", { text: baht(v) }))),
  ].filter(Boolean));
}

function saveSlips(event) {
  event.preventDefault();
  const now = Date.now();
  const chosen = slips.filter((s) => s.ok && s.use && parseAmount(s.amountText) !== null && /^\d{4}-\d{2}-\d{2}$/.test(s.date));
  if (!chosen.length) return;
  for (const s of chosen) {
    const t = {
      id: newId(), created_at: now, updated_at: now, deleted: 0,
      date: s.date, type: s.type, amount: parseAmount(s.amountText), category: s.category,
      note: s.note.trim().slice(0, 200), member: cfg.member || "", debt_id: "",
    };
    txs.set(t.id, t);
    pending.add(t.id);
  }
  persist();
  $("slip-dialog").close();
  month = chosen[0].date.slice(0, 7);
  render();
  toast(`บันทึกจากสลิปแล้ว ${chosen.length} รายการ`);
  sync();
}

// ---------------------------------------------------------------- เพิ่ม / แก้รายการ

let editing = null;
let formType = "expense";
let formCat = "";

function catsFor(type) {
  const used = [...txs.values()].filter((t) => t.type === type && !t.deleted).map((t) => t.category);
  return [...new Set([...DEFAULT_CATS[type], ...(customCats[type] || []), ...used])];
}

function setFormType(type) {
  formType = type;
  $("type-expense").classList.toggle("active", type === "expense");
  $("type-income").classList.toggle("active", type === "income");
  $("tx-form").dataset.type = type;
  if (!catsFor(type).includes(formCat)) formCat = "";
  renderChips();
  $("f-debt-field").hidden = type !== "expense" || debtRows().length === 0;
  $("tx-to-debt").hidden = !editing || type !== "expense";
}

function fillDebtOptions(selected) {
  const rows = debtRows();
  if (selected && !rows.some((d) => d.id === selected) && debts.get(selected)) rows.push({ ...debts.get(selected), left: 0 });
  $("f-debt").replaceChildren(el("option", { value: "", text: "ไม่ตัดยอดหนี้" }),
    ...rows.map((d) => el("option", { value: d.id, text: `${d.name} (เหลือ ${baht(d.left)})` })));
  $("f-debt").value = selected || "";
}

function renderChips() {
  const chips = catsFor(formType).map((c) => el("button", {
    class: `chip${c === formCat ? " active" : ""}`, type: "button", text: c,
    onclick: () => { formCat = c; $("f-cat-new").hidden = true; $("f-cat-new").value = ""; renderChips(); },
  }));
  chips.push(el("button", {
    class: `chip add${$("f-cat-new").hidden ? "" : " active"}`, type: "button", text: "+ หมวดใหม่",
    onclick: () => { formCat = ""; $("f-cat-new").hidden = false; renderChips(); $("f-cat-new").focus(); },
  }));
  $("f-cats").replaceChildren(...chips);
}

function openTx(t = null) {
  editing = t;
  $("tx-title").textContent = t ? "แก้รายการ" : "เพิ่มรายการ";
  $("tx-delete").hidden = !t;
  $("slip-row").hidden = !!t;
  $("tx-error").hidden = true;
  $("f-cat-new").hidden = true;
  $("f-cat-new").value = "";
  formCat = t ? t.category : "";
  $("f-amount").value = t ? amountText(t.amount) : "";
  $("f-date").value = t ? t.date : (today().startsWith(month) ? today() : `${month}-01`);
  $("f-member").value = t ? t.member : cfg.member || "";
  $("f-note").value = t ? t.note : "";
  fillDebtOptions(t?.debt_id || "");
  setFormType(t ? t.type : formType);
  $("tx-dialog").showModal();
  if (!t) setTimeout(() => $("f-amount").focus(), 50);
}

function saveTx(event) {
  event.preventDefault();
  const fail = (msg) => { $("tx-error").textContent = msg; $("tx-error").hidden = false; };
  const amount = parseAmount($("f-amount").value);
  if (amount === null) return fail("ใส่จำนวนเงินให้ถูกต้อง เช่น 120 หรือ 89.50");
  const category = (formCat || $("f-cat-new").value).replace(/\s+/g, " ").trim().slice(0, 40);
  if (!category) return fail("เลือกหมวด");
  const date = $("f-date").value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail("เลือกวันที่");
  if (!DEFAULT_CATS[formType].includes(category) && !(customCats[formType] || []).includes(category)) {
    customCats = { ...customCats, [formType]: [...(customCats[formType] || []), category] };
    write(KEY.cats, customCats);
  }
  const now = Date.now();
  const t = {
    ...(editing || { id: newId(), created_at: now }),
    date, type: formType, amount, category,
    note: $("f-note").value.trim().slice(0, 200),
    member: $("f-member").value.trim().slice(0, 30),
    debt_id: formType === "expense" ? $("f-debt").value : "",
    updated_at: now, deleted: 0,
  };
  txs.set(t.id, t);
  pending.add(t.id);
  persist();
  $("tx-dialog").close();
  month = date.slice(0, 7);
  render();
  toast(editing ? "แก้แล้ว" : "บันทึกแล้ว");
  sync();
}

function deleteTx() {
  if (!editing || !confirm(`ลบรายการ ${editing.category} ${baht(editing.amount)} บาท?`)) return;
  txs.set(editing.id, { ...editing, deleted: 1, updated_at: Date.now() });
  pending.add(editing.id);
  persist();
  $("tx-dialog").close();
  render();
  toast("ลบแล้ว");
  sync();
}

/** รายการที่บันทึกเป็นรายจ่ายแต่จริงๆ คือยอดหนี้ทั้งก้อน → ย้ายไปหนี้สิน */
function txToDebt() {
  if (!editing) return;
  const amount = parseAmount($("f-amount").value) ?? editing.amount;
  const note = $("f-note").value.trim();
  const name = (formCat || $("f-cat-new").value || editing.category).trim() + (note ? ` · ${note}` : "");
  if (!confirm(`ย้าย "${name}" ${baht(amount)} บาท ไปเป็นหนี้สิน?\nรายการนี้จะไม่นับเป็นรายจ่ายของเดือนอีก`)) return;
  const now = Date.now();
  const d = { id: newId(), name: name.slice(0, 60), principal: amount, rate: 0, monthly: 0, note: "", member: editing.member, created_at: now, updated_at: now, deleted: 0 };
  debts.set(d.id, d);
  pendingDebt.add(d.id);
  txs.set(editing.id, { ...editing, deleted: 1, updated_at: now });
  pending.add(editing.id);
  persist();
  $("tx-dialog").close();
  render();
  toast("ย้ายไปหนี้สินแล้ว");
  sync();
}

let editingDebt = null;

function openDebt(d = null) {
  editingDebt = d;
  $("debt-title").textContent = d ? "แก้หนี้" : "เพิ่มหนี้";
  $("debt-delete").hidden = !d;
  $("debt-error").hidden = true;
  $("d-name").value = d ? d.name : "";
  $("d-principal").value = d ? amountText(d.principal) : "";
  $("d-rate").value = d && d.rate ? String(d.rate / 100) : "";
  $("d-monthly").value = d ? amountText(d.monthly) : "";
  $("d-member").value = d ? d.member || "" : cfg.member || "";
  $("d-note").value = d ? d.note : "";
  $("d-paid").textContent = d ? `จ่ายแล้ว ${baht(d.paid)} · คงเหลือ ${baht(d.left)} (ตัดยอดเองเมื่อบันทึกรายจ่ายแล้วเลือกหนี้นี้)` : "บันทึกรายจ่ายแล้วเลือก \"ตัดยอดหนี้\" ยอดคงเหลือจะลดลงเอง";
  $("debt-dialog").showModal();
  if (!d) setTimeout(() => $("d-name").focus(), 50);
}

function saveDebt(event) {
  event.preventDefault();
  const fail = (msg) => { $("debt-error").textContent = msg; $("debt-error").hidden = false; };
  const name = $("d-name").value.replace(/\s+/g, " ").trim().slice(0, 60);
  if (!name) return fail("ใส่ชื่อหนี้ เช่น ผ่อนบ้าน");
  const principal = parseAmount($("d-principal").value);
  if (principal === null) return fail("ใส่ยอดหนี้ให้ถูกต้อง");
  const rate = parseRate($("d-rate").value);
  if (rate === null) return fail("ใส่ดอกเบี้ยเป็นตัวเลข เช่น 25 (ไม่เกิน 100)");
  const monthlyText = $("d-monthly").value.trim();
  const monthly = monthlyText ? parseAmount(monthlyText) : 0;
  if (monthly === null) return fail("ใส่ค่างวดต่อเดือนให้ถูกต้อง");
  const now = Date.now();
  const d = {
    ...(editingDebt ? debts.get(editingDebt.id) : { id: newId(), created_at: now, member: cfg.member || "" }),
    name, principal, rate, monthly, note: $("d-note").value.trim().slice(0, 200), member: $("d-member").value.trim().slice(0, 30), updated_at: now, deleted: 0,
  };
  debts.set(d.id, d);
  pendingDebt.add(d.id);
  persist();
  $("debt-dialog").close();
  render();
  toast(editingDebt ? "แก้แล้ว" : "เพิ่มหนี้แล้ว");
  sync();
}

function deleteDebt() {
  if (!editingDebt || !confirm(`ลบหนี้ "${editingDebt.name}"?\nรายจ่ายที่เคยตัดยอดยังอยู่ในรายการตามเดิม`)) return;
  debts.set(editingDebt.id, { ...debts.get(editingDebt.id), deleted: 1, updated_at: Date.now() });
  pendingDebt.add(editingDebt.id);
  persist();
  $("debt-dialog").close();
  render();
  toast("ลบแล้ว");
  sync();
}

// ---------------------------------------------------------------- แผนปิดหนี้

let plan = read(KEY.plan, {});
// รุ่นแรกเก็บ budget ค่าเดียว → แยกตามคน ("" = ทุกคน)
plan = { strategy: plan.strategy || "avalanche", who: plan.who || "", budgets: plan.budgets || (plan.budget != null ? { "": plan.budget } : {}) };
const PLAN_MAX = 600; // 50 ปี

/** เงินเหลือไว้ผ่อนหนี้ต่อเดือน = เฉลี่ย 3 เดือนล่าสุดที่มีรายการ (รายรับ − รายจ่ายที่ไม่ใช่การผ่อนหนี้) */
function suggestBudget(who = "") {
  const now = today().slice(0, 7);
  const byMonth = new Map();
  for (const t of txs.values()) {
    const m = t.date.slice(0, 7);
    if (t.deleted || m > now || (who && t.member !== who)) continue;
    const r = byMonth.get(m) || { inc: 0, exp: 0 };
    if (t.type === "income") r.inc += t.amount;
    else if (!t.debt_id && t.category !== "ผ่อน/หนี้") r.exp += t.amount;
    byMonth.set(m, r);
  }
  const months = [...byMonth.keys()].sort().slice(-3);
  if (!months.length) return null;
  const avg = months.reduce((s, m) => s + byMonth.get(m).inc - byMonth.get(m).exp, 0) / months.length;
  return { amount: Math.max(0, Math.round(avg / 100) * 100), months: months.length };
}

/** จำลองการผ่อนรายเดือน (สตางค์): ดอกเบี้ยลดต้นลดดอกรายเดือน → จ่ายค่างวดทุกก้อน → เงินที่เหลือโปะตามลำดับ */
export function simulateDebts(list, budget, strategy) {
  const ds = list.map((d) => ({ id: d.id, name: d.name, rate: d.rate || 0, monthly: d.monthly || 0, start: d.left, bal: d.left, interest: 0, payoff: 0 }));
  let month = 0, interest = 0;
  while (ds.some((d) => d.bal > 0.5) && month < PLAN_MAX) {
    month++;
    let avail = budget;
    for (const d of ds) if (d.bal > 0.5) { const i = (d.bal * d.rate) / 1_200_00; d.bal += i; d.interest += i; interest += i; }
    for (const d of ds) if (d.bal > 0.5) { const p = Math.min(d.bal, d.monthly, avail); d.bal -= p; avail -= p; }
    const order = ds.filter((d) => d.bal > 0.5).sort(strategy === "snowball"
      ? (a, b) => a.bal - b.bal || b.rate - a.rate
      : (a, b) => b.rate - a.rate || a.bal - b.bal);
    for (const d of order) { if (avail <= 0.5) break; const p = Math.min(d.bal, avail); d.bal -= p; avail -= p; }
    for (const d of ds) if (d.bal <= 0.5 && !d.payoff) { d.bal = 0; d.payoff = month; }
  }
  return { months: month, interest, done: ds.every((d) => d.payoff), ds };
}

const monthsLater = (n, opts = { month: "short", year: "2-digit" }) => {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() + n);
  return new Intl.DateTimeFormat("th-TH", opts).format(d);
};
const duration = (m) => [Math.floor(m / 12) ? `${Math.floor(m / 12)} ปี` : "", m % 12 || m < 12 ? `${m % 12} เดือน` : ""].filter(Boolean).join(" ");

function renderPlan(rows) {
  const all = rows.filter((d) => d.left > 0);
  $("plan").hidden = all.length === 0;
  if (!all.length) return;
  const people = [...new Set(all.map((d) => d.member).filter(Boolean))].sort((a, b) => a.localeCompare(b, "th"));
  if (plan.who && !people.includes(plan.who)) plan.who = "";
  const who = plan.who;
  $("p-who").hidden = people.length === 0;
  $("p-who").replaceChildren(...["", ...people].map((p) => el("button", {
    class: `chip${p === who ? " active" : ""}`, type: "button", text: p ? `หนี้ของ ${p}` : "ทุกคน",
    onclick: () => setPlan({ who: p }),
  })));
  const active = who ? all.filter((d) => d.member === who) : all;
  if (!active.length) { $("p-result").replaceChildren(el("p", { class: "helper", text: "ไม่มีหนี้ค้างของคนนี้" })); return; }
  const sug = suggestBudget(who);
  const saved = plan.budgets[who];
  const budget = saved ?? sug?.amount ?? 0;
  if (document.activeElement !== $("p-budget")) $("p-budget").value = amountText(budget);
  $("p-hint").textContent = sug
    ? `เฉลี่ย ${sug.months} เดือนล่าสุด รายรับ − รายจ่ายที่ไม่ใช่การผ่อนหนี้${who ? ` ที่ ${who} บันทึก` : ""} ≈ ${baht(sug.amount)} บาท`
    : `ยังไม่มีรายการรายรับรายจ่าย${who ? `ที่ ${who} บันทึก` : ""}ให้คำนวณ ใส่ตัวเลขเองได้`;
  $("p-use").hidden = !sug || saved == null || saved === sug.amount;
  $("p-avalanche").classList.toggle("active", plan.strategy !== "snowball");
  $("p-snowball").classList.toggle("active", plan.strategy === "snowball");
  $("p-strategy").textContent = plan.strategy === "snowball"
    ? "โปะก้อนที่เหลือน้อยที่สุดก่อน ปิดได้ทีละก้อนเร็ว เห็นผลไว"
    : "โปะก้อนดอกเบี้ยสูงสุดก่อน เสียดอกเบี้ยรวมน้อยที่สุด";

  const sumMin = active.reduce((s, d) => s + Math.min(d.monthly || 0, d.left), 0);
  const res = simulateDebts(active, budget, plan.strategy);
  const other = simulateDebts(active, budget, plan.strategy === "snowball" ? "avalanche" : "snowball");
  const kpi = (cls, label, value, sub) => el("div", { class: `kpi ${cls}` }, el("span", { text: label }), el("b", { text: value }), el("small", { text: sub }));
  const notes = [];
  const note = (kind, text) => notes.push(el("p", { class: `plan-note ${kind}`, text }));
  if (budget < sumMin) note("bad", `เงินผ่อนต่อเดือน ${baht(budget)} ไม่พอจ่ายค่างวดรวม ${baht(sumMin)} ขาดอีก ${baht(sumMin - budget)} บาท ถ้าจ่ายไม่ครบอาจโดนค่าปรับและเสียประวัติเครดิต`);
  const noMonthly = active.filter((d) => !d.monthly);
  if (noMonthly.length) note("warn", `ยังไม่ได้ใส่ค่างวด: ${noMonthly.map((d) => d.name).join(", ")} · แตะที่หนี้ด้านบนเพื่อใส่ แผนจะแม่นขึ้น`);
  if (!res.done) note("bad", "ด้วยเงินผ่อนเท่านี้ยังปิดหนี้ไม่หมดใน 50 ปี เพราะจ่ายไม่ทันดอกเบี้ย ต้องเพิ่มเงินผ่อนต่อเดือน");
  else if (budget >= sumMin) {
    const more = simulateDebts(active, budget + 100000, plan.strategy);
    const fm = res.months - more.months, fi = res.interest - more.interest;
    if (fm > 0 || fi >= 100) note("good", `ถ้าลดรายจ่ายหรือหารายได้เพิ่มอีก 1,000 บาท/เดือน ${[fm > 0 ? `จะปลอดหนี้เร็วขึ้น ${duration(fm)}` : "", fi >= 100 ? `ประหยัดดอกเบี้ยได้อีก ${baht(fi)} บาท` : ""].filter(Boolean).join(" และ")}`);
  }
  const better = other.done && res.done && other.interest + 100 < res.interest;
  if (better) note("warn", `วิธี${plan.strategy === "snowball" ? "ดอกสูงก่อน" : "ก้อนเล็กก่อน"}เสียดอกเบี้ยน้อยกว่า ${baht(res.interest - other.interest)} บาท`);

  const order = res.ds.slice().sort((a, b) => (a.payoff || 1e9) - (b.payoff || 1e9));
  $("p-result").replaceChildren(
    el("div", { class: "plan-kpis" },
      kpi("hero", "ปลอดหนี้", res.done ? monthsLater(res.months, { month: "long", year: "numeric" }) : "เกิน 50 ปี", res.done ? `อีก ${duration(res.months)}` : ""),
      kpi("", "ดอกเบี้ยที่ต้องจ่ายอีก", baht(res.interest), res.done ? "รวมทั้งแผน (ไม่รวมดอกที่อยู่ในค่างวดแล้ว)" : "50 ปีแรก")),
    el("p", { class: "helper small", text: `ค่างวดรวม ${baht(sumMin)} · โปะเพิ่มได้ ${baht(Math.max(0, budget - sumMin))} บาท/เดือน` }),
    ...notes,
    el("ol", { class: "plan-order" }, ...order.map((d, i) => el("li", {},
      el("span", { class: "n", text: String(i + 1) }),
      el("span", { class: "t" }, el("b", { text: d.name }),
        el("small", { text: `เหลือ ${baht(d.start)} · ${d.rate ? `ดอก ${d.rate / 100}%` : "ไม่มีดอก/รวมดอกแล้ว"}${d.monthly ? ` · งวด ${baht(d.monthly)}` : ""}` })),
      el("span", { class: "d", text: d.payoff ? monthsLater(d.payoff) : "—" }, el("small", { text: d.payoff ? `อีก ${duration(d.payoff)}` : "ยังไม่หมด" }))))),
  );
}

function setPlan(patch) {
  plan = { ...plan, ...patch };
  write(KEY.plan, plan);
  renderPlan(debtRows());
}

// ---------------------------------------------------------------- นำเข้าหนี้หลายรายการ

const normName = (s) => s.toLowerCase().replace(/\s+/g, "");

/** แปลงข้อความเป็นรายการหนี้ → { items, errors } */
export function parseDebtLines(text) {
  const items = [], errors = [];
  String(text).split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    const cols = line.split(/\t|\|/).map((c) => c.trim());
    const [name, left, rate, monthly, note, member] = cols;
    const leftN = parseAmount(left ?? "");
    if (!name || leftN === null) {
      if (i === 0 && cols.length > 1) return; // แถวหัวตาราง
      errors.push(`บรรทัด ${i + 1}: ต้องมีชื่อและยอดคงเหลือ`);
      return;
    }
    const rateN = parseRate(rate);
    const m = (monthly ?? "").replace(/[\s-]/g, "");
    const monthlyN = m ? parseAmount(m) : 0;
    if (rateN === null) { errors.push(`บรรทัด ${i + 1}: ดอกเบี้ยไม่ถูกต้อง`); return; }
    if (monthlyN === null) { errors.push(`บรรทัด ${i + 1}: ค่างวดไม่ถูกต้อง`); return; }
    items.push({ name: name.replace(/\s+/g, " ").slice(0, 60), left: leftN, rate: rateN, monthly: monthlyN, note: (note || "").slice(0, 200), member: (member || "").slice(0, 30) });
  });
  return { items, errors };
}

function importDebts(event) {
  event.preventDefault();
  const fail = (msg) => { $("import-error").textContent = msg; $("import-error").hidden = false; };
  const { items, errors } = parseDebtLines($("i-text").value);
  if (errors.length) return fail(errors.slice(0, 3).join("\n"));
  if (!items.length) return fail("ยังไม่มีรายการ");
  const existing = new Map(debtRows().map((d) => [normName(d.name), d]));
  const updates = items.filter((it) => existing.has(normName(it.name)));
  if (!confirm(`นำเข้าหนี้ ${items.length} รายการ\nเพิ่มใหม่ ${items.length - updates.length} · อัปเดตของเดิม ${updates.length}`)) return;
  const now = Date.now();
  const defMember = $("i-member").value.trim().slice(0, 30);
  for (const it of items) {
    const member = it.member || defMember;
    const old = existing.get(normName(it.name));
    // หนี้เดิม: ตั้งยอดตั้งต้นให้ยอดคงเหลือตรงตามที่ใส่ (คงเหลือ = ตั้งต้น − ที่จ่ายผ่านแอปแล้ว)
    const d = old
      ? { ...debts.get(old.id), principal: it.left + old.paid, rate: it.rate, monthly: it.monthly, note: it.note || old.note, member: member || old.member, updated_at: now, deleted: 0 }
      : { id: newId(), created_at: now, member: member || cfg.member || "", name: it.name, principal: it.left, rate: it.rate, monthly: it.monthly, note: it.note, updated_at: now, deleted: 0 };
    debts.set(d.id, d);
    pendingDebt.add(d.id);
  }
  persist();
  $("import-dialog").close();
  render();
  toast(`นำเข้าแล้ว ${items.length} รายการ`);
  sync();
}

// ---------------------------------------------------------------- ซิงก์

let syncing = null;

function setStatus(text, kind = "") {
  $("sync-status").textContent = text;
  $("sync-status").className = `sync ${kind}`;
}

function statusIdle() {
  if (!cfg.url || !cfg.pass) return setStatus("ยังไม่เชื่อมต่อ · เก็บในเครื่อง");
  if (pending.size + pendingDebt.size) return setStatus(`รอส่ง ${pending.size + pendingDebt.size} รายการ`, "warn");
  setStatus(`ซิงก์แล้ว ${new Date().toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit" })}`, "ok");
}

async function api(path, options = {}) {
  const res = await fetch(cfg.url.replace(/\/+$/, "") + path, {
    ...options,
    headers: { Authorization: `Bearer ${cfg.pass}`, "Content-Type": "application/json", ...(options.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.message || `เซิร์ฟเวอร์ตอบ ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

function sync() {
  if (!cfg.url || !cfg.pass) { statusIdle(); return Promise.resolve(); }
  if (syncing) return syncing;
  syncing = (async () => {
    setStatus("กำลังซิงก์…");
    try {
      const parts = [
        { path: "/api/tx", map: txs, wait: pending, pull: KEY.pull, nums: ["amount", "deleted", "created_at", "updated_at"] },
        { path: "/api/debt", map: debts, wait: pendingDebt, pull: KEY.pullDebt, nums: ["principal", "rate", "monthly", "deleted", "created_at", "updated_at"] },
      ];
      for (const part of parts) {
        // 1) ส่งรายการที่แก้ในเครื่อง
        const ids = [...part.wait];
        for (let i = 0; i < ids.length; i += 500) {
          const chunk = ids.slice(i, i + 500).map((id) => part.map.get(id)).filter(Boolean);
          await api(part.path, { method: "POST", body: JSON.stringify({ items: chunk }) });
          chunk.forEach((t) => { if (part.map.get(t.id)?.updated_at === t.updated_at) part.wait.delete(t.id); });
          persist();
        }
        // 2) รับรายการที่คนอื่นแก้ (ย้อนเวลาเผื่อไว้ 5 วินาที)
        const since = Math.max(0, read(part.pull, 0) - 5000);
        const { items, now } = await api(`${part.path}?since=${since}`);
        for (const t of items) {
          if (part.wait.has(t.id)) continue; // ในเครื่องแก้ใหม่กว่า รอส่งก่อน
          const row = { ...t };
          part.nums.forEach((k) => { row[k] = Number(row[k]) || 0; });
          part.map.set(t.id, row);
        }
        write(part.pull, now);
        persist();
      }
      statusIdle();
      render();
    } catch (e) {
      if (e.status === 401) setStatus("รหัสครอบครัวไม่ถูกต้อง", "bad");
      else setStatus(`ออฟไลน์ · รอส่ง ${pending.size + pendingDebt.size} รายการ`, "warn");
      throw e;
    } finally {
      syncing = null;
    }
  })();
  return syncing.catch(() => {});
}

// ---------------------------------------------------------------- ตั้งค่า

function openSettings(prefillUrl) {
  $("s-url").value = prefillUrl || cfg.url;
  $("s-pass").value = cfg.pass;
  $("s-member").value = cfg.member;
  $("set-msg").textContent = prefillUrl ? "ได้รับลิงก์ชวนแล้ว ใส่รหัสครอบครัวและชื่อของคุณ" : "";
  $("set-dialog").showModal();
}

async function saveSettings() {
  const url = $("s-url").value.trim().replace(/\/+$/, "");
  const pass = $("s-pass").value;
  const member = $("s-member").value.trim().slice(0, 30);
  const local = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(url); // สำหรับทดสอบในเครื่องเท่านั้น
  if (url && !local && !/^https:\/\/[^\s/]+(\/.*)?$/.test(url)) { $("set-msg").textContent = "ที่อยู่ต้องขึ้นต้นด้วย https://"; return; }
  // เทียบกับเซิร์ฟเวอร์ที่เคยเชื่อมต่อสำเร็จล่าสุด (ไม่ใช่ค่าที่พิมพ์ไว้ ซึ่งอาจเคยเชื่อมต่อไม่ผ่าน)
  const changedServer = url !== read(KEY.server, "");
  cfg = { url, pass, member };
  write(KEY.cfg, cfg);
  if (!url || !pass) { $("set-msg").textContent = "บันทึกชื่อแล้ว (ยังไม่เชื่อมต่อ)"; statusIdle(); return; }
  $("set-msg").textContent = "กำลังเชื่อมต่อ…";
  try {
    await api("/api/ping");
    if (changedServer) {
      // เซิร์ฟเวอร์ใหม่: ส่งรายการในเครื่องที่เซิร์ฟเวอร์ยังไม่มีขึ้นไป (ที่มีแล้วใช้ของเซิร์ฟเวอร์)
      for (const [path, map, wait] of [["/api/tx", txs, pending], ["/api/debt", debts, pendingDebt]]) {
        const { items } = await api(`${path}?since=0`);
        const onServer = new Set(items.map((t) => t.id));
        map.forEach((_, id) => { if (!onServer.has(id)) wait.add(id); });
      }
      write(KEY.pull, 0);
      write(KEY.pullDebt, 0);
    }
    write(KEY.server, url);
    persist();
    await sync();
    $("set-msg").textContent = "เชื่อมต่อสำเร็จ";
    setTimeout(() => $("set-dialog").close(), 600);
  } catch (e) {
    $("set-msg").textContent = e.status === 401 ? "รหัสครอบครัวไม่ถูกต้อง" : `เชื่อมต่อไม่ได้: ${e.message}`;
  }
}

function invite() {
  if (!cfg.url) { $("set-msg").textContent = "ใส่ที่อยู่เซิร์ฟเวอร์ก่อน"; return; }
  const link = `${location.origin}${location.pathname}#join=${encodeURIComponent(cfg.url)}`;
  const text = `ชวนใช้แอปรายรับรายจ่ายครอบครัว เปิดลิงก์แล้วใส่รหัสครอบครัว\n${link}`;
  if (navigator.share) navigator.share({ text }).catch(() => {});
  else navigator.clipboard?.writeText(link).then(() => toast("คัดลอกลิงก์แล้ว"));
}

function exportCsv() {
  const rows = [["วันที่", "ประเภท", "จำนวนเงิน", "หมวด", "บันทึก", "ผู้บันทึก", "ตัดยอดหนี้"]];
  [...txs.values()].filter((t) => !t.deleted).sort((a, b) => a.date.localeCompare(b.date))
    .forEach((t) => rows.push([t.date, t.type === "income" ? "รายรับ" : "รายจ่าย", (t.amount / 100).toFixed(2), t.category, t.note, t.member, debts.get(t.debt_id)?.name || ""]));
  rows.push([], ["หนี้สิน", "ยอดตั้งต้น", "จ่ายแล้ว", "คงเหลือ", "ดอกเบี้ย %/ปี", "ผ่อนต่อเดือน", "บันทึก", "ของใคร"]);
  debtRows().forEach((d) => rows.push([d.name, (d.principal / 100).toFixed(2), (d.paid / 100).toFixed(2), (d.left / 100).toFixed(2), ((d.rate || 0) / 100).toString(), ((d.monthly || 0) / 100).toFixed(2), d.note, d.member]));
  const csv = "﻿" + rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\r\n");
  const file = new File([csv], `รายรับรายจ่าย-${today()}.csv`, { type: "text/csv" });
  if (navigator.canShare?.({ files: [file] })) { navigator.share({ files: [file] }).catch(() => {}); return; }
  const a = el("a", { href: URL.createObjectURL(file), download: file.name });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

function logout() {
  const waiting = pending.size + pendingDebt.size;
  const left = waiting ? `\nยังมี ${waiting} รายการที่ยังส่งไม่ได้ จะหายไปด้วย` : "";
  if (!confirm(`ออกจากครอบครัวและลบข้อมูลในเครื่องนี้?${left}\n(ข้อมูลบนเซิร์ฟเวอร์ไม่ถูกลบ)`)) return;
  Object.values(KEY).forEach((k) => { try { localStorage.removeItem(k); } catch { /* ไม่เป็นไร */ } });
  location.reload();
}

// ---------------------------------------------------------------- เริ่มทำงาน

function shiftMonth(delta) {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  month = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  render();
}

function setView(v) {
  view = v;
  render();
}

function setCatType(type) {
  catType = type;
  $("cat-expense").classList.toggle("active", type === "expense");
  $("cat-income").classList.toggle("active", type === "income");
  render();
}

$("btn-prev").addEventListener("click", () => shiftMonth(-1));
$("btn-next").addEventListener("click", () => shiftMonth(1));
$("tab-list").addEventListener("click", () => setView("list"));
$("tab-cats").addEventListener("click", () => setView("cats"));
$("tab-debt").addEventListener("click", () => setView("debt"));
$("tab-jars").addEventListener("click", () => setView("jars"));
$("jar-form").addEventListener("submit", saveJar);
$("jar-cancel").addEventListener("click", () => $("jar-dialog").close());
$("jar-reset").addEventListener("click", resetJars);
$("jm-normal").addEventListener("click", () => setJarMode("normal"));
$("jm-debt").addEventListener("click", () => setJarMode("debt"));
$("pick-cancel").addEventListener("click", () => $("pick-dialog").close());
$("sum-debt-card").addEventListener("click", () => setView("debt"));
$("btn-add-debt").addEventListener("click", () => openDebt());
$("debt-form").addEventListener("submit", saveDebt);
$("debt-cancel").addEventListener("click", () => $("debt-dialog").close());
$("debt-delete").addEventListener("click", deleteDebt);
$("tx-to-debt").addEventListener("click", txToDebt);
$("btn-import-debt").addEventListener("click", () => { $("import-error").hidden = true; $("i-member").value = ""; $("import-dialog").showModal(); });
$("import-form").addEventListener("submit", importDebts);
$("import-cancel").addEventListener("click", () => $("import-dialog").close());
$("p-budget").addEventListener("input", () => { const v = $("p-budget").value.trim(); setPlan({ budgets: { ...plan.budgets, [plan.who]: v ? parseAmount(v) ?? 0 : 0 } }); });
$("p-budget").addEventListener("blur", () => renderPlan(debtRows()));
$("p-use").addEventListener("click", () => { const b = { ...plan.budgets }; delete b[plan.who]; setPlan({ budgets: b }); });
$("p-avalanche").addEventListener("click", () => setPlan({ strategy: "avalanche" }));
$("p-snowball").addEventListener("click", () => setPlan({ strategy: "snowball" }));
document.addEventListener("input", (e) => { if (e.target.classList?.contains("money")) commaInput(e.target); }, true);
$("cat-expense").addEventListener("click", () => setCatType("expense"));
$("cat-income").addEventListener("click", () => setCatType("income"));
$("btn-add").addEventListener("click", () => openTx());
$("type-expense").addEventListener("click", () => setFormType("expense"));
$("type-income").addEventListener("click", () => setFormType("income"));
$("f-cat-new").addEventListener("input", () => { formCat = ""; });
$("tx-form").addEventListener("submit", saveTx);
$("tx-cancel").addEventListener("click", () => $("tx-dialog").close());
$("slip-file").addEventListener("change", (e) => readSlips(e.target.files));
$("slip-form").addEventListener("submit", saveSlips);
$("slip-cancel").addEventListener("click", () => $("slip-dialog").close());
$("tx-delete").addEventListener("click", deleteTx);
$("btn-settings").addEventListener("click", () => openSettings());
$("set-cancel").addEventListener("click", () => $("set-dialog").close());
$("set-save").addEventListener("click", saveSettings);
$("btn-invite").addEventListener("click", invite);
$("btn-export").addEventListener("click", exportCsv);
$("btn-sync").addEventListener("click", () => sync().then(() => toast(pending.size + pendingDebt.size ? "ยังส่งไม่ได้" : "ซิงก์แล้ว")));
$("btn-logout").addEventListener("click", logout);

window.addEventListener("online", () => sync());
document.addEventListener("visibilitychange", () => { if (!document.hidden) sync(); });
setInterval(() => { if (!document.hidden) sync(); }, SYNC_EVERY);

/** เปิดจากลิงก์ชวน (#join=ที่อยู่เซิร์ฟเวอร์) */
function takeJoin() {
  const join = new URLSearchParams(location.hash.slice(1)).get("join");
  if (!join) return false;
  history.replaceState(null, "", location.pathname);
  openSettings(join);
  return true;
}
window.addEventListener("hashchange", takeJoin);

render();
statusIdle();
if (!takeJoin()) sync();

if ("serviceWorker" in navigator && (location.protocol === "https:" || ["127.0.0.1", "localhost"].includes(location.hostname))) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.register("sw.js").catch(() => {});
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (hadController && !document.querySelector("dialog[open]")) location.reload();
  });
}
