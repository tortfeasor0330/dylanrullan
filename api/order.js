import { store, configured, send } from "./_store.js";
import { notify, phoneE164, splitName } from "./_ghl.js";
import { ghlContactsEnabled, upsertContact, addTags, addNote, upsertOpportunity } from "./_ghlapi.js";
const s = (v, n = 200) => String(v ?? "").trim().slice(0, n);
// Prices are set here, on the server, so a customer can't change them in the browser. Keep in step with SHOP in shop.html.
export const CATALOG = {
  tfmax: { name: "4Life Transfer Factor Max (120 capsules)", price: 9250 },
  cardio: { name: "4Life Transfer Factor Cardio (90 capsules)", price: 4800 },
  glutamine: { name: "4Life NanoFactor Glutamine Prime (120 capsules)", price: 4270 }
};
const FREE_SHIP_FROM = 0, SHIPPING_FEE = 0; // shipping is free on every order
// POST /api/order  { order: { items:[{id,name,q,price}], subtotal, shipping, name, phone, email, addr, pay, notes } }
// Saves the order (when storage is set up) and sends it to the GoHighLevel order webhook.
export default async function handler(req, res) {
  if (req.method !== "POST") return send(res, 405, { error: "Use POST." });
  const o = (req.body && req.body.order) || {};
  const items = (Array.isArray(o.items) ? o.items.slice(0, 30) : []).filter(i => CATALOG[s(i.id, 30)]).map(i => { const id = s(i.id, 30); return { id, name: CATALOG[id].name, q: Math.max(1, Math.min(99, parseInt(i.q) || 1)), price: CATALOG[id].price }; });
  const errs = [];
  if (!items.length) errs.push("items");
  if (s(o.name).length < 2) errs.push("name");
  if (s(o.phone).replace(/\D/g, "").length < 7) errs.push("mobile");
  if (s(o.addr).length < 5) errs.push("address");
  if (o.email && !/^\S+@\S+\.\S+$/.test(s(o.email))) errs.push("email");
  if (errs.length) return send(res, 400, { error: "Please check: " + errs.join(", ") + "." });
  const subtotal = items.reduce((t, i) => t + i.price * i.q, 0), shipping = !SHIPPING_FEE || subtotal >= FREE_SHIP_FROM ? 0 : SHIPPING_FEE;
  const d = new Date(Date.now() + 8 * 3600e3);
  const ref = "TFM-" + d.toISOString().slice(2, 10).replace(/-/g, "") + "-" + Math.random().toString(36).slice(2, 6).toUpperCase();
  const createdAt = new Date().toISOString();
  const record = { ref, status: "new", items, subtotal, shipping, total: subtotal + shipping, name: s(o.name, 120), phone: s(o.phone, 40), email: s(o.email, 160), addr: s(o.addr, 300), pay: "Cash on delivery" /* COD only */, notes: s(o.notes, 1000), tracking: "", history: [{ status: "new", at: createdAt }], createdAt };
  let saved = false;
  if (configured()) { try { await store.putJSON(`orders/${ref}.json`, record); saved = true; } catch {} }
  if (ghlContactsEnabled()) { // shop customer → GHL contact with the order as a note
    try {
      const c = await upsertContact({ name: record.name, email: record.email, phone: record.phone, address: record.addr, source: "Dr. Rullan shop" });
      if (c.id) {
        record.ghlContactId = c.id;
        await addTags(c.id, ["shop order", "cod", ...new Set(items.map(i => ({ tfmax: "transfer factor max", cardio: "transfer factor cardio", glutamine: "glutamine prime" })[i.id]))]).catch(() => {});
        await addNote(c.id, [`Shop order ${ref}`, ...items.map(i => `${i.q} × ${i.name} (₱${i.price.toLocaleString("en-PH")})`), `Total ₱${(subtotal + shipping).toLocaleString("en-PH")}${shipping ? " incl. shipping" : ""}`, `Payment: ${record.pay || "-"}`, `Address: ${record.addr}`, record.notes ? `Notes: ${record.notes}` : ""].filter(Boolean).join("\n")).catch(() => {});
        try { // order card in the "Shop Orders" pipeline, total as value
          const short = items.map(i => `${i.q}× ${i.name.replace(/^4Life (NanoFactor )?/, "").replace(/ \(.*\)$/, "")}`).join(", ");
          record.ghlOpportunityId = (await upsertOpportunity(c.id, { pipeline: process.env.GHL_SHOP_PIPELINE_NAME || "Shop Orders", stage: "new", name: `${ref} · ${short} · ₱${(subtotal + shipping).toLocaleString("en-PH")} COD`, value: subtotal + shipping })).id;
        } catch (e) { console.error("GHL order opportunity", String(e.message || e)); }
        if (saved) await store.putJSON(`orders/${ref}.json`, record, { overwrite: true }).catch(() => {});
      }
    } catch (e) { console.error("GHL order contact", String(e.message || e)); }
  }
  const nm = splitName(record.name);
  const hook = await notify(process.env.GHL_ORDER_WEBHOOK_URL, {
    event: "order.created", ref, status: "new",
    first_name: nm.first, last_name: nm.last, full_name: record.name, email: record.email, phone: phoneE164(record.phone),
    address: record.addr, payment_method: record.pay, notes: record.notes,
    items_summary: items.map(i => `${i.q} × ${i.name}`).join(", "), item_count: items.reduce((t, i) => t + i.q, 0),
    subtotal, shipping, total: subtotal + shipping, currency: "PHP", items,
    ghl_contact_id: record.ghlContactId || "", source: "Dr. Rullan shop", created_at: createdAt
  });
  if (!saved && !hook.sent && !record.ghlContactId) return send(res, 503, { error: "Orders can't be received online right now." });
  send(res, 200, { ok: true, ref, total: record.total });
}
