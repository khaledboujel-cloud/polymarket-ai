# Polymarket Predict — l'IA face au marché

Un site web local (Node.js ≥ 20, **zéro dépendance**, zéro build) qui suit de vrais
marchés **Polymarket** et affiche, pour chacun, **la probabilité estimée par l'IA**
à partir d'actualités, la probabilité implicite du marché, et **l'écart (« edge »)**
qui en résulte — avec un historique public infalsifiable et un suivi de performance.

> ⚠️ **Ce n'est pas un conseil financier.** Outil d'information et de recherche :
> aucun pari, aucun ordre, aucun lien d'affiliation avec Polymarket. Les données
> proviennent des API publiques de Polymarket et restent soumises à ses
> [conditions d'utilisation](https://polymarket.com/tos).

## Démarrage rapide

```bash
cd polymarket-ai
npm run web
# → http://127.0.0.1:8787
```

Au démarrage, le serveur lance une première synchronisation en arrière-plan
(Gamma + CLOB + Data API) puis la répète toutes les 10 minutes ; la page se met
à jour toute seule. Pour un cycle ponctuel (ou via cron) :

```bash
npm run refresh            # marchés, résolutions, cycle IA si dû, alertes
npm run refresh -- --ai    # force le cycle IA
npm run refresh -- --no-ai # données de marché seulement
npm run refresh -- --only <slug> --ai   # cible un marché précis
```

### Activer l'IA

Sans modèle configuré, le site fonctionne en **mode données de marché uniquement**
et l'indique clairement : **aucune probabilité n'est inventée**. Pour activer les
estimations, copiez `.env.example` en `.env` et renseignez n'importe quelle API
compatible OpenAI (OpenAI, OpenRouter, Groq, Mistral, DeepSeek, Baseten, Ollama ou
LM Studio en local) :

```ini
LLM_API_KEY=sk-...
LLM_BASE_URL=https://api.openai.com/v1
LLM_MODEL=gpt-4o-mini
```

Modèle local sans clé (détecté automatiquement) :

```ini
LLM_BASE_URL=http://127.0.0.1:11434/v1   # Ollama
LLM_MODEL=llama3.1
```

`.env` est ignoré par Git et n'est jamais exposé par l'API. Relancez ensuite le
serveur ou lancez `npm run refresh -- --ai`. La page **Méthode** du site détaille
aussi la configuration.

## Ce que fait le produit

### 1. Trouver de la valeur, pas répéter les cotes

- Pour chaque marché suivi, l'IA reçoit la question, les règles de résolution,
  l'échéance et une liste d'articles d'actualité récents. **Le prix Polymarket ne
  lui est jamais communiqué** : elle forme sa propre probabilité.
- Elle renvoie un JSON strict : `probability` (0–100), `confidence` (0–100),
  `summary` (explication courte en français simple), `factors` et les `sources`
  qu'elle a réellement utilisées (indices validés côté serveur).
- **Écart** = probabilité IA − prix du marché (en points). Un écart positif
  signifie que l'IA juge l'issue plus probable que la foule.
- Recherche web : **Google Actualités RSS** par défaut (public, sans clé) ; Brave
  Search ou Webz.io si une clé est fournie (`NEWS_PROVIDER`, `BRAVE_SEARCH_API_KEY`,
  `WEBZ_API_TOKEN`). Les titres, éditeurs, dates et liens utilisés sont figés
  dans la prédiction.

### 2. Prouver que ça marche — sans triche possible

- Chaque prédiction est ajoutée à la fin de `data/ledger.jsonl` (append-only),
  **chaînée par empreintes SHA-256** (`prevHash` + `hash` par ligne). Toute
  modification passée rompt la chaîne : la page Historique le signale et exclut
  les entrées non vérifiées des scores.
- Chaque prédiction porte la date serveur de son enregistrement. Une prédiction
  datée **après l'échéance** du marché (ou après la résolution constatée) est
  automatiquement **exclue des scores**.
- Les résolutions sont ajoutées plus tard comme événements distincts, uniquement
  quand Gamma indique le marché clôturé avec une issue finale 0/1.
- Aucune route de l'API ne permet de modifier ou supprimer une entrée ; `POST`,
  `PUT`, `DELETE`, `PATCH` sur l'API répondent `405`.
- Page **Historique** : Brier score IA vs marché, courbe de calibration (10
  tranches), ECE, nombre de victoires IA/marché, journal complet des prédictions
  avec statut et Brier par ligne.
  - Brier = moyenne de `(probabilité − issue)²` (0 parfait, 0,25 = hasard pour un
    binaire, plus bas = meilleur).

### 3. Données et technique

| Source | Usage |
|---|---|
| **Gamma API** (`gamma-api.polymarket.com`) | Catalogue par catégorie (tags), règles de résolution, clôture et issue finale |
| **CLOB API** (`clob.polymarket.com`) | Carnet d'ordres (`/book`), meilleur achat/vente, midpoint |
| **Data API** (`data-api.polymarket.com`) | Historique de prix 7 jours (`/v2/prices-history`) — l'ancien endpoint CLOB est retiré (HTTP 410) |
| **Google Actualités RSS** (+ Brave/Webz optionnels) | Recherche d'actualités par marché |

- **Cache** : les pages lisent `data/cache/markets.json`, `alerts.json`,
  `status.json` — **aucune visite ne déclenche d'appel IA**.
- **Planificateur** : marché toutes les `REFRESH_MINUTES` (10 min), cycle IA
  toutes les `AI_REFRESH_MINUTES` (120 min) avec budget `AI_MAX_PER_CYCLE`
  (4 marchés/passage) et réestimation anticipée si le prix bouge de plus de
  `AI_REESTIMATE_MOVE_POINTS` (7 pts). Un marché n'est réestimé qu'après
  `AI_MIN_INTERVAL_MINUTES` (90 min).
- **Cron externe** : `SCHEDULER=off npm run web` puis, par exemple :
  ```cron
  */10 * * * * cd /chemin/vers/polymarket-ai && SCHEDULER=off npm run refresh --silent >> /var/log/pm-refresh.log 2>&1
  ```
- **Alertes** (`/alertes`) : mouvement fort (≥ 8 pts sur 24 h ou depuis le relevé
  précédent, anti-doublon 6 h) et écart IA/marché important (≥ 15 pts avec
  confiance ≥ 50/100).
- **Catégories** : Politique, Crypto, Sport, Économie, Tech, Monde, Société
  (tags Gamma `politics`, `crypto`, `sports`, `economy`, `tech`, `world`,
  `pop-culture`), avec un marché binaire actif par événement, prix entre 3 % et
  97 %, liquidité/volume minimaux, échéance future.

### 4. Expérience utilisateur

Interface 100 % française, rapide, sans framework, adaptée au mobile, thème
clair/sombre (`light-dark()`), CSP stricte (`self` uniquement, aucun script ni
style inline) :

| Route | Contenu |
|---|---|
| `/` | **Classement des désaccords** : marchés où \|IA − marché\| est le plus grand, avec écart, confiance, explication courte ; aperçu des marchés suivis |
| `/marches` | Explorateur : recherche, filtres par catégorie, tri (écart IA, volume 24 h, échéance, A→Z) |
| `/marche/:slug` | Verdict marché vs IA vs écart, **graphique d'évolution** (prix 7 j + points IA), « Pourquoi l'IA pense ça », sources cliquables, carnet CLOB, règles de résolution, historique des estimations |
| `/historique` | Intégrité du registre, Brier IA vs marché, courbe de calibration, journal des prédictions |
| `/alertes` | Mouvements forts et désaccords IA/marché, seuils actifs |
| `/methodologie` | Pipeline, données, preuve, configuration IA, limites, avertissements et conditions Polymarket |

### 5. Avertissements et conditions d'utilisation

- Bandeau permanent et rappels sur chaque page : **ce n'est pas un conseil
  financier**, aucun pari, aucun ordre, aucun lien avec Polymarket.
- Les données proviennent des API publiques de Polymarket et restent sa
  propriété ; toute exposition publique ou redistribution doit respecter les
  [conditions d'utilisation de Polymarket](https://polymarket.com/tos) et sa
  [documentation développeur](https://docs.polymarket.com). Vérifiez aussi la
  législation applicable dans votre juridiction.
- Les accès en lecture utilisés sont publics (aucune clé Polymarket, aucune
  donnée privée).

## Configuration (`.env`)

Toutes les variables sont optionnelles ; voir [.env.example](.env.example).
Principales :

| Variable | Défaut | Effet |
|---|---|---|
| `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | — / OpenAI / `gpt-4o-mini` | Modèle IA compatible OpenAI (endpoint local accepté sans clé) |
| `NEWS_PROVIDER` | `auto` | `auto`, `google`, `brave`, `webz` |
| `BRAVE_SEARCH_API_KEY`, `WEBZ_API_TOKEN` | — | Fournisseurs d'actualités optionnels |
| `REFRESH_MINUTES` | `10` | Cadence marché (prix, historiques, résolutions, alertes) |
| `AI_REFRESH_MINUTES` | `120` | Cadence du cycle IA |
| `AI_MAX_PER_CYCLE` | `4` | Budget de marchés estimés par cycle (`0` = aucun) |
| `AI_MIN_INTERVAL_MINUTES` | `90` | Délai minimal entre deux estimations d'un même marché |
| `AI_REESTIMATE_MOVE_POINTS` | `0.07` | Réestimation si le prix bouge de ≥ 7 pts |
| `MARKETS_PER_CATEGORY`, `MARKETS_LIMIT` | `3`, `24` | Taille du catalogue suivi |
| `ALERT_MOVE_POINTS`, `ALERT_EDGE_POINTS`, `ALERT_MIN_CONFIDENCE`, `ALERT_COOLDOWN_HOURS` | `0.08`, `0.15`, `0.5`, `6` | Seuils d'alertes |
| `DATA_DIR` | `./data` | Cache + registre append-only (à monter sur un volume persistant en production) |
| `PORT`, `HOST` | `8787`, `127.0.0.1` | Écoute du serveur |
| `SCHEDULER` | `on` | `off` pour désactiver le planificateur interne |
| `POLYMARKET_DNS`, `POLYMARKET_RESOLVE`, `POLYMARKET_TIMEOUT_MS` | `auto`, —, `20000` | Résolution réseau (voir ci-dessous) |

## API HTTP (lecture seule)

| Route | Réponse |
|---|---|
| `GET /api/status` | État réel : IA configurée ou non, dernier rafraîchissement, erreurs, réglages, intégrité du registre |
| `GET /api/markets?category=&q=` | Marchés suivis + dernière prédiction (IA, marché, écart, confiance, sources), historique et carnet |
| `GET /api/markets/:slug` | Détail d'un marché (même clôturé, depuis le registre) + toutes ses prédictions évaluées + résolution |
| `GET /api/history` | Intégrité, statistiques (Brier, ECE, calibration), 300 dernières prédictions du journal |
| `GET /api/alerts` | Alertes et seuils actifs |
| `POST /api/ask` | Outil questions-réponses historique (page `/demander`) |

## Fonctionnement interne

```
src/
├── config.js       # réglages lus à l'appel (env), catégories
├── http.js         # HTTPS + DNS-over-HTTPS (blocage ANJ en France) + reprises
├── polymarket.js   # Gamma (catégories, résolution), CLOB (carnet, midpoint), Data API (historique)
├── markets.js      # sélection des marchés suivis, normalisation, enrichissement, downsample
├── research.js     # actualités : Google News RSS + Brave/Webz optionnels
├── llm.js          # client OpenAI-compatible (chat, extraction JSON)
├── forecast.js     # prompt sans prix, validation JSON, sources, confiance
├── ledger.js       # registre append-only chaîné SHA-256 (prédictions + résolutions)
├── scoring.js      # Brier, calibration, ECE, exclusion anti-triche
├── alerts.js       # mouvements forts, écarts IA/marché, anti-doublon
├── refresh.js      # pipeline complet + CLI `npm run refresh`
├── scheduler.js    # planificateur en processus
├── server.js       # pages + API lecture seule + /demander
└── engine.js, index.js, retrieve.js, relevance.js, answer.js, render.js,
    concepts.js, format.js, text.js   # outil questions-réponses historique (CLI + /demander)
public/
├── index.html, app.css, app.js     # tableau de bord (SPA vanilla, CSP self)
└── demander/                       # ancienne interface questions-réponses
test/                               # 116 tests hors ligne + 3 tests live (LIVE=1)
data/                               # créé à l'exécution (ignoré par Git)
```

### Format du registre (`data/ledger.jsonl`)

Chaque ligne est un JSON : `{ ...entrée, prevHash, hash }` où
`hash = SHA-256(prevHash + "\n" + JSON canonique de l'entrée sans hash)`.
La première entrée pointe vers `000…0`. Deux types d'entrées :

- `prediction` : `createdAt`, `marketId`, `marketSlug`, `question`, `category`,
  `marketProbability`, `aiProbability`, `edge`, `confidence`, `rationale`,
  `factors`, `sources`, `model`, `research`, `marketEndDate`, `snapshot`.
- `resolution` : `createdAt` (date d'observation), `marketId`, `outcome` (0/1),
  `observedPrice`, `closedTime`, `source: "gamma"`.

## Réseau : le DNS français bloque Polymarket

En France, certains FAI redirigent `polymarket.com` (et ses sous-domaines) vers
une page « offre illégale » de l'ANJ : le certificat TLS ne correspond plus.
Comme l'outil questions-réponses historique, ce site résout les hôtes via
**DNS-over-HTTPS** (Cloudflare puis Google) avant de se connecter, avec repli
silencieux sur le DNS système. Réglages : `POLYMARKET_DNS=auto|doh|system`,
`POLYMARKET_RESOLVE="host=ip,…"`. Utilisez ces réglages dans le respect des
règles de votre réseau et de la législation applicable.

## Tests et état de vérification

```bash
npm test                  # 119 tests : 116 hors ligne + 3 live ignorés
LIVE=1 npm run test:live  # 3 tests contre les vraies API Polymarket + actualités
```

**Vérifié en réel dans cet environnement :**

- Gamma (marchés, catégories, règles), CLOB (`/book`), Data API
  (`/v2/prices-history`) et résolution Gamma sur un marché clôturé réel.
- Rafraîchissement complet : 21 marchés réels (3 par catégorie), prix CLOB,
  historiques 7 jours, alertes de mouvement réelles, cache et statut.
- Recherche d'actualités réelle via Google Actualités RSS.
- Parcours complet **marché réel → actualités réelles → client OpenAI-compatible
  → registre chaîné → scores** via `LIVE=1 npm run test:live`, avec un
  **serveur local compatible OpenAI (stub)** : le fournisseur IA réel n'était pas
  joignable faute de clé, donc l'estimation produite par ce test n'est **pas**
  celle d'un vrai modèle.
- Interface testée dans le navigateur (accueil, marchés, détail + graphique,
  historique, alertes, méthode, mobile 390 px) sans erreur console.

**Non vérifié (à faire avec vos clés) :**

- Appel à un vrai fournisseur LLM (OpenAI, OpenRouter, Mistral, Ollama…) :
  aucune clé n'était présente dans l'environnement. Le pipeline est prêt : il
  suffit de renseigner `.env`.
- Scores Brier / calibration sur des marchés **réellement résolus** : le registre
  livré est vide (aucune prédiction inventée sans IA). Les branches résolues de
  l'interface ont été vérifiées avec des données de démonstration temporaires.

## Limites assumées

- Un prix de marché est une probabilité implicite, pas une vérité ; l'IA peut se
  tromper, mal lire une règle ou surpondérer une actualité.
- Les sources sont des titres et métadonnées d'articles (pas le texte intégral).
- Couverture limitée aux marchés binaires les plus actifs de 7 catégories ; les
  prix extrêmes (< 3 % ou > 97 %) sont écartés.
- Une résolution est constatée au cycle suivant ; un marché peut rester « en
  attente » quelque temps après sa clôture.
- Le stockage est un fichier local (`DATA_DIR`) : sur un hébergement éphémère,
  montez un volume persistant pour conserver le registre public.
- Les API publiques de Polymarket peuvent évoluer sans préavis.

## Outil questions-réponses historique

Le CLI et la page `/demander` d'origine sont conservés : posez une question en
français, l'outil retrouve les marchés Polymarket pertinents et répond avec les
cotes implicites (sans clé API).

```bash
node src/index.js "Qui sera le président de la France en 2027 ?"
node src/index.js "Bitcoin au-dessus de 100 000 dollars fin 2026 ?" --json
```

Options : `--top <n>`, `--pool <n>`, `--json`, `--no-llm`, `--no-color`,
`--debug`, `--help`. L'outil partage le même client Polymarket, le même `.env`
et la même résolution DoH que le tableau de bord.
