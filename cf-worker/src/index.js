// Local Story Hub — AI backend proxy (Cloudflare Workers)
//
// Replaces the old pattern of calling OpenRouter directly from the browser with an
// OPENROUTER_CONFIG.apiKey embedded in client-side JS (see git history of
// docs/02-design/01-prototypes/prototype-v2/ai-assist-config.js) — the key never
// reaches the browser now; it lives only as a Worker secret (OPENROUTER_API_KEY).
//
// Every request must carry a valid Firebase Auth ID token (Authorization: Bearer <token>)
// for project FIREBASE_PROJECT_ID. Verified here with the Web Crypto API (no Admin SDK —
// that's Node-only and unavailable on Workers). One action (summarize-pending) additionally
// requires role=teacher, checked via a Firestore REST self-read using the caller's own ID
// token (already permitted by LSH/firestore.rules: users/{uid} read allowed for the owner).
//
// Also hosts /upload-image + /image/<key> + /ai/enhance-image (BL-001 — community image storage in
// R2 or Firestore, see the block above `putImage`), /notify/new-account (BL-020) and
// /log-access (BL-014 — see the block above `writeAccessLog`). Not a dedicated "AI" worker
// anymore in practice; the name (`lsh-ai-proxy`) is just historical at this point.

const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const JWKS_TTL_MS = 60 * 60 * 1000; // 1 hour
let jwksCache = null; // { keys: Map<kid, CryptoKey>, fetchedAt: number }

function base64UrlToBytes(b64url) {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b64url.length / 4) * 4, '=');
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function base64UrlToJson(b64url) {
  return JSON.parse(new TextDecoder().decode(base64UrlToBytes(b64url)));
}

async function getJwks() {
  if (jwksCache && (Date.now() - jwksCache.fetchedAt) < JWKS_TTL_MS) return jwksCache.keys;
  const res = await fetch(JWKS_URL);
  if (!res.ok) throw new Error('โหลด public key ของ Firebase ไม่สำเร็จ (HTTP ' + res.status + ')');
  const data = await res.json();
  const keys = new Map();
  for (const jwk of data.keys) {
    const key = await crypto.subtle.importKey(
      'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']
    );
    keys.set(jwk.kid, key);
  }
  jwksCache = { keys, fetchedAt: Date.now() };
  return keys;
}

// Verifies a Firebase Auth ID token and returns { uid, email } on success, throws on failure.
async function verifyFirebaseIdToken(idToken, projectId) {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('รูปแบบโทเคนไม่ถูกต้อง');
  const [headerB64, payloadB64, sigB64] = parts;
  const header = base64UrlToJson(headerB64);
  const payload = base64UrlToJson(payloadB64);

  if (header.alg !== 'RS256') throw new Error('อัลกอริทึมโทเคนไม่รองรับ');

  const keys = await getJwks();
  const key = keys.get(header.kid);
  if (!key) throw new Error('ไม่พบ public key ที่ตรงกับโทเคนนี้ (kid ไม่รู้จัก)');

  const data = new TextEncoder().encode(headerB64 + '.' + payloadB64);
  const signature = base64UrlToBytes(sigB64);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, data);
  if (!valid) throw new Error('ลายเซ็นโทเคนไม่ถูกต้อง');

  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.exp <= nowSec) throw new Error('โทเคนหมดอายุแล้ว');
  if (payload.iat > nowSec + 60) throw new Error('โทเคนยังไม่ถึงเวลาใช้งาน');
  if (payload.aud !== projectId) throw new Error('โทเคนนี้ไม่ได้ออกให้โปรเจกต์นี้ (aud ไม่ตรง)');
  if (payload.iss !== 'https://securetoken.google.com/' + projectId) throw new Error('ผู้ออกโทเคนไม่ถูกต้อง (iss ไม่ตรง)');
  if (!payload.sub) throw new Error('โทเคนไม่มี uid (sub)');

  return { uid: payload.sub, email: payload.email || null };
}

// Reads users/{uid} via the Firestore REST API using the caller's own ID token as
// Bearer auth — allowed by firestore.rules (`allow read: if ... request.auth.uid == userId`).
// Only used to gate the teacher-only action; not needed for the rest.
async function getFirestoreUserRole(idToken, projectId, uid) {
  const url = 'https://firestore.googleapis.com/v1/projects/' + projectId
    + '/databases/(default)/documents/users/' + uid;
  const res = await fetch(url, { headers: { Authorization: 'Bearer ' + idToken } });
  if (res.status === 404) return null; // ไม่มีเอกสาร users/{uid} (เช่น บัญชีนักท่องเที่ยวล้วนๆ)
  if (!res.ok) throw new Error('ตรวจสอบสิทธิ์ไม่สำเร็จ (HTTP ' + res.status + ')');
  const doc = await res.json();
  const roleField = doc.fields && doc.fields.role;
  return roleField ? (roleField.stringValue || null) : null;
}

// ---- Firestore access for anonymous /log-access writes (BL-014) — fixed-uid custom token ----
//
// Every other endpoint here writes Firestore using the CALLER's own Firebase ID token, so
// firestore.rules still governs what gets written (least privilege). Access Log entries break
// that pattern: they must be recorded even for anonymous/guest page views that carry no ID
// token at all.
//
// First attempt (superseded, see git history) minted a Google OAuth2 access token scoped to
// `https://www.googleapis.com/auth/datastore` — that bypasses firestore.rules ENTIRELY, for
// every collection, not just AccessLogs. If the Worker secret ever leaked, the blast radius was
// "read/write the whole database." Replaced with a narrower mechanism: sign a Firebase **custom
// token** for one fixed, non-human uid ('access-log-worker' — cannot collide with a real Firebase
// Auth uid, which Firebase always generates as a longer random string), exchange it for a normal
// ID token via signInWithCustomToken, and use THAT to write — meaning firestore.rules still
// applies. AccessLogs.create is scoped to exactly this one uid (see LSH/firestore.rules), and
// that uid has no other permission anywhere else in the rules file. If FIREBASE_SERVICE_ACCOUNT_JSON
// leaks, the worst a holder of the underlying signing key could still do is craft custom tokens
// for OTHER existing uids too (a real residual risk — see cf-worker/README.md) — but they cannot
// touch collections this fixed uid was never granted access to. Signing still uses the same
// service account private key as before (custom token minting is self-signed, no separate IAM
// role needed beyond possessing the key), stored as the Worker secret FIREBASE_SERVICE_ACCOUNT_JSON.

const ACCESS_LOG_WORKER_UID = 'access-log-worker';
let workerIdTokenCache = null; // { token, expiresAt }

function pemToPkcs8ArrayBuffer(pem) {
  const b64 = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\s+/g, '');
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

function base64UrlEncode(input) {
  let bin;
  if (typeof input === 'string') {
    bin = btoa(unescape(encodeURIComponent(input)));
  } else {
    const bytes = new Uint8Array(input);
    bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    bin = btoa(bin);
  }
  return bin.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Signs a Firebase custom token for ACCESS_LOG_WORKER_UID and exchanges it for a real ID token
// via signInWithCustomToken — the result is a normal Firebase Auth session for that one fixed
// uid, fully governed by firestore.rules (unlike a raw Google OAuth2 access token).
async function getWorkerIdToken(env) {
  if (workerIdTokenCache && workerIdTokenCache.expiresAt > Date.now() + 60000) return workerIdTokenCache.token;
  if (!env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    throw new Error('ยังไม่ได้ตั้งค่า FIREBASE_SERVICE_ACCOUNT_JSON (ดู cf-worker/README.md)');
  }
  if (!env.FIREBASE_WEB_API_KEY) {
    throw new Error('ยังไม่ได้ตั้งค่า FIREBASE_WEB_API_KEY (ดู cf-worker/README.md)');
  }

  let sa;
  try {
    sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
  } catch (e) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON ไม่ใช่ JSON ที่ถูกต้อง');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = {
    iss: sa.client_email,
    sub: sa.client_email,
    aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    iat: nowSec,
    exp: nowSec + 3600,
    uid: ACCESS_LOG_WORKER_UID,
  };
  const unsigned = base64UrlEncode(JSON.stringify(header)) + '.' + base64UrlEncode(JSON.stringify(claims));

  const key = await crypto.subtle.importKey(
    'pkcs8', pemToPkcs8ArrayBuffer(sa.private_key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']
  );
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const customToken = unsigned + '.' + base64UrlEncode(signature);

  const res = await fetch(
    'https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=' + env.FIREBASE_WEB_API_KEY,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  const data = await res.json();
  if (!res.ok) {
    throw new Error('แลก custom token เป็น ID token ไม่สำเร็จ: ' + (data.error && data.error.message || res.status));
  }

  const expiresInSec = Number(data.expiresIn) || 3600;
  workerIdTokenCache = { token: data.idToken, expiresAt: Date.now() + expiresInSec * 1000 };
  return data.idToken;
}

const RETENTION_DAYS = 90;

// เขียน Firestore ตรงตาม field ที่ Business Rule กำหนดไว้ (20260822-01-it-log-pdpa-consent.md):
// timestamp, ip_address, user_agent, user_account_id (null ได้), action — บวก `expires_at` ที่ไม่ใช่
// field ตาม Business Rule แต่เป็น field โครงสร้างพื้นฐานล้วนๆ สำหรับ Firestore TTL policy โดยเฉพาะ:
// TTL ของ Firestore ลบตาม "เวลาที่ระบุใน field นั้นตรงๆ" (ต้องเป็นเวลาหมดอายุจริง ไม่ใช่ระยะห่าง)
// จึงแยกจาก `timestamp` (เวลาที่เกิดการเข้าใช้งานจริง ใช้แสดงผลในหน้า Access Log ของอาจารย์) ไว้คนละ
// field เพื่อไม่ให้ความหมายของ `timestamp` ปนกับกลไกลบอัตโนมัติ — ดูขั้นตอนตั้งค่า TTL policy จริงที่
// cf-worker/README.md
async function writeAccessLog(env, { ip, userAgent, action, uid }) {
  const workerIdToken = await getWorkerIdToken(env);
  const url = 'https://firestore.googleapis.com/v1/projects/' + env.FIREBASE_PROJECT_ID
    + '/databases/(default)/documents/AccessLogs';
  const now = new Date();
  const expiresAt = new Date(now.getTime() + RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const fields = {
    timestamp: { timestampValue: now.toISOString() },
    ip_address: { stringValue: ip || 'unknown' },
    user_agent: { stringValue: (userAgent || 'unknown').slice(0, 500) },
    action: { stringValue: (action || 'unknown').toString().slice(0, 200) },
    user_account_id: uid ? { stringValue: uid } : { nullValue: null },
    expires_at: { timestampValue: expiresAt.toISOString() },
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + workerIdToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error('เขียน AccessLogs ไม่สำเร็จ (HTTP ' + res.status + '): ' + text.slice(0, 300));
  }
}

function corsHeaders(origin, env) {
  const allowed = (env.ALLOWED_ORIGINS || 'https://lsh-nammon.web.app')
    .split(',').map((s) => s.trim());
  const isAllowed = allowed.includes(origin) || /^http:\/\/localhost:\d+$/.test(origin || '');
  return {
    'Access-Control-Allow-Origin': isAllowed ? origin : allowed[0],
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
  };
}

// ---- Community image storage (BL-001) — R2 when bound, otherwise Firestore ----
//
// Originally R2-only (see git history). Enabling R2 requires putting a payment method on the
// Cloudflare account even for free-tier usage, which this project declined (2026-12-16, same
// reasoning as Workers over Cloud Functions / R2 over Firebase Storage before it). So images are now
// stored in **Firestore** (Spark plan, no card) whenever the IMAGES_BUCKET binding is absent, and in
// R2 when it is present — no code change needed to switch later, only wrangler.toml.
//
// Firestore layout (rules: LSH/firestore.rules → CommunityImages):
//   CommunityImages/{uid}~{file}                 { ownerId, mimeType, chunkCount, createdAt }
//   CommunityImages/{uid}~{file}/chunks/{0..7}   { data: bytes (≤ 900,000 bytes each) }
// A Firestore document is capped at 1 MiB, so larger images (e.g. a PNG coming back from the AI
// model) are split across chunk documents. Writes use the CALLER's own ID token (rules require the
// doc id to start with "<caller uid>~"), so a caller can only ever write images under their own uid.
// Chunks are written first and the metadata doc last, so a half-finished upload is simply "not found".
// Reads are public (images back published, publicly readable content), so GET /image needs no token.
//
// URLs stay `https://<worker>/image/community/<uid>/<file>` for both backends, so CommunityContent.imageUrl
// values and every page that displays them are unaffected by which backend is in use.

const ALLOWED_IMAGE_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5MB
const FS_IMAGE_COLLECTION = 'CommunityImages';
const FS_CHUNK_RAW_BYTES = 900000; // < 1 MiB per document; divisible by 3 so base64 chunks need no padding
const FS_CHUNK_B64_CHARS = (FS_CHUNK_RAW_BYTES / 3) * 4;
const FS_MAX_CHUNKS = 8; // ~7MB — above MAX_IMAGE_BYTES, leaves room for larger AI output

function bytesToBase64(bytes) {
  const u8 = new Uint8Array(bytes);
  let bin = '';
  const CHUNK = 0x8000; // กัน "Maximum call stack size exceeded" ตอน spread array ใหญ่
  for (let i = 0; i < u8.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function base64ByteLength(b64) {
  const pad = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
  return Math.floor(b64.length / 4) * 3 - pad;
}

function firestoreDocsUrl(env) {
  return 'https://firestore.googleapis.com/v1/projects/' + env.FIREBASE_PROJECT_ID + '/databases/(default)/documents/';
}

// 'community/<uid>/<file>' <-> '<uid>~<file>' (Firestore document ids cannot contain '/')
function imageKeyToDocId(key) {
  const m = /^community\/([A-Za-z0-9_-]+)\/([A-Za-z0-9._-]+)$/.exec(key || '');
  return m ? m[1] + '~' + m[2] : null;
}

// Stores base64 image data under `key`. idToken is the caller's own Firebase ID token (Firestore backend).
async function putImage(env, idToken, key, mimeType, base64) {
  if (env.IMAGES_BUCKET) {
    await env.IMAGES_BUCKET.put(key, base64ToBytes(base64), { httpMetadata: { contentType: mimeType } });
    return;
  }
  const docId = imageKeyToDocId(key);
  if (!docId) throw new Error('รูปแบบ key ของภาพไม่ถูกต้อง');
  const chunks = [];
  for (let i = 0; i < base64.length; i += FS_CHUNK_B64_CHARS) chunks.push(base64.slice(i, i + FS_CHUNK_B64_CHARS));
  if (chunks.length === 0 || chunks.length > FS_MAX_CHUNKS) throw new Error('ภาพใหญ่เกินกว่าที่ระบบจัดเก็บได้');

  const base = firestoreDocsUrl(env) + FS_IMAGE_COLLECTION;
  const headers = { Authorization: 'Bearer ' + idToken, 'Content-Type': 'application/json' };
  async function create(url, fields) {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ fields }) });
    if (!res.ok) {
      throw new Error('บันทึกภาพลง Firestore ไม่สำเร็จ (HTTP ' + res.status + '): ' + (await res.text()).slice(0, 200));
    }
  }
  const docPath = base + '/' + encodeURIComponent(docId);
  for (let i = 0; i < chunks.length; i++) {
    await create(docPath + '/chunks?documentId=' + i, { data: { bytesValue: chunks[i] } });
  }
  await create(base + '?documentId=' + encodeURIComponent(docId), {
    ownerId: { stringValue: docId.split('~')[0] },
    mimeType: { stringValue: mimeType },
    chunkCount: { integerValue: String(chunks.length) },
    createdAt: { timestampValue: new Date().toISOString() },
  });
}

// Returns { mimeType, bytes, base64 } or null. base64 is filled when it came that way for free.
async function getImage(env, key) {
  if (env.IMAGES_BUCKET) {
    const object = await env.IMAGES_BUCKET.get(key);
    if (!object) return null;
    const mimeType = ((object.httpMetadata && object.httpMetadata.contentType) || '').toLowerCase();
    return { mimeType, bytes: new Uint8Array(await object.arrayBuffer()), base64: null };
  }
  const docId = imageKeyToDocId(key);
  if (!docId) return null;
  const docPath = firestoreDocsUrl(env) + FS_IMAGE_COLLECTION + '/' + encodeURIComponent(docId);
  const metaRes = await fetch(docPath);
  if (metaRes.status === 404) return null;
  if (!metaRes.ok) throw new Error('อ่านภาพจาก Firestore ไม่สำเร็จ (HTTP ' + metaRes.status + ')');
  const meta = (await metaRes.json()).fields || {};
  const chunkCount = Number(meta.chunkCount && meta.chunkCount.integerValue);
  if (!(chunkCount >= 1 && chunkCount <= FS_MAX_CHUNKS)) return null;
  const parts = await Promise.all(Array.from({ length: chunkCount }, async (_, i) => {
    const res = await fetch(docPath + '/chunks/' + i);
    if (!res.ok) throw new Error('อ่านภาพจาก Firestore ไม่สำเร็จ (chunk ' + i + ', HTTP ' + res.status + ')');
    const doc = await res.json();
    return (doc.fields && doc.fields.data && doc.fields.data.bytesValue) || '';
  }));
  const base64 = parts.join('');
  return { mimeType: ((meta.mimeType && meta.mimeType.stringValue) || '').toLowerCase(), bytes: base64ToBytes(base64), base64 };
}

function bearerToken(request) {
  const authHeader = request.headers.get('Authorization') || '';
  return authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
}

// POST /upload-image — requires the same Firebase ID token auth as /ai/* (no anonymous uploads,
// unlike /log-access). Raw image bytes in the request body, Content-Type identifies the format.
async function handleImageUpload(request, env, cors) {
  const idToken = bearerToken(request);
  if (!idToken) return json({ ok: false, error: 'ต้อง login ก่อนอัปโหลดภาพ' }, 401, cors);

  let uid;
  try {
    uid = (await verifyFirebaseIdToken(idToken, env.FIREBASE_PROJECT_ID)).uid;
  } catch (e) {
    return json({ ok: false, error: 'ยืนยันตัวตนไม่สำเร็จ: ' + e.message }, 401, cors);
  }

  const contentType = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  const ext = ALLOWED_IMAGE_TYPES[contentType];
  if (!ext) {
    return json({ ok: false, error: 'รองรับเฉพาะไฟล์ภาพ JPEG/PNG/WEBP/GIF เท่านั้น' }, 415, cors);
  }

  const bytes = await request.arrayBuffer();
  if (bytes.byteLength === 0) return json({ ok: false, error: 'ไฟล์ว่างเปล่า' }, 400, cors);
  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    return json({ ok: false, error: 'ไฟล์ใหญ่เกินไป (จำกัดไม่เกิน 5MB)' }, 413, cors);
  }

  // uid is part of the key for ownership checks (/ai/enhance-image) and Firestore rules — not a
  // secret, same as Firestore uids already being visible throughout this app.
  const key = 'community/' + uid + '/' + Date.now() + '-' + crypto.randomUUID() + '.' + ext;
  try {
    await putImage(env, idToken, key, contentType, bytesToBase64(bytes));
  } catch (e) {
    return json({ ok: false, error: e.message }, 502, cors);
  }

  const workerOrigin = new URL(request.url).origin;
  return json({ ok: true, url: workerOrigin + '/image/' + key }, 200, cors);
}

// GET /image/<key> — deliberately public/unauthenticated. Uploaded images back published
// community content, which is already public-readable elsewhere in this app (e.g. published-works.html
// requires no login) — gating image bytes behind auth here would just break those pages.
async function serveImage(request, env, url) {
  const key = decodeURIComponent(url.pathname.replace(/^\/image\//, ''));
  if (!imageKeyToDocId(key)) return new Response('Not found', { status: 404 });
  let image;
  try {
    image = await getImage(env, key);
  } catch (e) {
    console.error('serveImage failed', e);
    return new Response('Image storage error', { status: 502 });
  }
  if (!image) return new Response('Not found', { status: 404 });
  return new Response(image.bytes, {
    headers: {
      'Content-Type': image.mimeType || 'application/octet-stream',
      'Cache-Control': 'public, max-age=31536000, immutable', // keys are never overwritten
      'Access-Control-Allow-Origin': '*',
    },
  });
}

// ---- AI image enhancement (BL-001 / FR-1.1) ----
//
// POST /ai/enhance-image { imageUrl } — imageUrl MUST be an image this same Worker served from
// /upload-image, uploaded by the caller themself (key prefix `community/<uid>/`). The Worker never
// fetches arbitrary URLs (no SSRF) — it reads the original straight from image storage by key, sends
// it to an image-capable model on OpenRouter (same OPENROUTER_API_KEY as every other /ai/* action, so
// no new provider/account is needed), stores the result as a NEW image and returns its URL.
// The original is never overwritten — the client shows both side by side and the user picks which
// one to post (Acceptance Criteria ข้อ 2: ไม่พอใจผล AI → ยังโพสต์ภาพต้นฉบับได้).

const ENHANCEABLE_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp']; // GIF: โมเดลไม่รองรับภาพเคลื่อนไหว
const ENHANCE_TIMEOUT_MS = 60000; // สร้างภาพช้ากว่าข้อความมาก จึงให้เวลานานกว่า callOpenRouter (20 วินาที)
const DEFAULT_IMAGE_MODEL = 'google/gemini-2.5-flash-image';

const ENHANCE_PROMPT = 'Enhance this photo for a tourism/community storytelling social media post. '
  + 'Improve exposure, white balance, contrast, color vibrancy and sharpness, and reduce noise, so it looks '
  + 'professionally edited but still natural. Do NOT add, remove or change any objects, people, text or '
  + 'the composition/framing — keep the scene exactly the same, only improve the photographic quality. '
  + 'Return only the edited image.';

// แปลง URL ที่ client ส่งมาเป็น key — คืน null ถ้าไม่ใช่ภาพของ Worker นี้ หรือไม่ใช่ของผู้เรียกเอง
function ownImageKeyFromUrl(imageUrl, workerOrigin, uid) {
  if (typeof imageUrl !== 'string') return null;
  let parsed;
  try { parsed = new URL(imageUrl); } catch (e) { return null; }
  if (parsed.origin !== workerOrigin || !parsed.pathname.startsWith('/image/')) return null;
  const key = decodeURIComponent(parsed.pathname.replace(/^\/image\//, ''));
  if (!imageKeyToDocId(key) || !key.startsWith('community/' + uid + '/')) return null;
  return key;
}

// แยกภาพผลลัพธ์จาก response ของ OpenRouter — รองรับทั้งรูปแบบ `message.images[]` (มาตรฐานของ
// OpenRouter สำหรับโมเดลที่ส่งออกภาพ) และ content แบบ array ที่บางโมเดลใช้
function extractImageDataUrl(data) {
  const msg = data && data.choices && data.choices[0] && data.choices[0].message;
  if (!msg) return null;
  const fromImages = Array.isArray(msg.images) && msg.images[0] && msg.images[0].image_url && msg.images[0].image_url.url;
  if (fromImages) return fromImages;
  if (Array.isArray(msg.content)) {
    const part = msg.content.find((p) => p && p.type === 'image_url' && p.image_url && p.image_url.url);
    if (part) return part.image_url.url;
  }
  return null;
}

// Returns { mimeType, base64 } of the enhanced image (kept as base64 — no decode needed to store it).
async function callOpenRouterImageEnhance(env, mimeType, base64) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), ENHANCE_TIMEOUT_MS);
  try {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      signal: controller.signal,
      headers: { Authorization: 'Bearer ' + env.OPENROUTER_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: env.AI_IMAGE_MODEL || DEFAULT_IMAGE_MODEL,
        modalities: ['image', 'text'],
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: ENHANCE_PROMPT },
            { type: 'image_url', image_url: { url: 'data:' + mimeType + ';base64,' + base64 } },
          ],
        }],
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error((data.error && data.error.message) || ('HTTP ' + res.status));
    const dataUrl = extractImageDataUrl(data);
    const match = dataUrl && /^data:(image\/[a-z+]+);base64,(.+)$/i.exec(dataUrl);
    if (!match) throw new Error('โมเดล AI ไม่ได้ส่งภาพกลับมา ลองใหม่อีกครั้ง');
    return { mimeType: match[1].toLowerCase(), base64: match[2] };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function handleImageEnhance(request, env, ctx, cors) {
  const idToken = bearerToken(request);
  if (!idToken) return json({ ok: false, error: 'ต้อง login ก่อนใช้งานฟีเจอร์ AI นี้' }, 401, cors);

  let uid;
  try {
    uid = (await verifyFirebaseIdToken(idToken, env.FIREBASE_PROJECT_ID)).uid;
  } catch (e) {
    return json({ ok: false, error: 'ยืนยันตัวตนไม่สำเร็จ: ' + e.message }, 401, cors);
  }

  // ปิดชั่วคราว (2026-12-16): ไม่มีโมเดลสร้างภาพที่ใช้ฟรีได้ และยังไม่เติมเครดิต OpenRouter —
  // เปิดคืนได้โดยตั้ง AI_IMAGE_ENHANCE_ENABLED = "true" ใน wrangler.toml (+ ตั้งค่าใน ai-assist-config.js)
  if (String(env.AI_IMAGE_ENHANCE_ENABLED || 'false').toLowerCase() !== 'true') {
    return json({ ok: false, error: 'ฟีเจอร์ AI ปรับภาพปิดใช้งานชั่วคราว' }, 503, cors);
  }

  if (!env.OPENROUTER_API_KEY) {
    return json({ ok: false, error: 'AI backend ยังไม่ได้ตั้งค่า OPENROUTER_API_KEY (ผู้ดูแลระบบต้องรัน wrangler secret put)' }, 503, cors);
  }

  let payload = {};
  try { payload = await request.json(); } catch (e) {
    return json({ ok: false, error: 'รูปแบบ request ไม่ถูกต้อง (ต้องเป็น JSON)' }, 400, cors);
  }

  const workerOrigin = new URL(request.url).origin;
  const key = ownImageKeyFromUrl(payload.imageUrl, workerOrigin, uid);
  if (!key) {
    return json({ ok: false, error: 'ปรับได้เฉพาะภาพที่คุณอัปโหลดผ่านระบบนี้เท่านั้น' }, 403, cors);
  }

  let original;
  try {
    original = await getImage(env, key);
  } catch (e) {
    return json({ ok: false, error: e.message }, 502, cors);
  }
  if (!original) return json({ ok: false, error: 'ไม่พบภาพต้นฉบับ' }, 404, cors);
  if (!ENHANCEABLE_IMAGE_TYPES.includes(original.mimeType)) {
    return json({ ok: false, error: 'AI ปรับภาพรองรับเฉพาะ JPEG/PNG/WEBP (ไม่รองรับ GIF)' }, 415, cors);
  }

  try {
    const enhanced = await callOpenRouterImageEnhance(env, original.mimeType, original.base64 || bytesToBase64(original.bytes));
    const ext = ALLOWED_IMAGE_TYPES[enhanced.mimeType];
    if (!ext) throw new Error('AI ส่งภาพกลับมาในรูปแบบที่ไม่รองรับ (' + enhanced.mimeType + ')');
    const size = base64ByteLength(enhanced.base64);
    if (size === 0 || size > FS_CHUNK_RAW_BYTES * FS_MAX_CHUNKS) {
      throw new Error('ภาพที่ AI ส่งกลับมามีขนาดผิดปกติ');
    }
    const newKey = 'community/' + uid + '/' + Date.now() + '-enhanced-' + crypto.randomUUID() + '.' + ext;
    await putImage(env, idToken, newKey, enhanced.mimeType, enhanced.base64);
    const url = workerOrigin + '/image/' + newKey;
    ctx.waitUntil(logAiAssistUse(env, idToken, uid, 'enhance-image', payload, url, null));
    return json({ ok: true, url, originalUrl: payload.imageUrl }, 200, cors);
  } catch (e) {
    const message = e.name === 'AbortError' ? 'หมดเวลารอ AI ปรับภาพ (เกิน 60 วินาที) ลองใหม่อีกครั้ง' : e.message;
    ctx.waitUntil(logAiAssistUse(env, idToken, uid, 'enhance-image', payload, null, message));
    return json({ ok: false, error: message }, 502, cors);
  }
}

// ---- Email notification to teachers when a new account registers (BL-020 AC ข้อ 1) ----
//
// POST /notify/new-account — called by the browser right after a student/community account
// signs up (student-publish.html, community-register.html). The client sends NOTHING about the
// account itself: the Worker verifies the caller's ID token and reads users/{uid} with that same
// token (the owner may read their own doc per firestore.rules), so a caller can only ever trigger
// a notification about their OWN freshly-created, still-pending account — never spoof someone else.
//
// Sent at most once per uid: after a successful send the Worker creates AccountNotifications/{uid}
// with the caller's token (rules: create-only, by that uid only, never updated or deleted), and
// checks for it before sending. (Previously an R2 marker — moved to Firestore with the image storage.)
//
// Email delivery via Resend's HTTP API (free tier, no credit card) — key is the Worker secret
// RESEND_API_KEY. Recipients come from TEACHER_NOTIFY_EMAILS (comma separated, set as a secret so
// teachers' addresses are not committed to the repo). If either is missing the endpoint answers
// 503 and the client silently falls back to the existing in-app "🔔 มีรายการรอพิจารณา" banner.

const NOTIFY_MARKER_COLLECTION = 'AccountNotifications';

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

async function getFirestoreUserDoc(idToken, projectId, uid) {
  const url = 'https://firestore.googleapis.com/v1/projects/' + projectId
    + '/databases/(default)/documents/users/' + uid;
  const res = await fetch(url, { headers: { Authorization: 'Bearer ' + idToken } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('อ่านข้อมูลบัญชีไม่สำเร็จ (HTTP ' + res.status + ')');
  const doc = await res.json();
  const out = {};
  for (const [k, v] of Object.entries(doc.fields || {})) {
    out[k] = v.stringValue !== undefined ? v.stringValue : null;
  }
  return out;
}

async function notificationAlreadySent(env, idToken, uid) {
  const res = await fetch(firestoreDocsUrl(env) + NOTIFY_MARKER_COLLECTION + '/' + uid, {
    headers: { Authorization: 'Bearer ' + idToken },
  });
  if (res.status === 404) return false;
  if (!res.ok) throw new Error('ตรวจสอบสถานะการแจ้งเตือนไม่สำเร็จ (HTTP ' + res.status + ')');
  return true;
}

async function markNotificationSent(env, idToken, uid) {
  const res = await fetch(firestoreDocsUrl(env) + NOTIFY_MARKER_COLLECTION + '?documentId=' + uid, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + idToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: { sentAt: { timestampValue: new Date().toISOString() } } }),
  });
  if (!res.ok) console.error('markNotificationSent failed', res.status, (await res.text()).slice(0, 200));
}

function buildNewAccountEmail(user, adminUrl) {
  const roleLabel = user.role === 'community' ? 'ชุมชน' : 'นิสิต';
  const subject = '[Local Story Hub] มีบัญชี' + roleLabel + 'ใหม่รออนุมัติ: ' + (user.name || user.email || '');
  const lines = [
    'มีบัญชีผู้ใช้ใหม่สมัครเข้ามาในระบบ Local Story Hub และกำลังรอการอนุมัติ',
    '',
    'บทบาท: ' + roleLabel,
    'ชื่อ: ' + (user.name || '-'),
    'อีเมล: ' + (user.email || '-'),
  ];
  if (user.role === 'community') lines.push('ข้อมูลยืนยันตัวตน: ' + (user.contactInfo || '-'));
  lines.push('', 'ตรวจสอบและอนุมัติ/ไม่อนุมัติได้ที่: ' + adminUrl);
  const text = lines.join('\n');
  const html = '<p>มีบัญชีผู้ใช้ใหม่สมัครเข้ามาในระบบ <b>Local Story Hub</b> และกำลังรอการอนุมัติ</p>'
    + '<table cellpadding="4">'
    + '<tr><td>บทบาท</td><td><b>' + escapeHtml(roleLabel) + '</b></td></tr>'
    + '<tr><td>ชื่อ</td><td>' + escapeHtml(user.name || '-') + '</td></tr>'
    + '<tr><td>อีเมล</td><td>' + escapeHtml(user.email || '-') + '</td></tr>'
    + (user.role === 'community' ? '<tr><td>ข้อมูลยืนยันตัวตน</td><td>' + escapeHtml(user.contactInfo || '-') + '</td></tr>' : '')
    + '</table>'
    + '<p><a href="' + escapeHtml(adminUrl) + '">เปิดหน้าตรวจสอบเพื่ออนุมัติ/ไม่อนุมัติ</a></p>';
  return { subject, text, html };
}

async function handleNewAccountNotify(request, env, cors) {
  const idToken = bearerToken(request);
  if (!idToken) return json({ ok: false, error: 'ต้อง login ก่อน' }, 401, cors);

  let uid;
  try {
    uid = (await verifyFirebaseIdToken(idToken, env.FIREBASE_PROJECT_ID)).uid;
  } catch (e) {
    return json({ ok: false, error: 'ยืนยันตัวตนไม่สำเร็จ: ' + e.message }, 401, cors);
  }

  const recipients = (env.TEACHER_NOTIFY_EMAILS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!env.RESEND_API_KEY || recipients.length === 0) {
    return json({ ok: false, error: 'ยังไม่ได้ตั้งค่าการส่งอีเมล (RESEND_API_KEY / TEACHER_NOTIFY_EMAILS) — ดู cf-worker/README.md' }, 503, cors);
  }

  let user;
  try {
    user = await getFirestoreUserDoc(idToken, env.FIREBASE_PROJECT_ID, uid);
    if (!user) return json({ ok: false, error: 'ไม่พบข้อมูลบัญชี' }, 404, cors);
    if (!['student', 'community'].includes(user.role) || user.status !== 'รออนุมัติ') {
      return json({ ok: false, error: 'แจ้งเตือนได้เฉพาะบัญชีนิสิต/ชุมชนที่รออนุมัติเท่านั้น' }, 409, cors);
    }
    if (await notificationAlreadySent(env, idToken, uid)) {
      return json({ ok: true, alreadySent: true }, 200, cors);
    }
  } catch (e) {
    return json({ ok: false, error: e.message }, 502, cors);
  }

  const adminUrl = env.ADMIN_REVIEW_URL || 'https://lsh-nammon.web.app/admin-review-student-work.html';
  const mail = buildNewAccountEmail(user, adminUrl);
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: env.NOTIFY_FROM_EMAIL || 'Local Story Hub <onboarding@resend.dev>',
      to: recipients,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    return json({ ok: false, error: 'ส่งอีเมลไม่สำเร็จ (HTTP ' + res.status + '): ' + body.slice(0, 300) }, 502, cors);
  }

  await markNotificationSent(env, idToken, uid);
  return json({ ok: true, alreadySent: false }, 200, cors);
}

function json(body, status, extraHeaders) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, extraHeaders || {}),
  });
}

// เนื้อหา prompt ของแต่ละ action สร้างฝั่งเซิร์ฟเวอร์ทั้งหมด — client ส่งแค่ field ข้อมูลดิบ
// ไม่ส่ง prompt ที่ประกอบเสร็จแล้วมาเอง (กันคนยิง endpoint ตรงไปสั่งให้ AI ทำอย่างอื่นนอกสโคป)
const ACTIONS = {
  'rewrite-description': {
    requireRole: null,
    buildMessages(payload) {
      const { title, community, draftDesc } = payload;
      return [{
        role: 'user',
        content: 'ช่วยเรียบเรียงคำอธิบายผลงานสั้น ๆ (ไม่เกิน 3-4 ประโยค) สำหรับเผยแพร่บนเว็บ Local Story Hub\n'
          + 'ชื่อผลงาน: ' + (title || '(ไม่ระบุ)') + '\n'
          + 'ชุมชนที่เกี่ยวข้อง: ' + (community || '(ไม่ระบุ)') + '\n'
          + 'คำอธิบายฉบับร่างจากนิสิต: ' + (draftDesc || '(ยังไม่มี ให้ช่วยแต่งตัวอย่างจากชื่อผลงานและชุมชนแทน)') + '\n'
          + 'ตอบเป็นภาษาไทย เฉพาะข้อความคำอธิบายเท่านั้น ห้ามมีคำนำหรือคำอธิบายเพิ่มเติม',
      }];
    },
  },
  'summarize-pending': {
    requireRole: 'teacher',
    buildMessages(payload) {
      const works = Array.isArray(payload.works) ? payload.works.slice(0, 50) : [];
      const listText = works.map((w, i) => (
        (i + 1) + '. ชื่อผลงาน: ' + (w.title || '(ไม่ระบุ)')
        + ' | ผู้ส่ง: ' + (w.requesterName || '(ไม่ระบุ)')
        + ' | ชุมชน: ' + (w.community || '(ไม่ระบุ)')
        + ' | คำอธิบาย: ' + (w.content || '(ไม่มี)')
      )).join('\n');
      return [{
        role: 'user',
        content: 'ต่อไปนี้คือรายการผลงานของนิสิตที่รอการพิจารณาจากอาจารย์ทั้งหมด ' + works.length + ' รายการ:\n\n'
          + listText + '\n\n'
          + 'ช่วยสรุปภาพรวมสั้นๆ เป็นภาษาไทย (ไม่เกิน 6-8 บรรทัด) ให้อาจารย์อ่านก่อนตรวจทีละชิ้น '
          + 'เช่น มีกี่รายการ กระจายไปชุมชนไหนบ้าง มีธีม/ประเด็นร่วมอะไรที่น่าสนใจ ตอบเฉพาะเนื้อหาสรุปเท่านั้น ห้ามมีคำนำ',
      }];
    },
  },
  caption: {
    requireRole: null,
    buildMessages(payload) {
      const keywords = (payload.keywords || '').toString().slice(0, 300);
      return [{
        role: 'user',
        content: 'คิดแคปชันโพสต์สำหรับเนื้อหาท่องเที่ยวชุมชน จาก keyword ต่อไปนี้: ' + (keywords || '(ไม่ระบุ)') + '\n'
          + 'ภาษาไทย กระชับ น่าสนใจ ความยาว 1-2 ประโยค ตอบเฉพาะแคปชันเท่านั้น ห้ามมีคำนำ',
      }];
    },
  },
  translate: {
    requireRole: null,
    buildMessages(payload) {
      const text = (payload.text || '').toString().slice(0, 4000);
      return [{
        role: 'user',
        content: 'แปลข้อความต่อไปนี้จากภาษาไทยเป็นภาษาอังกฤษ รักษาโทนการเล่าเรื่องแบบ storytelling ไว้:\n\n'
          + text + '\n\nตอบเฉพาะคำแปลภาษาอังกฤษเท่านั้น ห้ามมีคำนำหรือใส่ต้นฉบับภาษาไทยกลับมาด้วย',
      }];
    },
  },
  seo: {
    requireRole: null,
    buildMessages(payload) {
      const text = (payload.text || '').toString().slice(0, 4000);
      return [{
        role: 'user',
        content: 'วิเคราะห์เนื้อหาต่อไปนี้แล้วแนะนำคำสำคัญ (keyword) ที่คนอาจใช้ค้นหาเนื้อหานี้ 5-8 คำ:\n\n'
          + text + '\n\nตอบเป็นภาษาไทย เป็น list คั่นด้วยเครื่องหมายจุลภาค (,) เท่านั้น ห้ามมีคำนำหรือคำอธิบายเพิ่มเติม',
      }];
    },
  },
  'story-suggestion': {
    requireRole: null,
    buildMessages(payload) {
      const topic = (payload.topic || '').toString().slice(0, 1000);
      return [{
        role: 'user',
        // คำสั่งแบบเจาะจง (3 ข้อ ข้อละ 1 ประโยค) — คำสั่งปลายเปิดเดิมทำให้โมเดล reasoning คิดยาวจนตอบกลับว่าง
        content: 'หัวข้อเรื่องเล่าของชุมชน: ' + (topic || '(ไม่ระบุ)') + '\n'
          + 'แนะนำวิธีเล่าเรื่องนี้ให้นักท่องเที่ยวสนใจ 3 ข้อ ข้อละ 1 ประโยคสั้นๆ\n'
          + 'ตอบเป็นภาษาไทยในรูปแบบนี้เท่านั้น:\n1. ...\n2. ...\n3. ...',
      }];
    },
  },
};

// ---- AI ข้อความ: ใช้โมเดลฟรีของ OpenRouter (ตัดสินใจ 2026-12-16 — ยังไม่เติมเครดิต) ----
// AI_MODEL = "free" (ค่าเริ่มต้น) → Worker ดึงรายชื่อโมเดล ":free" ที่ OpenRouter เปิดอยู่จริงตอนนั้น
// (GET /api/v1/models — public ไม่ต้องใช้ key) เพราะรายชื่อโมเดลฟรีเปลี่ยนบ่อย แล้วลองทีละตัวตามลำดับ
// FREE_MODEL_PREFERENCE ก่อน ถ้าตัวไหนไม่ว่าง/ถูกถอด จะสลับไปตัวถัดไปเอง
// AI_MODEL = "a/b,c/d" → ใช้รายชื่อนั้นตรงๆ ตามลำดับ (เช่น กลับไปใช้โมเดลเสียเงินหลังเติมเครดิตแล้ว)
// รายชื่อโมเดลฟรีที่ต้องการลองก่อน (อัปเดต 2026-12-16 จาก AiAssistLogs บน production —
// nemotron-3.5-super-vl ตอบสำเร็จทุกครั้ง, glm-5.3 ไม่เคยสำเร็จจึงย้ายไปท้ายสุด)
// ใช้เป็นรายชื่อสำรองด้วยตอนดึงรายการโมเดลจาก OpenRouter ไม่สำเร็จ
const FREE_MODEL_PREFERENCE = [
  'nvidia/nemotron-3.5-super-vl:free',
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'z-ai/glm-5.3:free',
];
const FREE_MODEL_LIST_TTL_MS = 60 * 60 * 1000;
const AI_TOTAL_BUDGET_MS = 45000;   // เวลารวมทุกโมเดลที่ลอง (client รอ 50 วินาที)
const AI_ATTEMPT_TIMEOUT_MS = 25000; // nemotron (reasoning model) ใช้ 20–30 วินาทีเป็นปกติ
const AI_MAX_ATTEMPTS = 4;
let freeModelCache = { at: 0, ids: null };

function isFreeTextModel(m) {
  if (!m || typeof m.id !== 'string' || !m.id.endsWith(':free')) return false;
  const arch = m.architecture || {};
  const out = arch.output_modalities || ['text'];
  const inp = arch.input_modalities || ['text'];
  return out.includes('text') && inp.includes('text');
}

function rankFreeModels(models) {
  const ids = models.filter(isFreeTextModel)
    .sort((a, b) => (b.context_length || 0) - (a.context_length || 0))
    .map((m) => m.id);
  const preferred = FREE_MODEL_PREFERENCE.filter((id) => ids.includes(id));
  return preferred.concat(ids.filter((id) => !preferred.includes(id)));
}

async function listFreeTextModels() {
  if (freeModelCache.ids && Date.now() - freeModelCache.at < FREE_MODEL_LIST_TTL_MS) return freeModelCache.ids;
  try {
    // รายการโมเดลทั้งหมดใหญ่เกือบ 1 MB — ให้เวลา 10 วินาที (เดิม 5 วินาที มักหมดเวลาแล้วไปใช้รายชื่อสำรองที่ล้าสมัย)
    const res = await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const ids = rankFreeModels((await res.json()).data || []);
    if (!ids.length) throw new Error('ไม่พบโมเดลฟรี');
    freeModelCache = { at: Date.now(), ids };
    return ids;
  } catch (e) {
    console.error('listFreeTextModels failed — ใช้รายชื่อสำรอง', e && e.message);
    return freeModelCache.ids || FREE_MODEL_PREFERENCE;
  }
}

async function resolveTextModels(env) {
  const cfg = String(env.AI_MODEL || 'free').split(',').map((x) => x.trim()).filter(Boolean);
  if (cfg.length === 1 && cfg[0] === 'free') return listFreeTextModels();
  return cfg;
}

// โมเดลบางตัว (เช่น reasoning model) ใส่ความคิดไว้ใน <think>…</think> — ตัดทิ้งก่อนส่งให้ผู้ใช้
function cleanModelText(text) {
  return String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

class AiError extends Error {
  constructor(message, retryable) { super(message); this.retryable = retryable; }
}

async function callOpenRouterOnce(env, model, messages, timeoutMs) {
  let res, data;
  try {
    res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: 'Bearer ' + env.OPENROUTER_API_KEY, 'Content-Type': 'application/json' },
      // reasoning effort ต่ำ: โมเดลแบบ reasoning ตอบเร็วขึ้นและไม่ใช้ token หมดไปกับการคิดจนคำตอบว่าง
      // (โมเดลที่ไม่รองรับ OpenRouter จะข้ามพารามิเตอร์นี้เอง)
      body: JSON.stringify({ model, messages, reasoning: { effort: 'low', exclude: true } }),
    });
    data = await res.json().catch(() => ({}));
  } catch (e) {
    throw new AiError(e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : String(e && e.message || e), true);
  }
  if (!res.ok || data.error) {
    const msg = (data.error && data.error.message) || ('HTTP ' + res.status);
    const code = res.ok ? Number(data.error && data.error.code) || 0 : res.status;
    // โควตาโมเดลฟรีรายวันของทั้งบัญชีหมด — ลองโมเดลอื่นก็ไม่ช่วย
    if (code === 429 && /per-day|per day|daily/i.test(msg)) {
      throw new AiError('โควตา AI ฟรีของวันนี้ใช้ครบแล้ว ลองใหม่พรุ่งนี้ (หรือผู้ดูแลระบบเติมเครดิต OpenRouter)', false);
    }
    if (code === 401 || code === 402 || code === 403) throw new AiError(msg, false);
    throw new AiError(msg, true);
  }
  const text = cleanModelText(data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content);
  if (!text) throw new AiError('AI ตอบกลับว่างเปล่า', true);
  return { text, model: data.model || model };
}

// คืน { text, model } — model คือโมเดลที่ตอบจริง (บันทึกลง AiAssistLogs)
async function callOpenRouter(env, messages) {
  const candidates = (await resolveTextModels(env)).slice(0, AI_MAX_ATTEMPTS);
  const deadline = Date.now() + AI_TOTAL_BUDGET_MS;
  let lastError = null;
  for (const model of candidates) {
    const remaining = deadline - Date.now();
    if (remaining < 3000) break;
    try {
      return await callOpenRouterOnce(env, model, messages, Math.min(AI_ATTEMPT_TIMEOUT_MS, remaining));
    } catch (e) {
      console.error('AI model failed', model, e.message);
      lastError = e;
      if (!e.retryable) throw e;
    }
  }
  if (lastError && lastError.message === 'timeout') {
    throw new AiError('หมดเวลารอคำตอบจาก AI (โมเดลฟรีอาจคนใช้เยอะ) ลองใหม่อีกครั้ง', false);
  }
  throw new AiError('AI ฟรีไม่ว่างในขณะนี้ ลองใหม่อีกครั้งในอีกสักครู่' + (lastError ? ' (' + lastError.message + ')' : ''), false);
}

// บันทึก log การเรียก AI ทุกครั้งลง Firestore (collection AiAssistLogs) ผ่าน REST API โดยใช้
// ID token ของผู้เรียกเอง — ใช้ rule เดิมที่อนุญาตให้ผู้ใช้ที่ login สร้าง log ของตัวเองอยู่แล้ว
// ไม่ await ผลลัพธ์นี้ในผู้เรียก (fire-and-forget เหมือน pattern เดิมของ client-side)
async function logAiAssistUse(env, idToken, uid, action, payload, result, error, model) {
  try {
    const url = 'https://firestore.googleapis.com/v1/projects/' + env.FIREBASE_PROJECT_ID
      + '/databases/(default)/documents/AiAssistLogs';
    const fields = {
      action: { stringValue: action },
      requesterId: { stringValue: uid },
      success: { booleanValue: !error },
      resultText: result ? { stringValue: result.slice(0, 4000) } : { nullValue: null },
      errorMessage: error ? { stringValue: String(error).slice(0, 1000) } : { nullValue: null },
      model: { stringValue: model || (action === 'enhance-image' ? (env.AI_IMAGE_MODEL || DEFAULT_IMAGE_MODEL) : (env.AI_MODEL || 'free')) },
      createdAt: { timestampValue: new Date().toISOString() },
    };
    await fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + idToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields }),
    });
  } catch (e) {
    // เหมือนเดิม — log พังไม่กระทบผลลัพธ์ที่ส่งให้ผู้ใช้เห็น แค่ปล่อยผ่าน (มองเห็นได้จาก Worker logs)
    console.error('logAiAssistUse failed', e);
  }
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin, env);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);

    // GET /image/<key> — public image delivery, sits outside the POST-only gate below.
    if (request.method === 'GET' && url.pathname.startsWith('/image/')) {
      return serveImage(request, env, url);
    }

    if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405, cors);

    // POST /upload-image — requires auth (checked inside), but is its own endpoint, not an /ai/* action.
    if (url.pathname === '/upload-image') {
      return handleImageUpload(request, env, cors);
    }

    // POST /ai/enhance-image — BL-001 (FR-1.1) รับ/คืนภาพ ไม่ใช่ข้อความ จึงแยกจาก ACTIONS ด้านล่าง
    if (url.pathname === '/ai/enhance-image') {
      return handleImageEnhance(request, env, ctx, cors);
    }

    // POST /notify/new-account — BL-020 AC ข้อ 1 (อีเมลแจ้งอาจารย์เมื่อมีบัญชีใหม่)
    if (url.pathname === '/notify/new-account') {
      return handleNewAccountNotify(request, env, cors);
    }

    // BL-014 — Access Log: fired on every page load, logged-in or not, so it lives outside the
    // /ai/ ID-token-required routing below. Client never sends ip/user_account_id itself (both
    // are forgeable) — the Worker reads the real IP off Cloudflare's own header and verifies any
    // token that IS present before trusting a uid.
    if (url.pathname === '/log-access') {
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      const userAgent = request.headers.get('User-Agent') || 'unknown';

      let payload = {};
      try { payload = await request.json(); } catch (e) { /* action optional — still log the hit */ }

      const authHeader = request.headers.get('Authorization') || '';
      const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
      let uid = null;
      if (idToken) {
        try {
          uid = (await verifyFirebaseIdToken(idToken, env.FIREBASE_PROJECT_ID)).uid;
        } catch (e) {
          uid = null; // โทเคนหมดอายุ/ไม่ถูกต้อง — ยัง log ต่อแบบ anonymous แทนที่จะปฏิเสธทั้ง request
        }
      }

      // ตอบกลับให้เร็วที่สุดโดยไม่รอผลเขียนจริง (เหมือน pattern ของ AiAssistLogs) — ใช้
      // ctx.waitUntil() เสมอ ไม่งั้น Cloudflare Workers จะฆ่า promise นี้ทิ้งทันทีที่ตอบกลับไปแล้ว
      ctx.waitUntil(
        writeAccessLog(env, { ip, userAgent, action: payload.action, uid }).catch((e) => {
          console.error('writeAccessLog failed', e);
        })
      );
      return json({ ok: true }, 200, cors);
    }

    const action = url.pathname.replace(/^\/ai\//, '');
    const spec = ACTIONS[action];
    if (!spec) return json({ ok: false, error: 'ไม่รู้จัก action นี้: ' + action }, 404, cors);

    const authHeader = request.headers.get('Authorization') || '';
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!idToken) return json({ ok: false, error: 'ต้อง login ก่อนใช้งานฟีเจอร์ AI นี้' }, 401, cors);

    let uid;
    try {
      const verified = await verifyFirebaseIdToken(idToken, env.FIREBASE_PROJECT_ID);
      uid = verified.uid;
    } catch (e) {
      return json({ ok: false, error: 'ยืนยันตัวตนไม่สำเร็จ: ' + e.message }, 401, cors);
    }

    if (spec.requireRole) {
      let role = null;
      try {
        role = await getFirestoreUserRole(idToken, env.FIREBASE_PROJECT_ID, uid);
      } catch (e) {
        return json({ ok: false, error: e.message }, 500, cors);
      }
      if (role !== spec.requireRole) {
        return json({ ok: false, error: 'ฟีเจอร์นี้ใช้ได้เฉพาะบทบาท ' + spec.requireRole + ' เท่านั้น' }, 403, cors);
      }
    }

    if (!env.OPENROUTER_API_KEY) {
      return json({ ok: false, error: 'AI backend ยังไม่ได้ตั้งค่า OPENROUTER_API_KEY (ผู้ดูแลระบบต้องรัน wrangler secret put)' }, 503, cors);
    }

    let payload = {};
    try {
      payload = await request.json();
    } catch (e) {
      return json({ ok: false, error: 'รูปแบบ request ไม่ถูกต้อง (ต้องเป็น JSON)' }, 400, cors);
    }

    const messages = spec.buildMessages(payload);
    try {
      const { text: result, model } = await callOpenRouter(env, messages);
      // fire-and-forget แบบไม่ block response — แต่ต้องใช้ ctx.waitUntil() เสมอ ไม่งั้น Cloudflare
      // Workers จะฆ่า promise นี้ทิ้งทันทีที่ response ถูกส่งกลับไปแล้ว (พบบั๊กนี้จริงตอนทดสอบ:
      // ยิง request ตรงๆ ทีละครั้งแล้วรอ log ก่อนค่อยยิงต่อ เขียนสำเร็จ แต่ยิงรัวๆ จาก browser จริง
      // ไม่เขียนเลยสักครั้ง — สาเหตุคือ isolate ถูกฆ่าก่อน fetch() ไป Firestore เสร็จ)
      ctx.waitUntil(logAiAssistUse(env, idToken, uid, action, payload, result, null, model));
      return json({ ok: true, result }, 200, cors);
    } catch (e) {
      const message = e.message;
      ctx.waitUntil(logAiAssistUse(env, idToken, uid, action, payload, null, message));
      return json({ ok: false, error: message }, 502, cors);
    }
  },
};
