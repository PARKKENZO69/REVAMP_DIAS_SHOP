// ajker-proxy — the ONLY place the AjkerAPI key is used (Supabase secret AJKER_API_KEY).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const AJKER = "https://api.ajkerapi.com";
const KEY = (Deno.env.get("AJKER_API_KEY") || "").trim();
const ZINI_KEY = (Deno.env.get("ZINIPAY_API_KEY") || "").trim();
const ZINI = "https://api.zinipay.com";
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const db = createClient(SB_URL, SERVICE);
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

async function ajker(path: string, init: RequestInit = {}) {
  const r = await fetch(AJKER + path, { ...init, headers: { "X-API-Key": KEY, "Content-Type": "application/json", ...(init.headers || {}) } });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}
const arr = (...xs: unknown[]) => { for (const x of xs) if (Array.isArray(x)) return x; return []; };
function normCategories(d: any) {
  return arr(d?.data, d?.categories, d?.topups, d?.data?.categories).map((c: any) => ({
    category_id: String(c.category_id ?? c.id ?? ""), name: String(c.name ?? c.title ?? "Game"),
    image_url: String(c.image_url ?? c.image ?? c.icon ?? "") })).filter((c: any) => c.category_id);
}
function normOffers(d: any) {
  const offers = arr(d?.offers, d?.data?.offers, d?.data, d?.packages).map((o: any) => ({
    offer_id: String(o.offer_id ?? o.id ?? ""), name: String(o.name ?? o.title ?? "Package"),
    price_usd: Number(o.price_usd ?? o.price ?? 0) })).filter((o: any) => o.offer_id);
  const fields = arr(d?.fields, d?.data?.fields, d?.inputs).map((f: any) => ({
    key: String(f.key ?? f.name ?? ""), label: String(f.label ?? f.key ?? "Player ID"),
    type: String(f.type ?? "text"), options: arr(f.options) })).filter((f: any) => f.key);
  return { offers, fields: fields.length ? fields : [{ key: "player_id", label: "Player ID / UID", type: "text", options: [] }] };
}
let cache: { at: number; cats: any[] } = { at: 0, cats: [] };
async function categories() {
  if (Date.now() - cache.at < 300000 && cache.cats.length) return cache.cats;
  const { data } = await ajker("/v2/topups?limit=250&include_ui=true");
  cache = { at: Date.now(), cats: normCategories(data) };
  return cache.cats;
}
async function settings() {
  const { data } = await db.from("settings").select("value").eq("key", "shop").single();
  return data?.value || {};
}
function priceBdt(s: any, cat: string, offer: any) {
  const ov = s.price_overrides?.[`${cat}|${offer.offer_id}`];
  if (ov != null && Number(ov) > 0) return Math.ceil(Number(ov));
  // AjkerAPI price_usd is already BDT, so rate stays 1; markup % is the profit.
  const rate = Number(s.usd_rate ?? 1) || 1;
  return Math.ceil(offer.price_usd * rate * (1 + Number(s.markup_percent ?? 5) / 100));
}
async function caller(req: Request) {
  const tok = (req.headers.get("Authorization") || "").replace("Bearer ", "");
  if (!tok) return { user: null, admin: false };
  const { data } = await db.auth.getUser(tok);
  if (!data?.user) return { user: null, admin: false };
  const { data: p } = await db.from("profiles").select("is_admin,wallet_balance,banned").eq("id", data.user.id).single();
  return { user: data.user, admin: !!p?.is_admin, profile: p };
}

// Place the AjkerAPI order for an already-paid order row. Guarded + idempotent.
async function placeOrder(orderId: string) {
  const { data: o } = await db.from("orders").select("*").eq("id", orderId).single();
  if (!o) return json({ ok: false, error: "Order not found" }, 404);
  if (o.api_order_id) return json({ ok: true, order: o, note: "already placed" });
  if (!["wallet_paid", "manual_approved", "gateway_paid"].includes(o.payment_state))
    return json({ ok: false, error: "Payment not verified yet" }, 403);
  await db.from("orders").update({ status: "processing", updated_at: new Date().toISOString() }).eq("id", o.id);
  const { status, data } = await ajker("/v2/topups/order", {
    method: "POST", headers: { "Idempotency-Key": o.id },
    body: JSON.stringify({ category_id: o.category_id, offer_id: o.offer_id, fields: o.fields, quantity: o.quantity }) });
  if (data?.ok && data?.order?.id) {
    const st = ["pending", "processing", "completed", "failed", "refunded"].includes(data.order.status) ? data.order.status : "processing";
    const { data: upd } = await db.from("orders").update({
      api_order_id: String(data.order.id), api_status: String(data.order.status || st),
      status: st === "pending" ? "processing" : st, api_response: data, updated_at: new Date().toISOString() })
      .eq("id", o.id).select().single();
    return json({ ok: true, order: upd });
  }
  const err = data?.error || `Provider error (${status})`;
  if (o.payment_state === "wallet_paid" && o.user_id) { // auto-refund wallet
    await db.rpc("refund_wallet", { p_user: o.user_id, p_amount: o.amount_bdt });
    await db.from("orders").update({ status: "failed", payment_state: "refunded", api_response: data, updated_at: new Date().toISOString() }).eq("id", o.id);
    return json({ ok: false, error: err + " — wallet refunded", order_id: o.id }, 502);
  }
  await db.from("orders").update({ status: "failed", api_response: data, updated_at: new Date().toISOString() }).eq("id", o.id);
  return json({ ok: false, error: err, order_id: o.id }, 502);
}


// ---- ZiniPay automatic payment (key only in Supabase secret ZINIPAY_API_KEY) ----
async function zini(path: string, body: unknown) {
  const r = await fetch(ZINI + path, { method: "POST",
    headers: { "zini-api-key": ZINI_KEY, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}
const pick = (o: any, ...ks: string[]) => { for (const k of ks) if (o?.[k] != null && o[k] !== "") return o[k]; return ""; };
function invoiceIdOf(d: any, url = "") {
  const id = pick(d, "invoice_id", "invoiceId", "invoice", "id") ||
    pick(d?.data, "invoice_id", "invoiceId", "invoice", "id");
  if (id) return String(id);
  try { return new URL(url).searchParams.get("invoice_id") || ""; } catch { return ""; }
}
function safeReturn(u: unknown) {
  const v = String(u || "");
  return /^https:\/\/[a-z0-9.-]+\.github\.io\//i.test(v) ? v.split("?")[0] : "https://parkkenzo69.github.io/REVAMP_DIAS_SHOP/";
}
async function ziniInvoice(amount: number, name: string, email: string, metadata: any, returnUrl: string, kind: string, refId: string) {
  const sep = returnUrl.includes("?") ? "&" : "?";
  const { status, data } = await zini("/v1/payment/create", {
    amount, cus_name: name || "Customer", cus_email: email || "unknown@gmail.com", metadata,
    redirect_url: `${returnUrl}${sep}zini=return&${kind}=${refId}`,
    cancel_url: `${returnUrl}${sep}zini=cancel&${kind}=${refId}`,
    webhook_url: `${SB_URL}/functions/v1/hyper-processor?action=zinipay_webhook` });
  const paymentUrl = String(pick(data, "payment_url", "paymentUrl", "url") || pick(data?.data, "payment_url", "paymentUrl", "url") || "");
  if (!paymentUrl) throw new Error(data?.message || data?.error || `ZiniPay invoice failed (${status})`);
  return { paymentUrl, invoiceId: invoiceIdOf(data, paymentUrl) };
}
// Verify with ZiniPay (never trust browser/webhook body), then fulfil once.
async function verifyGatewayOrder(orderId: string, invoiceId = "") {
  const { data: o } = await db.from("orders").select("*").eq("id", orderId).single();
  if (!o) return json({ ok: false, error: "Order not found" }, 404);
  if (o.api_order_id) return json({ ok: true, order: o, note: "already placed" });
  const inv = invoiceId || o.gateway_invoice_id;
  if (!inv) return json({ ok: false, error: "No ZiniPay invoice for this order" }, 400);
  const { data } = await zini("/v1/payment/verify", { invoice_id: inv });
  const v = data?.data && typeof data.data === "object" ? { ...data, ...data.data } : data;
  const metaOrder = String(v?.metadata?.order_id ?? v?.metadata?.orderId ?? "");
  if (metaOrder && metaOrder !== o.id) return json({ ok: false, error: "Invoice does not match this order" }, 400);
  if (String(v?.status || "").toUpperCase() !== "COMPLETED")
    return json({ ok: true, paid: false, status: v?.status || "PENDING", order: o });
  const paidAmt = Number(v?.amount ?? v?.paid_amount ?? 0);
  if (paidAmt > 0 && paidAmt + 0.01 < Number(o.amount_bdt))
    return json({ ok: false, error: "Paid amount is less than order amount" }, 400);
  // Claim once: only the first verify/webhook flips payment_pending -> gateway_paid.
  const { data: claimed } = await db.from("orders").update({
    payment_state: "gateway_paid", gateway_invoice_id: String(inv),
    gateway_trxid: String(v?.transaction_id || v?.transactionId || ""),
    updated_at: new Date().toISOString() })
    .eq("id", o.id).eq("payment_state", "payment_pending").select().single();
  if (!claimed) { // duplicate webhook/verify — already claimed by the other call
    const { data: cur } = await db.from("orders").select("*").eq("id", o.id).single();
    if (cur?.api_order_id) return json({ ok: true, paid: true, order: cur, note: "already placed" });
    return await placeOrder(o.id); // idempotent (Idempotency-Key = order id)
  }
  return await placeOrder(o.id);
}
async function verifyGatewayWallet(reqId: string, invoiceId = "") {
  const { data: r } = await db.from("wallet_requests").select("*").eq("id", reqId).single();
  if (!r) return json({ ok: false, error: "Request not found" }, 404);
  if (r.status === "approved") return json({ ok: true, paid: true, note: "already credited" });
  const inv = invoiceId || r.gateway_invoice_id;
  if (!inv) return json({ ok: false, error: "No ZiniPay invoice" }, 400);
  const { data } = await zini("/v1/payment/verify", { invoice_id: inv });
  const v = data?.data && typeof data.data === "object" ? { ...data, ...data.data } : data;
  if (String(v?.status || "").toUpperCase() !== "COMPLETED")
    return json({ ok: true, paid: false, status: v?.status || "PENDING" });
  const paidAmt = Number(v?.amount ?? v?.paid_amount ?? 0);
  if (paidAmt > 0 && paidAmt + 0.01 < Number(r.amount))
    return json({ ok: false, error: "Paid amount is less than requested amount" }, 400);
  const { data: claimed } = await db.from("wallet_requests").update({
    status: "approved", reviewed_at: new Date().toISOString(), gateway_invoice_id: String(inv) })
    .eq("id", r.id).eq("status", "pending").select().single();
  if (!claimed) return json({ ok: true, paid: true, note: "already credited" });
  await db.rpc("refund_wallet", { p_user: r.user_id, p_amount: r.amount }); // atomic credit
  return json({ ok: true, paid: true, credited: r.amount });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    if (!KEY) return json({ ok: false, error: "AJKER_API_KEY secret not set" }, 500);
    const b = await req.json().catch(() => ({}));
    const url = new URL(req.url);
    if (url.searchParams.get("action") === "zinipay_webhook" || b.action === "zinipay_webhook") {
      if (!ZINI_KEY) return json({ ok: false, error: "ZINIPAY_API_KEY secret not set" }, 500);
      const hdr = req.headers.get("zini-api-key") || req.headers.get("zinipay-api-key") || req.headers.get("rt-zinipay-api-key") || "";
      if (hdr && hdr !== ZINI_KEY) return json({ ok: false, error: "Bad webhook key" }, 403);
      const inv = String(pick(b, "invoice_id", "invoiceId") || url.searchParams.get("invoice_id") || "");
      const meta = b?.metadata || {};
      if (meta.wallet_request_id) return await verifyGatewayWallet(String(meta.wallet_request_id), inv);
      if (meta.order_id) return await verifyGatewayOrder(String(meta.order_id), inv);
      if (inv) { // find by stored invoice id
        const { data: o } = await db.from("orders").select("id").eq("gateway_invoice_id", inv).maybeSingle();
        if (o) return await verifyGatewayOrder(o.id, inv);
        const { data: w } = await db.from("wallet_requests").select("id").eq("gateway_invoice_id", inv).maybeSingle();
        if (w) return await verifyGatewayWallet(w.id, inv);
      }
      return json({ ok: true, note: "Nothing to verify" });
    }
    const me = await caller(req);
    if (b.action === "verify_gateway") {
      if (!ZINI_KEY) return json({ ok: false, error: "ZINIPAY_API_KEY secret not set" }, 500);
      return b.wallet_request_id
        ? await verifyGatewayWallet(String(b.wallet_request_id), String(b.invoice_id || ""))
        : await verifyGatewayOrder(String(b.order_id), String(b.invoice_id || ""));
    }
    if (b.action === "create_wallet_gateway") {
      if (!ZINI_KEY) return json({ ok: false, error: "Automatic payment is not set up yet" }, 500);
      if (!me.user) return json({ ok: false, error: "Login required" }, 401);
      if (me.profile?.banned) return json({ ok: false, error: "Your account is banned." }, 403);
      const s2 = await settings();
      if (s2.zinipay_enabled === false) return json({ ok: false, error: "Automatic payment is off" }, 400);
      const amount = Math.round(Number(b.amount) || 0);
      if (amount < 10 || amount > 50000) return json({ ok: false, error: "Amount must be ৳10–৳50000" }, 400);
      const { data: wr, error: werr } = await db.from("wallet_requests").insert({
        user_id: me.user.id, amount, method: "zinipay", trxid: null, sender_number: "", status: "pending" })
        .select().single();
      if (werr) return json({ ok: false, error: werr.message }, 400);
      try {
        const inv = await ziniInvoice(amount, me.profile?.full_name || "", me.user.email || "",
          { wallet_request_id: wr.id, order_id: wr.id }, safeReturn(b.return_url), "wallet", wr.id);
        await db.from("wallet_requests").update({ gateway_invoice_id: inv.invoiceId || null }).eq("id", wr.id);
        return json({ ok: true, payment_url: inv.paymentUrl, wallet_request_id: wr.id });
      } catch (e) {
        await db.from("wallet_requests").update({ status: "rejected" }).eq("id", wr.id);
        return json({ ok: false, error: String((e as Error).message || e) }, 502);
      }
    }

    if (b.action === "catalog") return json({ ok: true, categories: await categories() });
    if (b.action === "offers") {
      const { data } = await ajker(`/v2/topups/offers?category_id=${encodeURIComponent(b.category_id)}&include_ui=true`);
      if (data?.ok === false) return json(data, 502);
      return json({ ok: true, ...normOffers(data) });
    }
    if (b.action === "validate") {
      const { data } = await ajker("/v2/topups/validate-id", { method: "POST",
        body: JSON.stringify({ category_id: b.category_id, fields: b.fields || {} }) });
      return json({ ok: !!data?.ok, valid: !!data?.valid, player_name: data?.player_name || data?.name || "", error: data?.error || "" });
    }
    if (b.action === "balance") {
      if (!me.admin) return json({ ok: false, error: "Admin only" }, 403);
      const { data } = await ajker("/v2/balance");
      return json(data);
    }
    if (b.action === "create_order") {
      // Server-side price verification — never trust client amounts.
      if (me.user && me.profile?.banned)
        return json({ ok: false, error: "Your account is banned. Contact support." }, 403);
      const s = await settings();
      if ((s.hidden_categories || []).includes(b.category_id)) return json({ ok: false, error: "Game unavailable" }, 400);
      const { data } = await ajker(`/v2/topups/offers?category_id=${encodeURIComponent(b.category_id)}&include_ui=true`);
      const { offers } = normOffers(data);
      const offer = offers.find((x: any) => x.offer_id === String(b.offer_id));
      if (!offer) return json({ ok: false, error: "Package not found" }, 400);
      const qty = Math.min(10, Math.max(1, Number(b.quantity) || 1));
      const amount = priceBdt(s, b.category_id, offer) * qty;
      const minOrder = Number(s.min_order ?? 10), maxOrder = Number(s.max_order ?? 50000);
      if (minOrder > 0 && amount < minOrder)
        return json({ ok: false, error: `Minimum order is ৳${minOrder}` }, 400);
      if (maxOrder > 0 && amount > maxOrder)
        return json({ ok: false, error: `Maximum order is ৳${maxOrder}` }, 400);
      const method = b.payment_method;
      if (!["wallet", "bkash", "nagad", "rocket", "upay", "zinipay"].includes(method)) return json({ ok: false, error: "Bad payment method" }, 400);
      if (!b.phone || !b.fields || !Object.values(b.fields).every((v) => String(v).trim()))
        return json({ ok: false, error: "Phone and player info required" }, 400);
      if (method === "wallet" && !me.user) return json({ ok: false, error: "Login required for wallet" }, 401);
      if (method === "zinipay" && s.zinipay_enabled === false) return json({ ok: false, error: "Automatic payment is off" }, 400);
      if (method === "zinipay" && !ZINI_KEY) return json({ ok: false, error: "Automatic payment is not set up yet" }, 500);
      if (!["wallet", "zinipay"].includes(method) && (!b.trxid || !b.sender_number))
        return json({ ok: false, error: "TrxID and sender number required" }, 400);
      const cats = await categories();
      const { data: order, error } = await db.from("orders").insert({
        user_id: me.user?.id || null, customer_name: String(b.customer_name || "").slice(0, 80),
        phone: String(b.phone).slice(0, 20), category_id: b.category_id,
        category_name: cats.find((c: any) => c.category_id === b.category_id)?.name || b.category_name || "",
        offer_id: offer.offer_id, offer_name: offer.name, fields: b.fields, quantity: qty,
        price_usd: offer.price_usd, amount_bdt: amount, payment_method: method,
        payment_state: "payment_pending", status: "pending_payment",
        trxid: ["wallet", "zinipay"].includes(method) ? null : String(b.trxid).trim(),
        sender_number: ["wallet", "zinipay"].includes(method) ? "" : String(b.sender_number).slice(0, 20) })
        .select().single();
      if (error) return json({ ok: false, error: error.message.includes("trxid") ? "This TrxID was already used" : error.message }, 400);
      if (method === "zinipay") {
        try {
          const inv = await ziniInvoice(amount, String(b.customer_name || ""), me.user?.email || "",
            { order_id: order.id }, safeReturn(b.return_url), "order", order.id);
          await db.from("orders").update({ gateway_invoice_id: inv.invoiceId || null }).eq("id", order.id);
          return json({ ok: true, order, payment_url: inv.paymentUrl });
        } catch (e) {
          await db.from("orders").update({ status: "failed", payment_state: "rejected" }).eq("id", order.id);
          return json({ ok: false, error: String((e as Error).message || e), order_id: order.id }, 502);
        }
      }
      if (method !== "wallet") return json({ ok: true, order, note: "Waiting for admin payment approval" });
      const { data: paid } = await db.rpc("deduct_wallet", { p_user: me.user!.id, p_amount: amount });
      if (!paid) {
        await db.from("orders").update({ status: "failed", payment_state: "rejected" }).eq("id", order.id);
        return json({ ok: false, error: "Insufficient wallet balance", order_id: order.id }, 400);
      }
      await db.from("orders").update({ payment_state: "wallet_paid" }).eq("id", order.id);
      return await placeOrder(order.id);
    }
    if (b.action === "approve_manual") {
      if (!me.admin) return json({ ok: false, error: "Admin only" }, 403);
      const { data: upd } = await db.from("orders")
        .update({ payment_state: "manual_approved", updated_at: new Date().toISOString() })
        .eq("id", b.order_id).eq("payment_state", "payment_pending").select().single();
      if (!upd) return json({ ok: false, error: "Order not pending" }, 400);
      return await placeOrder(b.order_id);
    }
    if (b.action === "reject_manual") {
      if (!me.admin) return json({ ok: false, error: "Admin only" }, 403);
      await db.from("orders").update({ payment_state: "rejected", status: "rejected" })
        .eq("id", b.order_id).eq("payment_state", "payment_pending");
      return json({ ok: true });
    }
    if (b.action === "retry_place") { // admin retry after provider failure (same Idempotency-Key)
      if (!me.admin) return json({ ok: false, error: "Admin only" }, 403);
      return await placeOrder(b.order_id);
    }
    if (b.action === "sync") {
      const { data: o } = await db.from("orders").select("*").eq("id", b.order_id).single();
      if (!me.admin && (!me.user || o?.user_id !== me.user.id)) return json({ ok: false, error: "Not your order" }, 403);
      if (!o?.api_order_id) return json({ ok: false, error: "No provider order yet" }, 400);
      await ajker(`/api/dashboard/orders/sync/${encodeURIComponent(o.api_order_id)}`, { method: "POST", body: "{}" });
      const { data } = await ajker("/api/dashboard/orders");
      const list = arr(data?.orders, data?.data, data);
      const found = list.find((x: any) => String(x.id) === String(o.api_order_id));
      if (found) {
        const st = ["processing", "completed", "failed", "refunded"].includes(found.status) ? found.status : o.status;
        await db.from("orders").update({ api_status: String(found.status || ""), status: st, updated_at: new Date().toISOString() }).eq("id", o.id);
        return json({ ok: true, status: st });
      }
      return json({ ok: true, status: o.status, note: "Not in provider list yet" });
    }
    return json({ ok: false, error: "Unknown action" }, 400);
  } catch (e) { return json({ ok: false, error: String(e) }, 500); }
});
