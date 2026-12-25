[English](../README.md) | [中文](./README_CN.md) | [日本語](./README_JA.md) | [한국어](./README_KO.md) | [Deutsch](./README_DE.md) | [Español](./README_ES.md)

# ccclub.dev

Claude Code leaderboard entre amis.

<img src="./demo.png" alt="ccclub" width="80%" />

## Pour commencer

```bash
npx ccclub init
```

Entrez votre nom et vous obtiendrez un code d'invitation à 6 caractères. Partagez-le avec vos amis :

```bash
npx ccclub join ABC123
```

C'est tout. L'utilisation se synchronise automatiquement via le hook Claude Code. Pas de configuration, pas d'inscription, pas de compte.

Une fois qu'un ami rejoint, consultez le classement :

```bash
ccclub
```

Personne à inviter pour l'instant ? `npx ccclub join YHAW6P` vous fait rejoindre le club ouvert. C'est un classement public : tout le monde peut le rejoindre et tout le monde peut le voir.

## Données uploadées

ccclub lit les logs d'utilisation locaux que Claude Code, Codex, OpenCode, Amp, Grok, Pi, Gemini CLI et Antigravity écrivent déjà (Cursor en option), les regroupe en résumés de 30 minutes (nombre de tokens + coût) et envoie uniquement ces chiffres. **Aucun prompt, aucun code, aucun chemin de fichier, aucun nom de projet** — uniquement des compteurs. Exécutez `ccclub show-data` pour vérifier exactement ce qui est envoyé.

## Commandes

Au quotidien, ces quatre commandes suffisent :

```bash
ccclub init                        # Configuration initiale, crée un groupe
ccclub join <CODE>                 # Rejoindre le groupe d'un ami
ccclub sync                        # Synchronisation manuelle (aussi en fin de session)
ccclub                             # Voir le classement
```

Plus d'options :

```bash
ccclub -d 1                        # Fenêtre : 1 / 7 / 30 / all
ccclub --global                    # Tous les utilisateurs publics
ccclub -g ABC123                   # Groupe spécifique
```

Fonctions avancées :

```bash
ccclub create                      # Créer un autre groupe
ccclub profile                     # Voir votre profil
ccclub profile --name "Nouveau"    # Changer le nom d'affichage
ccclub profile --avatar "URL"      # Avatar personnalisé
ccclub profile --public            # Apparaître dans le classement global
ccclub profile --private           # Se cacher du classement global (par défaut)
ccclub show-data                   # Voir les données envoyées
```

## Tableau de bord web

Chaque groupe a sa page en direct :

```
https://ccclub.dev/g/ABC123
```

Sélecteur de période (today/7d/30d/all time), avatars, rafraîchissement automatique toutes les 5 minutes. La page globale des utilisateurs publics est accessible à `/g/global`.

## Confidentialité

Chaque résumé de 30 minutes contient **uniquement** ces données :

```json
{
  "source": "claude",
  "blockStart": "2025-02-13T00:00:00Z",
  "blockEnd": "2025-02-13T00:30:00Z",
  "lastActivityAt": "2025-02-13T00:27:41Z",
  "inputTokens": 48210,
  "outputTokens": 12050,
  "cacheCreationTokens": 0,
  "cacheCreation1hTokens": 0,
  "cacheReadTokens": 31200,
  "reasoningTokens": 0,
  "totalTokens": 91460,
  "costUSD": 0.2184,
  "models": ["claude-sonnet-4-5-20250929"],
  "entryCount": 23,
  "chatCount": 4
}
```

Sont aussi envoyés : votre nom d'affichage et les champs de profil que vous renseignez, les pourcentages utilisés de vos limites Claude de 5 heures et de 7 jours lorsqu'ils sont lisibles et, pour les versions postérieures à 0.10.0, la version de ccclub, le système d'exploitation, la version majeure de Node.js et la commande exécutée. Ce que le site compte de façon anonyme est décrit dans le [README anglais](../README.md#what-ccclubdev-counts).

**Privé par défaut** — vos chiffres et votre page de profil ne s'ouvrent qu'avec le code d'invitation d'un groupe dont vous faites partie ; toute personne qui a ce code peut donc les voir. `ccclub profile --public` vous affiche dans le classement global et ouvre votre page de profil à tous.

## Licence

MIT
