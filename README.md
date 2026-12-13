# Polymarket Predict

Posez une question de prédiction en français, l'outil interroge **Polymarket en direct**
(marchés, prix, liquidité, règles de résolution) et **tranche** à partir de ce que dit
le marché — en citant chaque marché utilisé.

```
$ node src/index.js "Qui sera le président de la France en 2027 ?"

🎯 RÉPONSE
Le marché place Marine Le Pen en tête, à 43 %, devant David Lisnard (36 %). Avantage net,
sans être décisif.

 → Selon le marché, Marine Le Pen est le plus probable : 43 %, avec 7,5 points
   d'avance sur David Lisnard.

📊 CLASSEMENT — Next French Presidential Election
 1. Marine Le Pen           43 %  █████████░░░░░░░░░░░░░ [M1]
 2. David Lisnard           36 %  ████████░░░░░░░░░░░░░░ [M2]
 3. Jean-Luc Mélenchon      11 %  ██░░░░░░░░░░░░░░░░░░░░ [M3]
 4. François Hollande        4 %  █░░░░░░░░░░░░░░░░░░░░░ [M4]
 54 issues valorisées · somme 105 % · échéance 19 avr. 2027

🔗 SOURCES
 [M1] Marine Le Pen — 43 %
      https://polymarket.com/market/will-marine-le-pen-win-the-2027-french-presidential-election
 ...
```

Dépôt : [github.com/khaledboujel-cloud/polymarket-ai](https://github.com/khaledboujel-cloud/polymarket-ai).

## Démarrage

```bash
cd polymarket-ai
node src/index.js "Qui sera le président de la France en 2027 ?"
```

Prérequis : **Node.js ≥ 20**. Aucune dépendance à installer, **aucune clé API**.
L'outil utilise les API publiques Gamma (catalogue, règles) et CLOB (prix).

Autres exemples :

```bash
node src/index.js "La Fed va-t-elle baisser les taux en janvier 2027 ?"
node src/index.js "Qui va gagner la Ligue des champions 2027 ?" --top 8
node src/index.js "Bitcoin au-dessus de 100 000 dollars fin 2026 ?" --json
```

## Interface web

Une seule page, le même moteur que le CLI, **aucune dépendance et aucun build** :

```bash
npm run web
# Polymarket Predict — interface web sur http://127.0.0.1:8787
```

`PORT=9000 npm run web` change de port, `HOST=0.0.0.0` expose sur le réseau local.
La page pose une question, affiche **le texte exact du CLI** (verdict, probabilité implicite,
marchés cités cliquables, section raisonnement séparée, refus honnête) et gère les états de
chargement et d'erreur. Aucun réglage, aucun historique. Elle lit le même `.env` que le CLI
(`LLM_API_KEY` active l'analyse des deux côtés) et passe par le même `askQuestion()` :
une nouvelle question annule la précédente, la réponse affichée est toujours la plus récente.

Le corps d'une requête `POST /api/ask` est limité à **16 Ko** : au-delà, le serveur répond un
`413` explicite (« Requête trop volumineuse ») au lieu de couper la connexion.

## Comment ça marche

Trois étapes, trois fichiers. La question entre, la réponse sourcée sort.

| Étape | Fichier | Rôle |
|---|---|---|
| 1. Récupérer | `src/polymarket.js` | Gamma : catalogue, recherche, **règles de résolution**. CLOB : prix temps réel (midpoint, spread). Data-API : historique 7 jours. |
| 2. Apparier | `src/retrieve.js` | Trouve les marchés qui répondent *vraiment* à la question (voir ci-dessous). |
| 3. Répondre | `src/answer.js` + `src/render.js` | Probabilité implicite, classement, citations `[M1]`, échéance, critères de résolution, limites. |
| Entrée | `src/index.js` | CLI unique (`--top`, `--json`, `--no-llm`, `--debug`…). |

### L'appariement, pas juste des mots-clés

Une question française (« qui sera le président… ») ne partage presque aucun mot avec un
titre anglais (« Will X win the 2027 French presidential election? »). Quatre signaux se
combinent :

1. **Concepts bilingues** (`src/concepts.js`) — ~90 concepts qui relient « baisser les taux »
   à `rate_cut`, « présidentielle » à `presidential election`, « janvier » à `january`,
   « Bitcoin » à `BTC`. Une entité absente (bitcoin, Iran, Fed…) pénalise fortement le marché.
2. **BM25 + IDF** — les termes rares et discriminants pèsent plus que « will » ou « 2027 ».
3. **Trigrammes** — tolère les variantes et fautes de frappe.
4. **Entités chiffrées** — « 100 000 » ne doit pas matcher « 1 000 000 » ; une année doit
   correspondre exactement.

Si un modèle de langage est configuré, un **reranking sémantique** final vérifie que chaque
marché répond réellement à la question. Ce n'est pas obligatoire : le scoring lexical suffit
à faire fonctionner l'outil.

### La porte de pertinence : une seule décision

Avant de trancher, `src/relevance.js` répond à une question unique : **Polymarket cote-t-il
réellement ce sujet ?** Trois conditions, les mêmes pour les trois modes (binaire, champ,
refus) :

1. **couverture du sujet** ≥ 55 % — la part (pondérée par l'IDF) des concepts et entités de
   la question retrouvée dans le marché. « pain » ou « capitale » non retrouvés font échouer
   la porte ; les mots de variation (« monter », « augmenter ») ne sont pas des sujets et ne
   comptent pas contre le marché ;
2. **score global** ≥ 42/100 ;
3. **chiffres concordants** — une année ou un seuil chiffré doit être retrouvé, sans
   tolérance sur les années.

Un champ de candidats est **ancré sur l'événement le plus pertinent**, jamais sur le marché
le plus liquide, et c'est le marché affiché qui doit passer la porte — pas un top-1 d'un
autre événement. En cas d'échec, l'outil refuse explicitement :

```
$ node src/index.js "Le prix du pain va-t-il augmenter ?"

🎯 RÉPONSE
Polymarket ne cote pas de marché sur ce sujet.

 → Je ne peux pas trancher : aucun marché Polymarket ne porte sur cette question.

🔎 POURQUOI CE REFUS
 ... le marché le plus proche ne correspond pas exactement à votre question ...
```

### Deux types de réponses

- **Question binaire** → « probabilité implicite que X se réalise », avec le prix, l'écart
  achat/vente et la tendance.
- **Question « qui gagne ? »** → quand un événement contient un marché par candidat/équipe
  (somme des probabilités ≈ 100 %), l'outil affiche le **classement complet** et désigne le
  favori, au lieu de comparer des marchés non comparables.

## Le raisonnement, séparé du marché

La section **« CE QUE DIT LE MARCHÉ »** ne contient que des faits calculés : prix, écart,
liquidité, tendance, somme des issues, échéance, source de résolution.

La section **« RAISONNEMENT AU-DELÀ DU MARCHÉ »** est réservée à l'analyse du modèle. Sans
modèle configuré, elle l'explique honnêtement au lieu d'inventer.

### Activer un modèle (optionnel)

N'importe quelle API compatible OpenAI : OpenAI, OpenRouter, Groq, Mistral, DeepSeek,
Ollama ou LM Studio en local (le schéma et le port de `LLM_BASE_URL` sont respectés,
par exemple `http://127.0.0.1:11434/v1` pour Ollama ou `http://127.0.0.1:1234/v1` pour
LM Studio). Copiez `.env.example` vers `.env` :

```ini
LLM_API_KEY=sk-...
LLM_BASE_URL=https://api.openai.com/v1
LLM_MODEL=gpt-4o-mini
```

Le modèle ne reçoit **que** les marchés récupérés, avec interdiction d'inventer des chiffres
ou des marchés. Il produit alors une analyse et sa propre estimation (« Mon estimation :
X % »), affichée avec l'écart par rapport au marché.

## Réseau : le DNS français bloque Polymarket

En France, les FAI (et certains filtres) redirigent `polymarket.com` vers une page
« offre illégale » de l'ANJ. Le certificat TLS ne correspond alors plus et la requête échoue
avec une erreur de certificat incompréhensible.

**L'outil contourne ce problème par défaut** : il résout les hôtes via **DNS-over-HTTPS**
(Cloudflare `1.1.1.1`, puis Google `8.8.8.8`) avant de se connecter, avec repli silencieux
sur le DNS système. Aucune option à passer.

Variables disponibles si besoin :

| Variable | Effet |
|---|---|
| `POLYMARKET_DNS=auto` | *(défaut)* DoH puis DNS système |
| `POLYMARKET_DNS=doh` | DoH uniquement (échoue plutôt que de retomber sur un DNS filtré) |
| `POLYMARKET_DNS=system` | DNS système uniquement |
| `POLYMARKET_RESOLVE="gamma-api.polymarket.com=1.2.3.4,…"` | force des IP précises |
| `POLYMARKET_TIMEOUT_MS=20000` | délai par requête |

Pour connaître les vraies IP : `nslookup gamma-api.polymarket.com 1.1.1.1`.

⚠️ Utilisez ces réglages dans le respect des règles de votre réseau et de la législation
applicable. L'outil lit des données publiques ; il ne passe aucun ordre et ne permet pas de parier.

## Options

```
-n, --top <n>     Nombre de marchés retenus (défaut 6)
    --pool <n>    Pages de 100 marchés liquides balayées (défaut 2)
    --json        Sortie JSON complète (réponse + marchés + probabilités)
    --no-llm      Désactive tout appel modèle (rerank et analyse)
    --no-color    Désactive les couleurs
    --debug       Trace la récupération et le scoring
-h, --help        Aide
```

## Tests

```bash
npm test                 # 55 tests hors ligne (texte, scoring, pertinence, résilience, serveur, réponse, rendu, moteur, séquence, transport HTTP) + 1 live ignoré
LIVE=1 npm run test:live # bout en bout contre les vraies API Polymarket
```

## Limites (assumées)

- **Un prix n'est pas une prédiction.** C'est une probabilité implicite : le reflet de
  l'argent engagé sur un marché secondaire, pas une vérité.
- **Couverture partielle.** L'outil balaie les marchés les plus liquides (quelques centaines)
  et la recherche de Polymarket. Un sujet sans marché dédié produit honnêtement
  « aucun marché ne correspond ».
- **Panne CLOB.** Si les prix temps réel sont indisponibles, la réponse continue avec les prix
  Gamma (moins frais) et le signale dans les limites ; elle n'échoue plus.
- **Marchés multi-issues.** La somme des probabilités peut dépasser 100 % (marge des teneurs
  de marché, issues manquantes) ; c'est signalé dans la réponse.
- **Formulation.** Un marché peut être formulé à l'inverse de la question (NON au lieu de OUI) ;
  vérifiez toujours le libellé et les critères de résolution cités.
- Les API publiques de Polymarket peuvent évoluer sans préavis.

## Structure

```
polymarket-ai/
├── src/
│   ├── engine.js      # point d'entrée partagé : .env, défauts, pipeline
│   ├── index.js       # point d'entrée CLI
│   ├── retrieve.js    # appariement question ↔ marchés (scoring hybride)
│   ├── relevance.js   # la décision unique : répondre ou refuser
│   ├── server.js      # interface web (node:http, zéro dépendance)
│   ├── concepts.js    # dictionnaire bilingue FR/EN
│   ├── polymarket.js  # client Gamma / CLOB / data-api + normalisation
│   ├── answer.js      # construction de la réponse sourcée (+ LLM optionnel)
│   ├── render.js      # affichage terminal
│   ├── format.js      # pourcentages, montants, dates
│   ├── text.js        # normalisation, tokenisation, nombres, trigrammes
│   ├── http.js        # HTTPS + DNS-over-HTTPS + erreurs lisibles
│   └── llm.js         # client OpenAI-compatible (optionnel)
├── public/            # page unique servie par server.js
│   ├── index.html     # formulaire, états, carte de réponse
│   ├── app.css        # palette unique light-dark(), deux thèmes
│   ├── app.js         # soumission → POST /api/ask, rendu du texte du CLI
│   └── sequence.js    # seule la dernière demande peut peindre la page
├── test/              # tests hors ligne + test live
├── .env.example
└── package.json       # zéro dépendance
```
