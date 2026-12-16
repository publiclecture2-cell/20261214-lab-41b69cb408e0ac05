export const adminHeaders = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex",
  "Content-Security-Policy": "default-src 'self'; style-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'"
};
const assetNames = new Set(["index.html","editor.js","editor.css","original.json"]);
const keyPattern = /^(?:seed-[1-4]\.png|(?:photo|export)-[a-f0-9]{64}\.(?:png|jpg|webp))$/;
const color = /^#[\da-f]{6}$/i;
const sizeLimit = 8_000_000;
const fail = (status, error) => Response.json({error}, {status, headers:adminHeaders});

function number(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function validLayer(layer) {
  if (!layer || typeof layer.id !== "string" || layer.id.length > 60
      || !number(layer.x,0,1080) || !number(layer.y,0,1350)
      || !number(layer.w,1,1080-layer.x) || !number(layer.h,0,1350-layer.y)) return false;
  if (layer.kind === "image") return keyPattern.test(layer.image) && layer.h > 0;
  return layer.kind === "text" && typeof layer.text === "string" && layer.text.length <= 1200
    && number(layer.size,12,180) && color.test(layer.color) && [400,700].includes(layer.weight)
    && ["left","center","right"].includes(layer.align) && ["paper","sans","serif"].includes(layer.font);
}

function validProject(project) {
  return project && typeof project.title === "string" && project.title.length <= 300
    && typeof project.url === "string" && project.url.length <= 1800
    && (!project.url || /^https?:\/\/[^\s]+$/i.test(project.url))
    && Array.isArray(project.cards) && project.cards.length === 4
    && project.cards.every(card => card && color.test(card.background)
      && (card.image === null || keyPattern.test(card.image))
      && Array.isArray(card.layers) && card.layers.length <= 30
      && card.layers.every(validLayer) && new Set(card.layers.map(layer=>layer.id)).size === card.layers.length);
}

function mediaFormat(bytes) {
  if (bytes.length >= 24 && [137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v)) return ["png","image/png"];
  if (bytes.length >= 12 && bytes[0]===255 && bytes[1]===216 && bytes[2]===255) return ["jpg","image/jpeg"];
  const prefix = String.fromCharCode(...bytes.slice(0,12));
  if (prefix.startsWith("RIFF") && prefix.endsWith("WEBP")) return ["webp","image/webp"];
  return null;
}

async function upload(request, bucket, exporting) {
  if (Number(request.headers.get("Content-Length")) > sizeLimit) return fail(413,"이미지가 너무 큽니다.");
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > sizeLimit) return fail(413,"이미지가 너무 큽니다.");
  const format = mediaFormat(bytes);
  if (!format || request.headers.get("Content-Type") !== format[1] || (exporting && format[0] !== "png")) {
    return fail(415,"이미지 형식을 확인해 주세요.");
  }
  if (exporting) {
    const view = new DataView(bytes.buffer);
    if (view.getUint32(16) !== 1080 || view.getUint32(20) !== 1350) return fail(400,"PNG 크기가 올바르지 않습니다.");
  }
  const digest = await crypto.subtle.digest("SHA-256",bytes);
  const hash = [...new Uint8Array(digest)].map(b=>b.toString(16).padStart(2,"0")).join("");
  const key = (exporting ? "export-" : "photo-") + hash + "." + format[0];
  await bucket.put(key,bytes,{httpMetadata:{contentType:format[1]}});
  return Response.json({key},{status:201,headers:adminHeaders});
}

export async function cardsAdmin(request,env,url) {
  const path=url.pathname;
  if (!["GET","HEAD"].includes(request.method) &&
      (request.headers.get("Origin") !== url.origin || request.headers.get("Sec-Fetch-Site") === "cross-site")) {
    return fail(403,"요청 출처를 확인해 주세요.");
  }
  if (path === "/admin/api/project") {
    if (request.method === "GET") {
      const row = await env.DB.prepare("SELECT document FROM card_projects WHERE id = 1").first();
      return Response.json({project:row ? JSON.parse(row.document) : null},{headers:adminHeaders});
    }
    if (request.method === "POST") {
      const body = await request.text();
      if (body.length > 450_000) return fail(413,"저장할 내용이 너무 큽니다.");
      let document;
      try {document=JSON.parse(body);} catch {return fail(400,"카드 형식이 올바르지 않습니다.");}
      if (!validProject(document)) return fail(400,"카드 항목을 확인해 주세요.");
      await env.DB.prepare("INSERT INTO card_projects(id, document) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET document=excluded.document")
        .bind(body).run();
      return Response.json({saved:true},{headers:adminHeaders});
    }
    if (request.method === "DELETE") {
      await env.DB.prepare("DELETE FROM card_projects WHERE id=1").run();
      return Response.json({deleted:true},{headers:adminHeaders});
    }
  }
  if (request.method === "POST" && ["/admin/api/media","/admin/api/exports"].includes(path)) {
    return upload(request,env.MEDIA,path.endsWith("/exports"));
  }
  if (request.method === "GET" && path.startsWith("/admin/api/media/")) {
    const key=path.slice("/admin/api/media/".length);
    if (!keyPattern.test(key)) return fail(404,"이미지가 없습니다.");
    const object=await env.MEDIA.get(key);
    if (!object) return fail(404,"이미지가 없습니다.");
    const headers=new Headers(adminHeaders);
    object.writeHttpMetadata(headers);
    return new Response(object.body,{headers});
  }
  const asset = path === "/admin" || path === "/admin/" ? "index.html" : path.slice("/admin/".length);
  if (request.method === "GET" && assetNames.has(asset)) {
    const response=await env.ASSETS.fetch(new Request(new URL("/admin/"+asset,url)));
    const headers=new Headers(response.headers);
    for (const [key,value] of Object.entries(adminHeaders)) headers.set(key,value);
    return new Response(response.body,{headers,status:response.status});
  }
  return fail(404,"페이지가 없습니다.");
}
