// Convex-backed persistence for products, categories, table templates, carts and orders.
//
// ВАЖНО — защо заявките минават през домейна на сайта:
// Антивирусни програми (Avast/AVG и др.) блокират директните връзки към
// *.convex.site като „URL:Blacklist", при което каталогът, снимките и входът
// в админа спират да работят за тези потребители. Затова на публикувания сайт
// всичко върви през същия домейн (/api/...), а Vercel го препраща към Convex
// (вж. "routes" във vercel.json). Браузърът никога не се свързва с convex.site.
// Само при локална разработка (localhost) няма прокси и се ползва директният адрес.
const HYDROLUX_DIRECT_API = "https://shiny-bass-730.eu-west-1.convex.site";
const HYDROLUX_DIRECT_STORAGE = "https://shiny-bass-730.eu-west-1.convex.cloud";
const HYDROLUX_IS_LOCAL_DEV = (() => {
  try {
    const h = window.location.hostname;
    return window.location.protocol === "file:" || h === "localhost" || h === "127.0.0.1" || h === "[::1]";
  } catch (e) {
    return false;
  }
})();

const HydroluxBackend = {
  directUrl: HYDROLUX_DIRECT_API,
  storageDirectUrl: HYDROLUX_DIRECT_STORAGE,
  // "" = същият домейн (през проксито на Vercel)
  httpUrl: HYDROLUX_IS_LOCAL_DEV ? HYDROLUX_DIRECT_API : "",
  storagePrefix: "hydrolux_",

  // ---- Адреси на файлове (снимки, PDF) ------------------------------------
  // В базата адресите се пазят в „каноничен" вид (пълен адрес към Convex).
  // При четене ги обръщаме към домейна на сайта, при запис — обратно, така че
  // форматът в базата не се променя.
  localizeJson(str) {
    if (typeof str !== "string" || this.httpUrl !== "") return str;
    return str
      .split(`${this.directUrl}/api/`).join("/api/")
      .split(`${this.storageDirectUrl}/api/storage/`).join("/api/storage/");
  },

  canonicalizeJson(str) {
    if (typeof str !== "string") return str;
    // Само относителни адреси: пред "/api/..." не трябва да има част от домейн.
    return str
      .replace(/(^|[^A-Za-z0-9.\-:\/])\/api\/storage\//g, `$1${this.storageDirectUrl}/api/storage/`)
      .replace(/(^|[^A-Za-z0-9.\-:\/])\/api\/file\?/g, `$1${this.directUrl}/api/file?`);
  },

  localizeUrl(url) {
    return this.localizeJson(url);
  },

  localize(value) {
    if (value === null || value === undefined || this.httpUrl !== "") return value;
    try { return JSON.parse(this.localizeJson(JSON.stringify(value))); } catch (e) { return value; }
  },

  canonicalize(value) {
    if (value === null || value === undefined) return value;
    try { return JSON.parse(this.canonicalizeJson(JSON.stringify(value))); } catch (e) { return value; }
  },

  async request(path, options = {}) {
    const method = options.method || "GET";
    let url = `${this.httpUrl}${path}`;
    
    // Automatically append a unique cache-buster query parameter to all GET requests
    // to bypass any aggressive browser-level or ISP-level caching.
    if (method.toUpperCase() === "GET") {
      const separator = url.includes("?") ? "&" : "?";
      url = `${url}${separator}_t=${Date.now()}`;
    }

    // Use an explicitly supplied auth token (e.g. a customer session token)
    // when provided; otherwise fall back to the admin token if present.
    const token = options.authToken !== undefined
      ? options.authToken
      : (localStorage.getItem("hydrolux_admin_token") || sessionStorage.getItem("hydrolux_admin_token"));
    const headers = {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    };
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }

    const response = await fetch(url, {
      method: method,
      headers: headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });

    if (!response.ok) {
      throw new Error(`Convex request failed: ${response.status}`);
    }

    return await response.json();
  },

  async compressString(str) {
    if (typeof CompressionStream === "undefined") {
      return str;
    }
    const stream = new Blob([str]).stream();
    const compressedStream = stream.pipeThrough(new CompressionStream("gzip"));
    const response = new Response(compressedStream);
    const buffer = await response.arrayBuffer();
    const blob = new Blob([buffer], { type: "application/octet-stream" });
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = reader.result;
        const base64 = dataUrl.split(",")[1];
        resolve(base64);
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  },

  async decompressString(base64) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("DecompressionStream is not supported in this browser.");
    }
    const responseData = await fetch(`data:application/octet-stream;base64,${base64}`);
    const buffer = await responseData.arrayBuffer();
    const stream = new Blob([buffer]).stream();
    const decompressedStream = stream.pipeThrough(new DecompressionStream("gzip"));
    const responseText = new Response(decompressedStream);
    return await responseText.text();
  },

  // Каталогът се тегли по версия: първо малка заявка за номера на версията,
  // после самият каталог на адрес с този номер. Този адрес не се променя,
  // докато админът не запише нещо, така че браузърът и CDN-ът го пазят и
  // повторните посещения не четат отново ~600 KB от базата. При всяка
  // промяна версията се сменя и посетителят веднага получава новия каталог.
  async fetchStateResult() {
    try {
      const meta = await this.request("/api/state-version", { authToken: "" });
      if (meta && meta.version !== null && meta.version !== undefined) {
        const response = await fetch(`${this.httpUrl}/api/state?v=${encodeURIComponent(meta.version)}`);
        if (response.ok) return await response.json();
      }
    } catch (e) {
      console.warn("Versioned catalog fetch failed, falling back", e);
    }
    return await this.request("/api/state", { authToken: "" });
  },

  async getState() {
    const result = await this.fetchStateResult();
    const state = result.state || {};
    
    if (state.products && state.products.__compressed) {
      const decompressed = await this.decompressString(state.products.data);
      state.products = JSON.parse(this.localizeJson(decompressed));
    } else if (state.products) {
      state.products = this.localize(state.products);
    }
    if (state.categories && state.categories.__compressed) {
      const decompressed = await this.decompressString(state.categories.data);
      state.categories = JSON.parse(this.localizeJson(decompressed));
    } else if (state.categories) {
      state.categories = this.localize(state.categories);
    }
    
    return state;
  },

  async saveState(values) {
    const clonedValues = { ...values };
    
    for (const key of ["products", "categories"]) {
      if (!clonedValues[key]) continue;
      // Адресите на файловете се записват в каноничен вид (вж. canonicalizeJson).
      const jsonStr = this.canonicalizeJson(JSON.stringify(clonedValues[key]));
      if (typeof CompressionStream !== "undefined") {
        const compressed = await this.compressString(jsonStr);
        clonedValues[key] = { __compressed: true, data: compressed };
      } else {
        clonedValues[key] = JSON.parse(jsonStr);
      }
    }

    return await this.request("/api/state", {
      method: "POST",
      body: clonedValues,
    });
  },

  async saveStateValue(key, value) {
    let finalValue = value;
    if ((key === "products" || key === "categories") && value) {
      const jsonStr = this.canonicalizeJson(JSON.stringify(value));
      if (typeof CompressionStream !== "undefined") {
        const compressed = await this.compressString(jsonStr);
        finalValue = { __compressed: true, data: compressed };
      } else {
        finalValue = JSON.parse(jsonStr);
      }
    }
    return await this.request("/api/state-value", {
      method: "POST",
      body: { key, value: finalValue },
    });
  },

  async getStateBackups() {
    const result = await this.request("/api/state-backups", { method: "GET" });
    return (result && result.backups) || [];
  },

  async restoreStateBackup(backupId) {
    return await this.request("/api/state-backups/restore", {
      method: "POST",
      body: { backupId },
    });
  },

  async adminLogin(password, clientId, rememberMe) {
    return await this.request("/api/admin/login", {
      method: "POST",
      body: { password, clientId, rememberMe },
    });
  },

  async verifyAdminSession() {
    return await this.request("/api/admin/verify", {
      method: "POST",
    });
  },

  // Archives a product snapshot before deletion. Append-only on the server.
  async archiveProduct(product, reason = "deleted") {
    if (!product || !product.id) return { ok: false, error: "no product" };
    return await this.request("/api/product-archive", {
      method: "POST",
      body: { productId: String(product.id), data: this.canonicalize(product), reason },
    });
  },

  async getArchivedProducts() {
    const result = await this.request("/api/product-archive", { method: "GET" });
    return this.localize((result && result.products) || []);
  },

  async markArchivedProductRestored(productId) {
    return await this.request("/api/product-archive/restore", {
      method: "POST",
      body: { productId: String(productId) },
    });
  },

  // Постоянен, анонимен идентификатор на браузъра — служи само за да не се
  // брои един и същ посетител по няколко пъти на ден.
  getVisitorId() {
    const key = `${this.storagePrefix}visitor_id`;
    let visitorId = localStorage.getItem(key);
    if (!visitorId) {
      visitorId = `v_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(key, visitorId);
    }
    return visitorId;
  },

  async recordVisit() {
    return await this.request("/api/visit", {
      method: "POST",
      body: { visitorId: this.getVisitorId() },
      authToken: "",
    });
  },

  async getVisitStats(days = 30) {
    return await this.request(`/api/admin/visits?days=${days}`, { method: "GET" });
  },

  getCartId() {
    const key = `${this.storagePrefix}cart_id`;
    let cartId = localStorage.getItem(key);
    if (!cartId) {
      cartId = `cart_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      localStorage.setItem(key, cartId);
    }
    return cartId;
  },

  // Uploads a technical-specification PDF into Convex file storage and returns
  // { ok, storageId, url }. The URL is permanent and can be opened directly.
  async uploadPdf(file) {
    const token = localStorage.getItem("hydrolux_admin_token") || sessionStorage.getItem("hydrolux_admin_token");
    const headers = {
      "Content-Type": file.type || "application/pdf",
    };
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }

    const response = await fetch(`${this.httpUrl}/api/pdf-upload`, {
      method: "POST",
      headers: headers,
      body: file,
    });

    if (!response.ok) {
      throw new Error(`PDF upload failed: ${response.status}`);
    }

    const result = await response.json();
    if (result && result.url) result.url = this.localizeUrl(result.url);
    return result;
  },

  async saveCart(items) {
    return await this.request("/api/cart", {
      method: "POST",
      body: {
        cartId: this.getCartId(),
        items,
      },
    });
  },

  async saveOrder(order) {
    // Send the customer session token (empty when not logged in) so the server
    // can bind the order to the account. Guests remain anonymous — an empty
    // token sends no Authorization header.
    return await this.request("/api/order", {
      method: "POST",
      body: { order },
      authToken: this.getUserToken(),
    });
  },

  async hashPassword(password) {
    if (!crypto || !crypto.subtle) {
      // Fallback for environments without crypto support (rare in modern browsers)
      return password;
    }
    const encoder = new TextEncoder();
    const data = encoder.encode(password + "hydrolux_salt_123!");
    const hashBuffer = await crypto.subtle.digest("SHA-256", data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
  },

  // Persists / clears the customer session token issued by the backend.
  setUserToken(token) {
    if (token) {
      localStorage.setItem("hydrolux_user_token", token);
    } else {
      localStorage.removeItem("hydrolux_user_token");
    }
  },

  getUserToken() {
    return localStorage.getItem("hydrolux_user_token") || "";
  },

  async authRegister(name, email, password) {
    const passwordHash = await this.hashPassword(password);
    const res = await this.request("/api/auth/register", {
      method: "POST",
      body: { name, email, passwordHash },
    });
    if (res && res.ok && res.token) this.setUserToken(res.token);
    return res;
  },

  async authLogin(email, password) {
    const passwordHash = await this.hashPassword(password);
    const res = await this.request("/api/auth/login", {
      method: "POST",
      body: { email, passwordHash },
    });
    if (res && res.ok && res.token) this.setUserToken(res.token);
    return res;
  },

  // Sends the raw Google credential (ID token) for server-side verification.
  async authGoogleLogin(credential) {
    const res = await this.request("/api/auth/google", {
      method: "POST",
      body: { credential },
    });
    if (res && res.ok && res.token) this.setUserToken(res.token);
    return res;
  },

  async getUserOrders() {
    // Email is derived server-side from the session token; never sent by client.
    return await this.request(`/api/auth/orders`, {
      method: "GET",
      authToken: this.getUserToken(),
    });
  },

  async getLatestOrderStamp() {
    return await this.request("/api/admin/orders/latest", { method: "GET" });
  },

  async getAllOrders() {
    return await this.request("/api/admin/orders", {
      method: "GET",
    });
  },

  async updateOrderStatus(orderNumber, status) {
    return await this.request("/api/admin/order/status", {
      method: "POST",
      body: { orderNumber, status },
    });
  },

  // ---- Промо кодове ----
  async validatePromo(code, subtotalEur) {
    return await this.request("/api/promo/validate", {
      method: "POST",
      body: { code, subtotalEur },
      authToken: "",
    });
  },

  async getPromoBanner() {
    return await this.request("/api/promo/banner", { method: "GET", authToken: "" });
  },

  async getPromos() {
    return await this.request("/api/admin/promos", { method: "GET" });
  },

  async savePromo(promo) {
    return await this.request("/api/admin/promos", { method: "POST", body: promo });
  },

  async deletePromo(code) {
    return await this.request("/api/admin/promos/delete", { method: "POST", body: { code } });
  },

  async submitInquiry(inquiry) {
    return await this.request("/api/inquiry", {
      method: "POST",
      body: inquiry,
    });
  },
};
