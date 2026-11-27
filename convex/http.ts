import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { api, internal } from "./_generated/api";

const http = httpRouter();

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS, PATCH, DELETE",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Content-Type": "application/json",
};

const noCacheHeaders = {
  ...corsHeaders,
  "Cache-Control": "no-cache, no-store, must-revalidate, private",
  "Pragma": "no-cache",
  "Expires": "0",
};

// Днешната дата по българско време ("YYYY-MM-DD"). Броенето на посещения по
// календарен ден трябва да следва часовата зона на магазина, не UTC.
function sofiaDay(ts: number): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Sofia",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(ts));
  } catch (e) {
    // Резерва, ако средата няма пълна поддръжка на часови зони: UTC+2.
    return new Date(ts + 2 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }
}

// CORS preflight handler helper
const handlePreflight = () => {
  return new Response(null, {
    status: 204,
    headers: corsHeaders,
  });
};

// Helper to extract the actual client IP reliably, preventing spoofing.
//
// This deployment (*.convex.site) sits behind Cloudflare. Verified empirically:
//   - `cf-connecting-ip` is set by Cloudflare to the true client IP and CANNOT
//     be spoofed — a request carrying a client-supplied `cf-connecting-ip` is
//     rejected by Cloudflare (error 1000) before it reaches us. So it is the
//     authoritative, non-spoofable source.
//   - a client-supplied `x-forwarded-for` does not survive; its last element is
//     the real IP, used only as a fallback.
//   - `x-real-ip` is stripped from client requests (always absent), so it is
//     deliberately NOT trusted here — it would only add a spoofable surface if
//     the upstream ever changed.
//
// NOTE: since the storefront proxies /api/* through its own domain (Vercel →
// Convex, see vercel.json), this "peer" address is the real client only for
// direct calls. For proxied calls it is a shared Vercel egress address — use
// getClientIp() below to identify the actual visitor.
function getPeerIp(request: Request): string {
  const cfIp = request.headers.get("cf-connecting-ip");
  if (cfIp) return cfIp.trim();

  const forwardedFor = request.headers.get("x-forwarded-for");
  if (forwardedFor) {
    const parts = forwardedFor.split(",").map(p => p.trim()).filter(Boolean);
    if (parts.length > 0) {
      // The trusted proxy appends the real TCP source to the end of the chain,
      // so the last element is the non-spoofable connection source.
      return parts[parts.length - 1];
    }
  }

  return "unknown";
}

// The visitor's own address.
//
// Verified empirically: when a request comes through the Vercel proxy, Vercel
// sets `x-vercel-proxied-for` to the true client IP and OVERWRITES any value
// the browser supplied, so through the storefront it cannot be forged. On a
// direct call to *.convex.site, however, the header is whatever the caller
// sends. It is therefore treated as a *claim*: good enough to keep honest
// visitors in separate buckets, but every limit keyed on it is additionally
// capped per peer address (see rateLimitOk), so forging it buys an attacker at
// most PROXY_PEER_MULTIPLIER times the normal allowance from their real IP.
const IP_SHAPE = /^[0-9a-fA-F:.]{3,45}$/;
const PROXY_PEER_MULTIPLIER = 5;

function getClientIp(request: Request): string {
  const claimed = (request.headers.get("x-vercel-proxied-for") || "").split(",")[0].trim();
  if (claimed && IP_SHAPE.test(claimed)) return claimed;
  return getPeerIp(request);
}

// The ntfy topic is effectively a secret: anyone who knows it can read every
// order/inquiry notification (customer PII) or spam the owner's phone. It is
// therefore read ONLY from env vars and never hard-coded in this public repo.
// When the topic is unset we skip the notification (fail closed) rather than
// fall back to a guessable public topic. An optional access token protects the
// topic from anonymous readers when configured.
const NTFY_TOPIC = process.env.NTFY_TOPIC || "";
const NTFY_TOKEN = process.env.NTFY_TOKEN || "";

async function sendNtfy(title: string, tags: string, message: string): Promise<void> {
  if (!NTFY_TOPIC) {
    console.warn("NTFY_TOPIC is not configured — skipping notification.");
    return;
  }
  const url = new URL(`https://ntfy.sh/${NTFY_TOPIC}`);
  if (title) url.searchParams.append("title", title);
  if (tags) url.searchParams.append("tags", tags);
  url.searchParams.append("priority", "high");

  const headers: Record<string, string> = {
    "Content-Type": "text/plain; charset=utf-8",
  };
  if (NTFY_TOKEN) headers["Authorization"] = `Bearer ${NTFY_TOKEN}`;

  await fetch(url.toString(), { method: "POST", headers, body: message });
}

// Helper to extract a Bearer token from the Authorization header
function getBearerToken(request: Request): string {
  const authHeader = request.headers.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) return "";
  return authHeader.substring(7).trim();
}

// Helper to verify admin auth token
async function verifySessionToken(ctx: any, request: Request): Promise<boolean> {
  const token = getBearerToken(request);
  if (!token) return false;
  const session = await ctx.runQuery(internal.adminAuth.verifySession, { token });
  return session.ok === true;
}

// Best-effort resolve the authenticated customer's account id from the session
// token. Returns undefined when there is no valid token (e.g. guest checkout) —
// callers must still work for anonymous users.
async function getUserIdFromToken(ctx: any, request: Request): Promise<any | undefined> {
  const token = getBearerToken(request);
  if (!token) return undefined;
  const session = await ctx.runQuery(internal.auth.verifyUserSession, { token });
  return session.ok === true ? session.userId : undefined;
}

// Helper: fixed-window per-IP rate limiting. Returns true when the request is
// allowed, false when the caller has exceeded the bucket's limit.
async function rateLimitOk(
  ctx: any,
  request: Request,
  bucket: string,
  max: number,
  windowMs: number
): Promise<boolean> {
  const ip = getClientIp(request);
  const peer = getPeerIp(request);
  const res = await ctx.runMutation(internal.rateLimit.hit, {
    key: `${bucket}:${ip}`,
    max,
    windowMs,
  });
  if (res.allowed !== true) return false;

  // Proxied (or claimed-to-be-proxied) request: also cap the connecting peer,
  // so a forged client address cannot be rotated to dodge the limit. Checked
  // only after the per-client limit passed, so one noisy visitor cannot use up
  // the allowance shared by everyone behind the same proxy address.
  if (ip !== peer) {
    try {
      const peerRes = await ctx.runMutation(internal.rateLimit.hit, {
        key: `${bucket}:edge:${peer}`,
        max: max * PROXY_PEER_MULTIPLIER,
        windowMs,
      });
      if (peerRes.allowed !== true) return false;
    } catch (err) {
      // This counter is shared by every visitor behind the same proxy address,
      // so simultaneous requests can collide on the write. The visitor already
      // passed their own limit above — never fail a real request over that.
      console.warn("Peer rate-limit write conflict (allowed):", err);
    }
  }
  return true;
}

const tooManyRequests = () =>
  new Response(JSON.stringify({ ok: false, error: "Твърде много заявки. Моля, опитайте по-късно." }), {
    status: 429,
    headers: corsHeaders,
  });

// ==========================================================================
// ADMIN AUTHENTICATION ENDPOINTS
// ==========================================================================
http.route({
  path: "/api/admin/login",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/admin/login",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const body = await request.json();
    
    const ip = getClientIp(request);
    const peer = getPeerIp(request);
    const clientId = String(body.clientId || "unknown");

    // The 3-attempts lockout is keyed on the visitor's address. When that
    // address is only a claim (request came via the proxy, or says it did),
    // back it with a cap per connecting peer so rotating forged addresses
    // cannot be used to guess passwords. Attempts from an already locked-out
    // visitor are not counted, so they cannot exhaust the shared allowance.
    if (ip !== peer) {
      const lock = await ctx.runQuery(internal.adminAuth.lockStatus, { ip, clientId });
      if (!lock.locked) {
        const peerRes = await ctx.runMutation(internal.rateLimit.hit, {
          key: `adminlogin:edge:${peer}`,
          max: 30,
          windowMs: 60 * 60 * 1000,
        });
        if (peerRes.allowed !== true) return tooManyRequests();
      }
    }

    const res = await ctx.runMutation(internal.adminAuth.adminLogin, {
      password: body.password || "",
      clientId,
      ip: ip,
      rememberMe: body.rememberMe || false,
    });
    
    if (!res.ok) {
      // 1-second delay for failed logins to mitigate brute force speed
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    
    return new Response(JSON.stringify(res), {
      status: 200,
      headers: corsHeaders,
    });
  }),
});

http.route({
  path: "/api/admin/verify",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/admin/verify",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const authorized = await verifySessionToken(ctx, request);
    return new Response(JSON.stringify({ ok: authorized }), {
      status: 200,
      headers: corsHeaders,
    });
  }),
});

// ==========================================================================
// API STATE ENDPOINTS
// ==========================================================================
http.route({
  path: "/api/state",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/state",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    // PUBLIC READ endpoint
    //
    // When the caller asks for a specific catalog version (?v=<version> from
    // /api/state-version) and that IS the current version, the response is
    // immutable for that URL: the browser and the CDN may keep it, so repeat
    // visits no longer re-read the ~600 KB document from the database. Any
    // save bumps the version, so visitors still always get the latest catalog.
    const res: any = await ctx.runQuery(internal.state.getState, {});
    const asked = new URL(request.url).searchParams.get("v");
    const cacheable = asked !== null && res.version !== null && String(res.version) === asked;
    return new Response(JSON.stringify(res), {
      status: 200,
      headers: cacheable
        ? { ...corsHeaders, "Cache-Control": "public, max-age=31536000, s-maxage=31536000, immutable" }
        : noCacheHeaders,
    });
  }),
});

// PUBLIC: the current catalog version only (a few bytes). Lets visitors
// fetch the full catalog by version and reuse it from cache.
http.route({
  path: "/api/state-version",
  method: "GET",
  handler: httpAction(async (ctx) => {
    const res = await ctx.runQuery(internal.state.getStateVersion, {});
    return new Response(JSON.stringify(res), { status: 200, headers: noCacheHeaders });
  }),
});

http.route({
  path: "/api/state",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    // SECURED WRITE endpoint
    if (!(await verifySessionToken(ctx, request))) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: corsHeaders,
      });
    }
    const body = await request.json();
    const res = await ctx.runMutation(internal.state.saveState, body);
    return new Response(JSON.stringify(res), {
      status: 200,
      headers: corsHeaders,
    });
  }),
});

http.route({
  path: "/api/state-value",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/state-value",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    // SECURED WRITE endpoint
    if (!(await verifySessionToken(ctx, request))) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: corsHeaders,
      });
    }
    const body = await request.json();
    const res = await ctx.runMutation(internal.state.saveStateValue, body);
    return new Response(JSON.stringify(res), {
      status: 200,
      headers: corsHeaders,
    });
  }),
});

http.route({
  path: "/api/state-backups",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/state-backups",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    // SECURED — the backup list can rebuild the whole catalog, admin-only.
    if (!(await verifySessionToken(ctx, request))) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: corsHeaders,
      });
    }
    const res = await ctx.runQuery(internal.state.listBackups, {});
    return new Response(JSON.stringify(res), {
      status: 200,
      headers: noCacheHeaders,
    });
  }),
});

http.route({
  path: "/api/state-backups/restore",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/state-backups/restore",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    // SECURED WRITE endpoint
    if (!(await verifySessionToken(ctx, request))) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: corsHeaders,
      });
    }
    const body = await request.json();
    const res = await ctx.runMutation(internal.state.restoreBackup, { backupId: body.backupId });
    return new Response(JSON.stringify(res), {
      status: 200,
      headers: corsHeaders,
    });
  }),
});

// ==========================================================================
// ORDER ENDPOINTS
// ==========================================================================
http.route({
  path: "/api/order",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/order",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    // PUBLIC SUBMIT endpoint - rate limited to curb spam / abuse.
    if (!(await rateLimitOk(ctx, request, "order", 10, 60 * 1000))) {
      return tooManyRequests();
    }
    const body = await request.json();
    // Bind the order to the logged-in customer (if any). The id is derived from
    // the verified session token, never from the client body, so it appears in
    // that customer's own order history and nowhere else.
    const userId = await getUserIdFromToken(ctx, request);
    // promoCode не е част от схемата на поръчката — отделяме го и го пращаме
    // като самостоятелен аргумент, за да се провери на сървъра.
    const { promoCode, promo: _clientPromo, ...orderRest } = body.order || {};
    const res = await ctx.runMutation(internal.orders.saveOrder, {
      order: orderRest,
      userId,
      promoCode: typeof promoCode === "string" ? promoCode : undefined,
    });

    if (res.ok) {
      try {
        const order = { ...orderRest, totals: (res as any).totals ?? orderRest.totals };
        const isQuick = order.delivery === "quick_order";
        const title = isQuick 
          ? `⚡ Бърза поръчка ${order.orderNumber}`
          : `📦 Нова поръчка ${order.orderNumber}`;
        const tags = isQuick ? "zap,shopping_bags" : "shopping_bags";
        
        let ntfyMessage = `Клиент: ${order.customer?.name || "Неизвестен"}\n`;
        ntfyMessage += `Телефон: ${order.customer?.phone || "Неизвестен"}\n`;
        if (order.customer?.email) ntfyMessage += `Имейл: ${order.customer.email}\n`;
        ntfyMessage += `Доставка: ${order.delivery || "Неизвестно"}\n`;
        
        if (!isQuick && (order.city || order.address)) {
          ntfyMessage += `Адрес: ${order.postcode || ""} ${order.city || ""}, ${order.address || ""}\n`;
        }
        
        ntfyMessage += `\nПродукти:\n`;
        if (Array.isArray(order.items)) {
          for (const item of order.items) {
            const variantInfo = item.variantName ? ` (${item.variantName})` : "";
            const specsInfo = item.specsText ? `\nСпец: ${item.specsText}` : "";
            const priceText = item.priceEur !== undefined ? Number(item.priceEur).toFixed(2) : "0.00";
            ntfyMessage += `- ${item.name || ""}${variantInfo} x${item.quantity || 1} - ${priceText} EUR${specsInfo}\n`;
          }
        }
        
        const totalEur = order.totals?.eur !== undefined ? Number(order.totals.eur).toFixed(2) : "0.00";
        const appliedPromo = (res as any).promo;
        if (appliedPromo) {
          ntfyMessage += `\nПромо код: ${appliedPromo.code} (-${appliedPromo.percent}% = -${Number(appliedPromo.discountEur).toFixed(2)} EUR)`;
        }
        ntfyMessage += `\nОбщо: ${totalEur} EUR`;
        if (order.notes) ntfyMessage += `\nБележка:\n${order.notes}`;
        
        await sendNtfy(title, tags, ntfyMessage);
      } catch (err) {
        console.error("Failed to send Ntfy notification for order:", err);
      }
    }

    return new Response(JSON.stringify(res), {
      status: 200,
      headers: corsHeaders,
    });
  }),
});

http.route({
  path: "/api/inquiry",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/inquiry",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    // Rate limit to prevent spam
    if (!(await rateLimitOk(ctx, request, "inquiry", 10, 60 * 1000))) {
      return tooManyRequests();
    }
    
    const body = await request.json();
    const { type, name, phone, email, subject, message, details } = body;
    
    // Format Ntfy message
    let title = "";
    let tags = "";
    let ntfyMessage = `Клиент: ${name || "Неизвестен"}\n`;
    ntfyMessage += `Телефон: ${phone || "Неизвестен"}\n`;
    if (email) ntfyMessage += `Имейл: ${email}\n`;
    
    if (type === "product") {
      title = `❓ Въпрос за продукт: ${subject || "Без тема"}`;
      tags = "question,speech_balloon";
      if (message) ntfyMessage += `\nВъпрос:\n${message}`;
    } else if (type === "contact") {
      title = `✉️ Ново запитване / Контакт`;
      tags = "incoming_envelope,speech_balloon";
      if (message) ntfyMessage += `\nСъобщение:\n${message}`;
    } else if (type === "builder") {
      title = `⚙️ Запитване за маркуч (Конфигуратор)`;
      tags = "nut_and_bolt,hammer_and_wrench";
      if (details) ntfyMessage += `\nСпецификация:\n${details}\n`;
      if (message) ntfyMessage += `\nБележка:\n${message}`;
    } else {
      title = `Форма: ${subject || "Запитване"}`;
      tags = "memo";
      if (message) ntfyMessage += `\nСъобщение:\n${message}`;
    }
    
    // Send to Ntfy
    try {
      await sendNtfy(title, tags, ntfyMessage);
    } catch (err) {
      console.error("Failed to send Ntfy notification for inquiry:", err);
    }
    
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: corsHeaders,
    });
  }),
});

http.route({
  path: "/api/admin/orders",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/admin/orders",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    // SECURED GET orders list
    if (!(await verifySessionToken(ctx, request))) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: corsHeaders,
      });
    }
    const res = await ctx.runQuery(internal.orders.getAllOrders, {});
    return new Response(JSON.stringify(res), {
      status: 200,
      headers: noCacheHeaders,
    });
  }),
});

// SECURED: id of the newest order only — the admin panel polls this every few
// seconds and downloads the full order list only when it changes.
http.route({
  path: "/api/admin/orders/latest",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    if (!(await verifySessionToken(ctx, request))) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: corsHeaders });
    }
    const res = await ctx.runQuery(internal.orders.latestOrderStamp, {});
    return new Response(JSON.stringify(res), { status: 200, headers: noCacheHeaders });
  }),
});

http.route({
  path: "/api/admin/order/status",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/admin/order/status",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    // SECURED POST update order status
    if (!(await verifySessionToken(ctx, request))) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: corsHeaders,
      });
    }
    const body = await request.json();
    const res = await ctx.runMutation(internal.orders.updateOrderStatus, body);
    return new Response(JSON.stringify(res), {
      status: 200,
      headers: corsHeaders,
    });
  }),
});

// ==========================================================================
// PROMO CODE ENDPOINTS
// ==========================================================================
http.route({ path: "/api/promo/validate", method: "OPTIONS", handler: httpAction(async () => handlePreflight()) });
http.route({ path: "/api/promo/banner", method: "OPTIONS", handler: httpAction(async () => handlePreflight()) });
http.route({ path: "/api/admin/promos", method: "OPTIONS", handler: httpAction(async () => handlePreflight()) });
http.route({ path: "/api/admin/promos/delete", method: "OPTIONS", handler: httpAction(async () => handlePreflight()) });

// PUBLIC: проверка на код от количката. Rate-limited срещу налучкване на кодове.
http.route({
  path: "/api/promo/validate",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!(await rateLimitOk(ctx, request, "promo", 20, 60 * 1000))) {
      return tooManyRequests();
    }
    let body: any = {};
    try { body = await request.json(); } catch { /* празно тяло */ }
    const res = await ctx.runQuery(internal.promos.validate, {
      code: String(body?.code ?? "").slice(0, 60),
      subtotalEur: Number(body?.subtotalEur) || 0,
    });
    return new Response(JSON.stringify(res), { status: 200, headers: noCacheHeaders });
  }),
});

// PUBLIC: данни за банера (код + процент + текст), ако има активна промоция.
http.route({
  path: "/api/promo/banner",
  method: "GET",
  handler: httpAction(async (ctx) => {
    const res = await ctx.runQuery(internal.promos.getBanner, {});
    return new Response(JSON.stringify(res), { status: 200, headers: noCacheHeaders });
  }),
});

http.route({
  path: "/api/admin/promos",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    if (!(await verifySessionToken(ctx, request))) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: corsHeaders });
    }
    const res = await ctx.runQuery(internal.promos.listAll, {});
    return new Response(JSON.stringify(res), { status: 200, headers: noCacheHeaders });
  }),
});

http.route({
  path: "/api/admin/promos",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!(await verifySessionToken(ctx, request))) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: corsHeaders });
    }
    const b = await request.json();
    const num = (x: any) => (x === null || x === undefined || x === "" ? undefined : Number(x));
    const res = await ctx.runMutation(internal.promos.save, {
      code: String(b.code ?? ""),
      percent: Number(b.percent),
      active: !!b.active,
      showBanner: !!b.showBanner,
      bannerText: b.bannerText ? String(b.bannerText) : undefined,
      startsAt: num(b.startsAt),
      expiresAt: num(b.expiresAt),
      minOrderEur: num(b.minOrderEur),
      maxUses: num(b.maxUses),
    });
    return new Response(JSON.stringify(res), { status: 200, headers: corsHeaders });
  }),
});

http.route({
  path: "/api/admin/promos/delete",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!(await verifySessionToken(ctx, request))) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: corsHeaders });
    }
    const b = await request.json();
    const res = await ctx.runMutation(internal.promos.remove, { code: String(b.code ?? "") });
    return new Response(JSON.stringify(res), { status: 200, headers: corsHeaders });
  }),
});

// ==========================================================================
// CART & HEARTBEAT ENDPOINTS
// ==========================================================================
http.route({
  path: "/api/cart",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/cart",
  method: "POST",
  handler: httpAction(async () => {
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: corsHeaders,
    });
  }),
});

http.route({
  path: "/api/heartbeat",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/heartbeat",
  method: "POST",
  handler: httpAction(async () => {
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: corsHeaders,
    });
  }),
});

// ==========================================================================
// USER AUTH ENDPOINTS
// ==========================================================================
http.route({
  path: "/api/auth/register",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/auth/register",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!(await rateLimitOk(ctx, request, "register", 10, 60 * 1000))) {
      return tooManyRequests();
    }
    const body = await request.json();
    const res = await ctx.runMutation(internal.auth.register, body);
    return new Response(JSON.stringify(res), {
      status: 200,
      headers: corsHeaders,
    });
  }),
});

http.route({
  path: "/api/auth/login",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/auth/login",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    // Rate limit login to slow credential-stuffing / brute force.
    if (!(await rateLimitOk(ctx, request, "login", 10, 60 * 1000))) {
      return tooManyRequests();
    }
    const body = await request.json();
    const res = await ctx.runMutation(internal.auth.login, body);
    return new Response(JSON.stringify(res), {
      status: 200,
      headers: corsHeaders,
    });
  }),
});

http.route({
  path: "/api/auth/google",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/auth/google",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    if (!(await rateLimitOk(ctx, request, "google", 20, 60 * 1000))) {
      return tooManyRequests();
    }
    const body = await request.json();
    // The browser sends the raw Google credential (ID token); it is verified
    // server-side before any account is created or accessed.
    const res = await ctx.runAction(internal.auth.googleVerify, {
      credential: body.credential || "",
    });
    return new Response(JSON.stringify(res), {
      status: 200,
      headers: corsHeaders,
    });
  }),
});

http.route({
  path: "/api/auth/orders",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/auth/orders",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    // SECURED: a customer may only read their OWN orders. Orders are looked up
    // by the account id bound to the verified session token — never by email —
    // so registering someone else's address exposes none of their orders.
    const userId = await getUserIdFromToken(ctx, request);
    if (!userId) {
      return new Response(JSON.stringify({ ok: false, error: "Unauthorized" }), {
        status: 401,
        headers: corsHeaders,
      });
    }
    const res = await ctx.runQuery(internal.orders.getUserOrders, { userId });
    return new Response(JSON.stringify(res), {
      status: 200,
      headers: noCacheHeaders,
    });
  }),
});

// ==========================================================================
// CHATBOT ENDPOINT
// ==========================================================================
http.route({
  path: "/api/chatbot",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/chatbot",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    // Rate limit to prevent LLM cost abuse / DoS via the public chatbot.
    if (!(await rateLimitOk(ctx, request, "chatbot", 15, 60 * 1000))) {
      return tooManyRequests();
    }
    const body = await request.json();
    const res = await ctx.runAction(internal.chatbot.chatbot, body);
    return new Response(JSON.stringify(res), {
      status: 200,
      headers: corsHeaders,
    });
  }),
});

// ==========================================================================
// PRODUCT ARCHIVE ENDPOINTS
// ==========================================================================
http.route({
  path: "/api/product-archive",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/product-archive",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    // SECURED product archive
    if (!(await verifySessionToken(ctx, request))) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: corsHeaders,
      });
    }
    const body = await request.json();
    const res = await ctx.runMutation(internal.auth.archiveProduct, body);
    return new Response(JSON.stringify(res), {
      status: 200,
      headers: corsHeaders,
    });
  }),
});

http.route({
  path: "/api/product-archive",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    // SECURED get archive
    if (!(await verifySessionToken(ctx, request))) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: corsHeaders,
      });
    }
    const res = await ctx.runQuery(internal.auth.getArchivedProducts, {});
    return new Response(JSON.stringify(res), {
      status: 200,
      headers: noCacheHeaders,
    });
  }),
});

http.route({
  path: "/api/product-archive/restore",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/product-archive/restore",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    // SECURED restore product
    if (!(await verifySessionToken(ctx, request))) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: corsHeaders,
      });
    }
    const body = await request.json();
    const res = await ctx.runMutation(internal.auth.restoreArchivedProduct, body);
    return new Response(JSON.stringify(res), {
      status: 200,
      headers: corsHeaders,
    });
  }),
});

// ==========================================================================
// SITE VISIT COUNTER
// ==========================================================================
http.route({
  path: "/api/visit",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/visit",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    // Публичен, затова е ограничен по IP — броячът не бива да става вектор за спам.
    if (!(await rateLimitOk(ctx, request, "visit", 60, 60 * 1000))) {
      return new Response(JSON.stringify({ ok: false, error: "Too many requests" }), {
        status: 429,
        headers: corsHeaders,
      });
    }

    try {
      const body = await request.json();
      const visitorId = String(body?.visitorId || "").slice(0, 64);
      if (!visitorId) {
        return new Response(JSON.stringify({ ok: false, error: "Missing visitorId" }), {
          status: 400,
          headers: corsHeaders,
        });
      }

      const res = await ctx.runMutation(internal.visits.recordVisit, {
        visitorId,
        day: sofiaDay(Date.now()),
      });
      return new Response(JSON.stringify(res), { status: 200, headers: corsHeaders });
    } catch (err: any) {
      return new Response(JSON.stringify({ ok: false, error: err.message }), {
        status: 500,
        headers: corsHeaders,
      });
    }
  }),
});

http.route({
  path: "/api/admin/visits",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/admin/visits",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    if (!(await verifySessionToken(ctx, request))) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: corsHeaders,
      });
    }

    const url = new URL(request.url);
    const requested = parseInt(url.searchParams.get("days") || "30", 10);
    const days = Math.min(Math.max(isNaN(requested) ? 30 : requested, 1), 365);
    const fromDay = sofiaDay(Date.now() - (days - 1) * 24 * 60 * 60 * 1000);

    const res = await ctx.runQuery(internal.visits.getDailyStats, { fromDay });
    return new Response(JSON.stringify({ ...res, today: sofiaDay(Date.now()) }), {
      status: 200,
      headers: noCacheHeaders,
    });
  }),
});

// ==========================================================================
// FILE UPLOAD AND SERVING ENDPOINTS
// ==========================================================================
http.route({
  path: "/api/file",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/file",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    const storageId = url.searchParams.get("storageId");
    if (!storageId) {
      return new Response(JSON.stringify({ error: "Missing storageId parameter" }), {
        status: 400,
        headers: corsHeaders,
      });
    }

    try {
      const blob = await ctx.storage.get(storageId);
      if (!blob) {
        return new Response(JSON.stringify({ error: "File not found" }), {
          status: 404,
          headers: corsHeaders,
        });
      }

      return new Response(blob, {
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": blob.type || "application/octet-stream",
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      });
    } catch (err: any) {
      return new Response(JSON.stringify({ error: err.message }), {
        status: 500,
        headers: corsHeaders,
      });
    }
  }),
});

http.route({
  path: "/api/pdf-upload",
  method: "OPTIONS",
  handler: httpAction(async () => handlePreflight()),
});

http.route({
  path: "/api/pdf-upload",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    // SECURED pdf/image file upload
    if (!(await verifySessionToken(ctx, request))) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: corsHeaders,
      });
    }
    try {
      const blob = await request.blob();
      const storageId = await ctx.storage.store(blob);
      const requestUrl = new URL(request.url);
      const baseUrl = requestUrl.origin;
      const url = `${baseUrl}/api/file?storageId=${storageId}`;
      return new Response(JSON.stringify({ ok: true, storageId, url }), {
        status: 200,
        headers: corsHeaders,
      });
    } catch (err: any) {
      return new Response(JSON.stringify({ ok: false, error: err.message }), {
        status: 500,
        headers: corsHeaders,
      });
    }
  }),
});

export default http;
