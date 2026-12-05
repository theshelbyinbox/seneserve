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
