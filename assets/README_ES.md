[English](../README.md) | [中文](./README_CN.md) | [日本語](./README_JA.md) | [한국어](./README_KO.md) | [Deutsch](./README_DE.md) | [Français](./README_FR.md)

# ccclub.dev

Claude Code leaderboard entre amigos.

<img src="./demo.png" alt="ccclub" width="80%" />

## Empezar

```bash
npx ccclub init
```

Introduce tu nombre y recibirás un código de invitación de 6 caracteres. Compártelo con tus amigos:

```bash
npx ccclub join ABC123
```

Listo. El uso se sincroniza automáticamente via hook de Claude Code. Sin configuración, sin registro, sin cuenta.

Cuando un amigo se una, revisa el ranking:

```bash
ccclub
```

¿Aún no tienes a quién invitar? `npx ccclub join YHAW6P` te une al club abierto. Es un ranking público: cualquiera puede unirse y cualquiera puede verlo.

## Datos que se suben

ccclub lee los logs de uso locales que Claude Code, Codex, OpenCode, Amp, Grok, Pi, Gemini CLI y Antigravity ya escriben (Cursor es opcional), los agrupa en resúmenes de 30 minutos (cantidad de tokens + costo) y sube solo esos números. **Sin prompts, sin código, sin rutas de archivos, sin nombres de proyecto** — solo contadores. Ejecuta `ccclub show-data` para verificar exactamente qué se envía.

## Comandos

Para el uso diario, estos cuatro son suficientes:

```bash
ccclub init                        # Configuración inicial, crea un grupo
ccclub join <CODE>                 # Unirse al grupo de un amigo
ccclub sync                        # Sincronización manual (también al finalizar sesión)
ccclub                             # Ver el ranking
```

Más opciones:

```bash
ccclub -d 1                        # Ventana de tiempo: 1 / 7 / 30 / all
ccclub --global                    # Todos los usuarios públicos
ccclub -g ABC123                   # Grupo específico
```

Funciones adicionales:

```bash
ccclub create                      # Crear otro grupo
ccclub profile                     # Ver tu perfil
ccclub profile --name "Nuevo"      # Cambiar nombre de pantalla
ccclub profile --avatar "URL"      # Avatar personalizado
ccclub profile --public            # Aparecer en el ranking global
ccclub profile --private           # Ocultarse del ranking global (por defecto)
ccclub show-data                   # Ver los datos que se suben
```

## Panel web

Cada grupo tiene su página en vivo:

```
https://ccclub.dev/g/ABC123
```

Selector de período (today/7d/30d/all time), avatares, actualización automática cada 5 minutos. La página global de usuarios públicos está en `/g/global`.

## Privacidad

Cada resumen de 30 minutos contiene **únicamente** estos datos:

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

También se envían: tu nombre visible y los campos de perfil que configures, los porcentajes usados de tus límites de Claude de 5 horas y 7 días cuando se pueden leer y, en versiones posteriores a 0.10.0, la versión de ccclub, el sistema operativo, la versión principal de Node.js y el comando ejecutado. Lo que el sitio cuenta de forma anónima está en el [README en inglés](../README.md#what-ccclubdev-counts).

**Privado por defecto** — tus números y tu página de perfil solo se abren con el código de invitación de un grupo en el que estás, así que cualquiera que tenga ese código puede verlos. `ccclub profile --public` te muestra en el ranking global y abre tu página de perfil a todo el mundo.

## Licencia

MIT
