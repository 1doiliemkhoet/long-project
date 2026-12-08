import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
const secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
const publishableKeys = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}");
const SERVER_KEY = secretKeys.default ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const PUBLISHABLE_KEY = publishableKeys.default ?? Deno.env.get("SUPABASE_ANON_KEY") ?? "";

const allowedOrigins = new Set([
  "https://virgoleather.netlify.app",
  "https://virgo-leather.netlify.app",
  "https://virgo-leather-test.netlify.app",
  "http://localhost:8888",
  "http://localhost:5500",
  "http://127.0.0.1:5500",
]);

function cors(origin: string | null): HeadersInit {
  return {
    "Access-Control-Allow-Origin": origin && allowedOrigins.has(origin)
      ? origin : "https://virgoleather.netlify.app",
    "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function reply(body: Record<string, unknown>, status: number, headers: HeadersInit) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function normalizePhone(value: unknown): string {
  return String(value ?? "").replace(/\D/g, "");
}

function textField(value: unknown, max: number): string {
  return String(value ?? "").trim().slice(0, max);
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

async function databaseRequest(path: string, init: RequestInit = {}) {
  const response = await fetch(SUPABASE_URL + "/rest/v1/" + path, {
    ...init,
    headers: {
      "apikey": SERVER_KEY,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error("Supabase database request failed (" + response.status + "): " + raw.slice(0, 500));
  }
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return raw; }
}

async function isVirgoAdminRequest(req: Request): Promise<boolean> {
  const authorization = req.headers.get("authorization") ?? "";
  const token = authorization.replace(/^Bearer\s+/i, "").trim();
  if (!token || token === PUBLISHABLE_KEY || token.startsWith("sb_publishable_")) return false;

  const userClient = createClient(SUPABASE_URL, PUBLISHABLE_KEY, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Verify that Auth still recognizes this session, then check the admin membership under RLS.
  const { data: userData, error: userError } = await userClient.auth.getUser(token);
  if (userError || !userData?.user) {
    console.error("Admin session verification failed:", userError);
    return false;
  }

  const { data: isAdmin, error: roleError } = await userClient.rpc("is_virgo_admin");
  if (roleError) {
    console.error("Admin RPC verification failed:", roleError);
    return false;
  }
  return isAdmin === true;
}

function publicOrder(data: Record<string, unknown>, cancelTokenAvailable: boolean) {
  const items = Array.isArray(data.items) ? data.items.slice(0, 30).map((item: any) => ({
    name: String(item?.name ?? "").slice(0, 120),
    color: String(item?.color ?? "").slice(0, 80),
    engraving: String(item?.engraving ?? "").slice(0, 80),
    qty: Math.max(0, Math.min(99, Number(item?.qty) || 0)),
    price: Math.max(0, Math.min(1_000_000_000, Number(item?.price) || 0)),
  })) : [];
  return {
    id: String(data.id ?? ""),
    date: String(data.date ?? ""),
    orderTime: String(data.orderTime ?? ""),
    createdAt: Number(data.createdAt) || 0,
    status: String(data.status ?? "Chờ xác nhận"),
    total: Math.max(0, Math.min(10_000_000_000, Number(data.total) || 0)),
    paymentMethod: String(data.paymentMethod ?? ""),
    items,
    cancelTokenAvailable,
  };
}

function validateAndNormalizeOrder(input: any, orderId: string) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { error: "invalid_order" };
  }

  const phone = textField(input.phone, 30);
  const normalizedPhone = normalizePhone(phone);
  const customerName = textField(input.customerName, 120);
  const address = textField(input.address, 300);
  const email = textField(input.email, 254);
  const paymentMethod = textField(input.paymentMethod, 60);
  const allowedPayments = [
    "Thanh toán khi nhận hàng (COD)",
    "Chuyển khoản ngân hàng",
  ];

  if (
    !/^VRG-[0-9]{10}$/.test(orderId) ||
    input.id !== orderId ||
    normalizedPhone.length < 9 ||
    normalizedPhone.length > 15 ||
    phone.length < 6 ||
    !customerName ||
    !address ||
    !allowedPayments.includes(paymentMethod) ||
    !Array.isArray(input.items) ||
    input.items.length < 1 ||
    input.items.length > 30
  ) {
    return { error: "invalid_order" };
  }

  const items: Array<Record<string, unknown>> = [];
  let subtotal = 0;
  for (const item of input.items) {
    const qty = Number(item?.qty);
    const price = Number(item?.price);
    const productId = textField(item?.productId, 100);
    const name = textField(item?.name, 120);
    if (
      !productId || !name ||
      !Number.isSafeInteger(qty) || qty < 1 || qty > 99 ||
      !Number.isSafeInteger(price) || price < 0 || price > 1_000_000_000
    ) {
      return { error: "invalid_items" };
    }
    subtotal += qty * price;
    if (!Number.isSafeInteger(subtotal) || subtotal > 10_000_000_000) {
      return { error: "invalid_total" };
    }
    items.push({
      productId,
      name,
      color: textField(item?.color, 80),
      engraving: textField(item?.engraving, 80),
      qty,
      price,
    });
  }

  const coupon = textField(input.coupon, 20).toUpperCase();
  if (coupon && !["VIRGO10", "VIP200K", "FREESHIP"].includes(coupon)) {
    return { error: "invalid_coupon" };
  }

  let expectedDiscount = 0;
  let expectedShipping = subtotal >= 1_000_000 || subtotal === 0 ? 0 : 30_000;
  if (coupon === "VIRGO10" && subtotal > 0) expectedDiscount = Math.round(subtotal * 0.1);
  if (coupon === "VIP200K" && subtotal >= 1_500_000) expectedDiscount = 200_000;
  if (coupon === "VIP200K" && subtotal < 1_500_000) return { error: "invalid_coupon" };
  if (coupon === "FREESHIP") expectedShipping = 0;

  const discount = Number(input.discount);
  const shippingFee = Number(input.shippingFee);
  const total = Number(input.total);
  const expectedTotal = Math.max(0, subtotal - expectedDiscount + expectedShipping);
  if (
    !Number.isSafeInteger(discount) ||
    !Number.isSafeInteger(shippingFee) ||
    !Number.isSafeInteger(total) ||
    discount !== expectedDiscount ||
    shippingFee !== expectedShipping ||
    total !== expectedTotal
  ) {
    return { error: "invalid_total" };
  }

  const createdAt = Date.now();
  return {
    order: {
      id: orderId,
      date: textField(input.date, 20),
      createdAt,
      orderTime: textField(input.orderTime, 40),
      customerName,
      phone,
      email,
      address,
      paymentMethod,
      status: "Chờ xác nhận",
      cancelledBy: null,
      cancelledAt: null,
      coupon,
      discount: expectedDiscount,
      shippingFee: expectedShipping,
      total: expectedTotal,
      items,
    },
  };
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin");
  const headers = cors(origin);
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "POST") return reply({ ok: false, code: "method_not_allowed" }, 405, headers);

  if (!SUPABASE_URL || !SERVER_KEY || !PUBLISHABLE_KEY) {
    console.error("Missing required Supabase environment configuration.");
    return reply({ ok: false, code: "server_not_configured" }, 500, headers);
  }
  // This key is public; it only identifies the intended project and is not user authentication.
  if (req.headers.get("apikey") !== PUBLISHABLE_KEY) {
    return reply({ ok: false, code: "unauthorized" }, 401, headers);
  }
  if (origin && !allowedOrigins.has(origin)) {
    return reply({ ok: false, code: "origin_not_allowed" }, 403, headers);
  }

  let body: any;
  try {
    const raw = await req.text();
    if (raw.length > 1_000_000) return reply({ ok: false, code: "payload_too_large" }, 413, headers);
    body = JSON.parse(raw);
  } catch {
    return reply({ ok: false, code: "invalid_json" }, 400, headers);
  }

  const action = textField(body?.action, 20);
  const isBulkMigration = action === "migrate";
  const orderInput = action === "create" ? body?.order : null;
  const orderId = String(action === "create" ? orderInput?.id : body?.orderId ?? "").trim().toUpperCase();
  const phone = normalizePhone(action === "create" ? orderInput?.phone : body?.phone);
  if (!isBulkMigration && (!/^VRG-[0-9]{6,10}$/.test(orderId) || phone.length < 6 || phone.length > 15)) {
    return reply({ ok: false, code: "invalid_request" }, 400, headers);
  }
  if (isBulkMigration && (!Array.isArray(body?.orders) || body.orders.length > 100)) {
    return reply({ ok: false, code: "invalid_migration_batch" }, 400, headers);
  }

  // The edge gateway supplies the request IP; only a keyed hash is persisted for throttling.
  const ip = req.headers.get("cf-connecting-ip")
    ?? req.headers.get("x-real-ip")
    ?? (req.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim();
  const ipHash = await sha256Hex(ip + "|" + SERVER_KEY);
  const windowStart = new Date(Date.now() - 15 * 60 * 1000).toISOString();

  try {
    const rateQuery = new URLSearchParams({
      select: "id",
      ip_hash: "eq." + ipHash,
      attempted_at: "gte." + windowStart,
      limit: action === "migrate" ? "200" : "10",
    });
    const attempts = await databaseRequest("virgo_order_access_attempts?" + rateQuery.toString());
    const attemptLimit = action === "migrate" ? 200 : 10;
    if (Array.isArray(attempts) && attempts.length >= attemptLimit) {
      return reply({ ok: false, code: "rate_limited" }, 429, headers);
    }

    await databaseRequest("virgo_order_access_attempts", {
      method: "POST",
      headers: { "Prefer": "return=minimal" },
      body: JSON.stringify({ ip_hash: ipHash }),
    });

    try {
      const cleanupQuery = new URLSearchParams({
        attempted_at: "lt." + new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
      });
      await databaseRequest("virgo_order_access_attempts?" + cleanupQuery.toString(), {
        method: "DELETE",
        headers: { "Prefer": "return=minimal" },
      });
    } catch (cleanupError) {
      console.warn("Rate-limit cleanup skipped:", cleanupError);
    }

    if (action === "migrate") {
      // Only a signed-in Virgo admin may migrate browser-local historical orders.
      if (!await isVirgoAdminRequest(req)) {
        return reply({ ok: false, code: "admin_required" }, 403, headers);
      }

      const rows: Array<Record<string, unknown>> = [];
      for (const candidate of body.orders) {
        const id = textField(candidate?.id, 20).toUpperCase();
        const phoneValue = textField(candidate?.phone, 30);
        const data = candidate?.data;
        if (
          !/^VRG-[0-9]{6,10}$/.test(id) ||
          phoneValue.length < 6 || phoneValue.length > 30 ||
          normalizePhone(phoneValue).length < 6 ||
          !data || typeof data !== "object" || Array.isArray(data) ||
          data.id !== id ||
          normalizePhone(data.phone) !== normalizePhone(phoneValue)
        ) continue;

        rows.push({
          id,
          phone: phoneValue,
          data,
          cancel_token_hash: null,
        });
      }

      if (rows.length > 0) {
        const query = new URLSearchParams({ on_conflict: "id" });
        await databaseRequest("orders?" + query.toString(), {
          method: "POST",
          headers: { "Prefer": "resolution=ignore-duplicates,return=minimal" },
          body: JSON.stringify(rows),
        });
      }
      return reply({ ok: true, migrated: rows.length }, 200, headers);
    }

    if (action === "create") {
      const token = String(body?.cancelToken ?? "").trim().toUpperCase();
      if (!/^[A-F0-9]{32}$/.test(token)) {
        return reply({ ok: false, code: "invalid_cancel_token" }, 400, headers);
      }
      const normalized = validateAndNormalizeOrder(orderInput, orderId);
      if (normalized.error) {
        return reply({ ok: false, code: normalized.error }, 400, headers);
      }
      const tokenHash = await sha256Hex(token.toLowerCase());
      try {
        // Lock products, validate current prices/stock, decrement inventory and insert the order
        // in one database transaction. Never trust browser-side stock or prices.
        await databaseRequest("rpc/virgo_create_order", {
          method: "POST",
          headers: { "Prefer": "return=representation" },
          body: JSON.stringify({
            p_order: normalized.order,
            p_cancel_token_hash: tokenHash,
          }),
        });
      } catch (createError) {
        const message = String(createError?.message ?? createError);
        if (message.includes("out_of_stock")) return reply({ ok: false, code: "out_of_stock" }, 409, headers);
        if (message.includes("price_changed")) return reply({ ok: false, code: "price_changed" }, 409, headers);
        if (message.includes("product_unavailable")) return reply({ ok: false, code: "product_unavailable" }, 409, headers);
        if (message.includes("invalid_coupon")) return reply({ ok: false, code: "invalid_coupon" }, 400, headers);
        if (message.includes("invalid_total")) return reply({ ok: false, code: "invalid_total" }, 400, headers);
        throw createError;
      }
      return reply({ ok: true, orderId }, 200, headers);
    }

    if (action === "lookup") {
      const orderQuery = new URLSearchParams({
        select: "id,phone,data,cancel_token_hash",
        id: "eq." + orderId,
        limit: "1",
      });
      const rows = await databaseRequest("orders?" + orderQuery.toString());
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row || normalizePhone(row.phone) !== phone || !row.data || typeof row.data !== "object") {
        return reply({ ok: false, code: "not_found" }, 200, headers);
      }
      return reply({
        ok: true,
        order: publicOrder(row.data, Boolean(row.cancel_token_hash)),
      }, 200, headers);
    }

    if (action === "cancel") {
      const token = String(body.cancelToken ?? "").trim().toUpperCase();
      if (!/^[A-F0-9]{32}$/.test(token)) {
        return reply({ ok: false, code: "not_found" }, 200, headers);
      }
      const tokenHash = await sha256Hex(token.toLowerCase());
      const response = await fetch(SUPABASE_URL + "/rest/v1/rpc/virgo_cancel_order", {
        method: "POST",
        headers: {
          "apikey": SERVER_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          p_order_id: orderId,
          p_phone: phone,
          p_cancel_token_hash: tokenHash,
        }),
      });
      const resultText = await response.text();
      if (!response.ok) throw new Error("Cancel RPC failed (" + response.status + "): " + resultText.slice(0, 500));
      const result = resultText ? JSON.parse(resultText) : null;
      if (!result?.ok) return reply({ ok: false, code: String(result?.code ?? "not_found") }, 200, headers);
      return reply({ ok: true, order: result.order }, 200, headers);
    }

    return reply({ ok: false, code: "invalid_action" }, 400, headers);
  } catch (error) {
    console.error("Order portal request failed:", error);
    return reply({ ok: false, code: "server_error" }, 500, headers);
  }
});
