// NOT a secret anymore (see ai-assist-config.example.js for why) — still committed as its
// own file (rather than hardcoded in each HTML page) so deploying a new Worker only needs
// one line changed here. Set to the deployed Worker (cf-worker/, `npx wrangler deploy`).
window.LSH_AI_PROXY_URL = "https://lsh-ai-proxy.lsh-ai-proxy.workers.dev";
