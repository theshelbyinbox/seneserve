// Builds dist/: wraps each page in the shared layout, compiles Tailwind, copies static files.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, cpSync, rmSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const dist = join(root, "dist");
const version = Date.now().toString(36);

// The menu: four everyday places, then Goals and Money, then Settings. Grouped pages share a tab strip,
// and each keeps its own address so bookmarks still work. Rewards (30% Club, Gifts) is off the menu for now:
// its pages still work at /club and /gifts, and REWARDS_ON in static/js/app.js brings the rest back.
const primary = [
  { key: "today", label: "Today", icon: "home" },
  { key: "customers", label: "Customers", icon: "group" },
  { key: "orders", label: "Orders", icon: "receipt_long" },
  { key: "follow-ups", label: "Follow-Ups", icon: "chat_bubble_outline" },
];
const grow = [
  { key: "goals", label: "Goals", icon: "trending_up" },
  { key: "money", label: "Money", icon: "payments" },
];
const settingsItem = { key: "settings", label: "Settings", icon: "settings" };

/** Menu item -> the pages under it (the first one is where the menu item goes). */
const groups = {
  orders: [["orders", "Orders"], ["front-load", "Front-Load Day"]],
  "follow-ups": [["follow-ups", "Follow-Ups"], ["win-back", "Win-Back"], ["power-hour", "Power Hour"]],
  money: [["money", "Money"], ["expenses", "Bank Expenses"], ["senegence", "SeneGence"], ["square", "Square"]],
  settings: [["settings", "Settings"], ["catalog", "Product Catalog"], ["backup", "Sheet backup"]],
};
const groupOf = (page) => Object.keys(groups).find((g) => groups[g].some(([k]) => k === page));
const hrefOf = (key) => (groups[key] ? groups[key][0][0] : key);

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

function sideLink(item, active, big) {
  const on = item.key === active;
  const text = big ? "text-label-lg" : "text-label-md";
  const cls = on
    ? "bg-on-sidebar/15 text-on-sidebar"
    : "text-on-sidebar/80 hover:bg-on-sidebar/10 hover:text-on-sidebar";
  return `<a href="/${hrefOf(item.key)}"${on ? ' aria-current="page"' : ""} title="${esc(item.label)}" class="${cls} rounded-xl px-lg py-sm rail:px-0 rail:justify-center flex items-center gap-md">
        <span class="material-symbols-outlined text-[20px]${on ? " icon-filled" : ""}" aria-hidden="true">${item.icon}</span>
        <span class="font-label ${text} rail:sr-only">${esc(item.label)}</span></a>`;
}

function tab(item, on) {
  return `<a href="/${item.key}"${on ? ' aria-current="page"' : ""} class="py-sm flex flex-col items-center justify-center gap-xs ${on ? "text-primary" : "text-on-surface-variant hover:text-on-surface"}">
      <span class="${on ? "bg-secondary-container " : ""}rounded-full px-md py-xs flex items-center justify-center"><span class="material-symbols-outlined text-[20px]${on ? " icon-filled" : ""}" aria-hidden="true">${item.icon}</span></span>
      <span class="font-label text-label-md">${esc(item.label)}</span></a>`;
}

/** focus: a step-by-step flow like New Order, where the tab bar would only crowd her. */
/** The tab strip at the top of a grouped page: Money > Money | Bank Expenses | SeneGence | Square, and so on. */
function groupTabs(page) {
  const g = groupOf(page);
  if (!g) return "";
  const links = groups[g].map(([key, label]) => {
    const on = key === page;
    return `<a href="/${key}"${on ? ' aria-current="page"' : ""} class="${on ? "bg-primary text-on-primary" : "text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high"} rounded-full px-lg py-sm min-h-10 inline-flex items-center whitespace-nowrap font-label text-label-md">${esc(label)}</a>`;
  });
  return `<nav aria-label="${esc(groups[g][0][1])} pages" class="no-print px-lg pt-lg lg:px-3xl lg:pt-2xl -mb-sm lg:-mb-lg">
  <div class="inline-flex max-w-full overflow-x-auto gap-xs bg-surface-container rounded-full p-xs">${links.join("")}</div>
</nav>
`;
}

function shell(active, focus = false) {
  const sidebar = `<div class="lg:flex min-h-screen">
  <aside class="hidden lg:flex fixed z-10 inset-y-0 left-0 w-[var(--sidebar-w)] bg-sidebar text-on-sidebar flex-col justify-between p-xl rail:px-sm overflow-y-auto overflow-x-hidden transition-[width] duration-200 ease-out">
    <div class="flex flex-col gap-2xl rail:gap-xl">
      <div class="flex items-start justify-between gap-sm rail:flex-col rail:items-center">
        <a href="/today" class="flex flex-col gap-xs px-sm rail:px-0 min-w-0" title="Today">
          <span class="inline-flex items-center gap-sm"><span class="material-symbols-outlined text-[20px]" aria-hidden="true">spa</span>
          <span class="font-label text-label-md uppercase tracking-widest text-on-sidebar/70 rail:hidden" x-text="$store.me.businessName || 'SeneSuite'">SeneSuite</span></span>
          <span class="font-headline text-headline-lg rail:sr-only">SeneServe</span>
        </a>
        <div class="flex items-center gap-xs shrink-0 rail:flex-col">
        <button type="button" @click="$store.ui.toggleTheme()" :aria-pressed="$store.ui.dark.toString()"
                :title="$store.ui.dark ? 'Switch to light mode' : 'Switch to dark mode'" :aria-label="$store.ui.dark ? 'Switch to light mode' : 'Switch to dark mode'"
                class="w-10 h-10 rounded-full text-on-sidebar/80 hover:bg-on-sidebar/10 hover:text-on-sidebar flex items-center justify-center focus-visible:outline-2 focus-visible:outline-on-sidebar">
          <span class="material-symbols-outlined text-[22px]" aria-hidden="true" x-text="$store.ui.dark ? 'light_mode' : 'dark_mode'">dark_mode</span>
        </button>
        <button type="button" @click="$store.ui.toggleSidebar()" :aria-expanded="(!$store.ui.sidebarClosed).toString()"
                :title="$store.ui.sidebarClosed ? 'Open the menu' : 'Fold the menu away'" :aria-label="$store.ui.sidebarClosed ? 'Open the menu' : 'Fold the menu away'"
                class="w-10 h-10 rounded-full text-on-sidebar/80 hover:bg-on-sidebar/10 hover:text-on-sidebar flex items-center justify-center focus-visible:outline-2 focus-visible:outline-on-sidebar">
          <span class="material-symbols-outlined text-[22px]" aria-hidden="true" x-text="$store.ui.sidebarClosed ? 'left_panel_open' : 'left_panel_close'">left_panel_close</span>
        </button>
        </div>
      </div>
      <nav aria-label="Primary navigation" class="flex flex-col gap-xs">
        ${primary.map((i) => sideLink(i, active, true)).join("\n        ")}
        <div class="pt-lg pb-xs px-lg rail:px-0 rail:pt-sm rail:pb-sm"><span class="font-label text-label-md text-on-sidebar/60 uppercase tracking-wider rail:sr-only">Grow</span><span class="hidden rail:block border-t border-on-sidebar/15" aria-hidden="true"></span></div>
        ${grow.map((i) => sideLink(i, active, true)).join("\n        ")}
        <div class="pt-sm pb-xs px-lg rail:px-0" aria-hidden="true"><span class="block border-t border-on-sidebar/15"></span></div>
        ${sideLink(settingsItem, active, true)}
      </nav>
    </div>
    <div class="flex flex-col gap-lg pt-2xl">
      <div class="px-sm flex flex-col gap-xs rail:hidden">
        <span class="material-symbols-outlined text-[18px] text-on-sidebar/60" aria-hidden="true">eco</span>
        <p class="font-display italic text-body-sm text-on-sidebar/75 text-pretty">Warm service builds lasting beauty</p>
      </div>
      <a href="/settings" title="Settings" class="pt-lg border-t border-on-sidebar/15 flex items-center gap-md px-sm rail:px-0 rail:justify-center">
        <span class="w-10 h-10 rounded-full bg-on-sidebar/15 border border-on-sidebar/30 flex items-center justify-center font-title text-title-md shrink-0 overflow-hidden">
          <img x-show="$store.me.photo" :src="$store.me.photo" alt="" class="w-full h-full object-cover">
          <span x-show="!$store.me.photo" x-text="$store.me.initials"></span>
        </span>
        <span class="flex flex-col min-w-0 rail:hidden">
          <span class="font-title text-title-md truncate" x-text="$store.me.name"></span>
          <span class="font-body text-body-sm text-on-sidebar/70 text-pretty break-words" x-text="$store.me.businessName || $store.me.email"></span>
        </span>
      </a>
    </div>
  </aside>
  <div class="flex-1 min-w-0 lg:pl-[var(--sidebar-w)] transition-[padding] duration-200 ease-out ${focus ? "pb-[calc(96px+env(safe-area-inset-bottom))]" : "pb-[calc(120px+env(safe-area-inset-bottom))]"} lg:pb-0">`;
  const end = focus ? `  </div>
</div>` : `  </div>
  <nav aria-label="Primary navigation" class="lg:hidden fixed bottom-0 inset-x-0 z-20 bg-surface-container-lowest border-t border-outline-variant pb-[env(safe-area-inset-bottom)]">
    <div class="max-w-[448px] mx-auto grid grid-cols-5 py-xs">
      ${primary.map((i) => tab(i, i.key === active)).join("\n      ")}
      ${tab({ key: "more", label: "More", icon: "more_horiz" }, ["more", "goals", "money", "settings"].includes(active))}
    </div>
  </nav>
</div>`;
  return [sidebar, end];
}

// --- build ---
rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, "css"), { recursive: true });
mkdirSync(join(dist, "js"), { recursive: true });

const layout = readFileSync(join(root, "src/layout.html"), "utf8");
const pagesDir = join(root, "src/pages");
for (const file of readdirSync(pagesDir).filter((f) => f.endsWith(".html"))) {
  const src = readFileSync(join(pagesDir, file), "utf8");
  const m = src.match(/^<!--meta\s+(\{[\s\S]*?\})\s*-->\s*/);
  if (!m) throw new Error(`${file} needs a <!--meta {...} --> line at the top`);
  const meta = JSON.parse(m[1]);
  // <!--#include list-tools--> pulls in src/partials/list-tools.html.
  const body = src.slice(m[0].length).replace(/<!--#include ([\w-]+)-->/g, (_, name) => readFileSync(join(root, "src/partials", `${name}.html`), "utf8"));
  const page = file.replace(/\.html$/, "");
  const nav = meta.nav ?? page;
  const [start, end] = meta.bare ? ["", ""] : shell(groupOf(nav) ?? nav, !!meta.focus);
  const tabs = meta.bare ? "" : groupTabs(page);
  const html = layout
    .replaceAll("{{title}}", esc(meta.title))
    .replaceAll("{{version}}", version)
    .replace("{{shell_start}}", start)
    .replace("{{shell_end}}", end)
    .replace("{{content}}", tabs + body);
  writeFileSync(join(dist, file), html);
  if (file === "today.html") writeFileSync(join(dist, "index.html"), html);
}

if (existsSync(join(root, "static"))) cpSync(join(root, "static"), dist, { recursive: true });
cpSync(join(root, "node_modules/alpinejs/dist/cdn.min.js"), join(dist, "js/alpine.min.js"));

execFileSync(
  join(root, "node_modules/.bin/tailwindcss"),
  ["-i", join(root, "src/styles/app.css"), "-o", join(dist, "css/app.css"), "--minify"],
  { stdio: "inherit" },
);
console.log("Built dist/");
