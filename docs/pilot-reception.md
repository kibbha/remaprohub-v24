# ReMaPro Pilote — démarrage et recette

**Objectif :** faire tourner un service sans téléphone IA, sans OCR ni contrat de terminal imposé. Le Hub prépare la carte et le POS suit le service. Le prestataire du restaurant encaisse l’argent ; ReMaPro consigne le résultat. Il ne vérifie pas lui-même un paiement externe.

## Ce qu’on installe

- **Démo isolée** : `node scripts/package-pilot.mjs` dans chaque dépôt de travail (Hub et POS), puis servir chacun des dossiers `dist/pilot-web` sur une origine de test séparée. Le POS propose une démo sans compte ; le Hub ouvre son interface locale. Aucun accès à la production, aucune vente réelle et aucune synchronisation Hub → POS dans cette démo.
- **Recette connectée** : utiliser un projet Supabase de test partagé par les deux applications, avec schéma et fonctions de la version à tester, sans données de clients, sans clé IA et sans prestataire de paiement actif. Passer `REMAPRO_STAGING_SUPABASE_URL` et `REMAPRO_STAGING_SUPABASE_PUBLISHABLE_KEY` à la même commande dans chaque dépôt de travail. La configuration de production, les clés privilégiées et les couples URL/clé incomplets sont refusés.
- Garder les contrôles d’accès côté serveur. Pour une recette connectée, préparer un établissement fictif dans un accès d’essai valide, un compte gérant et un compte serveur limité au restaurant. Ne jamais désactiver les contrôles d’abonnement ou de rôles pour simuler un compte pilote. Aucun achat intégré n’est nécessaire pour la démo ; la facturation de vrais pilotes reste à décider séparément.

## Démarrer au restaurant

1. Dans le **Hub**, créer le restaurant, puis entrer une petite carte dans le catalogue (voir le modèle ci-dessous). Préparer les touches et publier la configuration POS. Désactiver les moyens de paiement que l’établissement n’accepte pas.
2. Dans le **POS**, ouvrir la caisse et déposer le fonds de caisse. Vérifier que la carte publiée s’affiche. Effectuer d’abord le parcours en mode entraînement.
3. Pour une vraie transaction **externe** : saisir le montant indiqué sur le terminal du restaurant ou utiliser son propre dispositif TWINT. Après l’accord du terminal, confirmer dans ReMaPro. En cas de refus ou d’annulation, laisser la note ouverte. Pour une addition partagée avec carte/TWINT, encaisser et confirmer une personne à la fois ; ne pas débiter plusieurs personnes avant d’avoir enregistré leurs parts.
4. Imprimer le bon ou le ticket si une imprimante compatible est disponible. À la clôture, comparer les espèces comptées et les totaux déclarés Carte/TWINT aux relevés du terminal. Une différence doit être expliquée avant de valider le pilote.
5. Pour se dépanner : Académie et mode entraînement d’abord, puis un seul contact humain choisi par l’exploitant ReMaPro. Aucun bot ni nouveau numéro n’est nécessaire. Si un incident bloque le service, noter app/version, étape et symptôme ; ne pas transmettre de code PIN, mot de passe, carte ou données clients.

### Modèle de carte fictive pour la saisie manuelle

| Catégorie | Article | CHF | Poste |
| --- | --- | ---: | --- |
| Cuisine | Sandwich test | 12.00 | Cuisine |
| Bar | Eau test | 3.00 | Bar |
| Bar | Café test | 4.00 | Bar |

Ajouter une table test et définir la TVA applicable à la configuration fictive sans interpréter cette grille comme un conseil fiscal. Ce modèle est à saisir, ce n’est pas un format d’import.

## Réception sur tablette à réussir avant tout vrai service

| Cas | Résultat attendu |
| --- | --- |
| Démarrage à froid, sans clés IA ni SDK d’achat | Hub et POS s’ouvrent ; catalogue manuel, aide et mode entraînement restent accessibles. |
| Création et publication de la carte en recette | Les trois touches apparaissent dans le POS et les commandes existantes ne sont pas modifiées. |
| Commande à table, cuisine et bar | Les articles partent aux bons postes ; une impression de secours ne répète pas le poste déjà servi. |
| Espèces et paiement externe Carte/TWINT | Paiement correct, ticket et rapprochement visibles ; annulation ou refus ne clôture pas la note. |
| Deux parts externes successives, un refus | La première part reste enregistrée une seule fois et la seconde reste due. Tester également un double appui. |
| Coupure réseau et reprise | L’état en attente est visible ; resynchronisation une seule fois ; ne jamais réencaisser une opération dont le résultat est incertain. |
| Remboursement externe | Confirmer avec le prestataire d’abord, puis vérifier le statut et le total net ; ne pas promettre cette fonction si le test réel échoue. |
| Clôture et chiffre d’affaires Hub | Comparer une vente fictive de 15 CHF, dont 12 CHF carte et 3 CHF espèces, avec ticket, relevé, fonds compté et CA à la même date de service. |
| Restaurateur autonome | Lui demander de refaire seul les étapes. Noter où il hésite avant d’ajouter de nouvelles fonctions. |

Pour chaque essai, noter versions Hub/POS, appareil, scénario, résultat et anomalie. Une suite automatique ou un APK construit ne remplace pas l’essai réel sur tablette, réseau, terminal et imprimante. Aucun lancement commercial tant qu’un écart de paiements ou de chiffre d’affaires reste inexpliqué.
