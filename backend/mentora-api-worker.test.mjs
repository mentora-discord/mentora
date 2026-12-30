// Tests locaux API Mentora : node backend/mentora-api-worker.test.mjs
import worker from "./mentora-api-worker.js";
let pass = 0, fail = 0;
const check = (name, cond) => { cond ? pass++ : fail++; console.log((cond ? "PASS " : "FAIL ") + name); };

const usageRow = { user_id: "u1", percent_used: 0, cycle_start: new Date().toISOString(),
  reset_at: new Date(Date.now() + 8 * 864e5).toISOString(), intensive: false };
let savedUsage = null;
/* Mock dashboard : table discord_guild_configs en memoire, filtres PostgREST
   eq./is.null + projection select emules, upsert = fusion (preserve le reste). */
const guilds = new Map();
const botMeCalls = {};
const guildMatch = (u, row) => {
  for (const [k, v] of u.searchParams) {
    if (["select", "order", "limit", "on_conflict"].includes(k)) continue;
    if (v.startsWith("eq.") && String(row[k] ?? "") !== v.slice(3)) return false;
    if (v === "is.null" && row[k] != null) return false;
  }
  return true;
};
globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url.includes("discord.com/api/users/@me")) {
    const a = opts.headers.Authorization || "";
    botMeCalls[a] = (botMeCalls[a] || 0) + 1;
    if (a === "Bot good-bot-token-1234567890")
      return Response.json({ id: "1571508442114560112", bot: true, username: "MENTORA" });
    if (a === "Bot other-bot-token-123456789")
      return Response.json({ id: "999999999999999999", bot: true });
    return new Response("no", { status: 401 });
  }
  if (url.includes("/rest/v1/discord_guild_configs")) {
    const u = new URL(url), method = opts.method || "GET";
    if (method === "GET") {
      const sel = u.searchParams.get("select");
      return Response.json([...guilds.values()].filter(r => guildMatch(u, r))
        .map(r => sel ? Object.fromEntries(sel.split(",").map(f => [f, r[f] ?? null])) : { ...r }));
    }
    if (method === "POST") { // upsert merge-duplicates
      const p = JSON.parse(opts.body), old = guilds.get(p.guild_id);
      const row = old ? { ...old, ...p }
        : { owner_user_id: null, config: {}, claim_code_hash: null, claim_expires_at: null,
            created_at: new Date().toISOString(), ...p };
      guilds.set(p.guild_id, row);
      return Response.json([{ ...row }], { status: 201 });
    }
    if (method === "PATCH") {
      const p = JSON.parse(opts.body), out = [];
      for (const row of guilds.values())
        if (guildMatch(u, row)) { Object.assign(row, p); out.push({ ...row }); }
      return Response.json(out);
    }
  }
  if (url.includes("/auth/v1/user")) {
    if (opts.headers.Authorization === "Bearer good")
      return Response.json({ id: "u1", email: "test@example.com" });
    if (opts.headers.Authorization === "Bearer good2")
      return Response.json({ id: "u2", email: "autre@example.com" });
    return new Response("no", { status: 401 });
  }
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
  { headers: { Origin: "https://mentora-discord.github.io", "Content-Type": "application/json",
      ...(opts.auth ? { Authorization: "Bearer " + (opts.auth === true ? "good" : opts.auth) } : {}),
      ...(opts.headers || {}) },
    method: opts.method || "GET", body: opts.body ? JSON.stringify(opts.body) : undefined });
const BOT = { "X-Mentora-Bot-Token": "good-bot-token-1234567890" };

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

/* ---- Dashboard Discord v2.2.0 ---- */
r = await worker.fetch(req("/health"), env);
j = await r.json();
check("health v2.2.0 + dashboard:true", j.version === "2.2.0" && j.dashboard === true);

r = await worker.fetch(new Request("https://api.example/v1/dashboard/guilds/111/config",
  { method: "OPTIONS", headers: { Origin: "https://mentora-discord.github.io",
    "Access-Control-Request-Method": "PUT" } }), env);
check("CORS preflight PUT + X-Mentora-Bot-Token",
  (r.headers.get("Access-Control-Allow-Methods") || "").includes("PUT")
  && (r.headers.get("Access-Control-Allow-Headers") || "").includes("X-Mentora-Bot-Token"));

const G1 = "111111111111111111";
r = await worker.fetch(req("/v1/discord/guilds/register",
  { method: "POST", body: { guild_id: G1 } }), env);
check("register sans token bot = 401", r.status === 401);
r = await worker.fetch(req("/v1/discord/guilds/register",
  { method: "POST", headers: { "X-Mentora-Bot-Token": "other-bot-token-123456789" },
    body: { guild_id: G1 } }), env);
check("register autre bot Discord = 401", r.status === 401);
r = await worker.fetch(req("/v1/discord/guilds/register",
  { method: "POST", headers: BOT, body: { guild_id: "pas-un-id" } }), env);
check("register guild_id invalide = 400", r.status === 400);

r = await worker.fetch(req("/v1/discord/guilds/register", { method: "POST", headers: BOT,
  body: { guild_id: G1, guild_name: "Serveur Test", owner_discord_id: "222222222222222222",
    channels: [{ id: "333333333333333333", name: "bienvenue", type: 0, position: 1, parent_id: null },
      { id: "bad", name: "ignore" }],
    roles: [{ id: "555555555555555555", name: "Member", color: 123, position: 2 }],
    member_count: 42 } }), env);
j = await r.json();
check("register bot ok, salons filtres, config vide, pas de proprietaire",
  r.status === 200 && j.guild.channels.length === 1 && j.guild.member_count === 42
  && j.guild.owner_user_id === null && Object.keys(j.guild.config).length === 0
  && !("claim_code_hash" in j.guild));

r = await worker.fetch(req("/v1/discord/claim-code",
  { method: "POST", headers: BOT, body: { guild_id: "999999999999999998" } }), env);
check("claim-code serveur inconnu = 404", r.status === 404);
r = await worker.fetch(req("/v1/discord/claim-code",
  { method: "POST", headers: BOT, body: { guild_id: G1 } }), env);
j = await r.json();
const claimCode = j.code;
check("claim-code format XXXX-XXXX + expiration future",
  r.status === 200 && /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(claimCode)
  && new Date(j.expires_at) > new Date());
check("claim stocke en hash SHA-256, jamais en clair",
  /^[0-9a-f]{64}$/.test(guilds.get(G1).claim_code_hash)
  && guilds.get(G1).claim_code_hash !== claimCode);
const hashAvant = guilds.get(G1).claim_code_hash;

r = await worker.fetch(req("/v1/discord/guilds/register", { method: "POST", headers: BOT,
  body: { guild_id: G1, guild_name: "Serveur Renomme", member_count: 43 } }), env);
j = await r.json();
check("re-register met a jour les metadonnees, preserve claim/config/owner",
  r.status === 200 && j.guild.guild_name === "Serveur Renomme" && j.guild.member_count === 43
  && guilds.get(G1).claim_code_hash === hashAvant);

r = await worker.fetch(req("/v1/dashboard/guilds", { auth: true }), env);
j = await r.json();
check("dashboard avant claim = aucun serveur", r.status === 200 && j.guilds.length === 0);
r = await worker.fetch(req("/v1/dashboard/guilds"), env);
check("dashboard sans JWT = 401", r.status === 401);

const mauvais = (claimCode[0] === "A" ? "B" : "A") + claimCode.slice(1);
r = await worker.fetch(req("/v1/dashboard/claim",
  { method: "POST", auth: true, body: { guild_id: G1, code: mauvais } }), env);
check("claim mauvais code = 400", r.status === 400);
r = await worker.fetch(req("/v1/dashboard/claim",
  { method: "POST", auth: true, body: { guild_id: G1, code: claimCode.toLowerCase().replace("-", "") } }), env);
j = await r.json();
check("claim bon code (normalise) = proprietaire pose, claim efface",
  r.status === 200 && j.guild.owner_user_id === "u1"
  && guilds.get(G1).claim_code_hash === null && guilds.get(G1).claim_expires_at === null);

r = await worker.fetch(req("/v1/discord/claim-code",
  { method: "POST", headers: BOT, body: { guild_id: G1 } }), env);
check("claim-code serveur deja relie = 409", r.status === 409);
r = await worker.fetch(req("/v1/dashboard/claim",
  { method: "POST", auth: "good2", body: { guild_id: G1, code: claimCode } }), env);
check("claim par un autre utilisateur = 409", r.status === 409);

r = await worker.fetch(req("/v1/dashboard/guilds", { auth: true }), env);
j = await r.json();
check("dashboard liste le serveur relie sans hash de claim",
  j.guilds.length === 1 && j.guilds[0].guild_name === "Serveur Renomme"
  && !("claim_code_hash" in j.guilds[0]));
r = await worker.fetch(req("/v1/dashboard/guilds", { auth: "good2" }), env);
j = await r.json();
check("dashboard autre utilisateur = vide", j.guilds.length === 0);

r = await worker.fetch(req(`/v1/dashboard/guilds/${G1}/config`, { method: "PUT", auth: true,
  body: { config: {
    bienvenue: { enabled: true, channel_id: "333333333333333333",
      message: "x".repeat(2000), champ_inconnu: "retire" },
    moderation: { enabled: true, anti_links: true, max_mentions: 999 },
    reponses: { enabled: true,
      items: Array.from({ length: 60 }, (_, i) => ({ trigger: "t" + i, response: "r" + i })) },
    commandes: { enabled: true, prefix: "!!", disabled: ["ban"] },
  } } }), env);
j = await r.json();
check("PUT config proprietaire : bornes + champs inconnus retires",
  r.status === 200 && j.guild.config.bienvenue.message.length === 1000
  && !("champ_inconnu" in j.guild.config.bienvenue)
  && j.guild.config.moderation.max_mentions === 50
  && j.guild.config.reponses.items.length === 50
  && j.guild.config.commandes.prefix === "!!");

r = await worker.fetch(req(`/v1/dashboard/guilds/${G1}/config`, { method: "PUT", auth: true,
  body: { config: { ia: { enabled: true, channel_ids: ["333333333333333333", "bad"],
    instructions: "Sois gentil", memory: true } } } }), env);
j = await r.json();
check("PUT config fusion par module (bienvenue conserve)",
  r.status === 200 && j.guild.config.ia.enabled === true
  && j.guild.config.ia.channel_ids.length === 1
  && j.guild.config.bienvenue.enabled === true);

r = await worker.fetch(req(`/v1/dashboard/guilds/${G1}/config`, { method: "PUT", auth: true,
  body: { config: { module_bizarre: { enabled: true } } } }), env);
check("PUT module inconnu = 400", r.status === 400);
r = await worker.fetch(req(`/v1/dashboard/guilds/${G1}/config`, { method: "PUT", auth: "good2",
  body: { config: { ia: { enabled: false } } } }), env);
check("PUT config non-proprietaire = 403", r.status === 403);

r = await worker.fetch(req("/v1/discord/configs", { headers: BOT }), env);
j = await r.json();
check("bot lit les configs (sync), sans hash de claim",
  r.status === 200 && j.configs.length === 1
  && j.configs[0].config.bienvenue.enabled === true
  && !("claim_code_hash" in j.configs[0]));
r = await worker.fetch(req("/v1/discord/configs"), env);
check("configs sans token bot = 401", r.status === 401);

r = await worker.fetch(req("/v1/discord/guilds/register", { method: "POST", headers: BOT,
  body: { guild_id: G1, guild_name: "Serveur Renomme", member_count: 44 } }), env);
check("re-register preserve config + proprietaire",
  guilds.get(G1).owner_user_id === "u1"
  && guilds.get(G1).config.bienvenue.enabled === true);

const G2 = "444444444444444444";
await worker.fetch(req("/v1/discord/guilds/register",
  { method: "POST", headers: BOT, body: { guild_id: G2, guild_name: "Expire" } }), env);
r = await worker.fetch(req("/v1/discord/claim-code",
  { method: "POST", headers: BOT, body: { guild_id: G2 } }), env);
j = await r.json();
guilds.get(G2).claim_expires_at = new Date(Date.now() - 1000).toISOString();
r = await worker.fetch(req("/v1/dashboard/claim",
  { method: "POST", auth: true, body: { guild_id: G2, code: j.code } }), env);
check("claim code expire = 400", r.status === 400 && guilds.get(G2).owner_user_id === null);

check("token bot valide une seule fois puis cache hash 10 min",
  botMeCalls["Bot good-bot-token-1234567890"] === 1);

console.log(`\n${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
