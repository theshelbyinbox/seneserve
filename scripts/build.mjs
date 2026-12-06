// Builds dist/: wraps each page in the shared layout, compiles Tailwind, copies static files.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, cpSync, rmSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const dist = join(root, "dist");
const version = Date.now().toString(36);

const primary = [
  { key: "today", label: "Today", icon: "home" },
  { key: "customers", label: "Customers", icon: "group" },
  { key: "orders", label: "Orders", icon: "receipt_long" },
  { key: "follow-ups", label: "Follow-Ups", icon: "chat_bubble_outline" },
];
export const more = [
  { key: "goals", label: "Goals", icon: "trending_up" },
  { key: "money", label: "Money", icon: "savings" },
  { key: "front-load", label: "Front-Load Day", icon: "local_florist" },
  { key: "club", label: "30% Club", icon: "favorite" },
  { key: "gifts", label: "Gifts & Boxes", icon: "featured_seasonal_and_gifts" },
  { key: "win-back", label: "Win-Back", icon: "waving_hand" },
  { key: "senegence", label: "SeneGence Orders", icon: "content_paste" },
  { key: "catalog", label: "Product Catalog", icon: "inventory_2" },
  { key: "square", label: "Square Sync", icon: "sync" },
  { key: "settings", label: "Settings", icon: "settings" },
];
const moreKeys = new Set(["more", ...more.map((m) => m.key)]);

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

function sideLink(item, active, big) {
  const on = item.key === active;
  const text = big ? "text-label-lg" : "text-label-md";
  const cls = on
    ? "bg-on-primary/15 text-on-primary"
    : "text-on-primary/80 hover:bg-on-primary/10 hover:text-on-primary";
  return `<a href="/${item.key}"${on ? ' aria-current="page"' : ""} class="${cls} rounded-xl px-lg py-sm flex items-center gap-md">
        <span class="material-symbols-outlined text-[20px]${on ? " icon-filled" : ""}" aria-hidden="true">${item.icon}</span>
        <span class="font-label ${text}">${esc(item.label)}</span></a>`;
}

function tab(item, on) {
  return `<a href="/${item.key}"${on ? ' aria-current="page"' : ""} class="py-sm flex flex-col items-center justify-center gap-xs ${on ? "text-primary" : "text-on-surface-variant hover:text-on-surface"}">
      <span class="${on ? "bg-secondary-container " : ""}rounded-full px-md py-xs flex items-center justify-center"><span class="material-symbols-outlined text-[20px]${on ? " icon-filled" : ""}" aria-hidden="true">${item.icon}</span></span>
      <span class="font-label text-label-md">${esc(item.label)}</span></a>`;
}

/** focus: a step-by-step flow like New Order, where the tab bar would only crowd her. */
function shell(active, focus = false) {
  const sidebar = `<div class="lg:flex min-h-screen">
  <aside class="hidden lg:flex fixed inset-y-0 left-0 w-64 bg-primary text-on-primary flex-col justify-between p-xl overflow-y-auto">
    <div class="flex flex-col gap-2xl">
      <a href="/today" class="flex flex-col gap-xs px-sm">
        <span class="inline-flex items-center gap-sm"><span class="material-symbols-outlined text-[20px]" aria-hidden="true">spa</span>
        <span class="font-label text-label-md uppercase tracking-widest text-on-primary/70" x-text="$store.me.businessName || 'SeneSuite'">SeneSuite</span></span>
        <span class="font-headline text-headline-lg">SeneServe</span>
      </a>
      <nav aria-label="Primary navigation" class="flex flex-col gap-xs">
        ${primary.map((i) => sideLink(i, active, true)).join("\n        ")}
        <div class="pt-lg pb-xs px-lg"><span class="font-label text-label-md text-on-primary/60 uppercase tracking-wider">More</span></div>
        ${more.map((i) => sideLink(i, active, false)).join("\n        ")}
      </nav>
    </div>
    <div class="flex flex-col gap-lg pt-2xl">
      <div class="px-sm flex flex-col gap-xs">
        <span class="material-symbols-outlined text-[18px] text-on-primary/60" aria-hidden="true">eco</span>
        <p class="font-display italic text-body-sm text-on-primary/75 text-pretty">Warm service builds lasting beauty</p>
      </div>
      <a href="/settings" class="pt-lg border-t border-on-primary/15 flex items-center gap-md px-sm">
        <span class="w-10 h-10 rounded-full bg-on-primary/15 border border-on-primary/30 flex items-center justify-center font-title text-title-md shrink-0 overflow-hidden">
          <img x-show="$store.me.photo" :src="$store.me.photo" alt="" class="w-full h-full object-cover">
          <span x-show="!$store.me.photo" x-text="$store.me.initials"></span>
        </span>
        <span class="flex flex-col min-w-0">
          <span class="font-title text-title-md truncate" x-text="$store.me.name"></span>
          <span class="font-body text-body-sm text-on-primary/70 text-pretty break-words" x-text="$store.me.businessName || $store.me.email"></span>
        </span>
      </a>
    </div>
  </aside>
  <div class="flex-1 min-w-0 lg:pl-64 ${focus ? "pb-[calc(96px+env(safe-area-inset-bottom))]" : "pb-[calc(120px+env(safe-area-inset-bottom))]"} lg:pb-0">`;
  const end = focus ? `  </div>
</div>` : `  </div>
  <nav aria-label="Primary navigation" class="lg:hidden fixed bottom-0 inset-x-0 z-20 bg-surface-container-lowest border-t border-outline-variant pb-[env(safe-area-inset-bottom)]">
    <div class="max-w-[448px] mx-auto grid grid-cols-5 py-xs">
      ${primary.map((i) => tab(i, i.key === active)).join("\n      ")}
      ${tab({ key: "more", label: "More", icon: "more_horiz" }, moreKeys.has(active))}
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
  const body = src.slice(m[0].length);
  const [start, end] = meta.bare ? ["", ""] : shell(meta.nav ?? file.replace(/\.html$/, ""), !!meta.focus);
  const html = layout
    .replaceAll("{{title}}", esc(meta.title))
    .replaceAll("{{version}}", version)
    .replace("{{shell_start}}", start)
    .replace("{{shell_end}}", end)
    .replace("{{content}}", body);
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
