# Deploy อัตโนมัติด้วย GitHub Actions

ตั้งแต่ 2026-12-16 ทุกครั้งที่มีโค้ดเข้า `main` (merge PR หรือ push) GitHub Actions จะ deploy ให้เองทั้งหมด
ตาม `.github/workflows/deploy.yml`:

1. **Cloudflare Worker** (`cf-worker/`) — `wrangler deploy` + ตั้ง secret ของ Worker จาก GitHub secrets
2. **Firebase** — `firestore.rules` + Hosting (หน้าเว็บใน `docs/02-design/01-prototypes/prototype-v2/`)
3. **ตรวจหลัง deploy** — เปิดเว็บจริงเทียบกับไฟล์ใน commit นั้น ถ้าไม่ตรงงานจะขึ้นสีแดง

ไม่ต้องรัน `wrangler deploy` / `firebase deploy` บนเครื่องเองอีก — ดูผลได้ที่แท็บ **Actions** ของ repo
และสั่งรันซ้ำเองได้ที่ Actions → **Deploy** → **Run workflow**

## ตั้งค่าครั้งเดียว: ใส่ secret ใน GitHub

ที่ repo บน GitHub → **Settings** → **Secrets and variables** → **Actions** → **New repository secret**
ใส่ชื่อ (Name) ให้ตรงตามตารางเป๊ะ แล้ววางค่า (Secret) ทีละตัว

| Name | จำเป็น | เอามาจากไหน |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | ✅ | ดูข้อ 1 ด้านล่าง |
| `CLOUDFLARE_ACCOUNT_ID` | ✅ | ดูข้อ 2 ด้านล่าง |
| `FIREBASE_TOKEN` | ✅ (หรือใช้ `FIREBASE_DEPLOY_SERVICE_ACCOUNT` แทน) | ดูข้อ 3 ด้านล่าง |
| `OPENROUTER_API_KEY` | ไม่บังคับ | https://openrouter.ai/keys — ถ้าตั้งไว้ workflow จะส่งให้ Worker ทุกครั้งที่ deploy |
| `RESEND_API_KEY` | ไม่บังคับ | https://resend.com/api-keys |
| `TEACHER_NOTIFY_EMAILS` | ไม่บังคับ | อีเมลอาจารย์ คั่นด้วย `,` |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | ไม่บังคับ | ไฟล์ JSON ของ service account ที่ใช้กับ Access Log (เนื้อหาทั้งไฟล์) |

secret 4 ตัวล่าง (ไม่บังคับ) ถ้าไม่ตั้งใน GitHub workflow จะ**ไม่แตะ**ค่าที่ตั้งไว้บน Cloudflare อยู่แล้ว
ถ้าตั้ง จะเขียนทับค่าบน Cloudflare ทุกครั้งที่ deploy (แก้ key ที่ GitHub ที่เดียวพอ)

### 1. `CLOUDFLARE_API_TOKEN`

1. เปิด https://dash.cloudflare.com/profile/api-tokens → **Create Token**
2. ที่แถว **Edit Cloudflare Workers** กด **Use template**
3. **Account Resources**: เลือก Include → บัญชีของคุณ / **Zone Resources**: เลือก Include → All zones
4. **Continue to summary** → **Create Token** → กด copy (จะเห็นแค่ครั้งเดียว)

### 2. `CLOUDFLARE_ACCOUNT_ID`

เปิด https://dash.cloudflare.com → เมนู **Workers & Pages** → copy **Account ID** ที่แถบด้านขวา

### 3. `FIREBASE_TOKEN`

บนเครื่องที่เคย `firebase login` แล้ว รัน:

```bash
firebase login:ci
```

เบราว์เซอร์จะเปิดให้กดอนุญาต แล้ว terminal จะแสดง token ยาวๆ (ขึ้นต้นด้วย `1//`) — copy ไปใส่เป็น secret

> Firebase CLI แจ้งว่า `login:ci` จะเลิกใช้ในอนาคต ถ้าวันหนึ่งใช้ไม่ได้ ให้ใช้ service account แทน:
> Firebase Console → Project settings → Service accounts → ไปที่ Google Cloud Console → สร้าง service
> account ใหม่ ให้ role **Firebase Admin** → Keys → Add key → JSON → นำเนื้อหาทั้งไฟล์ไปใส่เป็น secret
> `FIREBASE_DEPLOY_SERVICE_ACCOUNT` (ถ้ามีทั้งสองตัว workflow ใช้ service account)

## หลังตั้ง secret เสร็จ

ไปที่แท็บ **Actions** → **Deploy** → **Run workflow** (branch `main`) → รอจนขึ้นเครื่องหมายถูกสีเขียวทั้ง 2 งาน
ถ้าขึ้นสีแดง ให้กดเข้าไปดูขั้นที่ล้ม — ข้อความ error จะบอกว่าขาด secret ตัวไหนหรือติดตรงไหน
