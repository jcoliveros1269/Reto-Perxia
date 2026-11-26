# Agente Conversacional — Registro de Contratos Vigentes

Solución al **Reto Técnico 02** (Equipo Perxia 2.0 · Periferia IT Group): agente conversacional independiente en TypeScript + Node.js 20+ conectado a **Google Gemini (Google AI Studio)** que centraliza el buzón de contratos, extrae datos estructurados con puntuación de confianza, valida duplicados y otrosíes, solicita confirmación humana ante baja confianza, archiva en SharePoint local y genera alertas de vencimientos y pólizas.

---

## Arranque rápido en local (1 comando)

Requisitos previos: **Node.js 20+** y una API key de **Google AI Studio (Gemini)**.

1. Copia `.env.example` a `.env` y agrega tu clave de Gemini:

```bash
cp .env.example .env
# Edita .env y coloca tu GEMINI_API_KEY=...
```

2. Instala dependencias y levanta backend + interfaz de chat en un solo comando:

```bash
npm install && npm run dev
```

La aplicación queda disponible en `http://localhost:3000`.

---

## Variables de entorno (`.env.example`)

| Variable | Requerida | Default | Descripción |
|---|---|---|---|
| `GEMINI_API_KEY` | Sí (para el chat) | — | Clave de Google AI Studio. Solo se lee en el backend; nunca se expone en el front, logs ni `/api/health`. |
| `GEMINI_MODEL` | No | `gemini-3.5-flash-lite` | Modelo Gemini a utilizar vía `v1beta` (alternativa: `gemini-3.8-flash`). |
| `PORT` | No | `3000` | Puerto HTTP del servidor y del frontend estático. |
| `MAX_ITERATIONS` | No | `25` | Tope de iteraciones herramienta ↔ modelo por turno (CA1). |
| `MAX_SESSION_TOKENS` | No | `200000` | Tope de tokens acumulados por sesión. |
| `LLM_TIMEOUT_MS` | No | `45000` | Timeout en milisegundos para llamadas al proveedor LLM. |

---

## Verificación determinista sin modelo (`demo.ts`)

Ejecuta los 6 mensajes del buzón (`fixtures/reto-02/buzon/`) sin requerir API key:

```bash
npm run demo
```

Qué verifica automáticamente:
- Limpia `out/` al inicio para garantizar determinismo.
- Procesa `msg-001` a `msg-006` en orden llamando directamente a `contratos_leer_buzon`, `contratos_extraer`, `contratos_validar` y `contratos_registrar`.
- Verifica que `msg-006` (`CM-2026-03`) **no** se registra en la primera pasada (`requiere revisión: valor, fecha_fin`).
- Ejecuta la segunda pasada con `confirmado: true` para `msg-006`.
- Genera `out/alertas.md` con fecha de corte `2026-09-03`.
- Valida manejo de errores tipados (HU-6) y no divergencia del paquete `modulo/`.

---

## API del backend

| Método | Ruta | Descripción |
|---|---|---|
| `GET` | `/api/health` | Estado del servidor, proveedor, modelo y límites (sin claves). |
| `POST` | `/api/chat` | `{ sessionId, message }` → `{ ok, sessionId, reply, toolCalls[], needsConfirmation, pendingReviews[], iterations, totalTokens, limitReached }`. |
| `GET` | `/api/sessions/:id` | Historial completo de la sesión, revisiones pendientes y tokens consumidos. |
| `POST` | `/api/reset` | Limpia `out/sharepoint/`, `out/procesados.json`, `out/alertas.md` y la sesión actual para repetir la demo. |

---

## Estructura del proyecto

```
├── agent/prompt.md                         # Comportamiento del agente (system prompt)
├── src/
│   ├── knowledge/registro-contratos.md     # Reglas de negocio y esquema del maestro
│   ├── llm/
│   │   ├── adapter.ts                      # Interfaz LLMAdapter + conversión Zod → JSON Schema
│   │   └── gemini.ts                       # Implementación Google Gemini (v1beta REST)
│   ├── tools/contratos.ts                  # Re-exporta las herramientas compartidas de modulo/
│   └── server.ts                           # API HTTP, ciclo del agente y compuerta CA3
├── modulo/                                 # Paquete reutilizable (bonus) sin copias divergentes
│   ├── agent.md
│   ├── tools/contratos.ts
│   └── skill/registro-contratos/SKILL.md
├── web/                                    # Interfaz conversacional (HTML/CSS/JS)
├── fixtures/reto-02/                       # Datos de entrada de solo lectura
├── demo.ts                                 # Verificación completa sin API key
├── SOLUCION.md                             # Documento técnico y regla de gobierno
└── README.md
```

---

## Despliegue para link público de prueba

La aplicación funciona como un servicio Node único sin base de datos externa (ideal para Render, Railway o Fly.io):

- **Build Command**: `npm install`
- **Start Command**: `npm start`
- **Variables de entorno en la nube**: `GEMINI_API_KEY`, `GEMINI_MODEL=gemini-3.5-flash-lite` (y `PORT` provisto automáticamente por la plataforma).
- **Alternativa rápida con túnel durante la defensa**: levantar `npm run dev` en local y exponer `http://localhost:3000` mediante `cloudflared tunnel --url http://localhost:3000`.

**Link de prueba (en vivo):** https://reto-perxia-z6hx.onrender.com/ (público, sin clave de acceso; nota: en instancia Free de Render la primera solicitud tras inactividad puede tardar unos segundos en despertar).
