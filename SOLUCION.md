# Solución — Agente Conversacional "Registro de Contratos Vigentes"

## 1. Problema en una frase
El registro maestro de contratos vigentes de Periferia lleva congelado desde el 2026-05-30 y hoy recibe únicamente contratos con póliza de forma dispersa por correo personal; esto duele a **Gerencia** (sin visibilidad de vencimientos), a la **Analista administrativa** (carga manual y riesgo de pólizas vencidas o no constituidas) y a la **operación** (dependencia total de una sola persona).

---

## 2. Arquitectura

```
┌───────────────────────────┐   HTTP (JSON)   ┌────────────────────────────────────────────┐
│  Front: web/ (HTML/CSS/JS)│ ──────────────▶ │  Backend: src/server.ts (node:http)        │
│  - historial + markdown   │ ◀────────────── │  - carga agent/prompt.md + knowledge/*.md  │
│  - tarjetas toolCalls     │                 │  - ciclo agente (tope iteraciones/tokens)  │
│  - alerta confirmación CA3│                 │  - compuerta confirmación humana (CA3)     │
└───────────────────────────┘                 │  - sesiones en out/sessions/*.json         │
                                              └──────────────┬──────────────┬──────────────┘
                                                             │              │
                                              ┌──────────────▼──┐   ┌───────▼──────────────┐
                                              │ src/llm/        │   │ src/tools/           │
                                              │  - adapter.ts   │   │  - contratos.ts      │
                                              │  - gemini.ts    │   │    (re-exporta de    │
                                              └─────────────────┘   │     modulo/tools/)   │
                                                                    └───────┬──────┬───────┘
                                                                            │      │
                                                          fixtures/ (solo lectura) out/ (escritura)
```

### Separación explícita de responsabilidades
- **Comportamiento (`agent/prompt.md`)**: reglas de conversación, prohibición de inventar datos (CA2), flujo por pasos y obligación de confirmación humana (CA3).
- **Conocimiento (`src/knowledge/registro-contratos.md`)**: reglas de negocio RN1–RN7, esquema del maestro CSV y criterios de normalización.
- **Ejecución (`modulo/tools/contratos.ts` re-exportado desde `src/tools/contratos.ts`)**: funciones puras tipadas con `zod`, desacopladas del servidor HTTP, reutilizables desde `demo.ts` y desde el paquete `modulo/`.

---

## 3. Ciclo del agente
1. **Recepción del turno (`POST /api/chat`)**: sanitiza `sessionId`, carga la sesión persistida en `out/sessions/<id>.json` y lee dinámicamente `agent/prompt.md` + `src/knowledge/registro-contratos.md`.
2. **Bucle modelo ↔ herramientas (`MAX_ITERATIONS = 25`, `MAX_SESSION_TOKENS = 200000`)**:
   - Invoca `adapter.enviar(mensajes, herramientas, systemPrompt)`.
   - Acumula tokens consumidos reportados por `usageMetadata` y detiene el ciclo si se supera el presupuesto.
   - Si el modelo responde sin `toolCalls`, finaliza el turno.
   - Si emite `toolCalls`, valida argumentos con `z.object(tool.args).safeParse(...)` antes de ejecutar y envía el resultado serializado como mensaje `tool` (`role: "user"` con `functionResponse` en Gemini `v1beta`), preservando `thoughtSignature` y `parts` originales del turno anterior.
3. **Compuerta de confirmación humana en servidor (CA3)**:
   - El servidor registra qué `mensaje_id` quedaron con `requiere_revision.length > 0` al ejecutar `contratos_validar`.
   - En el mismo turno en que aparece la baja confianza, el contexto `ToolContext` fija `allowConfirmado: false` y excluye ese `mensaje_id` de `confirmedMessages`: incluso si el modelo intentara llamar a `contratos_registrar(..., { confirmado: true })` sin preguntar al usuario, la herramienta lo bloquea.
   - Solo en un turno **posterior**, tras la respuesta explícita de la analista, `confirmedMessages` habilita `confirmado: true` y permite escribir en el maestro.

---

## 4. Elección del modelo y costo estimado
- **Proveedor y modelo**: **Google Gemini (`gemini-3.5-flash-lite`)** vía Google AI Studio (`v1beta/models/gemini-3.5-flash-lite:generateContent`, configurable mediante `GEMINI_MODEL`, por ejemplo `gemini-3.8-flash`).
- **Por qué**: soporta nativamente *function calling* estructurado, maneja ventanas largas para varios contratos por lote, tiene baja latencia y un costo muy inferior frente a modelos frontier pesados para tareas administrativas deterministas donde el pesado del parsing vive en las herramientas.
- **Costo estimado por lote de 6 mensajes (y por contrato)**:
  - Un turno completo de procesamiento del buzón (6 mensajes + herramientas + resumen) consume aproximadamente **12,000 a 18,000 tokens de entrada acumulados** y **1,200 a 2,000 tokens de salida** (~6–8 iteraciones del ciclo).
  - Con tarifas de referencia de Gemini 2.5 Flash (~US\$0.15 / 1M tokens de entrada y ~US\$0.60 / 1M tokens de salida), procesar el lote completo cuesta **~US\$0.003–0.004** (menos de **US\$0.0007 por contrato**).

---

## 5. Estrategia de extracción y cálculo de confianza
- **Dónde NO entra el modelo**: en la extracción primaria ni en la escritura final. `contratos_extraer` es 100 % determinista sobre el texto del adjunto (`contrato.txt`, `otrosi.txt` o PDF nativo mediante extractor nativo de streams PDF con `node:zlib`). El modelo nunca escribe en el CSV ni inventa montos o fechas.
- **Cómo se extraen los campos**:
  - **Partes y NIT/RUC/RTN**: se aísla la sección anterior a `PERIFERIA IT GROUP`, se normaliza razón social preservando siglas (`S.A.S.`, `S.A.`, `S.A.C.`) y se eliminan puntos y dígito de verificación (`890.900.111-4` → `890900111`).
  - **Valor y moneda**: búsqueda acotada a la cláusula `VALOR` para evitar confundir el porcentaje de la cláusula `GARANTÍAS` con el valor del contrato. Si indica *"no tiene un valor determinado"* / *"por demanda"*, se asigna `valor: 0` y `valor_indeterminado: true`.
  - **Plazo y fechas**: parser de fechas en español escrito (*"primero (1) de agosto de 2026"* → `2026-08-01`). Si solo existe duración en meses sin día exacto de firma (como `msg-006`, *"en el mes de agosto de 2026"*), se toma la fecha del correo para `fecha_inicio` y se deriva `fecha_fin` sumando `N` meses calendario.
  - **Pólizas**: inspección de la cláusula `GARANTÍAS` clasificando `cumplimiento`, `calidad`, `salarios_prestaciones` y `responsabilidad_civil`.
- **Cálculo de confianza (`[0, 1]`)**:
  - Coincidencia explícita en cláusula etiquetada (`NIT`, `COP $265.000.000`, fechas explícitas `desde... hasta...`): **0.95 – 0.99**.
  - Valor indeterminado / contrato marco por demanda: **0.50** (`< 0.8` → revisión obligatoria).
  - Fecha de inicio respaldada por fecha de correo ante firma solo con mes/año: **0.80**; `fecha_fin` derivada por duración en meses: **0.65** (`< 0.8` → revisión obligatoria).
  - Campo ausente en el texto: `null` con confianza **0.00**.
- **Dónde SÍ entra el modelo**: orquestación del buzón, interpretación de la respuesta humana de confirmación/corrección (*"confirmo el valor 0 y la fecha fin 2027-08-31"*), redacción de resúmenes ejecutivos y manejo conversacional de excepciones. Además, `contratos_validar` cruza los valores contra la extracción determinista en disco para impedir que un modelo reduzca o eleve silenciosamente la confianza.

---

## 6. Propuesta de regla de gobierno (1 página)

### Política Operativa: Punto Único de Recepción de Contratos (PURC)
1. **Canal único y administración**: todo contrato firmado, otrosí o acta de terminación debe enviarse exclusivamente a **`contratos@periferia-ficticia.com`** (buzón compartido administrado por **Administración / Operaciones**, con respaldo de la Analista administrativa titular y su suplente designado para eliminar dependencia de una sola persona). Queda prohibido enviar contratos a correos personales como único registro.
2. **Obligación del equipo comercial**:
   - **Qué enviar**: PDF del contrato firmado por ambas partes (con o sin requisito de póliza), todo **otrosí** modificatorio de plazo/valor/alcance y actas de terminación anticipada.
   - **Plazo**: máximo **2 días hábiles** contados desde la última firma.
   - **Formato estándar del asunto**: `[CONTRATO | OTROSÍ | TERMINACIÓN] - <ID o N/A> - <Cliente> - <País>` (ejemplo: `CONTRATO - CT-2026-015 - Industrias Delta - CO`).
3. **Acuse automático de recibo**: el agente responde al remitente en **menos de 5 minutos** con un acuse que indica: (a) radicado del mensaje y clasificación preliminar (`nuevo`, `actualización`, `duplicado` o `rechazado`), (b) ruta archivada en SharePoint o motivo de rechazo (ej. envío de cotización en lugar de contrato firmado), y (c) si requiere confirmación manual de la analista por campos ambiguos.
4. **Excepciones y escalamiento**:
   - **Contrato sin firma**: se marca como `rechazado`, no ingresa al maestro y se devuelve al comercial con copia al Director Comercial de la región; si no se regulariza en 3 días hábiles, escala a Dirección Comercial.
   - **Valor indeterminado / por demanda o póliza condicional**: queda en estado de **revisión humana obligatoria**; la Analista administrativa valida con el comercial responsable en máximo **1 día hábil** antes de aprobar el registro definitivo.
   - **Remitente no registrado**: se registra con advertencia y se notifica a Administración para actualizar `comerciales.json` en caso de nuevo ingreso o practicante autorizado.
5. **Cierre del gap histórico (junio–agosto de 2026)**: campaña única de **10 días hábiles** cruzando la facturación emitida entre `2026-06-01` y `2026-08-31` contra el maestro congelado al `2026-05-30`. Cada ejecutivo comercial carga los PDF faltantes de sus clientes facturados en un lote etiquetado con `fuente = migracion`; el agente los procesa por lotes y Gerencia firma el cierre del corte cuando la conciliación alcance el 100 %.
6. **Indicador mensual de salud del proceso**:
   - **Cobertura de registro contractual**: `(Contratos facturados en el mes presentes en el maestro / Total contratos facturados en el mes) × 100` — meta **100 %** (umbral de alerta `< 95 %`).
   - Indicador complementario de riesgo: **0 % de contratos con `requiere_poliza = true` en ejecución activa con `estado_poliza = vencida` o `pendiente > 10 días hábiles`**.

---

## 7. Decisiones y trade-offs

| # | Decisión tomada | Alternativa descartada | Por qué se eligió |
|---|---|---|---|
| 1 | **Extracción determinista en `contratos_extraer` + validación cruzada en `contratos_validar`** | Confiar la extracción completa al LLM en cada turno | Garantiza 100 % de determinismo en `demo.ts`, evita redondeos o alucinaciones de montos/fechas (CA2) y permite auditar puntajes exactos de confianza sin costo de tokens extra. Trade-off: nuevos formatos contractuales muy atípicos requerirán ampliar heurísticas o activar un paso asistido validado. |
| 2 | **Servidor nativo `node:http` sin Express/Vite** | Levantar Express + React/Vite en dos procesos | Cero fricción de arranque (`npm run dev` levanta front + API en un solo puerto en `< 2 s`), menos dependencias que mantener y despliegue directo en cualquier PaaS Node 20+. Trade-off: HTML/JS vanilla requiere disciplina en renderizado seguro (escapado XSS explícito). |
| 3 | **Implementación única en `modulo/tools/contratos.ts` re-exportada por `src/tools/contratos.ts`** | Copiar las herramientas en `src/tools/` y en `modulo/tools/` | Garantiza cero divergencia entre la app principal y el paquete reutilizable (`modulo/`), verificable automáticamente por aserción en `demo.ts`. |
| 4 | **Compuerta de confirmación en servidor (`allowConfirmado` por turno)** | Confiar solo en instrucciones de `agent/prompt.md` para CA3 | Aunque el prompt instruya preguntar antes de registrar, un modelo podría intentar enviar `confirmado: true` en el mismo turno. Bloquearlo en el contexto de ejecución convierte CA3 en una invariante técnica, no solo en una sugerencia de prompt. |

---

## 8. Supuestos
- Los contratos recibidos en el buzón traen texto extraíble (`.txt` en los fixtures o PDF nativo); documentos escaneados como imagen requieren OCR previo (fuera de alcance del reto).
- Para contratos marco donde la firma solo indica mes y año (`"en el mes de agosto de 2026"`), se asume la fecha del correo como referencia inicial sujeta a revisión humana de `fecha_fin`.
- La dedupicación prioriza `id_contrato` y, cuando falta o difiere, compara `nit_cliente` limpio + similitud de `objeto >= 0.9` para evitar falsos duplicados por variaciones tipográficas del nombre del cliente.
- Las rutas de archivos adjuntos en `out/sharepoint/` conservan la extensión original del archivo recibido (`.txt` en fixtures, `.pdf` en producción).

---

## 9. Cobertura de historias de usuario

| Historia | Estado | Qué hace hoy | Qué falta para producción |
|---|---|---|---|
| **HU-1 · Leer el buzón** | Hecho | Lista mensajes pendientes contra `out/procesados.json` y detecta adjuntos sin contrato. | Conector IMAP / Microsoft Graph real para Exchange. |
| **HU-2 · Extraer datos** | Hecho | Extracción determinista de esquema completo + confianza `[0, 1]` + soporte PDF nativo (`node:zlib`). | Pipeline OCR (Document AI / Textract) para PDFs escaneados. |
| **HU-3 · Validar y clasificar** | Hecho | Clasifica `nuevo`, `actualizacion`, `duplicado`, `rechazado`; detecta `confianza < 0.8` y resuelve `comerciales.json`. | Tabla configurable de alias de razones sociales y multisesión con bloqueo optimista. |
| **HU-4 · Registrar y archivar** | Hecho | Escribe copia CSV en `out/sharepoint/`, archiva por año/cliente, escribe `historial.jsonl` y `procesados.json`. | Conector Microsoft Graph para biblioteca SharePoint real y Excel Online / PostgreSQL transaccional. |
| **HU-5 · Alertar** | Hecho | Genera `out/alertas.md` con las 3 secciones requeridas y fecha `hoy` determinista. | Envío programado (cron diario) por correo / Teams a Gerencia y Analista. |
| **HU-6 · Manejo de errores** | Hecho | Respuestas `{ ok: false, error }`, sin excepciones lanzadas, sin abortar lotes ante mensajes malos. | Cola de reintentos (*dead-letter queue*) y monitoreo centralizado. |

---

## 10. Uso de IA
- **Asistente utilizado**: Gemini (Antigravity) como asistente de arquitectura, implementación en TypeScript, diseño de interfaz web y redacción técnica.
- **Tareas asistidas**: diseño del adaptador `v1beta` de Gemini (manejo de `role: "user"` para `functionResponse` y preservación de `thoughtSignature`), estructuración modular del código (`modulo/` compartido con `src/`), expresiones regulares de extracción y estilos CSS de la interfaz.
- **Qué se descartó o ajustó**:
  - Se descartó usar SDKs pesados de terceros o frameworks de agentes opacos para mantener el ciclo del agente auditable en ~150 líneas dentro de `src/server.ts`.
  - Se ajustó la regla inicial de comparación de `objeto` en `contratos_validar`: la primera versión marcaba `msg-004` como `actualizacion` porque la redacción resumida del CSV maestro difería del texto completo del contrato; se corrigió para ceñirse estrictamente a RN1 (`id_contrato`, `valor`, `fecha_inicio`, `fecha_fin`).

---

## 11. Riesgos en producción y mitigación
1. **PDFs escaneados sin capa de texto**: `contratos_leer_pdf` devolvería texto vacío. *Mitigación*: detectar longitud de texto `=== 0` y enrutar a OCR administrado antes de la extracción, o escalar a revisión manual.
2. **Concurrencia sobre archivo CSV plano**: dos analistas o procesos simultáneos podrían sobreescribir filas. *Mitigación*: migrar la persistencia del maestro de CSV a una base de datos transaccional (PostgreSQL) manteniendo exportación programada a Excel/SharePoint.
3. **Variaciones en formato de contratos de nuevos países o clientes**: cláusulas redactadas fuera del patrón estándar bajarían la confianza de extracción. *Mitigación*: fallback estructurado asistido por LLM *únicamente* como propuesta marcada con confianza `< 0.8` que exige confirmación humana antes de escribir.
4. **Exposición accidental de API keys o costos descontrolados**: *Mitigación*: lectura exclusiva desde variables de entorno en backend, redacción defensiva en mensajes de error, tope por turno (`MAX_ITERATIONS`) y presupuesto máximo por sesión (`MAX_SESSION_TOKENS`).
