// Mentora API — Cloudflare Worker (source de vérité, à coller/déployer sur lia-gemini).
// Clés UNIQUEMENT en secrets Cloudflare, jamais dans Git ni le navigateur :
//   GEMINI_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
//   Optionnels : OPENAI_API_KEY, ANTHROPIC_API_KEY, PATRON_EMAIL, DISCORD_CLIENT_SECRET,
//   TEXT_MODEL_FAST, TEXT_MODEL_PRO, IMAGE_MODEL, ALLOWED_ORIGINS
// Binding Workers AI requis pour /image : AI
// Endpoints : GET /health · GET /v1/models · GET /v1/quota · POST /v1/auth/discord
//             POST / (= /v1/chat) · POST /image (= /v1/image)
// Dashboard Discord (v2.2.0) : bot MENTORA (header X-Mentora-Bot-Token, valide
//   aupres de Discord) POST /v1/discord/guilds/register · GET /v1/discord/configs
//   POST /v1/discord/claim-code ; utilisateur Supabase GET /v1/dashboard/guilds
//   POST /v1/dashboard/claim · PUT /v1/dashboard/guilds/:id/config
// Compatibilité site v141 : POST / {prompt,image?,model?} -> {text}
//                             POST /image {prompt,format?,style?} -> image binaire
const VERSION = "2.2.0";
const LIMITS = { gratuit: 100, p999: 1000, p2999: 4000, p4999: Infinity, patron: Infinity };
const COSTS = { chat: 1, chatPro: 3, image: 5 };

function cors(req, env) {
  const origin = req.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS ||
    "https://mentora-discord.github.io,http://localhost:8000,http://127.0.0.1:8000")
    .split(",").map(s => s.trim()).filter(Boolean);
  const ok = !origin || allowed.includes(origin);
  return {
    ok,
    headers: {
      "Access-Control-Allow-Origin": ok && origin ? origin : allowed[0],
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Mentora-Bot-Token",
      "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
    },
  };
}
const json = (obj, status, headers) =>
  new Response(JSON.stringify(obj), { status: status || 200, headers: { "Content-Type": "application/json", ...headers } });

function models(env) {
  return [
    { id: "mentora-fast", provider: "gemini", model: env.TEXT_MODEL_FAST || "gemini-flash-lite-latest", available: !!env.GEMINI_API_KEY, cost: COSTS.chat },
    { id: "mentora-pro", provider: "gemini", model: env.TEXT_MODEL_PRO || "gemini-3-flash-preview", available: !!env.GEMINI_API_KEY, cost: COSTS.chatPro },
    { id: "chatgpt", provider: "openai", model: env.OPENAI_MODEL || "gpt-4o-mini", available: !!env.OPENAI_API_KEY, cost: COSTS.chatPro },
    { id: "claude", provider: "anthropic", model: env.ANTHROPIC_MODEL || "claude-sonnet-4-5", available: !!env.ANTHROPIC_API_KEY, cost: COSTS.chatPro },
    { id: "mentora-image", provider: "cloudflare-workers-ai", model: env.IMAGE_MODEL || "@cf/black-forest-labs/flux-1-schnell", available: !!env.AI, cost: COSTS.image },
  ];
}
function resolveModel(env, requested) {
  const list = models(env);
  const r = String(requested || "").toLowerCase();
  if (!r) return list[0];
  const byId = list.find(m => m.id === r);
  if (byId) return byId;
  if (r.includes("pro") || r.includes("3-flash") || r.includes("thinking")) return list[1];
  if (r.startsWith("gpt") || r.includes("chatgpt") || r.includes("openai")) return list[2];
  if (r.includes("claude") || r.includes("anthropic")) return list[3];
  if (r.includes("flux") || r.includes("image")) return list[4];
  return list[0]; // nom Gemini inconnu -> rapide, jamais d'erreur pour le site
}

async function requireUser(req, env) {
  const auth = req.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ") || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return null;
  const r = await fetch(env.SUPABASE_URL + "/auth/v1/user",
    { headers: { Authorization: auth, apikey: env.SUPABASE_SERVICE_ROLE_KEY } });
  return r.ok ? r.json() : null;
}
const sbHeaders = env => ({ apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY, "Content-Type": "application/json" });

async function quotaState(env, user) {
  const h = sbHeaders(env);
  const [p, u] = await Promise.all([
    fetch(`${env.SUPABASE_URL}/rest/v1/profiles?id=eq.${user.id}&select=plan,email`, { headers: h }).then(r => r.ok ? r.json() : []),
    fetch(`${env.SUPABASE_URL}/rest/v1/usage?user_id=eq.${user.id}&select=*`, { headers: h }).then(r => r.ok ? r.json() : []),
  ]);
  const profile = (p && p[0]) || {};
  let plan = profile.plan || "gratuit";
  if (env.PATRON_EMAIL && (user.email || profile.email) === env.PATRON_EMAIL) plan = "patron";
  if (!(plan in LIMITS)) plan = "gratuit";
  let usage = (u && u[0]) || null;
  const now = new Date();
  if (!usage) {
    usage = { user_id: user.id, percent_used: 0, cycle_start: now.toISOString(),
      reset_at: new Date(now.getTime() + 8 * 864e5).toISOString(), intensive: false };
    await fetch(env.SUPABASE_URL + "/rest/v1/usage", { method: "POST", headers: { ...h, Prefer: "resolution=merge-duplicates" }, body: JSON.stringify(usage) }).catch(() => {});
  } else if (usage.reset_at && new Date(usage.reset_at) <= now) {
    const days = usage.intensive ? 10 : 8;
    usage = { ...usage, percent_used: 0, cycle_start: now.toISOString(), intensive: false,
      reset_at: new Date(now.getTime() + days * 864e5).toISOString() };
    await saveUsage(env, usage).catch(() => {});
  }
  const limit = LIMITS[plan];
  const used = Number(usage.percent_used || 0);
  return { plan, used, limit, remaining: limit === Infinity ? null : Math.max(0, limit - used),
    reset_at: usage.reset_at, intensive: !!usage.intensive, usage };
}
async function saveUsage(env, usage) {
  const body = { user_id: usage.user_id, percent_used: usage.percent_used, cycle_start: usage.cycle_start,
    reset_at: usage.reset_at, intensive: !!usage.intensive, updated_at: new Date().toISOString() };
  const r = await fetch(env.SUPABASE_URL + "/rest/v1/usage?on_conflict=user_id",
    { method: "POST", headers: { ...sbHeaders(env), Prefer: "resolution=merge-duplicates" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error("usage-save-" + r.status);
}
async function charge(env, state, cost) {
  if (state.limit === Infinity) return state;
  if (state.used + cost > state.limit) return null;
  const used = state.used + cost;
  // Intensif : >=30% du quota gratuit-equivalent consomme -> prochain cycle 10 jours.
  const intensive = state.intensive || used >= 30;
  const next = { ...state, used, remaining: Math.max(0, state.limit - used), intensive,
    usage: { ...state.usage, percent_used: used, intensive } };
  await saveUsage(env, next.usage);
  return next;
}
const quotaView = s => ({ plan: s.plan, used: s.used, limit: s.limit === Infinity ? null : s.limit,
  unlimited: s.limit === Infinity, remaining: s.remaining, reset_at: s.reset_at });

function parseDataUrl(v) {
  if (!v) return null;
  if (typeof v === "object" && v.data) return { mimeType: v.mimeType || "image/jpeg", data: v.data };
  const m = String(v).match(/^data:([^;]+);base64,(.+)$/s);
  return m ? { mimeType: m[1], data: m[2] } : null;
}

async function callGemini(env, model, prompt, image, audio) {
  const parts = [{ text: prompt }];
  const img = parseDataUrl(image), aud = parseDataUrl(audio);
  if (img) parts.push({ inlineData: img });
  if (aud) parts.push({ inlineData: aud });
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ parts }] }) });
  if (!r.ok) throw Object.assign(new Error("gemini-" + r.status), { status: r.status === 429 ? 429 : 502 });
  const j = await r.json();
  const text = (((j.candidates || [])[0] || {}).content || {}).parts?.map(p => p.text || "").join("") || "";
  if (!text.trim()) throw new Error("empty-response");
  return text;
}
async function callOpenAI(env, model, prompt) {
  const r = await fetch("https://api.openai.com/v1/chat/completions",
    { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.OPENAI_API_KEY },
      body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }] }) });
  if (!r.ok) throw Object.assign(new Error("openai-" + r.status), { status: 502 });
  const j = await r.json();
  const text = j.choices?.[0]?.message?.content || "";
  if (!text.trim()) throw new Error("empty-response");
  return text;
}
async function callAnthropic(env, model, prompt) {
  const r = await fetch("https://api.anthropic.com/v1/messages",
    { method: "POST", headers: { "Content-Type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model, max_tokens: 4096, messages: [{ role: "user", content: prompt }] }) });
  if (!r.ok) throw Object.assign(new Error("anthropic-" + r.status), { status: 502 });
  const j = await r.json();
  const text = (j.content || []).map(c => c.text || "").join("");
  if (!text.trim()) throw new Error("empty-response");
  return text;
}
async function callText(env, m, prompt, image, audio) {
  if (!m.available) throw Object.assign(new Error("model-not-configured"), { status: 503, model: m.id });
  try {
    if (m.provider === "openai") return await callOpenAI(env, m.model, prompt);
    if (m.provider === "anthropic") return await callAnthropic(env, m.model, prompt);
    return await callGemini(env, m.model, prompt, image, audio);
  } catch (e) {
    // Repli honnete : modele pro en panne/quota -> rapide Gemini si dispo.
    if (m.id === "mentora-pro" && env.GEMINI_API_KEY)
      return callGemini(env, models(env)[0].model, prompt, image, audio);
    throw e;
  }
}

/* Styles connus -> preset anglais soigne. Le site actuel envoie deja des chaines
   anglaises (« YouTube thumbnail, ... ») ou les libelles francais du panneau :
   les deux sont reconnus. Un style inconnu est borne a 120 caracteres et place
   APRES le prompt : avant, un style tres long etait colle en tete puis le tout
   tronque a 2000, ce qui pouvait pousser le sujet hors du prompt. */
const IMAGE_STYLE_PRESETS = [
  [/logo/, "professional vector logo design, clean geometric shapes, centered on a plain background, no mockup"],
  [/miniature|youtube thumbnail/, "YouTube thumbnail composition, huge focal subject, exaggerated expression, vivid colors, strong contrast, readable at small size"],
  [/affiche|poster|publicitaire|advertising/, "professional advertising poster, single strong focal point, premium layout, clear visual hierarchy"],
  [/anime|manga/, "polished anime illustration, clean line art, expressive character design, vibrant cinematic lighting"],
  [/3d|cartoon|pixar/, "premium 3D cartoon render, expressive characters, detailed materials, soft cinematic lighting"],
  [/produit|product/, "premium product photography, clean background, advertising lighting, sharp reflections, realistic materials"],
  [/portrait/, "detailed human portrait, natural skin texture, expressive eyes, anatomically correct hands, soft studio lighting"],
  [/paysage|landscape|cinematographique|cinematic/, "cinematic landscape, atmospheric depth, dramatic natural light, rich detail"],
  [/illustration|artistique|artistic/, "rich artistic illustration, detailed composition, expressive colors"],
  [/realiste|realistic|photoreal/, "photorealistic, natural coherent lighting, real textures, sharp detail"],
];
function resolveImageStyle(style) {
  const s = String(style || "").trim();
  if (!s) return "";
  const low = s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const hit = IMAGE_STYLE_PRESETS.find(([re]) => re.test(low));
  if (hit) return hit[1];
  return s.replace(/[\r\n"<>]/g, " ").replace(/\s+/g, " ").slice(0, 120);
}
/* Meme regle que le site, mais cote serveur : un appel direct a l'API ne doit
   pas contourner la protection appliquee dans le navigateur. */
function sanitizeImagePrompt(prompt) {
  return String(prompt || "")
    .replace(/\b(enfant|enfants|child|children|kid|kids|young boy|young girl|boy|girl|minor|mineur|petit garcon|petite fille)\b/gi, "cheerful cartoon avatar character")
    .replace(/steal a brainrot/gi, "a colorful chaotic meme video game")
    .replace(/\b(sexy|nude|naked|erotique|pornographique)\b/gi, "fully clothed")
    .trim().slice(0, 1500);
}

async function callImage(env, prompt, format, style, seed) {
  if (!env.AI) throw Object.assign(new Error("image-not-configured"), { status: 503 });
  const dims = { "16:9": [1344, 768], "9:16": [768, 1344], "4:5": [1024, 1280], "1:1": [1024, 1024] };
  const ratio = String(format || "").match(/16:9|9:16|4:5|1:1/);
  const [width, height] = dims[ratio ? ratio[0] : "1:1"];
  /* Sujet d'abord, style ensuite, finition en dernier : le modele donne plus de
     poids au debut du prompt. Pas de « no text » global ici : un logo/affiche
     peut avoir un texte exact demande ; on interdit seulement le texte illisible. */
  const full = [sanitizeImagePrompt(prompt), resolveImageStyle(style),
    "sharp focus, clean balanced composition, no watermark, no gibberish text"]
    .filter(Boolean).join(", ");
  const input = { prompt: full, width, height, steps: 8 };
  if (Number.isInteger(seed) && seed >= 0 && seed <= 2147483647) input.seed = seed;
  const out = await env.AI.run(env.IMAGE_MODEL || "@cf/black-forest-labs/flux-1-schnell", input);
  if (out instanceof Response) return out;
  if (out && out.image) { // base64
    const bin = Uint8Array.from(atob(out.image), c => c.charCodeAt(0));
    return new Response(bin, { headers: { "Content-Type": "image/jpeg" } });
  }
  return new Response(out, { headers: { "Content-Type": "image/jpeg" } }); // stream binaire
}

/* v147 : connexion Discord -> session Supabase.
   Le provider Discord Supabase n'est pas active : le Worker echange le code
   OAuth (secret serveur), lit l'identite Discord, cree/retrouve le compte
   Supabase via l'API admin (service_role) puis emet une vraie session. */
async function discordAuth(env, body) {
  if (!env.DISCORD_CLIENT_SECRET)
    throw Object.assign(new Error("discord-not-configured"), { status: 503 });
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY)
    throw Object.assign(new Error("quota-server-not-configured"), { status: 503 });
  const code = String(body.code || "");
  const redirect = String(body.redirect_uri || "https://mentora-discord.github.io/mentora/");
  if (!code) throw Object.assign(new Error("code-required"), { status: 400 });
  if (!/^https:\/\/mentora-discord\.github\.io\/mentora\/?$/.test(redirect) &&
      !/^http:\/\/(localhost|127\.0\.0\.1):8000\/?$/.test(redirect))
    throw Object.assign(new Error("redirect-not-allowed"), { status: 400 });
  const tok = await fetch("https://discord.com/api/oauth2/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.DISCORD_CLIENT_ID || "1571508442114560112",
      client_secret: env.DISCORD_CLIENT_SECRET, grant_type: "authorization_code",
      code, redirect_uri: redirect }) });
  const tokJ = await tok.json().catch(() => null);
  if (!tok.ok || !tokJ || !tokJ.access_token)
    throw Object.assign(new Error("discord-code-invalid"), { status: 401 });
  const meR = await fetch("https://discord.com/api/users/@me",
    { headers: { Authorization: "Bearer " + tokJ.access_token } });
  const me = await meR.json().catch(() => null);
  if (!meR.ok || !me || !me.id)
    throw Object.assign(new Error("discord-identity-failed"), { status: 502 });
  const pseudo = me.global_name || me.username || "Membre Discord";
  const email = (me.email && String(me.email).toLowerCase()) ||
    ("discord-" + me.id + "@mentora-discord.github.io");
  const admin = { apikey: env.SUPABASE_SERVICE_ROLE_KEY,
    Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY, "Content-Type": "application/json" };
  // Cree le compte s'il n'existe pas (409/422 = deja la, on continue).
  await fetch(env.SUPABASE_URL + "/auth/v1/admin/users", { method: "POST", headers: admin,
    body: JSON.stringify({ email, email_confirm: true,
      user_metadata: { pseudo, discord_id: me.id, provider: "discord" } }) }).catch(() => {});
  const linkR = await fetch(env.SUPABASE_URL + "/auth/v1/admin/generate_link",
    { method: "POST", headers: admin,
      body: JSON.stringify({ type: "magiclink", email }) });
  const link = await linkR.json().catch(() => null);
  const hashed = link && (link.hashed_token || (link.properties && link.properties.hashed_token));
  if (!linkR.ok || !hashed)
    throw Object.assign(new Error("session-create-failed"), { status: 502 });
  const verR = await fetch(env.SUPABASE_URL + "/auth/v1/verify", { method: "POST",
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ type: "magiclink", token_hash: hashed }) });
  const sess = await verR.json().catch(() => null);
  if (!verR.ok || !sess || !sess.access_token)
    throw Object.assign(new Error("session-create-failed"), { status: 502 });
  return { ok: true, access_token: sess.access_token, refresh_token: sess.refresh_token,
    expires_in: sess.expires_in, expires_at: sess.expires_at, user: sess.user, pseudo };
}

/* ================= Dashboard Discord (v2.2.0, vague 1) =================
   Table public.discord_guild_configs : RLS active SANS policy directe,
   seul ce Worker (service_role) y accede. Le bot MENTORA s'authentifie avec
   son propre token Discord dans X-Mentora-Bot-Token : le Worker le valide
   aupres de Discord (GET /users/@me, Authorization: Bot <token>) et exige
   l'id de l'app MENTORA. Aucun secret partage a configurer, token jamais
   journalise ; seul son hash SHA-256 est mis en cache 10 min en memoire. */
const BOT_USER_ID = "1571508442114560112";
const botTokenCache = new Map(); // sha256(token) -> expiration ms (succes seuls)
const CLAIM_TTL_MS = 15 * 60 * 1000;

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
async function requireBot(req) {
  const token = (req.headers.get("X-Mentora-Bot-Token") || "").trim();
  if (!token) return { status: 401, error: "bot-token-required" };
  if (token.length < 20 || token.length > 200 || /\s/.test(token))
    return { status: 401, error: "bot-token-invalid" };
  const hash = await sha256Hex(token);
  const exp = botTokenCache.get(hash);
  if (exp && exp > Date.now()) return { ok: true };
  if (exp) botTokenCache.delete(hash);
  let r;
  try {
    r = await fetch("https://discord.com/api/users/@me",
      { headers: { Authorization: "Bot " + token } });
  } catch { return { status: 502, error: "discord-unreachable" }; }
  if (r.status === 401 || r.status === 403) return { status: 401, error: "bot-token-invalid" };
  if (!r.ok) return { status: 502, error: "discord-unreachable" };
  const me = await r.json().catch(() => null);
  if (!me || String(me.id) !== BOT_USER_ID) return { status: 401, error: "bot-token-invalid" };
  if (botTokenCache.size > 20) botTokenCache.clear(); // un seul token legitime
  botTokenCache.set(hash, Date.now() + 10 * 60 * 1000);
  return { ok: true };
}

const isSnowflake = v => typeof v === "string" && /^[0-9]{5,25}$/.test(v);
const cleanStr = (v, max) => typeof v === "string" ? v.slice(0, max) : "";
const cleanBool = v => v === true;
const cleanSnow = v => isSnowflake(v) ? v : null;
const cleanInt = (v, min, max, def) => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};
const snowArray = (v, max) => Array.isArray(v) ? v.filter(isSnowflake).slice(0, max) : [];
const strArray = (v, maxItems, maxLen) => Array.isArray(v)
  ? v.filter(x => typeof x === "string" && x.trim()).map(x => x.trim().slice(0, maxLen)).slice(0, maxItems)
  : [];

function sanitizeChannels(v) {
  if (!Array.isArray(v)) return [];
  return v.slice(0, 500).filter(c => c && isSnowflake(c.id)).map(c => ({
    id: c.id, name: cleanStr(c.name, 100), type: cleanInt(c.type, 0, 20, 0),
    position: cleanInt(c.position, 0, 10000, 0), parent_id: cleanSnow(c.parent_id),
  }));
}
function sanitizeRoles(v) {
  if (!Array.isArray(v)) return [];
  return v.slice(0, 250).filter(r => r && isSnowflake(r.id)).map(r => ({
    id: r.id, name: cleanStr(r.name, 100), color: cleanInt(r.color, 0, 16777215, 0),
    position: cleanInt(r.position, 0, 10000, 0),
    managed: cleanBool(r.managed), mentionable: cleanBool(r.mentionable), hoist: cleanBool(r.hoist),
  }));
}

/* Config dashboard : seuls ces 6 modules existent. Module inconnu = 400
   (faute de frappe visible), champs inconnus dans un module = retires,
   toutes les tailles sont bornees cote serveur. */
const CONFIG_MODULES = {
  bienvenue: m => ({ enabled: cleanBool(m.enabled), channel_id: cleanSnow(m.channel_id),
    message: cleanStr(m.message, 1000), dm: cleanBool(m.dm), role_id: cleanSnow(m.role_id) }),
  depart: m => ({ enabled: cleanBool(m.enabled), channel_id: cleanSnow(m.channel_id),
    message: cleanStr(m.message, 1000) }),
  reponses: m => ({ enabled: cleanBool(m.enabled),
    items: (Array.isArray(m.items) ? m.items : []).slice(0, 50)
      .filter(i => i && typeof i.trigger === "string" && typeof i.response === "string"
        && i.trigger.trim() && i.response.trim())
      .map(i => ({ trigger: i.trigger.trim().slice(0, 100), response: i.response.slice(0, 1000) })) }),
  moderation: m => ({ enabled: cleanBool(m.enabled), anti_spam: cleanBool(m.anti_spam),
    anti_links: cleanBool(m.anti_links), anti_insults: cleanBool(m.anti_insults),
    log_channel_id: cleanSnow(m.log_channel_id), muted_role_id: cleanSnow(m.muted_role_id),
    max_mentions: cleanInt(m.max_mentions, 0, 50, 5), warn_limit: cleanInt(m.warn_limit, 1, 20, 3) }),
  ia: m => ({ enabled: cleanBool(m.enabled), channel_ids: snowArray(m.channel_ids, 20),
    instructions: cleanStr(m.instructions, 1000), memory: cleanBool(m.memory),
    mention_only: cleanBool(m.mention_only) }),
  commandes: m => ({ enabled: cleanBool(m.enabled),
    prefix: cleanStr(m.prefix, 5).trim() || "!", staff_only: cleanBool(m.staff_only),
    disabled: strArray(m.disabled, 100, 50),
    items: (Array.isArray(m.items) ? m.items : []).slice(0, 50)
      .filter(i => i && typeof i.name === "string" && typeof i.response === "string"
        && /^![\w-]{1,50}$/.test(i.name.trim()) && i.response.trim())
      .map(i => ({ name: i.name.trim().toLowerCase(),
        response: i.response.slice(0, 1000) })) }),
};
function sanitizeConfig(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "config-required" };
  if (JSON.stringify(input).length > 65536) return { error: "config-too-large", status: 413 };
  const config = {};
  for (const [name, mod] of Object.entries(input)) {
    if (!(name in CONFIG_MODULES)) return { error: "unknown-module", module: name };
    if (!mod || typeof mod !== "object" || Array.isArray(mod)) return { error: "invalid-module", module: name };
    config[name] = CONFIG_MODULES[name](mod);
  }
  if (!Object.keys(config).length) return { error: "config-required" };
  return { config };
}

const GUILD_SELECT =
  "guild_id,owner_user_id,guild_name,owner_discord_id,channels,roles,member_count,config,created_at,updated_at";
const guildView = row => ({ // jamais claim_code_hash / claim_expires_at dehors
  guild_id: row.guild_id, owner_user_id: row.owner_user_id ?? null,
  guild_name: row.guild_name || "", owner_discord_id: row.owner_discord_id ?? null,
  channels: row.channels || [], roles: row.roles || [],
  member_count: row.member_count || 0, config: row.config || {},
  created_at: row.created_at, updated_at: row.updated_at,
});
const sbRest = (env, path, opts = {}) => fetch(env.SUPABASE_URL + "/rest/v1/" + path,
  { ...opts, headers: { ...sbHeaders(env), ...(opts.headers || {}) } });
const sbRows = async r => { const j = await r.json().catch(() => null); return Array.isArray(j) ? j : []; };
const normalizeClaimCode = code => String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

async function botRegisterGuild(env, body, ch) {
  if (!isSnowflake(body.guild_id)) return json({ error: "guild-id-invalid" }, 400, ch);
  /* Upsert metadonnees seulement : config, owner_user_id et claim_* absents
     du payload, donc preserves en cas de conflit (defauts a l'insertion). */
  const payload = {
    guild_id: body.guild_id,
    guild_name: cleanStr(body.guild_name ?? body.name, 100),
    owner_discord_id: cleanSnow(body.owner_discord_id),
    channels: sanitizeChannels(body.channels),
    roles: sanitizeRoles(body.roles),
    member_count: cleanInt(body.member_count, 0, 10000000, 0),
    updated_at: new Date().toISOString(),
  };
  const r = await sbRest(env, "discord_guild_configs?on_conflict=guild_id", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=representation" },
    body: JSON.stringify(payload),
  });
  if (!r.ok) return json({ error: "dashboard-unavailable" }, 502, ch);
  const rows = await sbRows(r);
  return json({ ok: true, guild: guildView(rows[0] || payload) }, 200, ch);
}

async function botListConfigs(env, url, ch) {
  const gid = url.searchParams.get("guild_id");
  if (gid && !isSnowflake(gid)) return json({ error: "guild-id-invalid" }, 400, ch);
  const q = "discord_guild_configs?select=guild_id,guild_name,owner_user_id,config,updated_at"
    + "&order=updated_at.desc&limit=1000" + (gid ? "&guild_id=eq." + gid : "");
  const r = await sbRest(env, q);
  if (!r.ok) return json({ error: "dashboard-unavailable" }, 502, ch);
  return json({ ok: true, configs: await sbRows(r) }, 200, ch);
}

async function botClaimCode(env, body, ch) {
  if (!isSnowflake(body.guild_id)) return json({ error: "guild-id-invalid" }, 400, ch);
  const r = await sbRest(env,
    `discord_guild_configs?guild_id=eq.${body.guild_id}&select=guild_id,owner_user_id`);
  if (!r.ok) return json({ error: "dashboard-unavailable" }, 502, ch);
  const rows = await sbRows(r);
  if (!rows.length) return json({ error: "guild-not-registered" }, 404, ch);
  if (rows[0].owner_user_id) return json({ error: "already-claimed" }, 409, ch);
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // sans 0/O/1/I/L
  const rnd = crypto.getRandomValues(new Uint8Array(8));
  const raw = [...rnd].map(n => alphabet[n % alphabet.length]).join("");
  const code = raw.slice(0, 4) + "-" + raw.slice(4);
  const expires = new Date(Date.now() + CLAIM_TTL_MS);
  const up = await sbRest(env,
    `discord_guild_configs?guild_id=eq.${body.guild_id}&owner_user_id=is.null`, {
      method: "PATCH", headers: { Prefer: "return=representation" },
      body: JSON.stringify({ claim_code_hash: await sha256Hex(normalizeClaimCode(code)),
        claim_expires_at: expires.toISOString(), updated_at: new Date().toISOString() }),
    });
  if (!up.ok) return json({ error: "dashboard-unavailable" }, 502, ch);
  if (!(await sbRows(up)).length) return json({ error: "already-claimed" }, 409, ch);
  return json({ ok: true, guild_id: body.guild_id, code, expires_at: expires.toISOString() }, 200, ch);
}

async function dashboardGuilds(env, user, ch) {
  const r = await sbRest(env,
    `discord_guild_configs?owner_user_id=eq.${user.id}&select=${GUILD_SELECT}&order=updated_at.desc&limit=200`);
  if (!r.ok) return json({ error: "dashboard-unavailable" }, 502, ch);
  return json({ ok: true, guilds: (await sbRows(r)).map(guildView) }, 200, ch);
}

async function dashboardClaim(env, user, body, ch) {
  if (!isSnowflake(body.guild_id)) return json({ error: "guild-id-invalid" }, 400, ch);
  const code = normalizeClaimCode(body.code);
  if (code.length < 6 || code.length > 16) return json({ error: "claim-code-invalid" }, 400, ch);
  const r = await sbRest(env,
    `discord_guild_configs?guild_id=eq.${body.guild_id}&select=${GUILD_SELECT},claim_code_hash,claim_expires_at`);
  if (!r.ok) return json({ error: "dashboard-unavailable" }, 502, ch);
  const rows = await sbRows(r);
  if (!rows.length) return json({ error: "guild-not-registered" }, 404, ch);
  const row = rows[0];
  if (row.owner_user_id === user.id) return json({ ok: true, guild: guildView(row) }, 200, ch);
  if (row.owner_user_id) return json({ error: "already-claimed" }, 409, ch);
  if (!row.claim_code_hash || !row.claim_expires_at || new Date(row.claim_expires_at) <= new Date())
    return json({ error: "claim-code-expired" }, 400, ch);
  const hash = await sha256Hex(code);
  if (!timingSafeEqual(hash, row.claim_code_hash))
    return json({ error: "claim-code-invalid" }, 400, ch);
  /* Usage unique atomique : le filtre sur le hash echoue si le code a deja
     ete consomme ou regenere entre la lecture et l'ecriture. */
  const up = await sbRest(env,
    `discord_guild_configs?guild_id=eq.${body.guild_id}&claim_code_hash=eq.${hash}&owner_user_id=is.null`, {
      method: "PATCH", headers: { Prefer: "return=representation" },
      body: JSON.stringify({ owner_user_id: user.id, claim_code_hash: null,
        claim_expires_at: null, updated_at: new Date().toISOString() }),
    });
  if (!up.ok) return json({ error: "dashboard-unavailable" }, 502, ch);
  const updated = await sbRows(up);
  if (!updated.length) return json({ error: "claim-conflict" }, 409, ch);
  return json({ ok: true, guild: guildView(updated[0]) }, 200, ch);
}

async function dashboardPutConfig(env, user, guildId, body, ch) {
  const clean = sanitizeConfig(body.config ?? body);
  if (clean.error) return json({ error: clean.error, module: clean.module }, clean.status || 400, ch);
  const r = await sbRest(env,
    `discord_guild_configs?guild_id=eq.${guildId}&select=${GUILD_SELECT}`);
  if (!r.ok) return json({ error: "dashboard-unavailable" }, 502, ch);
  const rows = await sbRows(r);
  if (!rows.length) return json({ error: "guild-not-registered" }, 404, ch);
  if (rows[0].owner_user_id !== user.id) return json({ error: "not-owner" }, 403, ch);
  /* Fusion par module : les modules absents du PUT sont conserves, chaque
     module envoye remplace l'ancien en entier (valeurs normalisees). */
  const config = { ...(rows[0].config || {}), ...clean.config };
  const up = await sbRest(env,
    `discord_guild_configs?guild_id=eq.${guildId}&owner_user_id=eq.${user.id}`, {
      method: "PATCH", headers: { Prefer: "return=representation" },
      body: JSON.stringify({ config, updated_at: new Date().toISOString() }),
    });
  if (!up.ok) return json({ error: "dashboard-unavailable" }, 502, ch);
  const updated = await sbRows(up);
  if (!updated.length) return json({ error: "not-owner" }, 403, ch);
  return json({ ok: true, guild: guildView(updated[0]) }, 200, ch);
}

export default {
  async fetch(req, env) {
    const { ok: originOk, headers: ch } = cors(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: ch });
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/$/, "") || "/";

    if (req.method === "GET" && (path === "/" || path === "/health" || path === "/v1/health"))
      return json({ ok: true, service: "mentora-api", version: VERSION,
        models: models(env).map(m => ({ id: m.id, available: m.available })),
        quota: !!(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY), discord: !!env.DISCORD_CLIENT_SECRET,
        dashboard: true,
        endpoints: ["POST /v1/chat", "POST /v1/image", "POST /v1/auth/discord", "GET /v1/models", "GET /v1/quota",
          "POST /v1/discord/guilds/register", "GET /v1/discord/configs", "POST /v1/discord/claim-code",
          "GET /v1/dashboard/guilds", "POST /v1/dashboard/claim", "PUT /v1/dashboard/guilds/:id/config",
          "GET /health"] }, 200, ch);
    if (req.method === "GET" && path === "/v1/models")
      return json({ ok: true, models: models(env).map(({ id, provider, available, cost }) => ({ id, provider, available, cost })) }, 200, ch);
    if (!originOk) return json({ error: "origin-not-allowed" }, 403, ch);
    if (req.method === "POST" && path === "/v1/auth/discord") {
      let b; try { b = await req.json(); } catch { return json({ error: "invalid-json" }, 400, ch); }
      try { return json(await discordAuth(env, b || {}), 200, ch); }
      catch (e) { return json({ error: e.message || "discord-auth-failed" }, e.status || 502, ch); }
    }

    /* Dashboard Discord : bot (X-Mentora-Bot-Token valide par Discord) et
       utilisateur connecte (JWT Supabase). Aucun quota consomme. */
    if (path.startsWith("/v1/discord/") || path.startsWith("/v1/dashboard/")) {
      if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY)
        return json({ error: "quota-server-not-configured" }, 503, ch);
      let b = {};
      if (req.method === "POST" || req.method === "PUT") {
        try { b = await req.json(); } catch { return json({ error: "invalid-json" }, 400, ch); }
        if (!b || typeof b !== "object" || Array.isArray(b)) b = {};
      }
      if (path.startsWith("/v1/discord/")) {
        const bot = await requireBot(req);
        if (!bot.ok) return json({ error: bot.error }, bot.status, ch);
        if (req.method === "POST" && path === "/v1/discord/guilds/register")
          return botRegisterGuild(env, b, ch);
        if (req.method === "GET" && path === "/v1/discord/configs")
          return botListConfigs(env, url, ch);
        if (req.method === "POST" && path === "/v1/discord/claim-code")
          return botClaimCode(env, b, ch);
        return json({ error: "not-found", path }, 404, ch);
      }
      const user = await requireUser(req, env);
      if (!user) return json({ error: "unauthorized" }, 401, ch);
      if (req.method === "GET" && path === "/v1/dashboard/guilds")
        return dashboardGuilds(env, user, ch);
      if (req.method === "POST" && path === "/v1/dashboard/claim")
        return dashboardClaim(env, user, b, ch);
      const putMatch = req.method === "PUT"
        && path.match(/^\/v1\/dashboard\/guilds\/([0-9]{5,25})\/config$/);
      if (putMatch) return dashboardPutConfig(env, user, putMatch[1], b, ch);
      return json({ error: "not-found", path }, 404, ch);
    }

    const isChat = req.method === "POST" && (path === "/" || path === "/v1/chat");
    const isImage = req.method === "POST" && (path === "/image" || path === "/v1/image");
    const isQuota = req.method === "GET" && path === "/v1/quota";
    if (!isChat && !isImage && !isQuota) return json({ error: "not-found", path }, 404, ch);
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY)
      return json({ error: "quota-server-not-configured" }, 503, ch);

    const user = await requireUser(req, env);
    if (!user) return json({ error: "unauthorized" }, 401, ch);
    let state;
    try { state = await quotaState(env, user); }
    catch (e) { return json({ error: "quota-unavailable" }, 502, ch); }
    if (isQuota) return json({ ok: true, quota: quotaView(state) }, 200, ch);

    let body;
    try { body = await req.json(); } catch { return json({ error: "invalid-json" }, 400, ch); }
    const prompt = String(body.prompt ||
      (Array.isArray(body.messages) ? body.messages.map(m => m.content || "").join("\n") : "")).trim();
    if (!prompt) return json({ error: "prompt-required" }, 400, ch);
    if (prompt.length > 60000) return json({ error: "prompt-too-long" }, 413, ch);

    const m = isImage ? models(env)[4] : resolveModel(env, body.model);
    const cost = Math.min(10, Math.max(1, Number(body.cost) || m.cost));
    if (!m.available)
      return json({ error: "model-not-configured", model: m.id,
        note: "Cle serveur absente pour ce modele : aucune simulation." }, 503, ch);
    const charged = await charge(env, state, cost).catch(() => null);
    if (!charged) return json({ error: "quota_exceeded", quota: quotaView(state) }, 429, ch);

    try {
      if (isImage) {
        const img = await callImage(env, prompt, body.format, body.style, body.seed);
        const headers = new Headers(img.headers);
        for (const [k, v] of Object.entries(ch)) headers.set(k, v);
        if (!headers.get("Content-Type")) headers.set("Content-Type", "image/jpeg");
        headers.set("X-Mentora-Model", m.id);
        headers.set("X-Mentora-Quota-Used", String(charged.used));
        return new Response(img.body, { status: 200, headers });
      }
      const text = await callText(env, m, prompt, body.image, body.audio);
      return json({ ok: true, text, model: m.id, quota: quotaView(charged) }, 200, ch);
    } catch (e) {
      // Echec fournisseur : remboursement du cout (best effort).
      if (charged.limit !== Infinity) {
        charged.usage.percent_used = Math.max(0, charged.used - cost);
        await saveUsage(env, charged.usage).catch(() => {});
      }
      return json({ error: e.message || "provider-error", model: m.id }, e.status || 502, ch);
    }
  },
};
