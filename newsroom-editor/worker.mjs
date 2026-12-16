import { cardsAdmin, adminHeaders } from "./cards.mjs";
import defaults from "./article-fields.json";

const slug = "samsung-modexus";
const articlePath = "/articles/samsung-modexus.html";
const pages = new Set(["/", "/index.html", articlePath]);
const noStore = {"Cache-Control": "private, no-store"};
const escape = value => value.replace(/[&<>"']/g, char => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
})[char]);

async function authorized(request, password) {
  const match = /^Basic ([A-Za-z0-9+/=]{1,512})$/i.exec(request.headers.get("Authorization") || "");
  if (!password || !match) return false;
  try {
    const encoder = new TextEncoder();
    const digest = value => crypto.subtle.digest("SHA-256", encoder.encode(value));
    return crypto.subtle.timingSafeEqual(await digest(atob(match[1])), await digest("editor:" + password));
  } catch {
    return false;
  }
}

async function readEdits(db) {
  const row = await db.prepare("SELECT fields, revision FROM article_edits WHERE slug = ?").bind(slug).first();
  return row ? {fields: JSON.parse(row.fields), revision: row.revision} : {fields: {}, revision: 0};
}

function render({fields, revision}, notice = "") {
  const inputs = Object.entries(defaults).map(([key, original]) => {
    const [kind, section, paragraph] = key.split("-");
    const labels = {title:"기사 제목", lead:"첫 문단", heading:`꼭지 ${section} 소제목`, body:`꼭지 ${section} · 문단 ${paragraph}`};
    const value = escape(fields[key] ?? original);
    const control = ["lead", "body"].includes(kind)
      ? `<textarea rows="5" name="${key}" maxlength="4000" required>${value}</textarea>`
      : `<input name="${key}" value="${value}" maxlength="250" required>`;
    return `<label>${labels[kind]}${control}</label>`;
  }).join("");
  return new Response(`<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>기사 편집 · 동네일보</title>
<style>
:root{color-scheme:dark} body{background:#0b0d10;color:#f3f5f7;font:1rem/1.6 system-ui;margin:0}
main{width:min(46rem,calc(100% - 2rem));margin:2rem auto} a,[role=status]{color:#a9e9f5}
label{display:grid;gap:.3rem;margin:1rem 0;font-weight:700}
input,textarea{box-sizing:border-box;width:100%;font:400 1rem/1.6 system-ui;padding:.55rem;background:#131820;color:inherit;border:1px solid #677183;border-radius:.25rem}
textarea{resize:vertical}.toolbar{position:sticky;bottom:0;background:#0b0d10;padding:.75rem 0}
button{font:inherit;background:#a9e9f5;color:#0b0d10;border:0;border-radius:.25rem;padding:.55rem 1rem;cursor:pointer}
</style></head><body><main><a href="/">동네일보 홈</a> · <a href="${articlePath}">공개 기사 보기</a>
<p><a href="/admin">카드뉴스 관리자</a></p><h1>기사 편집</h1><p>저장하면 공개 기사에 반영됩니다.</p>
${notice ? `<p role="status">${escape(notice)}</p>` : ""}
<form action="/edit" method="post"><input type="hidden" name="revision" value="${revision}">
${inputs}<div class="toolbar"><button type="submit">변경 사항 저장</button></div></form>
</main></body></html>`, {headers:{
    ...noStore, "Content-Type":"text/html; charset=utf-8", "X-Robots-Tag":"noindex",
    "Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
  }});
}

async function edit(request, env, url) {
  if (!await authorized(request, env.EDITOR_PASSWORD)) {
    return new Response("편집 계정으로 로그인해 주세요.", {
      status:401, headers:{...noStore, "WWW-Authenticate":'Basic realm="Dongne Ilbo Editor"'}
    });
  }
  if (request.method === "GET") {
    return render(await readEdits(env.DB), url.searchParams.has("saved") ? "저장했습니다. 공개 기사에 반영되었습니다." : "");
  }
  if (request.method !== "POST") return new Response(null, {status:405, headers:{Allow:"GET, POST"}});
  if (request.headers.get("Origin") !== url.origin) return new Response(null, {status:403});
  if (!request.headers.get("Content-Type")?.startsWith("application/x-www-form-urlencoded")) return new Response(null, {status:415});
  if (Number(request.headers.get("Content-Length")) > 300000) return new Response(null, {status:413});
  const form = await request.formData();
  const revision = Number(form.get("revision"));
  if (!Number.isSafeInteger(revision) || revision < 0) return new Response(null, {status:400});
  const fields = {};
  for (const key of Object.keys(defaults)) {
    const value = form.get(key);
    const max = key === "lead" || key.startsWith("body-") ? 4000 : 250;
    if (typeof value !== "string" || !value.trim() || value.length > max) {
      return render(await readEdits(env.DB), "입력값을 확인해 주세요. 제목과 소제목은 250자, 문단은 4000자까지 입력할 수 있습니다.");
    }
    if (value.trim() !== defaults[key]) fields[key] = value.trim();
  }
  const db = env.DB;
  const json = JSON.stringify(fields);
  const statement = revision === 0
    ? db.prepare("INSERT INTO article_edits (slug, fields, revision) VALUES (?, ?, 1) ON CONFLICT(slug) DO NOTHING").bind(slug, json)
    : db.prepare("UPDATE article_edits SET fields = ?, revision = revision+1 WHERE slug = ? AND revision = ?").bind(json, slug, revision);
  const result = await statement.run();
  if (result.meta.changes !== 1) return render(await readEdits(db), "다른 편집이 먼저 저장됐습니다. 최신 본문을 확인해 주세요.");
  return new Response(null, {status:303, headers:{...noStore, Location:"/edit?saved=1"}});
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
      if (!await authorized(request, env.EDITOR_PASSWORD)) {
        return new Response("관리자 계정으로 로그인해 주세요.", {
          status:401, headers:{...adminHeaders, "WWW-Authenticate":'Basic realm="Dongne Ilbo Editor"'}
        });
      }
      return cardsAdmin(request, env, url);
    }
    if (url.pathname === "/edit") return edit(request, env, url);
    if (!pages.has(url.pathname)) return env.ASSETS.fetch(request);
    const asset = url.pathname === "/" ? new Request(new URL("/index.html", url), request) : request;
    const original = await env.ASSETS.fetch(asset);
    if (!original.ok) return original;
    const saved = await readEdits(env.DB);
    const fields = Object.fromEntries(Object.entries(saved.fields).filter(([key, value]) => value !== defaults[key]));
    if (!Object.keys(fields).length) return original;
    const headers = new Headers(original.headers);
    headers.set("Cache-Control", "no-store");
    headers.delete("Content-Length");
    headers.delete("ETag");
    return new HTMLRewriter().on("[data-field]", {
      element(node) {
        const key = node.getAttribute("data-field");
        if (Object.hasOwn(fields, key)) node.setInnerContent(fields[key]);
      }
    }).on("title", {
      element(node) {
        if (url.pathname === articlePath && fields.title) node.setInnerContent(fields.title + " · 동네일보");
      }
    }).transform(new Response(original.body, {status:original.status, headers}));
  }
};
