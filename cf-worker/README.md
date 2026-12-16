# lsh-ai-proxy — Cloudflare Worker (AI backend proxy + Access Log)

> ชื่อ Worker (`lsh-ai-proxy`) เป็นชื่อเดิมจากตอนที่มีแค่ AI proxy — ตั้งแต่ 2026-09-23 (Part 5)
> Worker เดียวกันนี้ยังรับผิดชอบ endpoint `/log-access` (BL-014 — Access Log) ด้วย ไม่ได้แยก
> Worker ใหม่ เพราะ Worker นี้แก้ปัญหาเดียวกันทั้งคู่ (ต้องมี server ที่เห็น IP จริง/verify token
> ได้ ซึ่ง client-side JS ทำเองไม่ได้)

แทนที่รูปแบบเดิมที่เรียก OpenRouter ตรงจาก browser พร้อม API key ฝัง client-side
(`docs/02-design/01-prototypes/prototype-v2/ai-assist-config.js`) — key ไม่ต้องอยู่ฝั่ง client
อีกต่อไป เก็บเป็น Cloudflare secret แทน

เลือกใช้ Cloudflare Workers แทน Firebase Cloud Functions เพราะผู้ใช้ไม่ต้องการผูกบัตรเครดิตกับ
Firebase (Cloud Functions บังคับต้องอัปเกรดเป็นแผน Blaze) — Cloudflare Workers free tier ใช้ได้
โดยไม่ต้องผูกบัตร (100,000 requests/วัน)

## Endpoints

ทุก endpoint เป็น `POST /ai/<action>` ต้องแนบ header `Authorization: Bearer <Firebase ID token>`
เสมอ (ยืนยันตัวตนด้วย public key ของ Firebase ผ่าน Web Crypto API — ไม่ได้ใช้ Firebase Admin SDK
เพราะเป็น Node-only ใช้บน Workers ไม่ได้)

| Action | ใช้โดย | Payload | Business Rule |
|---|---|---|---|
| `rewrite-description` | นิสิต (`student-publish.html`) | `{ title, community, draftDesc }` | ของเดิม ย้ายมาเรียกผ่าน Worker |
| `summarize-pending` | อาจารย์ (`admin-review-student-work.html`) — **ต้อง role=teacher เท่านั้น** | `{ works: [{title, requesterName, community, content}] }` | ของเดิม ย้ายมาเรียกผ่าน Worker |
| `caption` | ชุมชน (`community-create-content.html`) | `{ keywords }` | FR-1.2 |
| `translate` | ชุมชน + นักท่องเที่ยว (`community-create-content.html`, `tourist-story-detail.html`) | `{ text }` (ไทย→อังกฤษ) | FR-1.3, FR-2.2 |
| `seo` | ชุมชน (`community-create-content.html`) | `{ text }` | FR-1.4 |
| `story-suggestion` | ชุมชน (`community-create-content.html`) | `{ topic }` | FR-1.5 |

| `enhance-image` | ชุมชน (`community-create-content.html`) | `{ imageUrl }` — URL จาก `/upload-image` ของผู้เรียกเองเท่านั้น | FR-1.1 (BL-001) — ดูหัวข้อด้านล่าง |

### โมเดล AI ที่ใช้ (เปลี่ยน 2026-12-16 — ใช้โมเดลฟรี)

บัญชี OpenRouter ของโปรเจกต์ยังไม่เติมเครดิต จึงตั้ง `AI_MODEL = "free"` ใน `wrangler.toml`:
Worker ดึงรายชื่อโมเดล `:free` ที่ OpenRouter เปิดอยู่จริง (`GET /api/v1/models`, cache 1 ชั่วโมง) แล้วลองทีละตัว
(ตามลำดับ `FREE_MODEL_PREFERENCE` ก่อน, สูงสุด 4 ตัว, รวมไม่เกิน 30 วินาที) — ตัวไหนไม่ว่าง/ถูกถอด/ตอบว่างจะสลับไปตัวถัดไปเอง
โมเดลที่ตอบจริงถูกบันทึกในช่อง `model` ของ `AiAssistLogs` — ข้อจำกัดของโมเดลฟรี: จำนวนครั้งต่อวันจำกัด (ทั้งบัญชี)
ถ้าโควตาวันนั้นหมดผู้ใช้จะเห็น "โควตา AI ฟรีของวันนี้ใช้ครบแล้ว"
**กลับไปใช้โมเดลเสียเงิน** (หลังเติมเครดิต): ตั้ง `AI_MODEL = "google/gemini-2.5-flash-lite"` (ใส่หลายตัวคั่นด้วย `,` ได้)

**AI ปรับภาพปิดไว้ชั่วคราว** (ไม่มีโมเดลสร้างภาพฟรี): `AI_IMAGE_ENHANCE_ENABLED = "false"` ใน `wrangler.toml`
(endpoint ตอบ 503) และ `window.LSH_AI_IMAGE_ENHANCE_ENABLED = false` ใน `ai-assist-config.js` (ซ่อนปุ่ม) —
เปิดคืนหลังเติมเครดิต: ตั้งทั้งสองค่าเป็น true แล้ว merge เข้า main

### `POST /ai/enhance-image` (เพิ่ม 2026-12-16 — BL-001 / FR-1.1 AI ปรับภาพให้สวย)

- รับ `{ imageUrl }` ที่ต้องเป็น URL `https://<worker>/image/community/<uid ของผู้เรียก>/...` เท่านั้น
  (ภาพของคนอื่น/URL ภายนอก → 403) Worker อ่านไบต์ต้นฉบับจากที่เก็บภาพ (Firestore/R2) ตรงๆ ไม่ fetch URL ภายนอก (กัน SSRF)
- ส่งภาพไปยังโมเดลที่ส่งออกภาพได้บน OpenRouter (`AI_IMAGE_MODEL`, ค่าเริ่มต้น
  `google/gemini-2.5-flash-image`) ด้วย `OPENROUTER_API_KEY` ตัวเดิม — ไม่ต้องสมัครผู้ให้บริการใหม่
  prompt สั่งให้ปรับแสง/สี/ความคมชัดเท่านั้น ห้ามเพิ่ม/ลบ/เปลี่ยนวัตถุในภาพ
- เก็บผลเป็นภาพ **ใหม่** (`community/<uid>/<ts>-enhanced-<uuid>.<ext>`) ไม่ทับต้นฉบับ
  คืน `{ ok: true, url, originalUrl }` — หน้าเว็บแสดงสองภาพเทียบกันให้ผู้ใช้เลือก (AC ข้อ 2: เลือก
  ต้นฉบับได้เสมอ) แล้วค่อยบันทึก URL ที่เลือกลง `CommunityContent.imageUrl`
- รองรับ JPEG/PNG/WEBP (GIF → 415), timeout 60 วินาที, log ลง `AiAssistLogs` (`action: enhance-image`)
  ทั้งสำเร็จ/ไม่สำเร็จ เหมือน action อื่น
- ค่าใช้จ่าย: โมเดลสร้างภาพคิดเงินต่อภาพผลลัพธ์บน OpenRouter (แพงกว่าข้อความ) — ตรวจราคาปัจจุบัน
  ของโมเดลที่เลือกก่อนเปิดใช้จริง เปลี่ยนโมเดลได้ที่ `AI_IMAGE_MODEL` ใน `wrangler.toml`

### `POST /notify/new-account` (เพิ่ม 2026-12-16 — BL-020 AC ข้อ 1 อีเมลแจ้งอาจารย์)

- เรียกจาก `student-publish.html`/`community-register.html` ทันทีหลังสมัครสำเร็จ (fire-and-forget)
  ต้องแนบ ID token — **client ไม่ส่งข้อมูลบัญชีมาเลย** Worker อ่าน `users/{uid}` ของผู้เรียกเองจาก
  Firestore ด้วย token นั้น จึงแจ้งเตือนได้เฉพาะบัญชีตัวเองที่ `role` เป็น `student`/`community`
  และ `status == 'รออนุมัติ'` เท่านั้น (อื่นๆ → 409)
- ส่งอีเมลผ่าน [Resend](https://resend.com) HTTP API (free tier ไม่ต้องผูกบัตร) ไปยังทุกอีเมลใน
  `TEACHER_NOTIFY_EMAILS` (คั่นด้วย `,`) พร้อมชื่อ/อีเมล/บทบาท (+ข้อมูลยืนยันตัวตนของชุมชน) และลิงก์
  ไปหน้า `admin-review-student-work.html` (`ADMIN_REVIEW_URL` เปลี่ยนได้)
- ส่งได้ **ครั้งเดียวต่อ uid** — หลังส่งสำเร็จ Worker สร้างเอกสาร `AccountNotifications/{uid}` ด้วย token
  ของผู้สมัครเอง (rules: สร้างได้ครั้งเดียว แก้/ลบไม่ได้) และตรวจเอกสารนี้ก่อนส่งทุกครั้ง
- ถ้ายังไม่ตั้ง `RESEND_API_KEY`/`TEACHER_NOTIFY_EMAILS` → 503 และหน้าเว็บเงียบไว้ (ผู้สมัครไม่เห็น
  error) อาจารย์ยังเห็นบัญชีใหม่ในหน้า admin แบบ real-time ตามเดิม
- `NOTIFY_FROM_EMAIL` ค่าเริ่มต้น `Local Story Hub <onboarding@resend.dev>` — ที่อยู่ทดสอบของ Resend
  ส่งได้เฉพาะไปยังอีเมลเจ้าของบัญชี Resend เท่านั้น ถ้าจะส่งถึงอาจารย์หลายคนต้อง verify โดเมนของตัวเอง
  ใน Resend แล้วตั้ง `NOTIFY_FROM_EMAIL` เป็นที่อยู่บนโดเมนนั้น

### `POST /upload-image` + `GET /image/<key>` (เพิ่ม 2026-09-23, เปลี่ยนที่เก็บ 2026-12-16 — BL-001)

อัปโหลด/ดึงรูปภาพที่ชุมชนอัปโหลดใน `community-create-content.html`

**ที่เก็บภาพ: Firestore (ค่าเริ่มต้น) หรือ Cloudflare R2 (ถ้าผูก `IMAGES_BUCKET`)** — เดิมใช้ R2 อย่างเดียว
แต่การเปิดใช้ R2 บังคับให้ผูกบัตรเครดิตกับบัญชี Cloudflare แม้ใช้ไม่เกิน free tier (wrangler error 10042)
ผู้ใช้เลือกไม่ผูกบัตร (2026-12-16) จึงเปลี่ยนให้ Worker เก็บภาพใน **Firestore** (แผน Spark ไม่ต้องผูกบัตร)
เมื่อไม่มี binding และใช้ R2 เมื่อมี binding — สลับได้ที่ `wrangler.toml` อย่างเดียว ไม่ต้องแก้โค้ด

- โครงสร้างใน Firestore: `CommunityImages/{uid}~{file}` (`ownerId`, `mimeType`, `chunkCount`, `createdAt`)
  + `CommunityImages/{uid}~{file}/chunks/{0..7}` (`data`: bytes ไม่เกิน 900,000 ไบต์) — แบ่ง chunk เพราะเอกสาร
  Firestore จำกัด 1 MiB (ภาพจาก AI อาจใหญ่กว่านั้น) เขียน chunk ก่อนแล้วค่อยเขียน metadata (อัปโหลดค้างครึ่งทาง = ไม่พบภาพ)
- Worker เขียนด้วย **ID token ของผู้อัปโหลดเอง** — `firestore.rules` บังคับให้ doc id ขึ้นต้นด้วย `<uid ผู้เขียน>~`
  จึงเขียนภาพในชื่อคนอื่นไม่ได้, อ่านได้แบบ public, ไม่มี update/delete — **ต้อง deploy rules ใหม่ด้วย**
  (`firebase deploy --only firestore:rules`)
- หน้าเว็บย่อภาพก่อนอัปโหลด (ด้านยาวไม่เกิน 1600px, JPEG คุณภาพ 0.85, ใช้ไฟล์ที่เล็กกว่าเสมอ, GIF ไม่ย่อ)
  ภาพถ่ายทั่วไปจึงเหลือราว 150–500KB = 1 chunk — ประหยัดโควตาอ่าน/เขียนรายวันของ free tier
  (ดูภาพ 1 ครั้ง = อ่าน 1 + จำนวน chunk เอกสาร)
- URL ยังเป็น `https://<worker>/image/community/<uid>/<file>` เหมือนเดิมทั้งสองแบบ ค่า
  `CommunityContent.imageUrl` และหน้าที่แสดงภาพจึงไม่ต้องเปลี่ยน

- **`POST /upload-image`** — ต้องแนบ `Authorization: Bearer <Firebase ID token>` เหมือน `/ai/*`
  (ไม่ใช่ anonymous เหมือน `/log-access`) body เป็นไบต์ไฟล์ภาพดิบ ไม่ใช่ JSON, header
  `Content-Type` ต้องเป็น `image/jpeg` / `image/png` / `image/webp` / `image/gif` เท่านั้น
  จำกัดขนาดไม่เกิน 5MB — คืนค่า `{ ok: true, url: "https://<worker>/image/<key>" }`
- **`GET /image/<key>`** — **ไม่บังคับ login** (ตั้งใจ) เพราะรูปภาพประกอบคอนเทนต์ที่เผยแพร่แล้ว
  ต้องดูได้แบบ public เหมือนหน้าอื่นที่ไม่ต้อง login (เช่น `published-works.html`) — cache
  `max-age=31536000, immutable` เพราะแต่ละ key ไม่ถูก overwrite ซ้ำ (อัปโหลดใหม่ = key ใหม่เสมอ)
  เสิร์ฟเฉพาะ key รูปแบบ `community/<uid>/<file>` เท่านั้น

response ทุก endpoint: `{ ok: true, result: "..." }` หรือ `{ ok: false, error: "..." }`

Log การเรียกทุกครั้ง (สำเร็จ/ไม่สำเร็จ) ถูกเขียนลง Firestore collection `AiAssistLogs` ผ่าน
Firestore REST API โดยใช้ ID token ของผู้เรียกเอง (ไม่ต้องมี service account key เพิ่มในนี้เลย —
ใช้สิทธิ์ตาม `firestore.rules` ที่มีอยู่แล้ว)

### `POST /log-access` (เพิ่ม 2026-09-23, Part 5 — BL-014, Access Log)

ต่างจาก endpoint `/ai/*` ด้านบนตรงที่**ไม่บังคับต้องมี ID token** — ต้อง log ได้แม้ผู้เข้าชมไม่เคย
login เลย (พ.ร.บ. คอมพิวเตอร์บังคับเก็บ log ของทุกคนที่เข้าใช้งาน ไม่ใช่แค่คนที่ login) แนบ token
มาด้วยก็ได้ (ไม่บังคับ) — ถ้าแนบมาและ valid จะบันทึก `user_account_id` ไปด้วย ถ้าไม่มี/ไม่ valid ก็
ยัง log ต่อแบบ anonymous (ไม่ปฏิเสธ request)

| Field ที่ Worker เติมเอง | ที่มา |
|---|---|
| `ip_address` | header `CF-Connecting-IP` ที่ Cloudflare ใส่ให้อัตโนมัติ (client ปลอมไม่ได้) |
| `user_agent` | header `User-Agent` ของ request |
| `user_account_id` | ผลจาก verify ID token ถ้ามีแนบมาและ valid เท่านั้น (ไม่เชื่อ field `uid` ที่ client ส่งมาตรงๆ) |
| `timestamp` | เวลาที่ Worker รับ request |

Payload จาก client มีแค่ `{ action }` (ข้อความสั้นๆ บอกว่ากำลังดูหน้าไหน เช่น `view:tourist-home-consent.html`)

**เขียนด้วย ID token ของ uid คงที่ `access-log-worker` แทน ID token ของผู้เรียก** (ต่างจาก
endpoint อื่นทั้งหมดในไฟล์นี้ที่ใช้ token ของผู้เรียกเอง) เพราะผู้เรียกอาจไม่มี ID token เลย
(anonymous) — Worker เซ็น **Firebase custom token** สำหรับ uid นี้ด้วย private key ของ service
account แล้วแลกเป็น ID token จริงผ่าน `signInWithCustomToken` (ดูเหตุผลเต็มที่คอมเมนต์บนสุดของ
`src/index.js` ส่วน "Firestore access for anonymous /log-access writes")

⚠️ **แก้ไข 2026-09-23 (จำกัดสิทธิ์แคบลงจากการออกแบบรอบแรก)**: เดิมทีเดียวใช้ OAuth2 access token
ที่มี scope `datastore` ซึ่ง **บายพาส `firestore.rules` ไปเลยทั้งระบบ** (เหมือนที่
`firebase-admin`/`LSH/scripts/seed-firestore.js` ทำ) — ผู้ประสานงานรีวิวแล้วเห็นว่าเสี่ยงเกินไป
(secret หลุด = เข้าถึงทั้งฐานข้อมูลได้) จึงเปลี่ยนมาใช้วิธีนี้แทน: การเขียนยังผ่าน
`firestore.rules` ตามปกติ เพียงแต่ authenticate เป็น uid พิเศษที่ไม่ตรงกับผู้ใช้จริงคนไหนเลย
(`access-log-worker`) ซึ่ง rule อนุญาตให้ทำได้แค่ `create` บน `AccessLogs` เท่านั้น ไม่มีสิทธิ์อื่น
เลยในทั้งระบบ — ถ้า secret หลุด ผลกระทบจึงจำกัดอยู่แค่ "เขียน AccessLogs ปลอมได้" ไม่ใช่
"เข้าถึง/แก้ไขข้อมูลทุกอย่างในฐานข้อมูล" **ความเสี่ยงที่ยังเหลืออยู่**: private key เดียวกันนี้ใช้
เซ็น custom token ได้ (ในทางเทคนิค) สำหรับ uid ไหนก็ได้ ไม่ใช่แค่ `access-log-worker` — ถ้า key
หลุดจริง คนร้ายสามารถปลอมเป็น uid อื่น (เช่น uid ของอาจารย์) แล้วใช้สิทธิ์เท่าที่ `firestore.rules`
อนุญาตให้ role นั้นทำได้ ไม่ใช่ "แค่เขียน AccessLogs" เป๊ะๆ ตามที่ตั้งใจ 100% — แต่ยังแคบกว่าการ
บายพาส rule ทั้งระบบมาก เพราะยังต้องอิงกับสิทธิ์ที่ rule กำหนดไว้ต่อ uid นั้นเสมอ ไม่ใช่เข้าถึงได้
ทุกอย่างแบบไม่มีเงื่อนไข — เก็บ `FIREBASE_SERVICE_ACCOUNT_JSON` เป็นความลับอย่างเข้มงวดเหมือนเดิม

**ต้องมี secret เพิ่ม 1 ตัว**: `FIREBASE_SERVICE_ACCOUNT_JSON` — service account key (คนละตัวกับ
`LSH/serviceAccountKey.json` เดิมที่ใช้ตอน seed ข้อมูล จะสร้างใหม่หรือใช้ตัวเดิมก็ได้) วิธีขอ:
Firebase Console → โปรเจกต์ `lsh-nammon` → ⚙️ Project Settings → Service Accounts → Generate new
private key → ดาวน์โหลดไฟล์ JSON แล้วตั้งเป็น secret (ดูขั้นตอน `wrangler secret put` ด้านล่าง —
วางเนื้อหาไฟล์ JSON ทั้งไฟล์เป็นสตริงเดียวตอนถูกถาม) — **ต้องมีอีก var 1 ตัวที่ไม่ใช่ secret**:
`FIREBASE_WEB_API_KEY` ตั้งไว้ใน `wrangler.toml` แล้ว (ค่าเดียวกับ `apiKey` ใน
`docs/02-design/01-prototypes/prototype-v2/firebase-config.js` — เป็น public key ไม่ใช่ความลับ)

### response ทุก endpoint

`{ ok: true, result: "..." }` หรือ `{ ok: false, error: "..." }` — ยกเว้น `/log-access` ที่ตอบแค่
`{ ok: true }` เสมอ (ไม่รอผลเขียนจริงก่อนตอบ — ดู `ctx.waitUntil()` ในโค้ด)

## Deploy จริง (ต้องทำเองเท่านั้น — agent ห้ามรันขั้นตอนนี้)

> **ตั้งแต่ 2026-12-16 ใช้ GitHub Actions deploy อัตโนมัติแทน** (`.github/workflows/deploy.yml`) — ดู
> `docs/deploy-github-actions.md` ขั้นตอนด้านล่างใช้เฉพาะตอนต้องการ deploy เองจากเครื่อง

```bash
cd cf-worker
npm install
npx wrangler login          # เปิดเบราว์เซอร์ให้ login ด้วยบัญชี Cloudflare ของคุณ (สมัครฟรีได้ที่ dash.cloudflare.com ถ้ายังไม่มี — ไม่ต้องผูกบัตร)
npx wrangler secret put OPENROUTER_API_KEY            # แปะ API key จริงจาก https://openrouter.ai/keys ตอนถูกถาม
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT_JSON # แปะเนื้อหาไฟล์ JSON ทั้งไฟล์ (ดูวิธีขอด้านบน § /log-access)
npx wrangler secret put RESEND_API_KEY                # BL-020 — API key จาก https://resend.com/api-keys
npx wrangler secret put TEACHER_NOTIFY_EMAILS         # BL-020 — อีเมลอาจารย์ คั่นด้วย , (เก็บเป็น secret เพื่อไม่ commit อีเมลจริงเข้า repo)
npx wrangler deploy
cd .. && firebase deploy --only firestore:rules,hosting   # rules ของ CommunityImages/AccountNotifications + หน้าเว็บ
```

หลัง deploy สำเร็จจะได้ URL รูปแบบ `https://lsh-ai-proxy.<your-subdomain>.workers.dev` — เอา URL
นี้ไปตั้งเป็น `window.LSH_AI_PROXY_URL` ใน `docs/02-design/01-prototypes/prototype-v2/ai-assist-config.js`
(ดูตัวอย่างใน `ai-assist-config.example.js` ที่อัปเดตแล้ว) แล้ว deploy hosting ใหม่อีกครั้ง

### ตั้งค่า Firestore TTL policy (BL-014 — ลบ Access Log อัตโนมัติหลัง 90 วัน)

ไม่ต้องเขียน scheduled function ลบเองเลย — Firestore มีฟีเจอร์ TTL (Time-to-Live) ในตัวที่ใช้ได้
บนแผนฟรี Spark โดยตรง (ไม่ต้องอัปเกรด Blaze) ตั้งค่าผ่าน Firebase Console ครั้งเดียว **หลัง deploy
Worker แล้ว**:

1. ต้องมีเอกสารอย่างน้อย 1 ชิ้นใน collection `AccessLogs` ก่อน Console ถึงจะรู้จัก collection group
   นี้ (เข้าเว็บที่ deploy แล้วสักครั้งหลังตั้งค่า secret ครบ)
2. ไปที่ [Firebase Console](https://console.firebase.google.com/project/lsh-nammon/firestore) →
   Firestore Database → แท็บ **Time-to-live** (อยู่แถวเดียวกับแท็บ Data/Rules/Indexes)
3. กด **Create policy** → Collection group ID: `AccessLogs` → Timestamp field: **`expires_at`**
   (⚠️ ไม่ใช่ `timestamp`) → บันทึก

**ทำไมต้องเป็น `expires_at` ไม่ใช่ `timestamp`**: Firestore TTL ลบเอกสารเมื่อเวลาปัจจุบันเลย
"ค่าที่เก็บใน field นั้นตรงๆ" ไปแล้ว (field ต้องเป็นเวลาหมดอายุจริง ไม่ใช่ระยะห่าง/เวลาที่เกิดเหตุ) —
`timestamp` ใน field ที่ Business Rule กำหนด หมายถึง "เวลาที่เข้าใช้งานจริง" (ใช้แสดงในหน้า Access
Log ของอาจารย์) จึงเก็บ field แยกต่างหากชื่อ `expires_at` = `timestamp + 90 วัน` ไว้เฉพาะให้ TTL
policy อ่านเท่านั้น (ดูคอมเมนต์ใน `src/index.js` § `writeAccessLog`) — เอกสารจะถูกลบภายในไม่กี่วัน
หลังพ้น `expires_at` ไปแล้ว (Firestore ไม่รับประกันลบทันทีเป๊ะวินาที แต่ไม่ลบก่อนกำหนดแน่นอน)

## ทดสอบ local (ไม่ต้อง login Cloudflare)

```bash
cd cf-worker
npm install
cp .dev.vars.example .dev.vars   # แล้วใส่ API key + service account จริงถ้ามี (ไม่บังคับ — ทดสอบ auth/routing ได้แม้ไม่มี key จริง)
npx wrangler dev
```

`wrangler dev` รันในโหมด local ได้โดยไม่ต้อง login — ใช้ทดสอบ routing/auth verification/CORS ได้
ครบ มีแค่การเรียก OpenRouter/Firestore จริงเท่านั้นที่ต้องมี key จริงถึงจะได้ผลจริง

## ความปลอดภัย

- API key ของ OpenRouter อยู่เป็น Cloudflare secret เท่านั้น ไม่เคยอยู่ในโค้ดที่ commit หรือส่งถึง
  browser เลย
- ทุก request ต้องมี Firebase ID token ที่ valid (verify ด้วย public key ของ Firebase ผ่าน Web
  Crypto API — เช็ค signature, `exp`, `aud`, `iss` ครบ) กันคนนอกยิง endpoint ตรงมาใช้ quota ฟรี
- `summarize-pending` ตรวจ role เพิ่มว่าต้องเป็น `teacher` เท่านั้น (อ่าน `users/{uid}` ผ่าน
  Firestore REST API ด้วย ID token ของผู้เรียกเอง — ใช้สิทธิ์ self-read ที่มีอยู่แล้วใน
  `firestore.rules` ไม่ต้องมี service account เพิ่ม)
- prompt ของทุก action ถูกประกอบขึ้นฝั่งเซิร์ฟเวอร์จาก field ข้อมูลดิบที่ client ส่งมาเท่านั้น
  (ไม่รับ prompt สำเร็จรูปจาก client) กันคนยิง endpoint ตรงไปสั่งให้ AI ทำงานนอกสโคป
- CORS จำกัดเฉพาะ origin ใน `ALLOWED_ORIGINS` (ตั้งค่าใน `wrangler.toml`) บวก `localhost` (ทุก
  port) สำหรับตอน dev เท่านั้น
- `/upload-image` ต้องมี ID token ที่ valid เหมือน `/ai/*` (กันคนนอกยิงอัปโหลดตรงเข้ามาใช้ quota
  ฟรีของ R2), เช็ค `Content-Type` เทียบ allowlist ภาพจริงเท่านั้น (JPEG/PNG/WEBP/GIF) และจำกัด
  ขนาดไม่เกิน 5MB ต่อไฟล์ — `/image/<key>` เปิด public โดยตั้งใจ (ดูเหตุผลในหัวข้อ endpoint ด้านบน)
