# API Mentora

Base actuelle : `https://lia-gemini.nexora-activate.workers.dev`
Source : `backend/mentora-api-worker.js` (Cloudflare Worker, version 2.2.0)
Tests : `node backend/mentora-api-worker.test.mjs` (42 tests, aucun réseau réel)

## Endpoints

| Méthode | Route | Auth | Corps | Réponse |
|---|---|---|---|---|
| GET | `/health` ou `/v1/health` | non | — | `{ok, service, version, models:[{id,available}], quota, endpoints}` |
| GET | `/v1/models` | non | — | modèles, fournisseur, disponibilité réelle, coût % |
| GET | `/v1/quota` | Bearer Supabase | — | `{ok, quota:{plan, used, limit, remaining, reset_at}}` |
| POST | `/v1/chat` (alias `/`) | Bearer Supabase | `{prompt, model?, image?, audio?, cost?}` | `{ok, text, model, quota}` |
| POST | `/v1/image` (alias `/image`) | Bearer Supabase | `{prompt, format?, style?}` | image JPEG binaire, en-têtes `X-Mentora-Model`, `X-Mentora-Quota-Used` |
| POST | `/v1/auth/discord` | code OAuth Discord | `{code, redirect_uri}` | session Supabase (503 tant que `DISCORD_CLIENT_SECRET` est absent) |
| POST | `/v1/discord/guilds/register` | bot MENTORA | métadonnées serveur | `{ok, guild}` |
| GET | `/v1/discord/configs` | bot MENTORA | `?guild_id=` optionnel | `{ok, configs}` |
| POST | `/v1/discord/claim-code` | bot MENTORA | `{guild_id}` | `{ok, code, expires_at}` |
| GET | `/v1/dashboard/guilds` | Bearer Supabase | — | `{ok, guilds}` (propriétaire seul) |
| POST | `/v1/dashboard/claim` | Bearer Supabase | `{guild_id, code}` | `{ok, guild}` |
| PUT | `/v1/dashboard/guilds/:id/config` | Bearer Supabase | `{config}` | `{ok, guild}` (propriétaire seul) |

`image`/`audio` du chat : data-URL base64 ou `{mimeType, data}`.
Formats image : `1:1`, `4:5`, `9:16`, `16:9`.

## Modèles interchangeables

| id | Fournisseur réel | Secret requis | Coût |
|---|---|---|---|
| `mentora-fast` | Gemini (`TEXT_MODEL_FAST`, défaut gemini-flash-lite-latest) | `GEMINI_API_KEY` | 1 % |
| `mentora-pro` | Gemini (`TEXT_MODEL_PRO`, défaut gemini-3-flash-preview), repli auto sur fast | `GEMINI_API_KEY` | 3 % |
| `chatgpt` | OpenAI (`OPENAI_MODEL`) | `OPENAI_API_KEY` | 3 % |
| `claude` | Anthropic (`ANTHROPIC_MODEL`) | `ANTHROPIC_API_KEY` | 3 % |
| `mentora-image` | Cloudflare Workers AI FLUX (`IMAGE_MODEL`) | binding `AI` | 5 % |

Sans la clé serveur d'un modèle : `503 model-not-configured`. **Aucune simulation** :
ChatGPT/Claude ne répondent que si leurs vraies clés sont posées en secrets Cloudflare.
Changer de modèle = changer la variable d'environnement, sans toucher au site.

## Quota serveur (impossible à tricher depuis le navigateur)

- Jeton Supabase vérifié à chaque appel (`401 unauthorized` sinon).
- Plan lu en base : gratuit 100 %, p999 1000, p2999 4000, p4999/patron illimité.
- Coût débité avant l'appel, **remboursé si le fournisseur échoue**.
- `429 quota_exceeded` avec l'état du quota quand la limite est atteinte.
- Cycle 8 jours, 10 jours si usage intensif ; `reset_at` renvoyé dans chaque réponse.

## Secrets Cloudflare (jamais dans Git, jamais dans le navigateur)

Obligatoires : `GEMINI_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` + binding Workers AI `AI`.
Optionnels : `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `PATRON_EMAIL`, `TEXT_MODEL_FAST`,
`TEXT_MODEL_PRO`, `IMAGE_MODEL`, `ALLOWED_ORIGINS` (défaut : site Mentora + localhost).

## Dashboard Discord (v2.2.0, vague 1)

Table Supabase `discord_guild_configs` (bloc en fin de `supabase-schema.sql`,
à appliquer seul dans le SQL Editor) : RLS active **sans policy directe**,
seul le Worker en `service_role` y accède.

- **Auth bot** : header `X-Mentora-Bot-Token` = token Discord du bot. Le Worker
  le valide via Discord `GET /users/@me` (`Authorization: Bot …`) et exige
  l'id app `1571508442114560112` ; hash SHA-256 du token en cache 10 min.
  Aucun nouveau secret Cloudflare à poser.
- **Register** : upsert métadonnées (`guild_name`, `owner_discord_id`,
  `channels` ≤500, `roles` ≤250, `member_count`) ; `config`, propriétaire et
  claim en cours sont préservés.
- **Claim** : le bot demande un code `XXXX-XXXX` (15 min, usage unique, seul
  le hash SHA-256 est stocké) ; l'utilisateur connecté le saisit au dashboard
  pour devenir propriétaire du serveur. Serveur déjà relié = `409`.
- **Config** : modules `bienvenue`, `depart`, `reponses`, `moderation`, `ia`,
  `commandes` uniquement (module inconnu = `400`), champs bornés côté serveur
  (messages ≤1000, réponses auto ≤50, config ≤64 Ko), fusion par module au PUT.
  Le bot relit tout via `GET /v1/discord/configs`.
- `GET /health` renvoie `dashboard:true` et `version:"2.2.0"`.

## Déploiement

1. Cloudflare → Workers → `lia-gemini` → Edit code.
2. Coller tout `backend/mentora-api-worker.js`, Deploy.
3. Vérifier `GET /health` : `service:"mentora-api"`, `version:"2.2.0"`, `dashboard:true`.
4. Tester sur le site : une discussion + une image connecté.

Le site actuel (v141) est déjà compatible : `POST /` et `POST /image` inchangés.
