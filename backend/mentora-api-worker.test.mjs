// Tests locaux API Mentora : node backend/mentora-api-worker.test.mjs
import worker from "./mentora-api-worker.js";
let pass = 0, fail = 0;
const check = (name, cond) => { cond ? pass++ : fail++; console.log((cond ? "PASS " : "FAIL ") + name); };

const usageRow = { user_id: "u1", percent_used: 0, cycle_start: new Date().toISOString(),
  reset_at: new Date(Date.now() + 8 * 864e5).toISOString(), intensive: false };
let savedUsage = null;
globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url.includes("/auth/v1/user"))
    return (opts.headers.Authorization === "Bearer good")
      ? Response.json({ id: "u1", email: "test@example.com" }) : new Response("no", { status: 401 });
  if (url.includes("/rest/v1/profiles")) return Response.json([{ plan: "gratuit", email: "test@example.com" }]);
  if (url.includes("/rest/v1/usage") && (opts.method || "GET") === "GET") return Response.json([usageRow]);
  if (url.includes("/rest/v1/usage")) { savedUsage = JSON.parse(opts.body); return new Response(null, { status: 201 }); }
  if (url.includes("generativelanguage.googleapis.com"))
    return Response.json({ candidates: [{ content: { parts: [{ text: "Bonjour de Mentora" }] } }] });
  throw new Error("unexpected fetch " + url);
};
let lastImage = null;
const env = { GEMINI_API_KEY: "test-key", SUPABASE_URL: "https://sb.example", SUPABASE_SERVICE_ROLE_KEY: "svc",
  AI: { run: async (model, input) => { lastImage = { model, input }; return { image: btoa("fakejpeg") }; } } };
const req = (path, opts = {}) => new Request("https://api.example" + path,
  { headers: { Origin: "https://mentora-discord.github.io", "Content-Type": "application/json", ...(opts.auth ? { Authorization: "Bearer good" } : {}) },
    method: opts.method || "GET", body: opts.body ? JSON.stringify(opts.body) : undefined });

let r = await worker.fetch(req("/health"), env);
let j = await r.json();
check("health ok + version", r.status === 200 && j.ok && j.service === "mentora-api");
check("health chatgpt/claude honnetement indisponibles sans cles",
  j.models.find(m => m.id === "chatgpt").available === false && j.models.find(m => m.id === "claude").available === false);

r = await worker.fetch(req("/", { method: "POST", body: { prompt: "bonjour" } }), env);
check("chat sans jeton = 401", r.status === 401);

r = await worker.fetch(req("/", { method: "POST", auth: true, body: { prompt: "bonjour" } }), env);
j = await r.json();
check("chat compat site {text}", r.status === 200 && j.text === "Bonjour de Mentora");
check("quota chat +1 enregistre", savedUsage && savedUsage.percent_used === 1);

r = await worker.fetch(req("/v1/chat", { method: "POST", auth: true, body: { prompt: "x", model: "chatgpt" } }), env);
check("chatgpt sans cle = 503 pas de simulation", r.status === 503);

r = await worker.fetch(req("/v1/quota", { auth: true }), env);
j = await r.json();
check("quota gratuit 100", r.status === 200 && j.quota.plan === "gratuit" && j.quota.limit === 100);

r = await worker.fetch(req("/image", { method: "POST", auth: true, body: { prompt: "lamborghini", format: "16:9" } }), env);
check("image binaire jpeg", r.status === 200 && (r.headers.get("Content-Type") || "").includes("image"));
check("quota image +5", savedUsage && savedUsage.percent_used === 5);

r = await worker.fetch(req("/image", { method: "POST", auth: true,
  body: { prompt: "un enfant et un chat dans un jardin", format: "vertical 9:16", style: "anime", seed: 42 } }), env);
check("image style anime -> preset, sujet d'abord, sanitation serveur",
  r.status === 200 && lastImage.input.prompt.startsWith("un cheerful cartoon avatar character")
  && lastImage.input.prompt.includes("polished anime illustration")
  && lastImage.input.prompt.includes("no gibberish text"));
check("image format 9:16 + seed transmis",
  lastImage.input.width === 768 && lastImage.input.height === 1344 && lastImage.input.seed === 42);

r = await worker.fetch(req("/image", { method: "POST", auth: true,
  body: { prompt: "une lamborghini violette", format: "carre 1:1", style: "x".repeat(500) } }), env);
check("image style inconnu borne, sujet jamais pousse hors du prompt",
  r.status === 200 && lastImage.input.prompt.startsWith("une lamborghini violette")
  && lastImage.input.prompt.length < 400 && lastImage.input.width === 1024);

r = await worker.fetch(req("/image", { method: "POST", auth: true,
  body: { prompt: "logo renard", style: "logo professionnel" } }), env);
check("image libelle francais du panneau reconnu (logo)",
  r.status === 200 && lastImage.input.prompt.includes("professional vector logo design"));

r = await worker.fetch(req("/nope", { auth: true }), env);
check("route inconnue 404", r.status === 404);

r = await worker.fetch(new Request("https://api.example/v1/chat", { method: "POST",
  headers: { Origin: "https://evil.example", "Content-Type": "application/json", Authorization: "Bearer good" },
  body: JSON.stringify({ prompt: "x" }) }), env);
check("origine interdite 403", r.status === 403);

console.log(`\n${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
