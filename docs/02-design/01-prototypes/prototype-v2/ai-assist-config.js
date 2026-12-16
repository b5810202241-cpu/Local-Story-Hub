// NOT a secret anymore (see ai-assist-config.example.js for why) — still committed as its
// own file (rather than hardcoded in each HTML page) so deploying a new Worker only needs
// one line changed here. Set to the deployed Worker (cf-worker/, `npx wrangler deploy`).
window.LSH_AI_PROXY_URL = "https://lsh-ai-proxy.lsh-ai-proxy.workers.dev";

// BL-001 ปุ่ม "ให้ AI ปรับภาพ" — ปิดไว้ก่อน (ไม่มีโมเดลสร้างภาพฟรี) เปิดคืนหลังเติมเครดิต OpenRouter:
// ตั้งเป็น true ที่นี่ และตั้ง AI_IMAGE_ENHANCE_ENABLED = "true" ใน cf-worker/wrangler.toml
window.LSH_AI_IMAGE_ENHANCE_ENABLED = false;
