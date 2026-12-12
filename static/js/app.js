// Shared helpers for every SeneServe page. Alpine.js runs the interactivity.

/**
 * Rewards (the 30% Club and Gifts & Boxes) are tucked away for now. Everything still runs behind the scenes;
 * set this to true to bring the menu item's pages, cards and tags back into view.
 */
window.REWARDS_ON = false;
window.api = async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      ...options,
      headers: { "content-type": "application/json", ...(options.headers || {}) },
      body: options.body && typeof options.body !== "string" ? JSON.stringify(options.body) : options.body,
    });
  } catch {
    // When the sign-in has run out, Cloudflare sends background requests to its sign-in page,
    // which the browser blocks. Reloading the page shows that sign-in page properly.
    if (signInAgain()) return new Promise(() => {});
    throw new Error("We couldn't reach SeneServe. Please check your connection and try again.");
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && signInAgain()) return new Promise(() => {});
  if (!res.ok) throw new Error(data.error || "Something went wrong. Please try again.");
  return data;
};

// Reloads at most once a minute, so a page can never get stuck reloading over and over.
function signInAgain() {
  if (location.hostname === "localhost" || location.hostname === "127.0.0.1") return false;
  const last = Number(sessionStorage.getItem("seneserve-signin") || 0);
  if (Date.now() - last < 60_000) return false;
  sessionStorage.setItem("seneserve-signin", String(Date.now()));
  location.reload();
  return true;
}

window.initials = (name) =>
  (name || "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join("");

window.greeting = () => {
  const h = new Date().getHours();
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
};

window.money = (cents) =>
  (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: cents % 100 ? 2 : 0 });

/** PV kept in hundredths: 2750 -> "27.5", 300000 -> "3,000". */
window.fmtPv = (x100) => ((x100 || 0) / 100).toLocaleString("en-US", { maximumFractionDigits: 2 });

/** Warm one-liners for the PV Pulse card (shared by Today and Goals). */
window.pvWords = (c) => {
  if (!c) return {};
  const n = (x) => Math.round(x).toLocaleString("en-US");
  const q = c.quarter;
  const days = q.days_left === 1 ? "1 day left" : `${q.days_left} days left`;
  const quarter = q.next
    ? `${q.label} SeneSales: ${fmtPv(q.pv_x100)} PV. ${n(q.toNext)} to ${q.next.name}, ${days}.`
    : `${q.label} SeneSales: ${fmtPv(q.pv_x100)} PV. ${q.current ? q.current.name + " reached!" : ""}`;
  const tier = c.tier.to_go === 0
    ? `${c.tier.pct}% tier unlocked this month.`
    : c.tier.biggest_x100
      ? `Biggest order ${fmtPv(c.tier.biggest_x100)} PV. ${n(c.tier.to_go)} more on one order for ${c.tier.pct}% off.`
      : `${n(c.tier.min_pv)} PV on one order unlocks ${c.tier.pct}% off.`;
  const lastYear = c.last_year ? `${fmtMonthYear(c.last_year.month + "-01")}: ${fmtPv(c.last_year.pv_x100)} PV` : "";
  const stock = c.stock_sold_x100 ? `Stock sold this month: worth ${fmtPv(c.stock_sold_x100)} PV` : "";
  return { quarter, tier, lastYear, stock };
};

document.addEventListener("alpine:init", () => {
  Alpine.store("toast", { text: "", timer: null });
  Alpine.store("ui", uiStore());
  Alpine.store("me", {
    loaded: false,
    error: "",
    name: "",
    email: "",
    businessName: "",
    initials: "",
    photo: "",
    async init() {
      try {
        const me = await api("/me");
        this.name = me.distributor?.display_name || "";
        this.businessName = me.distributor?.business_name || "";
        this.email = me.email;
        this.initials = initials(this.name);
        this.photo = me.distributor?.photo_url || "";
      } catch (e) {
        this.error = e.message;
      } finally {
        this.loaded = true;
      }
    },
  });
});

/**
 * Light or dark, and the desktop menu open or folded. Both are remembered on this device only.
 * theme: "light", "dark", or "system" (follow the device until she picks one).
 */
function uiStore() {
  const read = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const write = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} };
  const media = window.matchMedia ? matchMedia("(prefers-color-scheme: dark)") : null;
  const saved = read("seneserve-theme");
  return {
    theme: saved === "light" || saved === "dark" ? saved : "system",
    deviceDark: !!(media && media.matches),
    sidebarClosed: read("seneserve-sidebar") === "closed",
    get dark() { return this.theme === "dark" || (this.theme === "system" && this.deviceDark); },
    init() {
      if (media) media.addEventListener("change", (e) => { this.deviceDark = e.matches; this.apply(); });
      // Another SeneServe tab changed it: follow along.
      window.addEventListener("storage", (e) => {
        if (e.key === "seneserve-theme") { this.theme = e.newValue === "light" || e.newValue === "dark" ? e.newValue : "system"; this.apply(); }
        if (e.key === "seneserve-sidebar") { this.sidebarClosed = e.newValue === "closed"; this.apply(); }
      });
      this.apply();
    },
    apply() {
      const r = document.documentElement;
      r.classList.toggle("dark", this.dark);
      r.classList.toggle("sidebar-closed", this.sidebarClosed);
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute("content", this.dark ? "#0D1617" : "#1E3D42");
    },
    setTheme(t) {
      this.theme = t;
      write("seneserve-theme", t === "system" ? null : t);
      this.apply();
    },
    toggleTheme() { this.setTheme(this.dark ? "light" : "dark"); },
    toggleSidebar() {
      this.sidebarClosed = !this.sidebarClosed;
      write("seneserve-sidebar", this.sidebarClosed ? "closed" : null);
      this.apply();
    },
  };
}

// Soft pastel tints, picked steadily from a name so each person keeps her colour.
const TINTS = [
  { card: "bg-sky-container/65 border-sky/25", avatar: "bg-sky-container text-on-sky-container", button: "bg-sky text-on-sky" },
  { card: "bg-teal-container/65 border-teal/25", avatar: "bg-teal-container text-on-teal-container", button: "bg-teal text-on-teal" },
  { card: "bg-pink-container/65 border-pink/25", avatar: "bg-pink-container text-on-pink-container", button: "bg-pink text-on-pink" },
  { card: "bg-amber-container/65 border-amber/25", avatar: "bg-amber-container text-on-amber-container", button: "bg-amber text-on-amber" },
];
window.tint = (seed) => {
  if (typeof seed === "number") return TINTS[seed % TINTS.length]; // position in a list
  let h = 0;
  for (const ch of String(seed || "")) h = (h * 33 + ch.charCodeAt(0)) % 9973;
  return TINTS[h % TINTS.length];
};

// Each customer keeps her own avatar color (from her id, not her place in a list), with a ring, so two
// people who share initials still look different at a glance.
const AVATARS = [
  "bg-pink-container text-on-pink-container ring-pink", "bg-sky-container text-on-sky-container ring-sky",
  "bg-teal-container text-on-teal-container ring-teal", "bg-amber-container text-on-amber-container ring-amber",
  "bg-primary-container text-on-primary-container ring-primary", "bg-secondary-container text-on-secondary-container ring-secondary",
  "bg-tertiary-container text-on-tertiary-container ring-tertiary", "bg-warning-container text-on-warning-container ring-warning",
];
window.avatarCls = (p) => {
  const seed = String((p && (p.customer_id || p.id)) || fullName(p || {}));
  let h = 2166136261; // FNV-1a, so nearby ids still land on different colors
  for (const ch of seed) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return `${AVATARS[h % AVATARS.length]} ring-2 ring-offset-2 ring-offset-surface`;
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
window.MONTHS = MONTHS;

/** "2026-11-30" -> "Nov 30" (adds the year when it isn't this year). */
/**
 * Times saved by the server ("2026-12-06 01:03:00" or "...T01:03:00Z") are UTC. Turns one into her own
 * local Date, or null for a plain date like "2026-12-05".
 */
window.utcStamp = (s) => {
  if (!s || s.length <= 10) return null;
  const d = new Date(s.replace(" ", "T") + (/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? "" : "Z"));
  return Number.isNaN(d.getTime()) ? null : d;
};
/** Her local calendar day for a date or a UTC time. */
window.localDay = (s) => {
  const d = utcStamp(s);
  if (!d) return s ? s.slice(0, 10) : "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
/** "Dec 5, 8:12 PM" in her time zone. */
window.fmtStamp = (s, withYear) => {
  const d = utcStamp(s);
  if (!d) return fmtDate(s, withYear);
  return `${fmtDate(localDay(s), withYear)}, ${d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
};
window.fmtDate = (iso, withYear) => {
  if (!iso) return "";
  const [y, m, d] = localDay(iso).split("-").map(Number);
  const showYear = withYear || y !== new Date().getFullYear();
  return `${MONTHS[m - 1]} ${d}${showYear ? `, ${y}` : ""}`;
};
/** "2025-01-15" -> "Jan 2025" */
window.fmtMonthYear = (iso) => (iso ? `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}` : "");
/** "03-14" -> "Mar 14" */
window.fmtBirthday = (md) => (md ? `${MONTHS[Number(md.slice(0, 2)) - 1]} ${Number(md.slice(3, 5))}` : "");

window.fullName = (c) => [c.first_name, c.last_name].filter(Boolean).join(" ");
/** Full names everywhere, so the same person reads the same on every screen. */
window.shortName = (c) => fullName(c);

/** Where an order is on its way to her. */
const STEP_STYLE = {
  messaged: { label: "Messaged", long: "Messaged", cls: "bg-pink-container text-on-pink-container" },
  invoiced: { label: "Invoiced", long: "Invoiced in Square", cls: "bg-amber-container text-on-amber-container" },
  ordered: { label: "Ordered", long: "Ordered from SeneGence", cls: "bg-primary-container text-on-primary-container" },
  shipped: { label: "Shipped", long: "Shipped", cls: "bg-sky-container text-on-sky-container" },
  delivered: { label: "Delivered", long: "Delivered", cls: "bg-teal-container text-on-teal-container" },
};
window.STEP_STYLE = STEP_STYLE;
window.orderStep = (o) => {
  if (o.delivered_at) return STEP_STYLE.delivered;
  if (o.shipped_at) return STEP_STYLE.shipped;
  if (o.ordered_senegence_at) return STEP_STYLE.ordered;
  if (o.invoiced_at) return STEP_STYLE.invoiced;
  return STEP_STYLE.messaged;
};
/** "2026-11" -> "November 2026" */
window.fmtMonthLong = (iso) =>
  new Date(`${iso.slice(0, 7)}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

window.query = (name) => new URLSearchParams(location.search).get(name);

/** A small, gentle message at the bottom of the screen. */
window.toast = (text) => {
  const t = Alpine.store("toast");
  t.text = text;
  clearTimeout(t.timer);
  t.timer = setTimeout(() => (t.text = ""), 4000);
};

/** Reads CSV text into rows of cells (handles quotes, commas and new lines inside quotes). */
window.parseCsv = (text) => {
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
};

/** "25" or "$25.00" -> 2500 */
window.toCents = (v) => {
  const n = parseFloat(String(v ?? "").replace(/[$,\s]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};
/** 2500 -> "25.00" for inputs */
window.toDollars = (cents) => (cents ? (cents / 100).toFixed(2) : "");

/** A toast that shows on the next page, after a redirect. */
window.flash = (text) => sessionStorage.setItem("flash", text);
document.addEventListener("alpine:initialized", () => {
  const text = sessionStorage.getItem("flash");
  if (text) { sessionStorage.removeItem("flash"); toast(text); }
});

/** Copies a message so she can paste it wherever she talks with her customer. */
window.copyText = async (text, done = "Copied. Send it whenever you're ready.") => {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const t = document.createElement("textarea");
    t.value = text; t.style.position = "fixed"; t.style.opacity = "0";
    document.body.appendChild(t); t.select(); document.execCommand("copy"); t.remove();
  }
  toast(done);
};
/** Opens her phone's Messages app with the note filled in (she still presses Send). */
window.smsLink = (phone, body) => (phone ? `sms:${phone.replace(/[^\d+]/g, "")}?&body=${encodeURIComponent(body || "")}` : "");
window.messengerHref = (m) => (m && /^https?:\/\//.test(m) ? m : "");

window.FOLLOW_UP_WHY = {
  follow_up_1: (f) => `First check-in after her ${f.product || "order"}`,
  follow_up_2: (f) => `About a month with her ${f.product || "order"}`,
  follow_up_3: (f) => `A few months since her ${f.product || "order"}`,
  run_out: (f) => `Her ${f.product || "product"} may be running low`,
  win_back: () => "A gentle hello",
  club: () => "Tell her about her 30% off",
  birthday: () => "Her birthday",
};
/**
 * Square bundle names carry their contents in parentheses: "Fireside Glam Lips Collection (Includes Plush
 * Plum Glowify® Plumping Gloss...". Splits that into a title and a smaller "Includes ..." line.
 */
window.bundle = (name) => {
  const s = String(name || "");
  const m = s.match(/^(.*?)\s*[(\[]\s*(includes?:?\s*.*?)[)\]]?\s*$/i);
  return m && m[1] ? { title: m[1].trim(), includes: m[2].replace(/^includes?:?\s*/i, "Includes ").trim() } : { title: s, includes: "" };
};
/** A list of item names ("A + B (Includes ...)") with the bundle contents left out. */
window.itemTitles = (s) => String(s || "").split(" + ").map((n) => bundle(n).title).join(" + ");

window.followUpWhy = (f) => (FOLLOW_UP_WHY[f.kind] || (() => "Check-in"))({ ...f, product: f.product ? bundle(f.product).title : f.product });

/**
 * Lets her choose a photo, then crops it to the middle square and shrinks it to 320 px,
 * so it uploads fast and stays small. Resolves to a JPEG data URL, or null if she cancels.
 */
window.pickPhoto = () => new Promise((resolve, reject) => {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/*";
  input.addEventListener("change", async () => {
    const file = input.files && input.files[0];
    if (!file) return resolve(null);
    try {
      const bitmap = await createImageBitmap(file);
      const side = Math.min(bitmap.width, bitmap.height);
      const size = Math.min(320, side);
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = size;
      canvas.getContext("2d").drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
      resolve(canvas.toDataURL("image/jpeg", 0.85));
    } catch {
      reject(new Error("That photo couldn't be opened. Please try a JPEG or PNG."));
    }
  });
  input.click();
});

/**
 * A receipt photo: keeps the whole picture, shrinks the long side to 1400 px and lowers the quality
 * until it's small enough to save. Resolves to a JPEG data URL, or null if she cancels.
 */
window.pickReceipt = () => new Promise((resolve, reject) => {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/*";
  input.addEventListener("change", async () => {
    const file = input.files && input.files[0];
    if (!file) return resolve(null);
    try {
      const bitmap = await createImageBitmap(file);
      let long = 1400, quality = 0.75, url = "";
      for (let i = 0; i < 6; i++) {
        const scale = Math.min(1, long / Math.max(bitmap.width, bitmap.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(bitmap.width * scale);
        canvas.height = Math.round(bitmap.height * scale);
        canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        url = canvas.toDataURL("image/jpeg", quality);
        if (url.length * 0.75 < 430000) break;
        long = Math.round(long * 0.8); quality = Math.max(0.5, quality - 0.05);
      }
      resolve(url);
    } catch {
      reject(new Error("That photo couldn't be opened. Please try a JPEG or PNG."));
    }
  });
  input.click();
});

/** Lets her choose a text file (CSV). Resolves to its text, or null if she cancels. */
window.pickTextFile = (accept = ".csv,text/csv") => new Promise((resolve) => {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = accept;
  input.addEventListener("change", async () => {
    const file = input.files && input.files[0];
    resolve(file ? await file.text() : null);
  });
  input.click();
});

/** Which view a page opens in: ?view= first, then the one she used last on this device. */
window.savedView = (page, allowed, fallback) => {
  const fromUrl = query("view");
  if (allowed.includes(fromUrl)) return fromUrl;
  try {
    const saved = localStorage.getItem(`seneserve-view-${page}`);
    if (allowed.includes(saved)) return saved;
  } catch {}
  return fallback;
};
window.rememberView = (page, view) => {
  try { localStorage.setItem(`seneserve-view-${page}`, view); } catch {}
  const u = new URL(location.href);
  u.searchParams.set("view", view);
  history.replaceState(null, "", u);
};
window.rememberSort = (page, sort) => { try { localStorage.setItem(`seneserve-sort-${page}`, sort); } catch {} };
window.savedSort = (page, allowed, fallback) => {
  try { const s = localStorage.getItem(`seneserve-sort-${page}`); if (allowed.includes(s)) return s; } catch {}
  return fallback;
};

/** Local calendar dates, as ISO text. */
window.isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
window.dayFrom = (iso) => { const [y, m, d] = iso.split("-").map(Number); return new Date(y, m - 1, d, 12); };
window.shiftDays = (iso, n) => { const d = dayFrom(iso); d.setDate(d.getDate() + n); return isoDay(d); };
/** Weeks start on Monday, so a whole working week (and its weekend) sits together. */
window.WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
window.weekdayIndex = (iso) => (dayFrom(iso).getDay() + 6) % 7;
