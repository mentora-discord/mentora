// Mentora API — Cloudflare Worker (source de vérité, à coller/déployer sur lia-gemini).
// Clés UNIQUEMENT en secrets Cloudflare, jamais dans Git ni le navigateur :
//   GEMINI_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
//   Optionnels : OPENAI_API_KEY, ANTHROPIC_API_KEY, PATRON_EMAIL, DISCORD_CLIENT_SECRET,
//   TEXT_MODEL_FAST, TEXT_MODEL_PRO, IMAGE_MODEL, ALLOWED_ORIGINS
// Binding Workers AI requis pour /image : AI
// Endpoints : GET /health · GET /v1/models · GET /v1/quota · POST /v1/auth/discord
//             POST / (= /v1/chat) · POST /image (= /v1/image)
// Compatibilité site v141 : POST / {prompt,image?,model?} -> {text}
//                             POST /image {prompt,format?,style?} -> image binaire
const VERSION = "2.1.0";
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
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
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

export default {
  async fetch(req, env) {
    const { ok: originOk, headers: ch } = cors(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: ch });
    const path = new URL(req.url).pathname.replace(/\/$/, "") || "/";

    if (req.method === "GET" && (path === "/" || path === "/health" || path === "/v1/health"))
      return json({ ok: true, service: "mentora-api", version: VERSION,
        models: models(env).map(m => ({ id: m.id, available: m.available })),
        quota: !!(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY), discord: !!env.DISCORD_CLIENT_SECRET,
        endpoints: ["POST /v1/chat", "POST /v1/image", "POST /v1/auth/discord", "GET /v1/models", "GET /v1/quota", "GET /health"] }, 200, ch);
    if (req.method === "GET" && path === "/v1/models")
      return json({ ok: true, models: models(env).map(({ id, provider, available, cost }) => ({ id, provider, available, cost })) }, 200, ch);
    if (!originOk) return json({ error: "origin-not-allowed" }, 403, ch);
    if (req.method === "POST" && path === "/v1/auth/discord") {
      let b; try { b = await req.json(); } catch { return json({ error: "invalid-json" }, 400, ch); }
      try { return json(await discordAuth(env, b || {}), 200, ch); }
      catch (e) { return json({ error: e.message || "discord-auth-failed" }, e.status || 502, ch); }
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
