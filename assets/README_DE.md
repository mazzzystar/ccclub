[English](../README.md) | [中文](./README_CN.md) | [日本語](./README_JA.md) | [한국어](./README_KO.md) | [Français](./README_FR.md) | [Español](./README_ES.md)

# ccclub.dev

Claude Code Leaderboard unter Freunden.

<img src="./demo.png" alt="ccclub" width="80%" />

## Erste Schritte

```bash
npx ccclub init
```

Gib deinen Namen ein und du bekommst einen 6-stelligen Einladungscode. Teile ihn mit Freunden:

```bash
npx ccclub join ABC123
```

Fertig. Die Nutzung wird automatisch per Claude Code Hook synchronisiert. Keine Konfiguration, keine Registrierung, kein Account.

Sobald ein Freund beitritt, sieh dir das Ranking an:

```bash
ccclub
```

Noch niemand zum Einladen? Mit `npx ccclub join YHAW6P` trittst du dem offenen Club bei. Das ist ein öffentliches Board: Jeder kann beitreten und jeder kann es sehen.

## Was wird hochgeladen

ccclub liest die lokalen Nutzungslogs, die Claude Code, Codex, OpenCode, Amp, Grok, Pi, Gemini CLI und Antigravity bereits schreiben (Cursor nur auf Wunsch), fasst sie in 30-Minuten-Zusammenfassungen (Token-Anzahl + Kosten) zusammen und lädt nur diese Zahlen hoch. **Keine Prompts, kein Code, keine Dateipfade, keine Projektnamen** — nur Zähler. Mit `ccclub show-data` kannst du genau prüfen, was gesendet wird.

## Befehle

Für den Alltag reichen diese vier:

```bash
ccclub init                        # Einmalige Einrichtung, erstellt eine Gruppe
ccclub join <CODE>                 # Einer Gruppe beitreten
ccclub sync                        # Manuelle Synchronisierung (auch bei Sitzungsende)
ccclub                             # Leaderboard anzeigen
```

Weitere Optionen:

```bash
ccclub -d 1                        # Zeitfenster: 1 / 7 / 30 / all
ccclub --global                    # Alle öffentlichen Nutzer
ccclub -g ABC123                   # Bestimmte Gruppe
```

Weitere Funktionen:

```bash
ccclub create                      # Neue Gruppe erstellen
ccclub profile                     # Profil anzeigen
ccclub profile --name "Neuer Name" # Anzeigename ändern
ccclub profile --avatar "URL"      # Eigener Avatar
ccclub profile --public            # Im globalen Ranking anzeigen
ccclub profile --private           # Aus globalem Ranking ausblenden (Standard)
ccclub show-data                   # Hochgeladene Daten einsehen
```

## Web-Dashboard

Jede Gruppe hat eine Live-Seite:

```
https://ccclub.dev/g/ABC123
```

Zeitraum-Umschalter (today/7d/30d/all time), Avatare, automatische Aktualisierung alle 5 Minuten. Die globale Seite für öffentliche Nutzer ist unter `/g/global` erreichbar.

## Datenschutz

Jede 30-Minuten-Zusammenfassung enthält **ausschließlich** diese Daten:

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

Außerdem gesendet: dein Anzeigename und die von dir gesetzten Profilfelder, die Auslastung deiner 5-Stunden- und 7-Tage-Limits bei Claude, sofern lesbar, und bei Versionen nach 0.10.0 die ccclub-Version, das Betriebssystem, die Node.js-Hauptversion und der ausgeführte Befehl. Was die Website anonym zählt, steht im [englischen README](../README.md#what-ccclubdev-counts).

**Standardmäßig privat** — deine Zahlen und deine Profilseite lassen sich nur mit dem Einladungscode einer Gruppe öffnen, in der du bist; wer diesen Code hat, kann sie also sehen. `ccclub profile --public` zeigt dich im globalen Ranking und öffnet deine Profilseite für alle.

## Lizenz

MIT
