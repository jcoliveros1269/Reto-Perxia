---
name: registro-contratos
description: Reglas de negocio, esquema maestro y flujo operativo para clasificar, validar, archivar y alertar contratos vigentes desde el buzón único.
---

# Conocimiento del Proceso: Registro de Contratos Vigentes

## 1. Propósito del proceso
Centralizar en un punto único de recepción todo contrato firmado o documento modificatorio (otrosí) enviado por el área comercial, independientemente de si requiere póliza o no, para mantener actualizado el maestro de contratos vigentes y anticipar vencimientos y pólizas pendientes.

## 2. Flujo operativo paso a paso
1. **Lectura del buzón (`contratos_leer_buzon`)**: obtiene únicamente mensajes no registrados en `out/procesados.json` e identifica si traen adjunto contractual (`tiene_contrato`).
2. **Extracción determinista (`contratos_extraer`)**: extrae los campos del esquema del maestro con una puntuación de confianza en `[0, 1]` por campo. Los campos ausentes quedan como `null` con confianza `0`.
3. **Validación y clasificación (`contratos_validar`)**: contrasta contra `out/sharepoint/maestro-contratos.csv` (copia de trabajo; el fixture original nunca se modifica) y resuelve al comercial contra `fixtures/reto-02/comerciales.json`.
4. **Confirmación humana (si aplica)**: si `requiere_revision` no está vacío (confianza `< 0.8` o conflicto), el proceso se detiene para ese contrato y solicita confirmación explícita campo por campo a la analista administrativa.
5. **Registro y archivo (`contratos_registrar`)**:
   - Crea o actualiza la fila en `out/sharepoint/maestro-contratos.csv`.
   - Archiva el documento en `out/sharepoint/Contratos/<año_inicio>/<cliente-slug>/<id_contrato>.<ext>`.
   - Registra el evento en `out/sharepoint/historial.jsonl`.
   - Marca el mensaje en `out/procesados.json`.
6. **Reporte de riesgos (`contratos_alertas`)**: genera `out/alertas.md` usando la fecha `hoy` (`YYYY-MM-DD`) con tres secciones:
   - Contratos que vencen en `<= 60` días.
   - Contratos con `requiere_poliza = true` y `estado_poliza != vigente`.
   - Contratos registrados desde el corte histórico `2026-05-30` (gap cubierto).

## 3. Reglas de negocio (RN1–RN7)
- **RN1 · Duplicado**: mismo `id_contrato` y mismos `valor`, `fecha_inicio` y `fecha_fin`. No se escribe en el maestro ni en el historial; se reporta y se marca procesado.
- **RN2 · Actualización**: mismo `id_contrato` (o mismo `nit_cliente` + `objeto` con similitud `>= 0.9`) y algún campo distinto, o documento identificado como otrosí. Actualiza la fila existente y registra el detalle del cambio en `historial.jsonl`.
- **RN3 · Nuevo**: sin coincidencia previa en el maestro. Se inserta fila nueva. Si no tiene número de contrato en el texto, se asigna `AUTO-<año>-<secuencia>`.
- **RN4 · Rechazado**: correo sin adjunto contractual (por ejemplo cotizaciones) o texto sin partes ni objeto identificables. Se reporta con motivo claro.
- **RN5 · Umbral de confianza**: todo campo con confianza `< 0.8` entra en `requiere_revision`. `contratos_registrar` rechaza la escritura si `requiere_revision` no está vacío salvo que `confirmado = true` tras aprobación explícita del usuario.
- **RN6 · Inmutabilidad de fixtures**: `fixtures/reto-02/maestro-contratos.csv` es estrictamente de solo lectura; toda escritura ocurre en `out/sharepoint/`.
- **RN7 · Auditoría**: toda ejecución de herramienta deja traza en `out/log.jsonl`.

## 4. Esquema y normalización
- `nit_cliente`: identificador tributario (NIT, RUC o RTN) limpio sin puntos ni dígito de verificación.
- `pais`: `CO | EC | PE | PA | HN`.
- `moneda`: `COP | USD | PEN | PAB | HNL`.
- `valor`: numérico sin separadores; `0` cuando es contrato marco / por demanda (`valor_indeterminado = true`).
- `estado_poliza`: `vigente | pendiente | vencida | no_aplica`. Todo registro nuevo que requiera póliza inicia en `pendiente`.
- **Remitente desconocido**: si el correo remitente no figura en `comerciales.json`, se reporta como advertencia pero no bloquea el registro.
