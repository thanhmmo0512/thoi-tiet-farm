/* Măng Đỏ FarmStay: máy chủ gửi thông báo đẩy (Cloudflare Worker).
   Dán toàn bộ file này vào Cloudflare → Workers → mangdo-thongbao → Edit code → Deploy.
   Cần 1 khóa bí mật: Settings → Variables and Secrets → VAPID_JWK (app tạo cho chủ farm).
   Máy chủ không giữ chìa khóa dữ liệu nào: nó đọc Firestore bằng chính phiên đăng nhập của người gửi,
   nên quy tắc bảo mật Firestore vẫn áp dụng y như trong app. */
const PROJECT = "so-vuon-chanh-day";
const APP_ORIGIN = "https://thanhmmo0512.github.io";
const APP_URL = "https://thanhmmo0512.github.io/thoi-tiet-farm/";
const FS = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const FRESH_MS = 5 * 60 * 1000;
// only real push services (Google/Chrome, Apple, Mozilla, Microsoft) may be called
const PUSH_HOSTS = ["fcm.googleapis.com", "push.apple.com", "push.services.mozilla.com", "notify.windows.com"];

export default {
  async fetch(req, env){
    const cors = {"Access-Control-Allow-Origin":APP_ORIGIN, "Access-Control-Allow-Methods":"GET,POST,OPTIONS", "Access-Control-Allow-Headers":"content-type", "Access-Control-Max-Age":"86400", "Vary":"Origin"};
    const json = (o, status = 200) => new Response(JSON.stringify(o), {status, headers:{...cors, "content-type":"application/json; charset=utf-8"}});
    if (req.method === "OPTIONS") return new Response(null, {status:204, headers:cors});
    const url = new URL(req.url);
    try {
      if (url.pathname === "/health"){ let k = null; try { k = await vapidKey(env); } catch(e){} return json({ok:true, version:1, hasKey:!!k, publicKey:k ? k.pub : null}); }
      if (url.pathname === "/push" && req.method === "POST") return json(await handlePush(await req.json(), env));
      return new Response("Măng Đỏ FarmStay: máy chủ thông báo đang chạy.", {headers:{...cors, "content-type":"text/plain; charset=utf-8"}});
    } catch(e){ return json({ok:false, error:String((e && e.message) || e)}, (e && e.status) || 500); }
  },
};

const fail = (status, message) => Object.assign(new Error(message), {status});

/* ---------- who is asking, and who should hear about it ---------- */
async function handlePush(body, env){
  const {idToken, task, ev} = body || {};
  if (!idToken || typeof idToken !== "string") throw fail(401, "Thiếu phiên đăng nhập.");
  const uid = tokenUid(idToken);
  // reading the caller's own record with their token proves the token is real (Firestore checks it)
  const me = await fsGet(`nguoidung/${uid}`, idToken);
  if (!me || me.active === false) throw fail(403, "Tài khoản không hoạt động.");
  const who = me.name || "Một người";
  let to = [], note;
  if (ev === "test"){
    to = [uid];
    note = {title:"Măng Đỏ FarmStay", body:"Thông báo thử: điện thoại này đã nhận được thông báo.", tag:"test"};
  } else {
    if (!task || typeof task !== "string" || !/^[\w-]{1,64}$/.test(task)) throw fail(400, "Thiếu mã việc.");
    const t = await fsGet(`giaoviec/${task}`, idToken);
    if (!t) throw fail(404, "Không thấy việc này.");
    const fresh = ms => Math.abs(Date.now() - Number(ms || 0)) < FRESH_MS;
    const mustBeMe = (field, at) => { if (t[field] !== uid || !fresh(at)) throw fail(403, "Chỉ người vừa thao tác mới gửi được thông báo này."); };
    if (ev === "giao"){
      mustBeMe("createdBy", t.createdAt);
      if (t.toKind === "nguoi") to = [t.toId];
      else if (t.toKind === "bophan") to = (await fsQuery("nguoidung", "bophan", "EQUAL", t.toId, idToken)).filter(a => a.active !== false && a.tpl !== "doitac").map(a => a.__id);
      note = {title:`${t.urgent ? "⚡ VIỆC GẤP" : "Việc mới"}: ${t.title}`,
        body:`${who} giao${t.toKind === "bophan" ? ` cho bộ phận ${t.toId}` : " cho bạn"}${t.due ? `, hạn ${vnDate(t.due)}` : ""}. Bấm để xem và nhận việc.`, tag:`tk-${task}`};
    } else if (ev === "nhan" || ev === "tiendo" || ev === "xong"){
      mustBeMe("updatedBy", t.updatedAt);
      to = [t.createdBy];
      const L = Array.isArray(t.log) && t.log.length ? t.log[t.log.length - 1] : null;
      if (ev === "nhan") note = {title:`${who} đã nhận việc`, body:t.title};
      else if (ev === "xong") note = {title:`✅ ${who} đã hoàn thành`, body:`${t.title}${t.doneNote ? `: ${t.doneNote}` : ""}`};
      else note = {title:`${who} báo tiến độ`, body:`${t.title}: ${L && L.paused ? "tạm dừng" : `${L ? L.pct : t.progress || 0}%`}${L && L.eta ? `, dự kiến xong ${vnEta(L.eta)}` : ""}${L && L.note ? `. ${L.note}` : ""}`};
      note.tag = `tk-${task}-sep`;
    } else if (ev === "lamlai"){
      mustBeMe("updatedBy", t.updatedAt);
      to = [t.acceptedBy];
      note = {title:"Việc cần làm lại", body:`${t.title}${t.redoNote ? `: ${t.redoNote}` : ""}`, tag:`tk-${task}`};
    } else throw fail(400, "Loại thông báo không hợp lệ.");
  }
  to = [...new Set(to.filter(x => typeof x === "string" && x && (ev === "test" || x !== uid)))].slice(0, 30);
  if (!to.length) return {ok:true, people:0, devices:0, sent:0};
  const subs = await fsQuery("thietbi", "uid", "IN", to, idToken);
  if (!subs.length) return {ok:true, people:to.length, devices:0, sent:0};
  const key = await vapidKey(env);
  const payload = JSON.stringify({title:clip(note.title, 120), body:clip(note.body, 300), tag:note.tag, url:APP_URL + "#viec"});
  let sent = 0; const gone = [], errors = [];
  await Promise.all(subs.map(async s => {
    try {
      const sub = typeof s.sub === "string" ? JSON.parse(s.sub) : s.sub;
      const r = await sendPush(sub, payload, key);
      if (r.ok) sent++;
      else if (r.status === 404 || r.status === 410) gone.push(s.__id);
      else errors.push(`${r.status} ${(await r.text()).slice(0, 120)}`);
    } catch(e){ errors.push(String(e.message || e)); }
  }));
  return {ok:true, people:to.length, devices:subs.length, sent, gone, errors};
}
const clip = (s, n) => (s = String(s || "")).length > n ? s.slice(0, n - 1) + "…" : s;
const vnDate = d => (d || "").length >= 10 ? `${d.slice(8, 10)}/${d.slice(5, 7)}` : d;
const vnEta = d => d ? `${d.length > 10 ? d.slice(11, 16) + " " : ""}${vnDate(d)}` : "";

/* ---------- Firestore REST, as the signed-in caller (security rules apply) ---------- */
function tokenUid(tok){
  const p = tok.split(".")[1];
  if (!p) throw fail(401, "Phiên đăng nhập không hợp lệ.");
  let c; try { c = JSON.parse(new TextDecoder().decode(b64d(p))); } catch(e){ throw fail(401, "Phiên đăng nhập không hợp lệ."); }
  const uid = c.user_id || c.sub;
  if (!uid || c.aud !== PROJECT) throw fail(401, "Phiên đăng nhập không thuộc dự án này.");
  return uid;
}
async function fsGet(path, tok){
  const r = await fetch(`${FS}/${path}`, {headers:{Authorization:`Bearer ${tok}`}});
  if (r.status === 404) return null;
  if (r.status === 401 || r.status === 403) throw fail(403, "Không có quyền đọc dữ liệu (phiên hết hạn hoặc sai quyền).");
  if (!r.ok) throw fail(502, `Firestore lỗi ${r.status}`);
  return decDoc(await r.json());
}
async function fsQuery(col, field, op, value, tok){
  const v = op === "IN" ? {arrayValue:{values:value.map(enc)}} : enc(value);
  const r = await fetch(`${FS}:runQuery`, {method:"POST", headers:{Authorization:`Bearer ${tok}`, "content-type":"application/json"},
    body:JSON.stringify({structuredQuery:{from:[{collectionId:col}], where:{fieldFilter:{field:{fieldPath:field}, op, value:v}}, limit:200}})});
  if (r.status === 401 || r.status === 403) throw fail(403, "Không có quyền đọc dữ liệu.");
  if (!r.ok) throw fail(502, `Firestore lỗi ${r.status}`);
  return (await r.json()).filter(x => x.document).map(x => decDoc(x.document));
}
const enc = v => typeof v === "number" ? {integerValue:String(v)} : typeof v === "boolean" ? {booleanValue:v} : {stringValue:String(v)};
function dec(v){
  if (!v) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("timestampValue" in v) return v.timestampValue;
  if ("mapValue" in v) return decFields(v.mapValue.fields || {});
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(dec);
  return null;
}
const decFields = f => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, dec(v)]));
const decDoc = d => ({...decFields(d.fields || {}), __id:d.name.split("/").pop()});

/* ---------- Web Push: VAPID (RFC 8292) + aes128gcm payload encryption (RFC 8291) ---------- */
const te = new TextEncoder();
function b64d(s){ s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; const b = atob(s); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; }
function b64e(u){ u = new Uint8Array(u); let s = ""; for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
const cat = (...a) => { const n = a.reduce((x, y) => x + y.length, 0), o = new Uint8Array(n); let i = 0; for (const x of a){ o.set(x, i); i += x.length; } return o; };
let keyCache = null;
async function vapidKey(env){
  const raw = env && env.VAPID_JWK;
  if (!raw) throw fail(503, "Máy chủ chưa có khóa VAPID_JWK.");
  if (keyCache && keyCache.raw === raw) return keyCache;
  const j = JSON.parse(raw);
  const priv = await crypto.subtle.importKey("jwk", {kty:"EC", crv:"P-256", x:j.x, y:j.y, d:j.d, ext:true}, {name:"ECDSA", namedCurve:"P-256"}, false, ["sign"]);
  keyCache = {raw, priv, pub:b64e(cat(new Uint8Array([4]), b64d(j.x), b64d(j.y)))};
  return keyCache;
}
async function vapidAuth(endpoint, key){
  const aud = new URL(endpoint).origin;
  const h = b64e(te.encode(JSON.stringify({typ:"JWT", alg:"ES256"})));
  const p = b64e(te.encode(JSON.stringify({aud, exp:Math.floor(Date.now() / 1000) + 12 * 3600, sub:APP_URL})));
  const sig = await crypto.subtle.sign({name:"ECDSA", hash:"SHA-256"}, key.priv, te.encode(`${h}.${p}`));
  return `vapid t=${h}.${p}.${b64e(sig)}, k=${key.pub}`;
}
async function hkdf(salt, ikm, info, len){
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({name:"HKDF", hash:"SHA-256", salt, info}, k, len * 8));
}
async function encryptPayload(sub, text){
  const uaPub = b64d(sub.keys.p256dh), auth = b64d(sub.keys.auth);
  const eph = await crypto.subtle.generateKey({name:"ECDH", namedCurve:"P-256"}, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, {name:"ECDH", namedCurve:"P-256"}, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({name:"ECDH", public:uaKey}, eph.privateKey, 256));
  const ikm = await hkdf(auth, shared, cat(te.encode("WebPush: info\0"), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM", iv:nonce}, aes, cat(te.encode(text), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // record size 4096
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}
async function sendPush(sub, text, key){
  if (!sub || !sub.endpoint || !sub.keys) throw new Error("Đăng ký thông báo hỏng.");
  const u = new URL(sub.endpoint);
  if (u.protocol !== "https:" || !PUSH_HOSTS.some(h => u.hostname === h || u.hostname.endsWith("." + h))) throw new Error("Địa chỉ nhận thông báo không hợp lệ.");
  return fetch(sub.endpoint, {method:"POST", body:await encryptPayload(sub, text), headers:{
    Authorization:await vapidAuth(sub.endpoint, key), TTL:"86400", Urgency:"high",
    "Content-Encoding":"aes128gcm", "Content-Type":"application/octet-stream"}});
}
