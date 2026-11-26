import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { zodArgsToJsonSchema } from "./src/llm/adapter.ts";
import {
  leer_buzon,
  extraer,
  validar,
  registrar,
  alertas,
  leer_pdf,
  ContratoInputSchema,
  type ContratoExtraido,
  type ToolContext,
  type ToolResult,
} from "./src/tools/contratos.ts";

interface LeerBuzonData {
  mensajes: Array<{
    id: string;
    de: string;
    asunto: string;
    fecha: string;
    adjuntos: string[];
    tiene_contrato: boolean;
    clasificacion_preliminar?: string;
    motivo?: string;
  }>;
  total_pendientes: number;
}

interface ValidarData {
  clasificacion: "nuevo" | "actualizacion" | "duplicado" | "rechazado";
  id_contrato_existente?: string;
  requiere_revision: string[];
  diferencias: Array<{ campo: string; antes: string; despues: string }>;
  advertencias: string[];
  motivo_rechazo?: string;
  contrato_normalizado: ContratoExtraido;
}

interface RegistrarData {
  id_contrato: string;
  accion: string;
  ruta_archivo: string;
  ruta_sharepoint: string;
}

interface AlertasData {
  ruta: string;
  vencen: Array<{ id_contrato: string; dias_restantes: number }>;
  polizas_pendientes: Array<{ id_contrato: string; estado_poliza: string }>;
  registrados_desde_corte: Array<{ id_contrato: string }>;
}

function parseResult<T>(raw: string): ToolResult<T> {
  return JSON.parse(raw) as ToolResult<T>;
}

async function main(): Promise<void> {
  const rootDir = process.cwd();
  const outDir = path.join(rootDir, "out");
  await fs.rm(outDir, { recursive: true, force: true });

  const ctx: ToolContext = {
    directory: rootDir,
    sessionId: "demo-determinista",
  };

  console.log("=== DEMO SIN MODELO — REGISTRO DE CONTRATOS VIGENTES ===");
  console.log("Directorio limpio: out/ reiniciado.\n");

  const buzonRes = parseResult<LeerBuzonData>(await leer_buzon.execute({}, ctx));
  assert.equal(buzonRes.ok, true, "leer_buzon debe responder ok=true");
  const mensajes = buzonRes.data!.mensajes;
  assert.equal(mensajes.length, 6, "Deben existir exactamente 6 mensajes pendientes en fixtures");

  const pendientesConfirmacion: Array<{ mensajeId: string; contrato: ContratoExtraido; campos: string[] }> = [];

  for (const msg of mensajes) {
    const extRes = parseResult<ContratoExtraido>(
      await extraer.execute({ mensaje_id: msg.id }, ctx),
    );
    assert.equal(extRes.ok, true, `extraer debe funcionar para ${msg.id}`);
    const contrato = extRes.data!;

    const valRes = parseResult<ValidarData>(
      await validar.execute({ mensaje_id: msg.id, contrato }, ctx),
    );
    assert.equal(valRes.ok, true, `validar debe funcionar para ${msg.id}`);
    const val = valRes.data!;

    let accionTomada = "";

    if (val.clasificacion === "rechazado") {
      accionTomada = `Rechazado sin registro (${val.motivo_rechazo ?? "sin contrato"})`;
    } else if (val.clasificacion === "duplicado") {
      accionTomada = `Duplicado de ${val.id_contrato_existente}; sin escritura`;
    } else if (val.requiere_revision.length > 0) {
      // Primera pasada: verificar que sin confirmado=true queda bloqueado y sin registrar
      const blockedRes = parseResult<RegistrarData>(
        await registrar.execute({ mensaje_id: msg.id, contrato, confirmado: false }, ctx),
      );
      assert.equal(blockedRes.ok, false, `${msg.id} no debe registrarse sin confirmación`);
      assert.match(blockedRes.error ?? "", /^requiere revisión:/);
      pendientesConfirmacion.push({
        mensajeId: msg.id,
        contrato: val.contrato_normalizado,
        campos: val.requiere_revision,
      });
      accionTomada = `Pendiente confirmación humana (${blockedRes.error})`;
    } else {
      const regRes = parseResult<RegistrarData>(
        await registrar.execute({ mensaje_id: msg.id, contrato: val.contrato_normalizado, confirmado: false }, ctx),
      );
      assert.equal(regRes.ok, true, `${msg.id} debe registrarse sin bloqueo`);
      accionTomada = `${regRes.data!.accion} ${regRes.data!.id_contrato} -> ${regRes.data!.ruta_archivo}`;
    }

    console.log(
      `[${msg.id}] clasificacion=${val.clasificacion} | revision=[${val.requiere_revision.join(", ")}] | accion=${accionTomada}`,
    );
    if (val.advertencias.length > 0) {
      console.log(`   advertencia: ${val.advertencias.join(" | ")}`);
    }
  }

  // Verificar que msg-006 quedó sin registrar tras la primera pasada
  const csvAfterPass1 = await fs.readFile(
    path.join(rootDir, "out", "sharepoint", "maestro-contratos.csv"),
    "utf-8",
  );
  assert.equal(csvAfterPass1.includes("CM-2026-03"), false, "CM-2026-03 no debe estar en el CSV tras pasada 1");
  assert.equal(pendientesConfirmacion.length, 1, "Solo msg-006 debe requerir revisión en los 6 fixtures");
  assert.deepEqual(pendientesConfirmacion[0]!.campos, ["valor", "fecha_fin"]);

  console.log("\n=== SEGUNDA PASADA (CONFIRMACIÓN HUMANA SIMULADA PARA msg-006) ===");
  const pending = pendientesConfirmacion[0]!;
  const confirmedContract: ContratoExtraido = {
    ...pending.contrato,
    valor: 0,
    fecha_fin: "2027-08-31",
  };
  const pass2Res = parseResult<RegistrarData>(
    await registrar.execute(
      { mensaje_id: pending.mensajeId, contrato: confirmedContract, confirmado: true },
      ctx,
    ),
  );
  assert.equal(pass2Res.ok, true, "msg-006 debe registrarse tras confirmado=true");
  console.log(
    `[${pending.mensajeId}] confirmado=true | accion=${pass2Res.data!.accion} ${pass2Res.data!.id_contrato} -> ${pass2Res.data!.ruta_archivo}`,
  );

  // Verificar buzón vacío tras procesar los 6 mensajes
  const buzonFinal = parseResult<LeerBuzonData>(await leer_buzon.execute({}, ctx));
  assert.equal(buzonFinal.data!.total_pendientes, 0, "El buzón debe quedar en 0 pendientes");

  // Generar reporte de alertas determinista al 2026-09-03
  console.log("\n=== REPORTE DE ALERTAS (hoy = 2026-09-03) ===");
  const alertasRes = parseResult<AlertasData>(
    await alertas.execute({ hoy: "2026-09-03" }, ctx),
  );
  assert.equal(alertasRes.ok, true, "contratos_alertas debe ejecutarse correctamente");
  const alertData = alertasRes.data!;
  console.log(
    `Ruta: ${alertData.ruta} | vencen<=60d=${alertData.vencen.length} | polizas_pendientes=${alertData.polizas_pendientes.length} | desde_corte=${alertData.registrados_desde_corte.length}`,
  );

  // Prueba HU-6 + seguridad: entrada inválida / traversal devuelve { ok: false, error } sin rutas absolutas
  const badAlertRes = parseResult<AlertasData>(await alertas.execute({ hoy: "2026-02-30" }, ctx));
  assert.equal(badAlertRes.ok, false, "Fecha inválida debe retornar ok=false sin lanzar");

  const traversalRes = parseResult<unknown>(
    await extraer.execute({ mensaje_id: "../../package.json" }, ctx),
  );
  assert.equal(traversalRes.ok, false, "Traversal en mensaje_id debe retornar ok=false");
  assert.equal(
    /[A-Za-z]:\\|\/(?:Users|home)\//.test(traversalRes.error ?? ""),
    false,
    "Error no debe filtrar rutas absolutas del sistema operativo",
  );

  const missingMsgRes = parseResult<unknown>(await extraer.execute({ mensaje_id: "msg-999" }, ctx));
  assert.equal(missingMsgRes.ok, false);
  assert.equal(/[A-Za-z]:\\|\/(?:Users|home)\//.test(missingMsgRes.error ?? ""), false);

  const badPdfRes = parseResult<unknown>(await leer_pdf.execute({ ruta: "../secret.pdf" }, ctx));
  assert.equal(badPdfRes.ok, false, "Traversal en leer_pdf debe retornar ok=false");

  // Prueba P1: extractor nativo PDF (FlateDecode stream) sin dependencias externas
  const pdfStream = zlib.deflateSync(Buffer.from("BT /F1 12 Tf 72 720 Td (CONTRATO CT-2026-999) Tj ET", "latin1"));
  const minimalPdf = Buffer.concat([
    Buffer.from("%PDF-1.4\n1 0 obj << /Length " + pdfStream.length + " /Filter /FlateDecode >>\nstream\n", "latin1"),
    pdfStream,
    Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
  ]);
  const samplePdfRel = path.join("out", "sample-native.pdf");
  await fs.writeFile(path.join(rootDir, samplePdfRel), minimalPdf);
  const pdfOkRes = parseResult<{ texto: string }>(await leer_pdf.execute({ ruta: samplePdfRel }, ctx));
  await fs.rm(path.join(rootDir, samplePdfRel), { force: true });
  assert.equal(pdfOkRes.ok, true, "leer_pdf debe extraer texto de stream FlateDecode nativo");
  assert.match(pdfOkRes.data!.texto, /CONTRATO CT-2026-999/);

  // Verificar esquemas Zod v4 -> Gemini (100% .describe() y llamadas parciales aceptadas)
  assert.equal(
    ContratoInputSchema.safeParse({ valor: 0, fecha_fin: "2027-08-31" }).success,
    true,
    "ContratoInputSchema debe aceptar llamadas parciales de Gemini",
  );
  const valSchema = zodArgsToJsonSchema(validar.args);
  const contratoProps = valSchema.properties.contrato?.properties ?? {};
  for (const [k, prop] of Object.entries(contratoProps)) {
    assert.ok(prop.description, `Falta .describe() en contrato.${k}`);
  }
  const confProps = contratoProps.confianza?.properties ?? {};
  for (const [k, prop] of Object.entries(confProps)) {
    assert.ok(prop.description, `Falta .describe() en contrato.confianza.${k}`);
  }

  // Verificar que out/log.jsonl registró incluso los errores tempranos (RN7)
  const logRaw = await fs.readFile(path.join(rootDir, "out", "log.jsonl"), "utf-8");
  assert.equal(logRaw.includes("contratos_leer_pdf"), true, "out/log.jsonl debe registrar llamadas a leer_pdf");

  // Verificar que los archivos de ejemplo en modulo/ no divergen del runtime
  const [appPrompt, modPrompt, appKnowledge, modSkill] = await Promise.all([
    fs.readFile(path.join(rootDir, "agent", "prompt.md"), "utf-8"),
    fs.readFile(path.join(rootDir, "modulo", "agent.md"), "utf-8"),
    fs.readFile(path.join(rootDir, "src", "knowledge", "registro-contratos.md"), "utf-8"),
    fs.readFile(path.join(rootDir, "modulo", "skill", "registro-contratos", "SKILL.md"), "utf-8"),
  ]);
  assert.equal(modPrompt.endsWith(appPrompt), true, "modulo/agent.md debe compartir exactamente agent/prompt.md");
  assert.equal(
    modSkill.endsWith(appKnowledge),
    true,
    "modulo/skill/registro-contratos/SKILL.md debe compartir exactamente src/knowledge/registro-contratos.md",
  );

  // Verificar que el CSV final tiene 11 contratos (8 iniciales + CT-2026-015 + CT-2026-016 + CM-2026-03)
  const finalCsvLines = (
    await fs.readFile(path.join(rootDir, "out", "sharepoint", "maestro-contratos.csv"), "utf-8")
  )
    .trim()
    .split("\n");
  assert.equal(finalCsvLines.length, 12, "CSV final debe tener encabezado + 11 filas (cero duplicados)");
  assert.equal(alertData.vencen.length, 2, "Deben vencer 2 contratos en <= 60 días al 2026-09-03");
  assert.equal(alertData.polizas_pendientes.length, 3, "Deben existir 3 pólizas pendientes (CT-2026-004, CT-2026-015, CM-2026-03)");
  assert.equal(alertData.registrados_desde_corte.length, 4, "Deben figurar 4 contratos con registro/actualización desde 2026-05-30");

  console.log("\nVerificación demo.ts completada con éxito (todas las aserciones pasaron).");
}

main().catch((err) => {
  console.error("Fallo en demo.ts:", err);
  process.exit(1);
});
