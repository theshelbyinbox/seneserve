// Shared helpers for every SeneServe page. Alpine.js runs the interactivity.
window.api = async function api(path, options = {}) {
  const res = await fetch(`/api${path}`, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) },
    body: options.body && typeof options.body !== "string" ? JSON.stringify(options.body) : options.body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Something went wrong. Please try again.");
  return data;
};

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

document.addEventListener("alpine:init", () => {
  Alpine.store("toast", { text: "", timer: null });
  Alpine.store("me", {
    loaded: false,
    error: "",
    name: "",
    email: "",
    businessName: "",
    initials: "",
    async init() {
      try {
        const me = await api("/me");
        this.name = me.distributor?.display_name || "";
        this.businessName = me.distributor?.business_name || "";
        this.email = me.email;
        this.initials = initials(this.name);
      } catch (e) {
        this.error = e.message;
      } finally {
        this.loaded = true;
      }
    },
  });
});

// Soft pastel tints, picked steadily from a name so each person keeps her colour.
const TINTS = [
  { card: "bg-sky-container/65 border-sky/25", avatar: "bg-sky-container text-on-sky-container" },
  { card: "bg-teal-container/65 border-teal/25", avatar: "bg-teal-container text-on-teal-container" },
  { card: "bg-pink-container/65 border-pink/25", avatar: "bg-pink-container text-on-pink-container" },
  { card: "bg-amber-container/65 border-amber/25", avatar: "bg-amber-container text-on-amber-container" },
];
window.tint = (seed) => {
  if (typeof seed === "number") return TINTS[seed % TINTS.length]; // position in a list
  let h = 0;
  for (const ch of String(seed || "")) h = (h * 33 + ch.charCodeAt(0)) % 9973;
  return TINTS[h % TINTS.length];
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
window.MONTHS = MONTHS;

/** "2026-11-30" -> "Nov 30" (adds the year when it isn't this year). */
window.fmtDate = (iso, withYear) => {
  if (!iso) return "";
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  const showYear = withYear || y !== new Date().getFullYear();
  return `${MONTHS[m - 1]} ${d}${showYear ? `, ${y}` : ""}`;
};
/** "2025-01-15" -> "Jan 2025" */
window.fmtMonthYear = (iso) => (iso ? `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}` : "");
/** "03-14" -> "Mar 14" */
window.fmtBirthday = (md) => (md ? `${MONTHS[Number(md.slice(0, 2)) - 1]} ${Number(md.slice(3, 5))}` : "");

window.fullName = (c) => [c.first_name, c.last_name].filter(Boolean).join(" ");
/** "Claire Miller" -> "Claire M." for lists */
window.shortName = (c) => (c.last_name ? `${c.first_name} ${c.last_name[0]}.` : c.first_name);

/** Where an order is on its way to her. */
window.orderStep = (o) => {
  if (o.delivered_at) return { label: "Delivered", cls: "bg-teal-container text-on-teal-container" };
  if (o.shipped_at) return { label: "Shipped", cls: "bg-sky-container text-on-sky-container" };
  if (o.ordered_senegence_at) return { label: "Ordered", cls: "bg-primary-container text-on-primary-container" };
  if (o.invoiced_at) return { label: "Invoiced", cls: "bg-amber-container text-on-amber-container" };
  return { label: "Messaged", cls: "bg-pink-container text-on-pink-container" };
};

window.query = (name) => new URLSearchParams(location.search).get(name);

/** A small, gentle message at the bottom of the screen. */
window.toast = (text) => {
  const t = Alpine.store("toast");
  t.text = text;
  clearTimeout(t.timer);
  t.timer = setTimeout(() => (t.text = ""), 4000);
};
