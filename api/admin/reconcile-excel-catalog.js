import { neon } from "@neondatabase/serverless";
import { requireAdmin } from "../../lib/adminAuth.js";

const DATABASE_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL;
const sql = neon(DATABASE_URL);
function normalizeCode(value) {
  return String(value || "").trim().toUpperCase().replace(/\s+/g, "");
}
function extractCode(name) {
  const m = String(name || "").toUpperCase().match(/(^|[^A-Z0-9])((?:HS-\d+)|(?:ГТД-\d+)|(?:13964-\d+)|(?:10873-\d+)|(?:L\d{4})|(?:TJ\d{4}))(?=$|[^A-Z0-9])/);
  return m ? normalizeCode(m[2]) : null;
}
export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });
  if (!requireAdmin(req, res)) return;
  try {
    await sql`ALTER TABLE products ADD COLUMN IF NOT EXISTS price NUMERIC(12,2) NOT NULL DEFAULT 0`;
    await sql`ALTER TABLE products ADD COLUMN IF NOT EXISTS stock_qty INTEGER NOT NULL DEFAULT 0`;
    // New catalog items are allowed to have no photo until the admin adds one.
    await sql`ALTER TABLE products ALTER COLUMN photo_file_id DROP NOT NULL`;
    const input = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!input.length || input.length > 1000) return res.status(400).json({ ok:false, error:"Excel qatorlari topilmadi yoki soni noto‘g‘ri" });
    const items = input.map(x => ({
      name: String(x.name || "").trim(),
      code: normalizeCode(x.code),
      stock: Number.isSafeInteger(Number(x.stock)) && Number(x.stock) >= 0 ? Number(x.stock) : 0,
      price: Number(x.price)
    })).filter(x => x.name && x.code && Number.isFinite(x.price) && x.price >= 0);
    const catalog = await sql`SELECT id, name FROM products WHERE is_deleted = FALSE`;
    const catalogByCode = new Map(catalog.map(p => [extractCode(p.name), p]).filter(([code]) => code));
    const catalogCodes = new Set(catalogByCode.keys());
    const existing = [];
    const created = [];
    const noPrice = [];
    const seen = new Set();
    for (const item of items) {
      if (seen.has(item.code)) continue;
      seen.add(item.code);
      if (catalogCodes.has(item.code)) {
        const product = catalogByCode.get(item.code);
        await sql`UPDATE products SET price = ${item.price}, admin_edited = TRUE, updated_at = CURRENT_TIMESTAMP WHERE id = ${product.id}`;
        existing.push(item.code); continue;
      }
      const price = item.price;
      const fullName = item.code + ". " + item.name;
      const messageId = -Date.now() - created.length;
      const result = await sql`
        INSERT INTO products (channel_id, message_id, name, photo_file_id, stock_qty, price, is_deleted, admin_edited, updated_at)
        VALUES ('excel-import', ${messageId}, ${fullName}, NULL, 0, ${price}, FALSE, TRUE, CURRENT_TIMESTAMP)
        RETURNING id, name, stock_qty, price
      `;
      created.push(result[0]);
      catalogCodes.add(item.code);
    }
    return res.status(200).json({ok:true, excel_count:items.length, existing_count:existing.length, created_count:created.length, existing_codes:existing, no_price_codes:noPrice, created});
  } catch (error) {
    console.error("EXCEL CATALOG RECONCILE ERROR:", error);
    return res.status(500).json({ok:false,error:"Excel katalogini solishtirishda xatolik"});
  }
}
