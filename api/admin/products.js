import { neon } from "@neondatabase/serverless";
import { requireAdmin } from "../../lib/adminAuth.js";

const DATABASE_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL;
const sql = neon(DATABASE_URL);

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
}

async function ensureColumns() {
  await sql`CREATE TABLE IF NOT EXISTS categories (id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`;
  await sql`ALTER TABLE products ADD COLUMN IF NOT EXISTS category_id INTEGER NULL REFERENCES categories(id) ON DELETE SET NULL`;
  await sql`ALTER TABLE products ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN NOT NULL DEFAULT FALSE`;
  await sql`ALTER TABLE products ADD COLUMN IF NOT EXISTS admin_edited BOOLEAN NOT NULL DEFAULT FALSE`;
  await sql`ALTER TABLE products ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP NULL`;
  await sql`ALTER TABLE products ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`;
  await sql`ALTER TABLE products ADD COLUMN IF NOT EXISTS stock_qty INTEGER NOT NULL DEFAULT 0`;
  await sql`ALTER TABLE products ADD COLUMN IF NOT EXISTS price NUMERIC(12,2) NOT NULL DEFAULT 0`;
}

const returning = sql`id, channel_id, message_id, name, photo_file_id, stock_qty, price, is_deleted, admin_edited, created_at, updated_at, deleted_at`;

function getArticle(name) {
  const match = String(name || "").match(/(?:^|[^A-Z0-9])((?:HS-?\d{1,4}|\d{4,6}-\d+|TJ\d{4}|L\d{4}|ГТД-\d+))(?:\b|[.])/i);
  return match ? match[1].toUpperCase().replace(/^HS(?=\\d)/, "HS-") : "";
}

async function publishPhotoIfMissing(product) {
  const article = getArticle(product?.name);
  if (!product?.photo_file_id || !article) return { published: false, reason: "article_or_photo_missing" };
  const token = process.env.BOT_TOKEN;
  if (!token) return { published: false, reason: "BOT_TOKEN_missing" };

  await sql`CREATE TABLE IF NOT EXISTS azikom_channel_publications (
    article TEXT PRIMARY KEY,
    product_id INTEGER NOT NULL,
    channel_id TEXT NOT NULL,
    message_id BIGINT,
    published_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`;

  const tracked = await sql`SELECT article FROM azikom_channel_publications WHERE article = ${article} LIMIT 1`;
  if (tracked.length) return { published: false, reason: "already_published" };

  const channelRows = await sql`SELECT name FROM products WHERE channel_id <> 'admin' AND is_deleted = FALSE`;
  const alreadyInChannel = channelRows.some(row => getArticle(row.name) === article);
  if (alreadyInChannel) {
    await sql`INSERT INTO azikom_channel_publications(article, product_id, channel_id) VALUES (${article}, ${product.id}, '@azikom_zakaz') ON CONFLICT (article) DO NOTHING`;
    return { published: false, reason: "already_in_channel" };
  }

  const response = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: "@azikom_zakaz",
      photo: product.photo_file_id,
      caption: `${product.name}\nArtikul: ${article}`
    })
  });
  const result = await response.json();
  if (!result.ok) {
    console.error("AZIKOM CHANNEL PHOTO ERROR:", result);
    return { published: false, reason: result.description || "telegram_send_failed" };
  }
  await sql`INSERT INTO azikom_channel_publications(article, product_id, channel_id, message_id) VALUES (${article}, ${product.id}, '@azikom_zakaz', ${result.result?.message_id || null}) ON CONFLICT (article) DO NOTHING`;
  return { published: true, article };
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (!requireAdmin(req, res)) return;
  try {
    await ensureColumns();
    const id = Number(req.query?.id || req.body?.id || 0);

    if (req.method === "PATCH" && String(req.body?.action || "") === "set_hide_zero_stock") {
      await sql`CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`;
      const enabled = req.body?.enabled === true;
      await sql`INSERT INTO app_settings(key, value, updated_at) VALUES ('hide_zero_stock_products', ${enabled ? "true" : "false"}, CURRENT_TIMESTAMP) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP`;
      return res.status(200).json({ ok: true, enabled });
    }

    if (req.method === "PATCH" && String(req.body?.action || "") === "set_hide_no_photo") {
      await sql`CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`;
      const enabled = req.body?.enabled === true;
      await sql`INSERT INTO app_settings(key, value, updated_at) VALUES ('hide_products_without_photo', ${enabled ? "true" : "false"}, CURRENT_TIMESTAMP) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP`;
      return res.status(200).json({ ok: true, enabled });
    }

    if (req.method === "GET" && String(req.query?.settings || "") === "1") {
      await sql`CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`;
      const settings = await sql`SELECT key, value FROM app_settings WHERE key IN ('hide_products_without_photo','hide_zero_stock_products')`;
      return res.status(200).json({ ok: true, hide_no_photo: settings.find(x=>x.key==='hide_products_without_photo')?.value === "true", hide_zero_stock: settings.find(x=>x.key==='hide_zero_stock_products')?.value === "true" });
    }

    if (req.method === "GET") {
      const trash = String(req.query?.trash || "0") === "1";
      const rows = trash
        ? await sql`SELECT p.id, p.channel_id, p.message_id, p.name, p.photo_file_id, p.stock_qty, p.price, p.category_id, c.name AS category_name, p.is_deleted, p.admin_edited, p.created_at, p.updated_at, p.deleted_at FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE p.is_deleted = TRUE ORDER BY p.id DESC`
        : await sql`SELECT p.id, p.channel_id, p.message_id, p.name, p.photo_file_id, p.stock_qty, p.price, p.category_id, c.name AS category_name, p.is_deleted, p.admin_edited, p.created_at, p.updated_at, p.deleted_at FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE p.is_deleted = FALSE ORDER BY p.id DESC`;
      return res.status(200).json({ ok: true, products: rows });
    }

    if (req.method === "POST" && String(req.body?.action || "") === "trash_zero_stock") {
      const rows = await sql`UPDATE products SET is_deleted = TRUE, deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE is_deleted = FALSE AND COALESCE(stock_qty,0) = 0 RETURNING id`;
      return res.status(200).json({ ok: true, count: rows.length });
    }
    if (req.method === "POST" && ["bulk_restore_trash","bulk_delete_trash"].includes(String(req.body?.action || ""))) {
      const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.map(Number).filter(Number.isSafeInteger))] : [];
      if (!ids.length) return res.status(400).json({ ok: false, error: "Mahsulot tanlanmagan" });
      if (ids.length > 1000) return res.status(400).json({ ok: false, error: "Juda ko‘p mahsulot tanlandi" });
      if (req.body.action === "bulk_restore_trash") {
        const rows = await sql`UPDATE products SET is_deleted = FALSE, deleted_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE is_deleted = TRUE AND id = ANY(${ids}) RETURNING id`;
        return res.status(200).json({ ok: true, count: rows.length });
      }
      const rows = await sql`DELETE FROM products WHERE is_deleted = TRUE AND id = ANY(${ids}) RETURNING id`;
      return res.status(200).json({ ok: true, count: rows.length });
    }
    if (req.method === "POST") {
      const name = String(req.body?.name || "").trim();
      const photoFileId = String(req.body?.photo_file_id || "").trim();
      const stockQty = Number(req.body?.stock_qty ?? 0);
      let categoryId = req.body?.category_id == null || req.body?.category_id === '' ? null : Number(req.body.category_id);
      if (!name || !photoFileId) return res.status(400).json({ ok: false, error: "Nomi va rasm kerak" });
      if (categoryId === null) {
        const rules = [
          ["Ilgak va osmalar", "(вешал|плечик|hanger|vishel|veshal|ilgich|kiyim ilgich|ilgak|крюч|креплен|липуч)"],
          ["Unitaz vanna", "(ершик|ёршик|ершики|ёршики|yorshik|yorsh|ershik|ерш|вантуз|avntuz|vantuz|унитаз|unitaz|ванна|vanna|туалет|toilet|wc|щетк.*(унитаз|туалет)|brush.*(toilet|wc))"],
          ["Korzinalar", "(korzina|корзин|basket)"],
          ["Oshxona buyumlari", "(oshxona|кухн|кухон|нож|кухонн)"],
          ["Tozalash vositalari", "(tozal|щетк|губк|швабр)"],
          ["Aksessuarlar", "(aksessuar|брелок|чехол)"],
          ["Uy-ro‘zg‘or buyumlari", "(uy|дом|хранен)"]
        ];
        for (const [categoryName, pattern] of rules) {
          const matched = await sql`SELECT id FROM categories WHERE name = ${categoryName} LIMIT 1`;
          if (matched.length) {
            const found = await sql`SELECT ${name} ~* ${pattern} AS matched`;
            if (found[0]?.matched) { categoryId = matched[0].id; break; }
          }
        }
        if (categoryId === null) {
          const other = await sql`SELECT id FROM categories WHERE name = 'Boshqa' LIMIT 1`;
          if (other.length) categoryId = other[0].id;
        }
      }
      if (!Number.isSafeInteger(stockQty) || stockQty < 0) return res.status(400).json({ ok: false, error: "Qoldiq noto'g'ri" });
      const messageId = -Date.now();
      const rows = await sql`
        INSERT INTO products (channel_id, message_id, name, photo_file_id, stock_qty, price, category_id, is_deleted, admin_edited, updated_at)
        VALUES ('admin', ${messageId}, ${name}, ${photoFileId}, ${stockQty}, ${Number(req.body?.price ?? 0)}, ${categoryId}, FALSE, TRUE, CURRENT_TIMESTAMP)
        RETURNING id, channel_id, message_id, name, photo_file_id, stock_qty, price, is_deleted, admin_edited, created_at, updated_at, deleted_at
      `;
      let channelPublication = { published: false, reason: "not_attempted" };
      try { channelPublication = await publishPhotoIfMissing(rows[0]); }
      catch (publishError) { console.error("AZIKOM CHANNEL PUBLISH ERROR:", publishError); channelPublication = { published: false, reason: "publish_error" }; }
      return res.status(201).json({ ok: true, product: rows[0], channel_publication: channelPublication });
    }

    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ ok: false, error: "Mahsulot ID noto'g'ri" });

    if (req.method === "PATCH") {
      if (String(req.body?.action || "") === "remove_photo") {
        await sql`ALTER TABLE products ALTER COLUMN photo_file_id DROP NOT NULL`;
        const rows = await sql`UPDATE products SET photo_file_id = NULL, admin_edited = TRUE, updated_at = CURRENT_TIMESTAMP WHERE id = ${id} RETURNING id, name, photo_file_id`;
        if (!rows.length) return res.status(404).json({ ok: false, error: "Mahsulot topilmadi" });
        return res.status(200).json({ ok: true, product: rows[0] });
      }
      if (String(req.body?.action || "") === "restore") {
        const rows = await sql`
          UPDATE products SET is_deleted = FALSE, deleted_at = NULL, updated_at = CURRENT_TIMESTAMP
          WHERE id = ${id}
          RETURNING id, channel_id, message_id, name, photo_file_id, stock_qty, is_deleted, admin_edited, created_at, updated_at, deleted_at
        `;
        if (!rows.length) return res.status(404).json({ ok: false, error: "Mahsulot topilmadi" });
        return res.status(200).json({ ok: true, product: rows[0] });
      }

      const current = await sql`SELECT id, name, photo_file_id, stock_qty, price, category_id FROM products WHERE id = ${id} LIMIT 1`;
      if (!current.length) return res.status(404).json({ ok: false, error: "Mahsulot topilmadi" });
      const name = String(req.body?.name ?? current[0].name).trim();
      const photoFileId = String(req.body?.photo_file_id ?? current[0].photo_file_id).trim();
      const stockQty = Number(req.body?.stock_qty ?? current[0].stock_qty);
      const categoryId = req.body?.category_id === undefined ? current[0].category_id : (req.body.category_id === null || req.body.category_id === '' ? null : Number(req.body.category_id));
      if (!name || !photoFileId) return res.status(400).json({ ok: false, error: "Nomi va rasm kerak" });
      if (!Number.isSafeInteger(stockQty) || stockQty < 0) return res.status(400).json({ ok: false, error: "Qoldiq noto'g'ri" });
      const rows = await sql`
        UPDATE products SET name = ${name}, photo_file_id = ${photoFileId}, stock_qty = ${stockQty}, price = ${Number(req.body?.price ?? current[0].price ?? 0)}, category_id = ${categoryId}, admin_edited = TRUE, updated_at = CURRENT_TIMESTAMP
        WHERE id = ${id}
        RETURNING id, channel_id, message_id, name, photo_file_id, stock_qty, price, is_deleted, admin_edited, created_at, updated_at, deleted_at
      `;
      let channelPublication = { published: false, reason: "not_attempted" };
      if (!current[0].photo_file_id && rows[0].photo_file_id) {
        try { channelPublication = await publishPhotoIfMissing(rows[0]); }
        catch (publishError) { console.error("AZIKOM CHANNEL PUBLISH ERROR:", publishError); channelPublication = { published: false, reason: "publish_error" }; }
      }
      return res.status(200).json({ ok: true, product: rows[0], channel_publication: channelPublication });
    }

    if (req.method === "DELETE") {
      const permanent = String(req.body?.action || "") === "permanent_delete";
      if (permanent) {
        const rows = await sql`DELETE FROM products WHERE id = ${id} AND is_deleted = TRUE RETURNING id, name`;
        if (!rows.length) return res.status(404).json({ ok: false, error: "Chiqindidagi mahsulot topilmadi" });
        return res.status(200).json({ ok: true, deleted: rows[0] });
      }
      const rows = await sql`UPDATE products SET is_deleted = TRUE, deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ${id} RETURNING id, channel_id, message_id, name, photo_file_id, stock_qty, is_deleted, admin_edited, created_at, updated_at, deleted_at`;
      if (!rows.length) return res.status(404).json({ ok: false, error: "Mahsulot topilmadi" });
      return res.status(200).json({ ok: true, product: rows[0] });
    }
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  } catch (error) {
    console.error("ADMIN PRODUCTS ERROR:", error);
    return res.status(500).json({ ok: false, error: "Database error" });
  }
}
