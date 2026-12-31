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
const offersCache = new Map<string, { at: number; data: any }>(); // display-only, 2 min TTL
let lbCache: { at: number; data: any } = { at: 0, data: null }; // leaderboard, 5 min
let statsCache: { at: number; data: any } = { at: 0, data: null }; // shop stats, 5 min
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
function priceBdt(s: any, cat: string, offer: any, markup?: number) {
  const ov = s.price_overrides?.[`${cat}|${offer.offer_id}`];
  if (ov != null && Number(ov) > 0) return Math.ceil(Number(ov)); // custom = exact for everyone
  // AjkerAPI price_usd is already BDT, so rate stays 1; markup % is the profit.
  // Normal users pay markup_percent (e.g. 6%); active resellers pay
  // reseller_markup_percent (e.g. 3%) — decided server-side from the profile.
  const rate = Number(s.usd_rate ?? 1) || 1;
  const m = markup ?? Number(s.markup_percent ?? 5);
  return Math.ceil(offer.price_usd * rate * (1 + m / 100));
}
const isResellerProfile = (p: any) =>
  !!(p?.reseller_until && new Date(p.reseller_until).getTime() > Date.now());
// Supplier cost in BDT for profit report (AjkerAPI price_usd is already BDT).
const supplierCost = (s: any, offer: any, qty: number) =>
  Math.round(Number(offer.price_usd || 0) * (Number(s.usd_rate ?? 1) || 1) * qty * 100) / 100;
// Fraud TrxID block list (admin-only table; DB trigger is the backstop).
const normTrxid = (v: unknown) => String(v || "").trim().toUpperCase();
async function isBlockedTrxid(v: unknown) {
  const id = normTrxid(v);
  if (!id) return false;
  const { data } = await db.from("blocked_trxids").select("trxid").eq("trxid", id).maybeSingle();
  return !!data;
}
async function caller(req: Request) {
  const tok = (req.headers.get("Authorization") || "").replace("Bearer ", "");
  if (!tok) return { user: null, admin: false };
  const { data } = await db.auth.getUser(tok);
  if (!data?.user) return { user: null, admin: false };
  const { data: p } = await db.from("profiles").select("is_admin,wallet_balance,banned,reseller_until,full_name,referral_code,referred_by,referral_rewarded,points,last_spin_at").eq("id", data.user.id).single();
  return { user: data.user, admin: !!p?.is_admin, profile: p };
}

// All order rows of a checkout group (single orders have group_id null / one row).
async function groupOrders(leader: any) {
  if (!leader?.group_id) return leader ? [leader] : [];
  const { data } = await db.from("orders").select("*").eq("group_id", leader.group_id)
    .order("created_at", { ascending: true });
  return data?.length ? data : [leader];
}
// Coupon check against a subtotal. Returns {discount} or {error}. Server-side only:
// customers can never list coupon codes (RLS: admin only, service role reads here).
async function couponDiscount(s: any, codeRaw: unknown, subtotal: number) {
  const code = String(codeRaw || "").trim().toUpperCase();
  if (!code) return { discount: 0, code: "" };
  if (s.coupons_enabled === false) return { error: "Coupon system is off" };
  const { data: c } = await db.from("coupons").select("*").eq("code", code).maybeSingle();
  if (!c) return { error: "Invalid coupon code" };
  if (!c.active) return { error: "This coupon is not active" };
  if (c.expires_at && new Date(c.expires_at).getTime() < Date.now()) return { error: "This coupon has expired" };
  if (subtotal < Number(c.min_order || 0)) return { error: `Coupon needs a minimum order of ৳${Number(c.min_order)}` };
  if (c.max_uses != null && Number(c.used_count) >= Number(c.max_uses)) return { error: "This coupon has reached its usage limit" };
  let discount = c.discount_type === "percent"
    ? Math.floor(subtotal * Number(c.discount_value) / 100)
    : Math.floor(Number(c.discount_value));
  if (c.discount_type === "percent" && c.max_discount != null)
    discount = Math.min(discount, Math.floor(Number(c.max_discount)));
  discount = Math.max(0, Math.min(discount, subtotal));
  return { discount, code };
}
// Split a group discount across item rows proportionally; rounding remainder on first.
function distributeDiscount(lines: number[], discount: number) {
  const subtotal = lines.reduce((a, b) => a + b, 0);
  if (!discount || !subtotal) return lines.map(() => 0);
  const shares = lines.map((l) => Math.floor(discount * l / subtotal));
  shares[0] += discount - shares.reduce((a, b) => a + b, 0);
  return shares;
}


// Provider/admin refund -> credit customer wallet exactly once (atomic claim).
async function creditRefund(o: any) {
  const paid = ["wallet_paid", "manual_approved", "gateway_paid"];
  if (!o?.user_id || !paid.includes(o.payment_state)) return false;
  const { data: claimed } = await db.from("orders")
    .update({ payment_state: "refunded", status: "refunded", updated_at: new Date().toISOString() })
    .eq("id", o.id).in("payment_state", paid).select().single();
  if (!claimed) return false;
  await db.rpc("refund_wallet", { p_user: o.user_id, p_amount: claimed.amount_bdt });
  return true;
}


// ---- v11: flash sale + loyalty points + referral reward ----
function flashInfo(s: any) {
  const pct = Math.min(90, Math.max(0, Number(s.flash_sale_percent) || 0));
  const ends = s.flash_sale_ends_at ? new Date(s.flash_sale_ends_at).getTime() : 0;
  const active = s.flash_sale_enabled === true && pct > 0 && (!ends || ends > Date.now());
  return { active, pct, ends };
}
// Called whenever an order reaches completed (place/sync/reconcile).
// Points + referral reward are each claimed atomically, so they pay once only.
async function onOrderCompleted(o: any) {
  try {
    if (!o?.user_id || o.status !== "completed") return;
    const s = await settings();
    const pct = Math.max(0, Number(s.points_percent ?? 1));
    if (pct > 0) {
      const pts = Math.floor(Number(o.amount_bdt || 0) * pct / 100);
      const { data: claimed } = await db.from("orders").update({ points_awarded: true })
        .eq("id", o.id).eq("points_awarded", false).select().single();
      if (claimed && pts > 0) await db.rpc("add_points", { p_user: o.user_id, p_points: pts });
    }
    const reward = Math.round(Number(s.referral_reward) || 0);
    const minOrder = Math.max(0, Number(s.referral_min_order) || 0);
    if (reward > 0 && Number(o.amount_bdt || 0) >= minOrder) {
      const { data: buyer } = await db.from("profiles")
        .select("referred_by,referral_rewarded").eq("id", o.user_id).single();
      if (buyer?.referred_by && !buyer.referral_rewarded) {
        const { data: claimed } = await db.from("profiles").update({ referral_rewarded: true })
          .eq("id", o.user_id).eq("referral_rewarded", false).not("referred_by", "is", null)
          .select().single();
        if (claimed) await db.rpc("refund_wallet", { p_user: buyer.referred_by, p_amount: reward });
      }
    }
  } catch (e) { /* rewards never block order flow; next sync retries */ }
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
  // Provider may return one order or (quantity>1) an orders array. Any ok response
  // means money was taken provider-side: NEVER refund the customer for it.
  const provOrders = arr(data?.orders, data?.data?.orders, data?.order ? [data.order] : [], data?.data?.id ? [data.data] : []);
  const prov = provOrders[0];
  if (prov?.id || provOrders.length) {
    const rawSt = String(prov?.status || "processing").toLowerCase();
    const st = ["pending", "processing", "completed", "failed", "refunded"].includes(rawSt) ? rawSt : "processing";
    const { data: upd } = await db.from("orders").update({
      api_order_id: prov?.id ? String(prov.id) : o.api_order_id, api_status: rawSt,
      status: st === "pending" ? "processing" : st, api_response: data, updated_at: new Date().toISOString() })
      .eq("id", o.id).select().single();
    if (st === "refunded") await creditRefund(upd);
    if (st === "completed" && upd) await onOrderCompleted(upd);
    return json({ ok: true, order: upd });
  }
  if (data?.ok) { // ok but unknown shape: keep processing, auto-sync will resolve; do not refund
    const { data: upd } = await db.from("orders").update({
      status: "processing", api_response: data, updated_at: new Date().toISOString() })
      .eq("id", o.id).select().single();
    return json({ ok: true, order: upd, note: "provider accepted" });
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
// Group checkout: invoice is for the group total, metadata order_id = leader row;
// every group row is claimed payment_pending -> gateway_paid, then placed.
async function verifyGatewayOrder(orderId: string, invoiceId = "") {
  const { data: o } = await db.from("orders").select("*").eq("id", orderId).single();
  if (!o) return json({ ok: false, error: "Order not found" }, 404);
  const rows = await groupOrders(o);
  if (rows.every((r: any) => r.api_order_id)) return json({ ok: true, paid: true, order: o, note: "already placed" });
  const inv = invoiceId || o.gateway_invoice_id || rows.find((r: any) => r.gateway_invoice_id)?.gateway_invoice_id;
  if (!inv) return json({ ok: false, error: "No ZiniPay invoice for this order" }, 400);
  const { data } = await zini("/v1/payment/verify", { invoice_id: inv });
  const v = data?.data && typeof data.data === "object" ? { ...data, ...data.data } : data;
  const metaOrder = String(v?.metadata?.order_id ?? v?.metadata?.orderId ?? "");
  if (metaOrder && metaOrder !== o.id && !rows.some((r: any) => r.id === metaOrder))
    return json({ ok: false, error: "Invoice does not match this order" }, 400);
  if (String(v?.status || "").toUpperCase() !== "COMPLETED")
    return json({ ok: true, paid: false, status: v?.status || "PENDING", order: o });
  const groupTotal = rows.reduce((sum: number, r: any) => sum + Number(r.amount_bdt), 0);
  const paidAmt = Number(v?.amount ?? v?.paid_amount ?? 0);
  if (paidAmt > 0 && paidAmt + 0.01 < groupTotal)
    return json({ ok: false, error: "Paid amount is less than order amount" }, 400);
  // Claim each row once: only the first verify/webhook flips payment_pending -> gateway_paid.
  for (const r of rows) {
    await db.from("orders").update({
      payment_state: "gateway_paid",
      gateway_invoice_id: r.id === o.id ? String(inv) : r.gateway_invoice_id,
      gateway_trxid: String(v?.transaction_id || v?.transactionId || ""),
      updated_at: new Date().toISOString() })
      .eq("id", r.id).eq("payment_state", "payment_pending");
  }
  if (rows.length === 1) return await placeOrder(o.id);
  const results = [];
  for (const r of rows) {
    const res = await placeOrder(r.id); // idempotent (Idempotency-Key = order id)
    results.push({ order_id: r.id, ...(await res.json().catch(() => ({}))) });
  }
  return json({ ok: results.some((r: any) => r.ok), paid: true, order: o, orders: results });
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
    // Public read actions skip the auth lookup (faster); everything else verifies the caller.
    const me = ["catalog", "offers", "validate", "validate_coupon", "recent_orders", "leaderboard", "shop_stats"].includes(b.action)
      ? { user: null, admin: false, profile: null } : await caller(req);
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

    if (b.action === "create_wallet_manual") { // manual Send Money wallet top-up (server-checked)
      if (!me.user) return json({ ok: false, error: "Login required" }, 401);
      if (me.profile?.banned) return json({ ok: false, error: "Your account is banned. Please contact support." }, 403);
      const amount = Math.round(Number(b.amount) || 0);
      if (!(amount >= 10) || amount > 50000) return json({ ok: false, error: "Amount must be ৳10–৳50000" }, 400);
      if (!["bkash", "nagad", "rocket", "upay"].includes(b.method))
        return json({ ok: false, error: "Bad payment method" }, 400);
      const trxid = normTrxid(b.trxid), sender = String(b.sender_number || "").trim().slice(0, 20);
      if (!trxid || !sender) return json({ ok: false, error: "Please enter your sender number and TrxID." }, 400);
      if (await isBlockedTrxid(trxid))
        return json({ ok: false, error: "🚫 This TrxID is blocked. Please contact support." }, 400);
      const { error } = await db.from("wallet_requests").insert({
        user_id: me.user.id, amount, method: b.method, sender_number: sender, trxid, status: "pending" });
      if (error) return json({ ok: false, error: error.message.includes("trxid") || error.message.includes("duplicate")
        ? "This TrxID has already been used." : error.message }, 400);
      return json({ ok: true });
    }
    if (b.action === "validate_coupon") {
      const s = await settings();
      const amount = Math.round(Number(b.amount) || 0);
      if (amount <= 0) return json({ ok: false, error: "Select a package first" }, 400);
      const c = await couponDiscount(s, b.code, amount);
      if (c.error) return json({ ok: false, error: c.error }, 400);
      return json({ ok: true, code: c.code, discount: c.discount, total: amount - (c.discount || 0) });
    }
    if (b.action === "catalog") return json({ ok: true, categories: await categories() });
    if (b.action === "offers") {
      // Cached for display only — create_order always re-fetches fresh offers for pricing.
      const ck = String(b.category_id || "");
      const hit = offersCache.get(ck);
      if (hit && Date.now() - hit.at < 120000) return json(hit.data);
      const { data } = await ajker(`/v2/topups/offers?category_id=${encodeURIComponent(b.category_id)}&include_ui=true`);
      if (data?.ok === false) return json(data, 502);
      const out = { ok: true, ...normOffers(data) };
      offersCache.set(ck, { at: Date.now(), data: out });
      return json(out);
    }
    if (b.action === "validate") {
      const { data } = await ajker("/v2/topups/validate-id", { method: "POST",
        body: JSON.stringify({ category_id: b.category_id, fields: b.fields || {} }) });
      if (data?.valid) return json({ ok: true, valid: true, player_name: data.player_name || data.name || "", error: "" });
      // AjkerAPI name-check is unavailable for most games: fall back to a
      // public nickname lookup so customers can confirm the account name.
      const cat = String(b.category_id || "");
      const gopayCode =
        cat.startsWith("mobile_legends") ? "MOBILE_LEGENDS" :
        cat.startsWith("free_fire") ? "FREEFIRE" :
        cat.startsWith("pubg") ? "PUBG_ID" :
        cat.startsWith("codm") || cat.includes("call_of_duty") ? "CALL_OF_DUTY" :
        cat.startsWith("genshin") ? "GENSHIN_IMPACT" :
        cat.startsWith("valorant") ? "VALORANT" :
        cat.includes("honor_of_kings") ? "HOK" :
        cat.includes("magic_chess") ? "MAGIC_CHESS_GO_GO" :
        cat.includes("fc_mobile") || cat.includes("eafc") ? "FC_MOBILE" :
        cat.includes("arena_of_valor") ? "AOV" : "";
      const f = b.fields || {};
      const uid = String(f.player_id || f.user_id || f.uid || f.id || Object.values(f)[0] || "").trim();
      const zone = String(f.server_id || f.zone_id || f.server || f.zone || "").trim();
      if (gopayCode && uid) {
        try {
          const r = await fetch("https://gopay.co.id/games/v1/order/user-account", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ code: gopayCode, data: { userId: uid, zoneId: zone } }) });
          const g = await r.json().catch(() => null);
          const name = g?.data?.username || g?.data?.userAccount || g?.data?.nickname || "";
          if (r.ok && name) return json({ ok: true, valid: true, player_name: String(name), region: String(g?.data?.countryOrigin || g?.data?.country || ""), server_id: zone, error: "" });
          if (r.status === 404) return json({ ok: false, valid: false, player_name: "", error: "Player not found. Check your ID" + (zone ? " and Server ID" : "") + "." });
        } catch { /* fall through to AjkerAPI result */ }
      }
      return json({ ok: !!data?.ok, valid: !!data?.valid, player_name: data?.player_name || data?.name || "", error: data?.error || "" });
    }
    if (b.action === "balance") {
      if (!me.admin) return json({ ok: false, error: "Admin only" }, 403);
      const { data } = await ajker("/v2/balance");
      return json(data);
    }
    if (b.action === "create_order") {
      // Server-side price verification — never trust client amounts.
      // Accepts items:[{offer_id,quantity}] (multi-pack) or legacy offer_id/quantity.
      if (me.user && me.profile?.banned)
        return json({ ok: false, error: "Your account is banned. Contact support." }, 403);
      const s = await settings();
      if ((s.hidden_categories || []).includes(b.category_id)) return json({ ok: false, error: "Game unavailable" }, 400);
      const { data } = await ajker(`/v2/topups/offers?category_id=${encodeURIComponent(b.category_id)}&include_ui=true`);
      const { offers } = normOffers(data);
      const rawItems = Array.isArray(b.items) && b.items.length
        ? b.items : [{ offer_id: b.offer_id, quantity: b.quantity }];
      if (rawItems.length > 20) return json({ ok: false, error: "Too many packages in one order" }, 400);
      const merged = new Map<string, number>();
      for (const it of rawItems) {
        const id = String(it?.offer_id || "");
        if (!id) return json({ ok: false, error: "Package not found" }, 400);
        merged.set(id, Math.min(10, (merged.get(id) || 0) + Math.min(10, Math.max(1, Number(it.quantity) || 1))));
      }
      // Effective markup from the buyer's own profile — never from the client.
      const effMarkup = isResellerProfile(me.profile)
        ? Number(s.reseller_markup_percent ?? 3) : Number(s.markup_percent ?? 5);
      const lines: any[] = [];
      for (const [offerId, qty] of merged) {
        const offer = offers.find((x: any) => x.offer_id === offerId);
        if (!offer) return json({ ok: false, error: "Package not found" }, 400);
        // Stock-out enforcement (settings.stock_out = ["category_id|offer_id"]):
        // reject before any order row / wallet charge — never charge for it.
        if ((Array.isArray(s.stock_out) ? s.stock_out : []).includes(`${b.category_id}|${offerId}`))
          return json({ ok: false, error: `❌ ${offer.name} is out of stock. Please remove it and try again.` }, 400);
        lines.push({ offer, qty, cost: supplierCost(s, offer, qty), lineTotal: priceBdt(s, b.category_id, offer, effMarkup) * qty });
      }
      const subtotal = lines.reduce((sum, l) => sum + l.lineTotal, 0);
      const coupon = await couponDiscount(s, b.coupon_code, subtotal);
      if (coupon.error) return json({ ok: false, error: coupon.error }, 400);
      // Flash sale vs coupon: whichever discount is bigger wins (no stacking).
      const flash = flashInfo(s);
      const flashDiscount = flash.active ? Math.floor(subtotal * flash.pct / 100) : 0;
      const useFlash = flashDiscount > (coupon.discount || 0);
      const discount = useFlash ? flashDiscount : (coupon.discount || 0);
      const amount = subtotal - discount; // group total actually payable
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
      if (!["wallet", "zinipay"].includes(method) && await isBlockedTrxid(b.trxid))
        return json({ ok: false, error: "🚫 This TrxID is blocked. Please contact support." }, 400);
      const cats = await categories();
      const catName = cats.find((c: any) => c.category_id === b.category_id)?.name || b.category_name || "";
      const groupId = crypto.randomUUID();
      const shares = distributeDiscount(lines.map((l) => l.lineTotal), discount);
      const rows = lines.map((l, i) => ({
        user_id: me.user?.id || null, customer_name: String(b.customer_name || "").slice(0, 80),
        phone: String(b.phone).slice(0, 20), category_id: b.category_id, category_name: catName,
        offer_id: l.offer.offer_id, offer_name: l.offer.name, fields: b.fields, quantity: l.qty,
        price_usd: l.offer.price_usd, cost_bdt: l.cost, amount_bdt: l.lineTotal - shares[i], payment_method: method,
        payment_state: "payment_pending", status: "pending_payment", group_id: groupId,
        coupon_code: useFlash ? null : (coupon.code || null), discount_bdt: shares[i],
        // TrxID unique per row: only the leader row carries it, group shares sender.
        trxid: i === 0 && !["wallet", "zinipay"].includes(method) ? normTrxid(b.trxid) : null,
        sender_number: ["wallet", "zinipay"].includes(method) ? "" : String(b.sender_number).slice(0, 20) }));
      const { data: inserted, error } = await db.from("orders").insert(rows).select();
      if (error) return json({ ok: false, error: error.message.includes("trxid") ? "This TrxID was already used" : error.message }, 400);
      const orders = inserted || [];
      const order = orders[0];
      const failGroup = async () => {
        await db.from("orders").update({ status: "failed", payment_state: "rejected" }).eq("group_id", groupId);
      };
      if (coupon.code && !useFlash) { // consume one use per group, atomically (max_uses race-safe)
        const { data: used } = await db.rpc("use_coupon", { p_code: coupon.code });
        if (!used) { await failGroup(); return json({ ok: false, error: "This coupon is no longer available", order_id: order.id }, 400); }
      }
      const summary = { group_id: groupId, subtotal, discount, total: amount, coupon_code: useFlash ? null : (coupon.code || null), flash_discount: useFlash ? flashDiscount : 0, discount_type: useFlash ? "flash" : (coupon.code ? "coupon" : null) };
      if (method === "zinipay") {
        try {
          const inv = await ziniInvoice(amount, String(b.customer_name || ""), me.user?.email || "",
            { order_id: order.id, group_id: groupId }, safeReturn(b.return_url), "order", order.id);
          await db.from("orders").update({ gateway_invoice_id: inv.invoiceId || null }).eq("id", order.id);
          return json({ ok: true, order, orders, ...summary, payment_url: inv.paymentUrl });
        } catch (e) {
          await failGroup();
          return json({ ok: false, error: String((e as Error).message || e), order_id: order.id }, 502);
        }
      }
      if (method !== "wallet") return json({ ok: true, order, orders, ...summary, note: "Waiting for admin payment approval" });
      const { data: paid } = await db.rpc("deduct_wallet", { p_user: me.user!.id, p_amount: amount });
      if (!paid) {
        await failGroup();
        return json({ ok: false, error: "Insufficient wallet balance", order_id: order.id }, 400);
      }
      await db.from("orders").update({ payment_state: "wallet_paid" }).eq("group_id", groupId);
      if (orders.length === 1) return await placeOrder(order.id);
      const results = [];
      for (const r of orders) { // per-order auto-refund on provider failure inside placeOrder
        const res = await placeOrder(r.id);
        results.push({ order_id: r.id, ...(await res.json().catch(() => ({}))) });
      }
      const anyOk = results.some((r: any) => r.ok);
      return json({ ok: anyOk, order, orders: results, ...summary,
        error: anyOk ? undefined : (results[0]?.error || "Order failed") }, anyOk ? 200 : 502);
    }

    if (b.action === "recent_orders") { // public, masked live-order feed
      const { data: rows } = await db.from("orders")
        .select("customer_name,category_name,offer_name,created_at")
        .eq("status", "completed").order("created_at", { ascending: false }).limit(10);
      const list = (rows || []).map((o: any) => ({
        name: (String(o.customer_name || "").trim().split(/\s+/)[0] || "A gamer").slice(0, 20),
        game: o.category_name, package: o.offer_name,
        minutes_ago: Math.max(0, Math.floor((Date.now() - new Date(o.created_at).getTime()) / 60000)) }));
      return json({ ok: true, orders: list });
    }
    if (b.action === "leaderboard" || b.action === "shop_stats") { // public trust stats, 5-min cache
      const now = Date.now();
      if (b.action === "shop_stats") {
        if (now - statsCache.at < 300000 && statsCache.data) return json(statsCache.data);
        const [{ count: doneCount }, { count: custCount }] = await Promise.all([
          db.from("orders").select("id", { count: "exact", head: true }).eq("status", "completed"),
          db.from("profiles").select("id", { count: "exact", head: true })]);
        const out = { ok: true, total_completed: doneCount || 0, total_customers: custCount || 0 };
        statsCache = { at: now, data: out };
        return json(out);
      }
      if (now - lbCache.at < 300000 && lbCache.data) return json(lbCache.data);
      // Current month in Asia/Dhaka (UTC+6, no DST).
      const dh = new Date(now + 6 * 3600000);
      const monthStart = new Date(Date.UTC(dh.getUTCFullYear(), dh.getUTCMonth(), 1) - 6 * 3600000).toISOString();
      const { data: rows } = await db.from("orders")
        .select("user_id,customer_name,amount_bdt").eq("status", "completed")
        .gte("created_at", monthStart).order("created_at", { ascending: false }).limit(5000);
      const agg = new Map<string, any>();
      for (const o of rows || []) {
        const key = o.user_id || ("guest:" + String(o.customer_name || "").trim().toLowerCase());
        if (!o.user_id && !String(o.customer_name || "").trim()) continue;
        const a = agg.get(key) || { user_id: o.user_id || null, name: String(o.customer_name || ""), orders: 0, spent: 0 };
        a.orders++; a.spent += Number(o.amount_bdt) || 0;
        if (!a.name && o.customer_name) a.name = String(o.customer_name);
        agg.set(key, a);
      }
      const top = [...agg.values()].sort((x, y) => y.spent - x.spent).slice(0, 5);
      const ids = top.map((x) => x.user_id).filter(Boolean);
      if (ids.length) {
        const { data: profs } = await db.from("profiles").select("id,full_name").in("id", ids);
        const byId = new Map((profs || []).map((p: any) => [p.id, p.full_name]));
        for (const x of top) if (x.user_id && byId.get(x.user_id)) x.name = String(byId.get(x.user_id));
      }
      const mask = (n: string) => {
        const parts = String(n || "").trim().split(/\s+/).filter(Boolean);
        if (!parts.length) return "A gamer";
        return parts[0].slice(0, 20) + (parts.length > 1 ? " " + parts[parts.length - 1][0].toUpperCase() + "." : "");
      };
      const out = { ok: true, leaders: top.map((x) => ({ name: mask(x.name), orders: x.orders, spent: Math.round(x.spent) })) };
      lbCache = { at: now, data: out };
      return json(out);
    }
    if (b.action === "apply_referral") {
      if (!me.user) return json({ ok: false, error: "Login required" }, 401);
      const code = String(b.code || "").trim().toUpperCase();
      if (!code) return json({ ok: false, error: "Referral code required" }, 400);
      if (me.profile?.referred_by) return json({ ok: true, note: "already referred" });
      const { data: ref } = await db.from("profiles").select("id").eq("referral_code", code).maybeSingle();
      if (!ref) return json({ ok: false, error: "Invalid referral code" }, 400);
      if (ref.id === me.user.id) return json({ ok: false, error: "You cannot refer yourself" }, 400);
      const { data: claimed } = await db.from("profiles").update({ referred_by: ref.id })
        .eq("id", me.user.id).is("referred_by", null).select().single();
      return json({ ok: true, applied: !!claimed });
    }
    if (b.action === "referral_stats") {
      if (!me.user) return json({ ok: false, error: "Login required" }, 401);
      let code = me.profile?.referral_code || "";
      for (let i = 0; !code && i < 5; i++) {
        const cand = "RD" + Math.random().toString(36).slice(2, 8).toUpperCase();
        const { data: upd, error } = await db.from("profiles").update({ referral_code: cand })
          .eq("id", me.user.id).is("referral_code", null).select().single();
        if (!error && upd) code = cand;
        else { const { data: cur } = await db.from("profiles").select("referral_code").eq("id", me.user.id).single(); code = cur?.referral_code || ""; }
      }
      const { count } = await db.from("profiles").select("id", { count: "exact", head: true }).eq("referred_by", me.user.id);
      const s = await settings();
      return json({ ok: true, code, referrals: count || 0,
        reward: Math.round(Number(s.referral_reward) || 0),
        points: Number(me.profile?.points || 0) });
    }
    if (b.action === "redeem_points") {
      if (!me.user) return json({ ok: false, error: "Login required" }, 401);
      if (me.profile?.banned) return json({ ok: false, error: "Your account is banned." }, 403);
      const s = await settings();
      const per100 = Math.max(0, Number(s.points_value ?? 10));
      if (!(per100 > 0)) return json({ ok: false, error: "Points redemption is off" }, 400);
      const want = Math.floor((Number(b.points) || 0) / 100) * 100;
      if (want < 100) return json({ ok: false, error: "Minimum redeem is 100 points" }, 400);
      const { data: done } = await db.rpc("redeem_points", { p_user: me.user.id, p_points: want });
      if (!done) return json({ ok: false, error: "Not enough points" }, 400);
      const amount = Math.floor(want / 100) * per100;
      await db.rpc("refund_wallet", { p_user: me.user.id, p_amount: amount });
      return json({ ok: true, points_used: want, amount });
    }
    if (b.action === "spin_wheel") {
      if (!me.user) return json({ ok: false, error: "Login required" }, 401);
      if (me.profile?.banned) return json({ ok: false, error: "Your account is banned." }, 403);
      const s = await settings();
      if (s.spin_enabled === false) return json({ ok: false, error: "Spin wheel is off" }, 400);
      const { data: claimed } = await db.rpc("claim_spin", { p_user: me.user.id });
      if (!claimed) return json({ ok: false, error: "You already spun today — come back after 24 hours!" }, 400);
      // 8 segments, must match the wheel UI order.
      const prizes = [
        { type: "coupon", value: 10, label: "10% OFF Coupon", weight: 8 },
        { type: "wallet", value: 5, label: "৳5 Wallet", weight: 20 },
        { type: "points", value: 50, label: "50 Points", weight: 22 },
        { type: "none", value: 0, label: "Try Again", weight: 25 },
        { type: "wallet", value: 10, label: "৳10 Wallet", weight: 10 },
        { type: "coupon", value: 5, label: "5% OFF Coupon", weight: 12 },
        { type: "points", value: 100, label: "100 Points", weight: 2 },
        { type: "wallet", value: 50, label: "৳50 Wallet", weight: 1 }];
      const totalW = prizes.reduce((a, x) => a + x.weight, 0);
      let roll = Math.random() * totalW, idx = 0;
      for (let i = 0; i < prizes.length; i++) { roll -= prizes[i].weight; if (roll <= 0) { idx = i; break; } }
      const prize = prizes[idx];
      let code = "";
      if (prize.type === "wallet") await db.rpc("refund_wallet", { p_user: me.user.id, p_amount: prize.value });
      else if (prize.type === "points") await db.rpc("add_points", { p_user: me.user.id, p_points: prize.value });
      else if (prize.type === "coupon") {
        code = "SPIN-" + Math.random().toString(36).slice(2, 8).toUpperCase();
        await db.from("coupons").insert({ code, discount_type: "percent", discount_value: prize.value,
          min_order: 0, max_uses: 1, active: true,
          expires_at: new Date(Date.now() + 7 * 86400000).toISOString() });
      }
      return json({ ok: true, segment: idx, prize: { type: prize.type, value: prize.value, label: prize.label }, code });
    }
    if (b.action === "buy_reseller") {
      if (!me.user) return json({ ok: false, error: "Login required" }, 401);
      if (me.profile?.banned) return json({ ok: false, error: "Your account is banned." }, 403);
      const s = await settings();
      const fee = Math.round(Number(s.reseller_fee) || 0);
      if (!(fee > 0)) return json({ ok: false, error: "Reseller program is not available yet" }, 400);
      const { data: paid } = await db.rpc("deduct_wallet", { p_user: me.user.id, p_amount: fee });
      if (!paid) return json({ ok: false, error: `Insufficient wallet balance. Reseller fee is ৳${fee} — add money to your wallet first.` }, 400);
      const cur = me.profile?.reseller_until ? new Date(me.profile.reseller_until).getTime() : 0;
      const until = new Date(Math.max(Date.now(), cur) + 30 * 86400000).toISOString();
      const { error: uerr } = await db.from("profiles").update({ reseller_until: until }).eq("id", me.user.id);
      if (uerr) { // never keep the fee if activation failed
        await db.rpc("refund_wallet", { p_user: me.user.id, p_amount: fee });
        return json({ ok: false, error: "Could not activate reseller — fee refunded to your wallet." }, 500);
      }
      return json({ ok: true, reseller_until: until, fee });
    }
    if (b.action === "admin_grant_reseller" || b.action === "admin_remove_reseller") {
      if (!me.admin) return json({ ok: false, error: "Admin only" }, 403);
      const uid = String(b.user_id || "");
      if (!uid) return json({ ok: false, error: "User required" }, 400);
      if (b.action === "admin_remove_reseller") {
        const { error } = await db.from("profiles").update({ reseller_until: null }).eq("id", uid);
        if (error) return json({ ok: false, error: error.message }, 400);
        return json({ ok: true, reseller_until: null });
      }
      const days = Math.min(365, Math.max(1, Number(b.days) || 30));
      const { data: target } = await db.from("profiles").select("reseller_until").eq("id", uid).single();
      if (!target) return json({ ok: false, error: "User not found" }, 404);
      const cur = target.reseller_until ? new Date(target.reseller_until).getTime() : 0;
      const until = new Date(Math.max(Date.now(), cur) + days * 86400000).toISOString();
      const { error } = await db.from("profiles").update({ reseller_until: until }).eq("id", uid);
      if (error) return json({ ok: false, error: error.message }, 400);
      return json({ ok: true, reseller_until: until });
    }
    if (b.action === "approve_manual") {
      if (!me.admin) return json({ ok: false, error: "Admin only" }, 403);
      const { data: o } = await db.from("orders").select("*").eq("id", b.order_id).single();
      if (!o) return json({ ok: false, error: "Order not found" }, 404);
      const rows = await groupOrders(o);
      const pending = rows.filter((r: any) => r.payment_state === "payment_pending");
      if (!pending.length) return json({ ok: false, error: "Order not pending" }, 400);
      for (const r of pending)
        await db.from("orders").update({ payment_state: "manual_approved", updated_at: new Date().toISOString() })
          .eq("id", r.id).eq("payment_state", "payment_pending");
      if (rows.length === 1) return await placeOrder(o.id);
      const results = [];
      for (const r of rows) {
        const res = await placeOrder(r.id);
        results.push({ order_id: r.id, ...(await res.json().catch(() => ({}))) });
      }
      return json({ ok: results.some((r: any) => r.ok), orders: results });
    }
    if (b.action === "refund_order") { // admin refund -> credit customer wallet
      if (!me.admin) return json({ ok: false, error: "Admin only" }, 403);
      const { data: o } = await db.from("orders").select("*").eq("id", b.order_id).single();
      if (!o) return json({ ok: false, error: "Order not found" }, 404);
      if (!o.user_id) return json({ ok: false, error: "Guest order has no wallet. Refund manually to the payment number." }, 400);
      const rows = await groupOrders(o);
      const paidStates = ["wallet_paid", "manual_approved", "gateway_paid"];
      let total = 0, count = 0;
      for (const r of rows) {
        if (!paidStates.includes(r.payment_state)) continue;
        // Atomic claim: only the first refund call can move paid -> refunded.
        const { data: claimed } = await db.from("orders")
          .update({ payment_state: "refunded", status: "refunded", updated_at: new Date().toISOString() })
          .eq("id", r.id).in("payment_state", paidStates).select().single();
        if (claimed) { total += Number(claimed.amount_bdt) || 0; count++; }
      }
      if (!count) return json({ ok: false, error: "Order is not in a paid state (already refunded/rejected or payment pending)." }, 400);
      const { error: rerr } = await db.rpc("refund_wallet", { p_user: o.user_id, p_amount: total });
      if (rerr) return json({ ok: false, error: "Wallet credit failed: " + rerr.message }, 500);
      return json({ ok: true, refunded: count, amount: total });
    }
    if (b.action === "reject_manual") {
      if (!me.admin) return json({ ok: false, error: "Admin only" }, 403);
      const { data: o } = await db.from("orders").select("*").eq("id", b.order_id).single();
      if (!o) return json({ ok: false, error: "Order not found" }, 404);
      const rows = await groupOrders(o);
      for (const r of rows)
        await db.from("orders").update({ payment_state: "rejected", status: "rejected" })
          .eq("id", r.id).eq("payment_state", "payment_pending");
      return json({ ok: true, rejected: rows.length });
    }
    if (b.action === "retry_place") { // admin retry after provider failure (same Idempotency-Key)
      if (!me.admin) return json({ ok: false, error: "Admin only" }, 403);
      return await placeOrder(b.order_id);
    }
    if (b.action === "sync_pending") { // cron: auto-sync processing orders + credit provider refunds to wallets
      const { data: rows } = await db.from("orders").select("*")
        .or("and(status.eq.processing,api_order_id.not.is.null),and(status.eq.refunded,payment_state.in.(wallet_paid,manual_approved,gateway_paid))")
        .order("updated_at", { ascending: true }).limit(20);
      let synced = 0, credited = 0;
      for (const o of rows || []) {
        try {
          if (o.status === "refunded") { if (await creditRefund(o)) credited++; continue; }
          await ajker(`/api/dashboard/orders/sync/${encodeURIComponent(o.api_order_id)}`, { method: "POST", body: "{}" });
          const { data } = await ajker("/api/dashboard/orders");
          const found = arr(data?.orders, data?.data, data).find((x: any) => String(x.id) === String(o.api_order_id));
          if (!found) continue;
          const st = ["processing", "completed", "failed", "refunded"].includes(found.status) ? found.status : o.status;
          await db.from("orders").update({ api_status: String(found.status || ""), status: st, updated_at: new Date().toISOString() }).eq("id", o.id);
          synced++;
          if (st === "refunded" && await creditRefund(o)) credited++;
          if (st === "completed") await onOrderCompleted({ ...o, status: "completed" });
        } catch (e) { /* next run retries */ }
      }
      // Reconcile past mistakes: failed/refunded order whose provider response
      // actually contains delivered orders -> mark completed + re-deduct wallet.
      const { data: bad } = await db.from("orders").select("*")
        .eq("status", "failed").eq("payment_state", "refunded").not("api_response", "is", null).limit(20);
      for (const o of bad || []) {
        try {
          const resp = o.api_response || {};
          const provs = arr(resp.orders, resp.order ? [resp.order] : []);
          if (!provs.length || !o.user_id) continue;
          const { data: claimed } = await db.from("orders")
            .update({ status: "completed", payment_state: "wallet_paid", api_status: "completed",
              api_order_id: provs[0]?.id ? String(provs[0].id) : o.api_order_id, updated_at: new Date().toISOString() })
            .eq("id", o.id).eq("status", "failed").eq("payment_state", "refunded").select().single();
          if (!claimed) continue;
          const { data: paid } = await db.rpc("deduct_wallet", { p_user: o.user_id, p_amount: o.amount_bdt });
          if (!paid) { // balance too low: keep completed (delivered) but flag for admin
            await db.from("orders").update({ payment_state: "refunded" }).eq("id", o.id);
          }
          await onOrderCompleted({ ...claimed, status: "completed" });
          credited++;
        } catch (e) { /* next run retries */ }
      }
      return json({ ok: true, checked: (rows || []).length, synced, credited });
    }
    if (b.action === "sync") {
      const { data: o } = await db.from("orders").select("*").eq("id", b.order_id).single();
      if (!me.admin && (!me.user || o?.user_id !== me.user.id)) return json({ ok: false, error: "Not your order" }, 403);
      if (o?.status === "refunded") { const c = await creditRefund(o); return json({ ok: true, status: "refunded", wallet_credited: c }); }
      if (!o?.api_order_id) return json({ ok: false, error: "No provider order yet" }, 400);
      await ajker(`/api/dashboard/orders/sync/${encodeURIComponent(o.api_order_id)}`, { method: "POST", body: "{}" });
      const { data } = await ajker("/api/dashboard/orders");
      const list = arr(data?.orders, data?.data, data);
      const found = list.find((x: any) => String(x.id) === String(o.api_order_id));
      if (found) {
        const st = ["processing", "completed", "failed", "refunded"].includes(found.status) ? found.status : o.status;
        await db.from("orders").update({ api_status: String(found.status || ""), status: st, updated_at: new Date().toISOString() }).eq("id", o.id);
        let credited = false;
        if (st === "refunded") credited = await creditRefund(o);
        if (st === "completed") await onOrderCompleted({ ...o, status: "completed" });
        return json({ ok: true, status: st, wallet_credited: credited });
      }
      return json({ ok: true, status: o.status, note: "Not in provider list yet" });
    }
    return json({ ok: false, error: "Unknown action" }, 400);
  } catch (e) { return json({ ok: false, error: String(e) }, 500); }
});
