import { z } from "zod";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as zlib from "node:zlib";

export type PaisCodigo = "CO" | "EC" | "PE" | "PA" | "HN";
export type MonedaCodigo = "COP" | "USD" | "PEN" | "PAB" | "HNL";
export type EstadoPoliza = "vigente" | "pendiente" | "vencida" | "no_aplica";
export type FuenteRegistro = "buzon" | "manual" | "migracion";
export type Clasificacion = "nuevo" | "actualizacion" | "duplicado" | "rechazado";

export interface ToolContext {
  directory: string;
  sessionId: string;
  /**
   * When explicitly false (used by the chat agent loop before a human confirmation turn),
   * prevents the LLM from passing confirmado=true on the same turn without user approval.
   */
  allowConfirmado?: boolean;
  /**
   * Optional list of mensaje_id values confirmed by the user in the current or prior turn.
   */
  confirmedMessages?: readonly string[];
}

export interface ToolResult<T> {
  ok: boolean;
  data?: T;
  error?: string;
}

export interface ContratoConfianza {
  id_contrato: number;
  cliente: number;
  nit_cliente: number;
  pais: number;
  objeto: number;
  valor: number;
  moneda: number;
  fecha_inicio: number;
  fecha_fin: number;
  requiere_poliza: number;
  tipo_poliza: number;
}

export interface ContratoExtraido {
  id_contrato: string | null;
  cliente: string | null;
  nit_cliente: string | null;
  pais: PaisCodigo | null;
  objeto: string | null;
  valor: number | null;
  valor_indeterminado: boolean;
  moneda: MonedaCodigo | null;
  fecha_inicio: string | null;
  fecha_fin: string | null;
  requiere_poliza: boolean | null;
  tipo_poliza: string;
  estado_poliza: EstadoPoliza;
  comercial: string;
  comercial_email: string;
  comercial_registrado: boolean;
  es_otrosi: boolean;
  es_cotizacion: boolean;
  archivo_adjunto: string | null;
  confianza: ContratoConfianza;
  notas: string[];
}

export interface MaestroRow {
  id_contrato: string;
  cliente: string;
  nit_cliente: string;
  pais: string;
  objeto: string;
  valor: string;
  moneda: string;
  fecha_inicio: string;
  fecha_fin: string;
  requiere_poliza: string;
  tipo_poliza: string;
  estado_poliza: string;
  comercial: string;
  ruta_sharepoint: string;
  fecha_registro: string;
  fuente: string;
}

interface CorreoFixture {
  id: string;
  de: string;
  para: string;
  asunto: string;
  fecha: string;
  cuerpo: string;
  adjuntos: string[];
}

interface ComercialFixture {
  email: string;
  nombre: string;
  region: string;
}

interface ProcesadoEntry {
  id: string;
  estado: string;
  id_contrato?: string | null;
  motivo?: string;
  ts: string;
}

const CSV_HEADERS: readonly (keyof MaestroRow)[] = [
  "id_contrato",
  "cliente",
  "nit_cliente",
  "pais",
  "objeto",
  "valor",
  "moneda",
  "fecha_inicio",
  "fecha_fin",
  "requiere_poliza",
  "tipo_poliza",
  "estado_poliza",
  "comercial",
  "ruta_sharepoint",
  "fecha_registro",
  "fuente",
];

const VALID_PAISES: readonly PaisCodigo[] = ["CO", "EC", "PE", "PA", "HN"];
const VALID_MONEDAS: readonly MonedaCodigo[] = ["COP", "USD", "PEN", "PAB", "HNL"];

const MONTHS_ES: Record<string, number> = {
  enero: 1,
  febrero: 2,
  marzo: 3,
  abril: 4,
  mayo: 5,
  junio: 6,
  julio: 7,
  agosto: 8,
  septiembre: 9,
  setiembre: 9,
  octubre: 10,
  noviembre: 11,
  diciembre: 12,
};

const SPANISH_NUMBERS: Record<string, number> = {
  uno: 1,
  primero: 1,
  dos: 2,
  tres: 3,
  cuatro: 4,
  cinco: 5,
  seis: 6,
  siete: 7,
  ocho: 8,
  nueve: 9,
  diez: 10,
  once: 11,
  doce: 12,
  trece: 13,
  catorce: 14,
  quince: 15,
  dieciseis: 16,
  diecisiete: 17,
  dieciocho: 18,
  veinticuatro: 24,
  treinta: 30,
  treinta_y_uno: 31,
};

function okJson<T>(data: T): string {
  return JSON.stringify({ ok: true, data });
}

function errJson(error: string): string {
  return JSON.stringify({ ok: false, error });
}

function isSafeMessageId(mensajeId: string): boolean {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(mensajeId);
}

function sanitizeError(err: unknown, directory: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? "Error inesperado");
  const baseWin = path.resolve(directory);
  const basePosix = baseWin.replace(/\\/g, "/");
  return raw
    .replaceAll(baseWin, ".")
    .replaceAll(basePosix, ".")
    .replace(/[A-Za-z]:\\[^\s'"]+/g, "[ruta-local]")
    .replace(/\/(?:Users|home|var|etc|tmp)\/[^\s'"]+/g, "[ruta-local]");
}

function resolveInside(rootDir: string, relativePath: string): string | null {
  if (!relativePath || path.isAbsolute(relativePath)) {
    return null;
  }
  const base = path.resolve(rootDir);
  const target = path.resolve(base, relativePath);
  const rel = path.relative(base, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return target;
}

function parseIsoDateStrict(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return dt;
}

function formatIsoDateUtc(dt: Date): string {
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function addMonthsIso(isoDate: string, months: number): string | null {
  const dt = parseIsoDateStrict(isoDate);
  if (!dt) return null;
  const targetMonthIndex = dt.getUTCMonth() + months;
  const targetYear = dt.getUTCFullYear() + Math.floor(targetMonthIndex / 12);
  const targetMonth = ((targetMonthIndex % 12) + 12) % 12;
  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(dt.getUTCDate(), lastDayOfTargetMonth);
  return formatIsoDateUtc(new Date(Date.UTC(targetYear, targetMonth, clampedDay)));
}

function diffDaysIso(fromIso: string, toIso: string): number {
  const fromDt = parseIsoDateStrict(fromIso);
  const toDt = parseIsoDateStrict(toIso);
  if (!fromDt || !toDt) return NaN;
  return Math.round((toDt.getTime() - fromDt.getTime()) / 86_400_000);
}

function stripDiacritics(input: string): string {
  return input.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function clientSlug(cliente: string): string {
  const cleaned = stripDiacritics(cliente.toLowerCase())
    .replace(/(?:^|\s)(s\.a\.s\.|s\.a\.c\.|s\.a\.|s\.\s*de\s*r\.l\.|s\.r\.l\.|ltda\.?)(?=\s|$)/gi, " ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "cliente";
}

function normalizeCorporateName(raw: string): string {
  const lowercaseWords = new Set(["de", "del", "la", "y", "e", "en"]);
  const uppercaseTokens = new Set(["s.a.s.", "s.a.c.", "s.a.", "s.r.l.", "r.l.", "it", "ti"]);
  return raw
    .trim()
    .replace(/\s+/g, " ")
    .split(" ")
    .map((word, idx) => {
      const lower = word.toLowerCase();
      if (uppercaseTokens.has(lower)) {
        return lower.toUpperCase();
      }
      if (idx > 0 && lowercaseWords.has(lower)) {
        return lower;
      }
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(" ");
}

function normalizeNit(raw: string): string {
  const withoutCheckDigit = raw.trim().replace(/-\d+$/, "");
  return withoutCheckDigit.replace(/[^0-9]/g, "");
}

function parseCsvRecords(content: string): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      if (row.some((cell) => cell.length > 0)) {
        records.push(row);
      }
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.length > 0)) {
      records.push(row);
    }
  }
  return records;
}

function escapeCsvCell(value: string): string {
  if (value.includes(",") || value.includes('"') || value.includes("\n")) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function serializeMasterCsv(rows: MaestroRow[]): string {
  const headerLine = CSV_HEADERS.join(",");
  const bodyLines = rows.map((r) =>
    CSV_HEADERS.map((key) => escapeCsvCell(r[key] ?? "")).join(","),
  );
  return [headerLine, ...bodyLines].join("\n") + "\n";
}

function parseMasterRows(content: string): MaestroRow[] {
  const records = parseCsvRecords(content);
  if (records.length <= 1) return [];
  const headers = records[0]!;
  return records.slice(1).map((cols) => {
    const record: Record<string, string> = {};
    headers.forEach((h, idx) => {
      record[h.trim()] = cols[idx] ?? "";
    });
    return {
      id_contrato: record.id_contrato ?? "",
      cliente: record.cliente ?? "",
      nit_cliente: record.nit_cliente ?? "",
      pais: record.pais ?? "",
      objeto: record.objeto ?? "",
      valor: record.valor ?? "",
      moneda: record.moneda ?? "",
      fecha_inicio: record.fecha_inicio ?? "",
      fecha_fin: record.fecha_fin ?? "",
      requiere_poliza: record.requiere_poliza ?? "",
      tipo_poliza: record.tipo_poliza ?? "",
      estado_poliza: record.estado_poliza ?? "",
      comercial: record.comercial ?? "",
      ruta_sharepoint: record.ruta_sharepoint ?? "",
      fecha_registro: record.fecha_registro ?? "",
      fuente: record.fuente ?? "",
    };
  });
}

async function ensureOutDirs(directory: string): Promise<void> {
  await fs.mkdir(path.join(directory, "out", "sharepoint", "Contratos"), { recursive: true });
}

async function ensureMasterCsv(directory: string): Promise<string> {
  await ensureOutDirs(directory);
  const outCsv = path.join(directory, "out", "sharepoint", "maestro-contratos.csv");
  try {
    await fs.access(outCsv);
  } catch {
    const fixtureCsv = path.join(directory, "fixtures", "reto-02", "maestro-contratos.csv");
    const raw = await fs.readFile(fixtureCsv, "utf-8");
    await fs.writeFile(outCsv, raw, "utf-8");
  }
  return outCsv;
}

async function readMasterRows(directory: string): Promise<MaestroRow[]> {
  const csvPath = await ensureMasterCsv(directory);
  const raw = await fs.readFile(csvPath, "utf-8");
  return parseMasterRows(raw);
}

async function writeMasterRows(directory: string, rows: MaestroRow[]): Promise<void> {
  const csvPath = await ensureMasterCsv(directory);
  await fs.writeFile(csvPath, serializeMasterCsv(rows), "utf-8");
}

async function appendLog(
  directory: string,
  sessionId: string,
  herramienta: string,
  mensajeId: string | null,
  ok: boolean,
  resumen: string,
): Promise<void> {
  try {
    await fs.mkdir(path.join(directory, "out"), { recursive: true });
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      sessionId,
      herramienta,
      mensaje_id: mensajeId,
      ok,
      resumen,
    });
    await fs.appendFile(path.join(directory, "out", "log.jsonl"), line + "\n", "utf-8");
  } catch {
    // Logging must never break tool execution
  }
}

async function readProcesados(directory: string): Promise<ProcesadoEntry[]> {
  const filePath = path.join(directory, "out", "procesados.json");
  try {
    const raw = await fs.readFile(filePath, "utf-8");
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ProcesadoEntry[]) : [];
  } catch {
    return [];
  }
}

async function markProcesado(directory: string, entry: ProcesadoEntry): Promise<void> {
  await fs.mkdir(path.join(directory, "out"), { recursive: true });
  const existing = await readProcesados(directory);
  const filtered = existing.filter((item) => item.id !== entry.id);
  filtered.push(entry);
  await fs.writeFile(
    path.join(directory, "out", "procesados.json"),
    JSON.stringify(filtered, null, 2) + "\n",
    "utf-8",
  );
}

async function readComerciales(directory: string): Promise<ComercialFixture[]> {
  const raw = await fs.readFile(
    path.join(directory, "fixtures", "reto-02", "comerciales.json"),
    "utf-8",
  );
  return JSON.parse(raw) as ComercialFixture[];
}

function decodePdfLiteralString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) break;
    i++;
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else if (next === "b") out += "\b";
    else if (next === "f") out += "\f";
    else if (next === "(" || next === ")" || next === "\\") out += next;
    else if (/[0-7]/.test(next)) {
      const oct = raw.slice(i, i + 3).match(/^[0-7]{1,3}/)?.[0] ?? next;
      i += oct.length - 1;
      out += String.fromCharCode(parseInt(oct, 8));
    } else if (next === "\r" && raw[i + 1] === "\n") {
      i++;
    } else if (next !== "\n" && next !== "\r") {
      out += next;
    }
  }
  return out;
}

function decodePdfHexString(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  const padded = clean.length % 2 === 1 ? clean + "0" : clean;
  const bytes: number[] = [];
  for (let i = 0; i < padded.length; i += 2) {
    const byteVal = parseInt(padded.slice(i, i + 2), 16);
    if (!Number.isNaN(byteVal)) bytes.push(byteVal);
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let utf16 = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      utf16 += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
    }
    return utf16;
  }
  return Buffer.from(bytes).toString("latin1");
}

function extractTextOperators(contentStream: string): string {
  const chunks: string[] = [];
  const btBlocks = contentStream.match(/BT[\s\S]*?ET/g) ?? [contentStream];
  for (const block of btBlocks) {
    // Match PDF literal strings (...) respecting escaped parentheses and hex strings <...>
    let i = 0;
    while (i < block.length) {
      const ch = block[i]!;
      if (ch === "(") {
        let depth = 1;
        let j = i + 1;
        let literal = "";
        while (j < block.length && depth > 0) {
          const cur = block[j]!;
          if (cur === "\\") {
            literal += cur + (block[j + 1] ?? "");
            j += 2;
            continue;
          }
          if (cur === "(") depth++;
          else if (cur === ")") {
            depth--;
            if (depth === 0) break;
          }
          literal += cur;
          j++;
        }
        const decoded = decodePdfLiteralString(literal);
        if (decoded.trim()) chunks.push(decoded);
        i = j + 1;
      } else if (ch === "<" && block[i + 1] !== "<") {
        const end = block.indexOf(">", i + 1);
        if (end > i) {
          const decoded = decodePdfHexString(block.slice(i + 1, end));
          if (decoded.trim()) chunks.push(decoded);
          i = end + 1;
        } else {
          i++;
        }
      } else {
        i++;
      }
    }
  }
  return chunks.join(" ").replace(/\s+/g, " ").trim();
}

async function readPdfBufferText(buffer: Buffer): Promise<string> {
  const rawLatin1 = buffer.toString("latin1");
  const texts: string[] = [];
  const streamRegex = /<<([\s\S]*?)>>\s*stream\r?\n([\s\S]*?)endstream/g;
  let match: RegExpExecArray | null;

  while ((match = streamRegex.exec(rawLatin1)) !== null) {
    const dict = match[1] ?? "";
    const streamBody = match[2] ?? "";
    const streamBytes = Buffer.from(streamBody.replace(/\r?\n$/, ""), "latin1");
    let decodedStream = streamBody;

    if (/\/FlateDecode\b/.test(dict)) {
      try {
        decodedStream = zlib.inflateSync(streamBytes).toString("latin1");
      } catch {
        continue;
      }
    }
    const extracted = extractTextOperators(decodedStream);
    if (extracted) texts.push(extracted);
  }

  return texts.join("\n").trim();
}

async function readAttachmentText(filePath: string): Promise<string> {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".pdf") {
    const buf = await fs.readFile(filePath);
    return readPdfBufferText(buf);
  }
  return fs.readFile(filePath, "utf-8");
}

function classifyAttachmentName(fileName: string, bodyText: string): {
  tieneContrato: boolean;
  motivo?: string;
} {
  const lower = fileName.toLowerCase();
  if (lower.includes("cotizacion") || lower.includes("cotización")) {
    return {
      tieneContrato: false,
      motivo: `El adjunto "${fileName}" es una cotización, no un contrato ni otrosí firmado.`,
    };
  }
  if (lower.includes("contrato") || lower.includes("otrosi") || lower.includes("otrosí")) {
    return { tieneContrato: true };
  }
  if (/\b(CONTRATO|OTROS[IÍ])\b/i.test(bodyText) && !/\bCOTIZACI[OÓ]N\b/i.test(bodyText)) {
    return { tieneContrato: true };
  }
  return {
    tieneContrato: false,
    motivo: `El adjunto "${fileName}" no corresponde a un contrato o documento modificatorio.`,
  };
}

function parseSpanishDatePhrase(phrase: string): string | null {
  const normalized = stripDiacritics(phrase.toLowerCase());
  const parenMatch = /\((\d{1,2})\)\s+de\s+([a-z]+)\s+de\s+(\d{4})/.exec(normalized);
  if (parenMatch) {
    const day = Number(parenMatch[1]);
    const month = MONTHS_ES[parenMatch[2]!];
    const year = Number(parenMatch[3]);
    if (month && day >= 1 && day <= 31) {
      const iso = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      if (parseIsoDateStrict(iso)) return iso;
    }
  }

  const numMatch = /(?:el\s+|los\s+)?(\d{1,2})\s+(?:d[ií]as\s+del\s+mes\s+)?de\s+([a-z]+)\s+de\s+(\d{4})/.exec(
    normalized,
  );
  if (numMatch) {
    const day = Number(numMatch[1]);
    const month = MONTHS_ES[numMatch[2]!];
    const year = Number(numMatch[3]);
    if (month && day >= 1 && day <= 31) {
      const iso = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      if (parseIsoDateStrict(iso)) return iso;
    }
  }

  const wordMatch = /(primero|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince)\s+de\s+([a-z]+)\s+de\s+(\d{4})/.exec(
    normalized,
  );
  if (wordMatch) {
    const day = SPANISH_NUMBERS[wordMatch[1]!];
    const month = MONTHS_ES[wordMatch[2]!];
    const year = Number(wordMatch[3]);
    if (day && month) {
      const iso = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      if (parseIsoDateStrict(iso)) return iso;
    }
  }

  const isoDirect = /\b(\d{4}-\d{2}-\d{2})\b/.exec(normalized);
  if (isoDirect && parseIsoDateStrict(isoDirect[1]!)) {
    return isoDirect[1]!;
  }

  return null;
}

function parseNumericMoney(raw: string): number | null {
  const cleaned = raw.trim().replace(/[^\d.,]/g, "");
  if (!cleaned) return null;

  // US/PE style with decimal .00 (e.g. "120,000.00" or "520,000.00")
  if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(cleaned)) {
    return Math.round(Number(cleaned.replace(/,/g, "")));
  }
  // LatAm style with dot thousands (e.g. "265.000.000" or "210.000.000")
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(cleaned)) {
    return Math.round(Number(cleaned.replace(/\./g, "").replace(",", ".")));
  }
  // Plain digits
  if (/^\d+$/.test(cleaned)) {
    return Number(cleaned);
  }
  return null;
}

function inferCountry(text: string): { pais: PaisCodigo | null; conf: number } {
  const norm = stripDiacritics(text.toLowerCase());
  const contratanteSection = norm.split(/periferia it group/i)[0] ?? norm;
  if (
    contratanteSection.includes("ecuador") ||
    contratanteSection.includes("quito") ||
    contratanteSection.includes("guayaquil")
  ) {
    return { pais: "EC", conf: 0.96 };
  }
  if (
    contratanteSection.includes("peru") ||
    contratanteSection.includes("lima")
  ) {
    return { pais: "PE", conf: 0.96 };
  }
  if (
    contratanteSection.includes("panama") ||
    contratanteSection.includes("pab")
  ) {
    return { pais: "PA", conf: 0.95 };
  }
  if (
    contratanteSection.includes("honduras") ||
    contratanteSection.includes("tegucigalpa") ||
    contratanteSection.includes("san pedro sula") ||
    contratanteSection.includes("hnl")
  ) {
    return { pais: "HN", conf: 0.95 };
  }
  if (
    contratanteSection.includes("bogota") ||
    contratanteSection.includes("medellin") ||
    contratanteSection.includes("barranquilla") ||
    contratanteSection.includes("cali") ||
    /\bnit\s+\d/i.test(contratanteSection)
  ) {
    return { pais: "CO", conf: 0.95 };
  }
  if (/\bcop\b/i.test(norm)) return { pais: "CO", conf: 0.85 };
  if (/\bpen\b/i.test(norm)) return { pais: "PE", conf: 0.85 };
  return { pais: null, conf: 0 };
}

function extractMonthsDuration(text: string): number | null {
  const norm = stripDiacritics(text.toLowerCase());
  const paren = /\((\d{1,3})\)\s*meses/.exec(norm);
  if (paren) return Number(paren[1]);
  const digit = /(\d{1,3})\s*meses/.exec(norm);
  if (digit) return Number(digit[1]);
  const word = /\b(uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|dieciocho|veinticuatro)\s+meses\b/.exec(
    norm,
  );
  if (word) return SPANISH_NUMBERS[word[1]!] ?? null;
  return null;
}

function cleanObjeto(raw: string): string {
  const compact = raw
    .trim()
    .replace(/\s+/g, " ")
    .replace(/^EL CONTRATISTA\s+se\s+obliga\s+a\s+ejecutar\s+(?:la|el)\s+/i, "")
    .replace(/^EL CONTRATISTA\s+prestar[áa]\s+(?:el\s+servicio\s+de\s+|servicios\s+de\s+)?/i, "")
    .replace(/^Establecer\s+las\s+/i, "")
    .replace(/\.$/, "");
  const capitalized = compact.charAt(0).toUpperCase() + compact.slice(1);
  if (capitalized.length <= 200) {
    return capitalized;
  }
  const sliced = capitalized.slice(0, 197);
  const lastSpace = sliced.lastIndexOf(" ");
  return (lastSpace > 120 ? sliced.slice(0, lastSpace) : sliced) + "...";
}

function extractContractData(
  text: string,
  correo: CorreoFixture,
  comerciales: ComercialFixture[],
  attachmentName: string | null,
): ContratoExtraido {
  const notas: string[] = [];
  const normUpper = stripDiacritics(text).toUpperCase();
  const esOtrosi = /\bOTROSI\b/.test(normUpper);
  const esCotizacion =
    /\bCOTIZACION\b/.test(normUpper) && !/\bEL CONTRATANTE\b/.test(normUpper);

  const senderMatch = comerciales.find(
    (c) => c.email.toLowerCase() === correo.de.toLowerCase(),
  );
  const comercialNombre = senderMatch ? senderMatch.nombre : correo.de;
  const comercialRegistrado = Boolean(senderMatch);
  if (!comercialRegistrado) {
    notas.push(`Remitente desconocido en comerciales.json: ${correo.de}`);
  }

  // ID contrato
  const idMatch =
    /(?:CONTRATO(?:\s+MARCO)?(?:\s+DE\s+PRESTACI[OÓ]N\s+DE\s+SERVICIOS)?|OTROS[IÍ]\s+No\.\s*\d+\s+AL\s+CONTRATO(?:\s+DE\s+PRESTACI[OÓ]N\s+DE\s+SERVICIOS)?)\s+No\.\s*([A-Z]{2,5}-\d{4}-\d{2,4})/i.exec(
      text,
    ) ?? /\b((?:CT|CM)-\d{4}-\d{2,4})\b/.exec(text);
  const idContrato = idMatch ? idMatch[1]!.trim() : null;
  const confId = idContrato ? 0.99 : 0;

  // Cliente y NIT/RUC (primera parte antes de PERIFERIA IT GROUP)
  const partyBeforePeriferia = text.split(/PERIFERIA IT GROUP/i)[0] ?? text;
  const partyMatch =
    /(?:Entre(?:\s+los\s+suscritos,)?)\s+([A-ZÁÉÍÓÚÑ0-9\s.,&-]+?),\s+identificada\s+con\s+(?:NIT|RUC|RTN)\s+([0-9.-]+)/i.exec(
      partyBeforePeriferia,
    ) ??
    /(?:Entre(?:\s+los\s+suscritos,)?)\s+([A-ZÁÉÍÓÚÑ0-9\s.,&-]+?),\s+(?:NIT|RUC|RTN)\s+([0-9.-]+)/i.exec(
      partyBeforePeriferia,
    );

  const cliente = partyMatch ? normalizeCorporateName(partyMatch[1]!) : null;
  const nitCliente = partyMatch ? normalizeNit(partyMatch[2]!) : null;
  const confCliente = cliente ? 0.98 : 0;
  const confNit = nitCliente ? 0.98 : 0;

  // País
  const countryInfo = inferCountry(text);

  // Objeto
  const objetoMatch = /PRIMERA\.\s*OBJETO\.\s*([^\n]+)/i.exec(text);
  const objeto = objetoMatch ? cleanObjeto(objetoMatch[1]!) : null;
  const confObjeto = objeto ? 0.92 : 0;

  // Valor y Moneda (priorizando cláusula VALOR / SEGUNDA)
  const valorClauseMatch =
    /(?:SEGUNDA\.\s*VALOR\.|SEGUNDA\.\s*Modificar\s+la\s+cl[áa]usula\s+SEGUNDA\s*\(VALOR\)[^:\n]*:|VALOR\s*:)\s*([^\n]+)/i.exec(
      text,
    );
  const valorScope = valorClauseMatch ? valorClauseMatch[1]! : text;

  let valor: number | null = null;
  let valorIndeterminado = false;
  let moneda: MonedaCodigo | null = null;
  let confValor = 0;
  let confMoneda = 0;

  if (/no\s+tiene\s+un\s+valor\s+determinado|por\s+demanda/i.test(valorScope)) {
    valor = 0;
    valorIndeterminado = true;
    confValor = 0.5;
    notas.push("Valor indeterminado (contrato marco / por demanda).");
  } else {
    const moneyMatch = /\b(COP|USD|PEN|PAB|HNL)\s*\$?\s*([0-9][0-9.,]*)/i.exec(valorScope);
    if (moneyMatch) {
      const code = moneyMatch[1]!.toUpperCase() as MonedaCodigo;
      const parsedVal = parseNumericMoney(moneyMatch[2]!);
      if (VALID_MONEDAS.includes(code) && parsedVal !== null) {
        moneda = code;
        valor = parsedVal;
        confValor = 0.98;
        confMoneda = 0.98;
      }
    }
  }

  if (!moneda) {
    const fallbackCurrency = /\b(COP|USD|PEN|PAB|HNL)\b/i.exec(text);
    if (fallbackCurrency) {
      moneda = fallbackCurrency[1]!.toUpperCase() as MonedaCodigo;
      confMoneda = 0.85;
    } else if (countryInfo.pais === "CO") {
      moneda = "COP";
      confMoneda = 0.8;
    } else if (countryInfo.pais === "PE") {
      moneda = "PEN";
      confMoneda = 0.8;
    } else if (countryInfo.pais === "EC") {
      moneda = "USD";
      confMoneda = 0.8;
    }
  }

  // Plazo y fechas
  const plazoClauseMatch =
    /(?:TERCERA\.\s*PLAZO\.|PRIMERA\.\s*Modificar\s+la\s+cl[áa]usula\s+TERCERA\s*\(PLAZO\)[^\n]*)([^\n]+)/i.exec(
      text,
    );
  const plazoScope = plazoClauseMatch ? plazoClauseMatch[0] : "";

  let fechaInicio: string | null = null;
  let fechaFin: string | null = null;
  let confFechaInicio = 0;
  let confFechaFin = 0;

  const rangeMatch = /desde\s+el\s+(.+?)\s+hasta\s+el\s+([^.\n"]+)/i.exec(plazoScope);
  if (rangeMatch) {
    const startParsed = parseSpanishDatePhrase(rangeMatch[1]!);
    const endParsed = parseSpanishDatePhrase(rangeMatch[2]!);
    if (startParsed) {
      fechaInicio = startParsed;
      confFechaInicio = 0.98;
    }
    if (endParsed) {
      fechaFin = endParsed;
      confFechaFin = 0.98;
    }
  } else {
    const extendMatch = /extiende\s+hasta\s+el\s+([^.\n"]+)/i.exec(plazoScope);
    if (extendMatch) {
      const endParsed = parseSpanishDatePhrase(extendMatch[1]!);
      if (endParsed) {
        fechaFin = endParsed;
        confFechaFin = 0.98;
      }
    }
  }

  // Plazo expresado en meses sin fecha fin explícita (ej. msg-006)
  if (!fechaInicio && /a\s+partir\s+de\s+la\s+fecha\s+de\s+su\s+firma/i.test(plazoScope)) {
    const signLineMatch = /(?:Se\s+firma|Para\s+constancia\s+se\s+firma)[^\n]+/i.exec(text);
    const exactSignDate = signLineMatch ? parseSpanishDatePhrase(signLineMatch[0]) : null;
    if (exactSignDate) {
      fechaInicio = exactSignDate;
      confFechaInicio = 0.92;
    } else {
      const emailDate = correo.fecha.slice(0, 10);
      if (parseIsoDateStrict(emailDate)) {
        fechaInicio = emailDate;
        confFechaInicio = 0.8;
        notas.push(
          `Fecha de firma imprecisa en el documento ("${signLineMatch?.[0]?.trim() ?? "sin día exacto"}"); se tomó fecha del correo (${emailDate}).`,
        );
      }
    }
  }

  if (!fechaFin && fechaInicio) {
    const months = extractMonthsDuration(plazoScope);
    if (months && months > 0) {
      const derivedEnd = addMonthsIso(fechaInicio, months);
      if (derivedEnd) {
        fechaFin = derivedEnd;
        confFechaFin = 0.65;
        notas.push(
          `Fecha fin (${derivedEnd}) derivada automáticamente de plazo de ${months} meses desde ${fechaInicio}.`,
        );
      }
    }
  }

  // Pólizas / Garantías
  const garantiaSectionMatch = /(?:GARANT[IÍ]AS\.\s*[^\n]+|garant[ií]as\s+de\s+[^\n]+)/i.exec(text);
  let requierePoliza: boolean | null = false;
  const tipos: string[] = [];
  let confPoliza = 0.92;

  if (garantiaSectionMatch || /\bp[oó]liza\b/i.test(text)) {
    const gText = stripDiacritics((garantiaSectionMatch?.[0] ?? text).toLowerCase());
    requierePoliza = true;
    if (gText.includes("cumplimiento")) tipos.push("cumplimiento");
    if (gText.includes("calidad")) tipos.push("calidad");
    if (gText.includes("salarios") || gText.includes("prestaciones")) {
      tipos.push("salarios_prestaciones");
    }
    if (gText.includes("responsabilidad civil")) tipos.push("responsabilidad_civil");
    if (tipos.length === 0) tipos.push("cumplimiento");
    if (gText.includes("orden de servicio cuyo valor supere")) {
      confPoliza = 0.85;
      notas.push("Póliza condicional aplicable a órdenes de servicio > COP 100.000.000.");
    } else {
      confPoliza = 0.96;
    }
  } else if (esCotizacion) {
    requierePoliza = null;
    confPoliza = 0;
  }

  const estadoPoliza: EstadoPoliza = requierePoliza ? "pendiente" : "no_aplica";

  return {
    id_contrato: idContrato,
    cliente,
    nit_cliente: nitCliente,
    pais: countryInfo.pais,
    objeto,
    valor,
    valor_indeterminado: valorIndeterminado,
    moneda,
    fecha_inicio: fechaInicio,
    fecha_fin: fechaFin,
    requiere_poliza: requierePoliza,
    tipo_poliza: tipos.join(";"),
    estado_poliza: estadoPoliza,
    comercial: comercialNombre,
    comercial_email: correo.de,
    comercial_registrado: comercialRegistrado,
    es_otrosi: esOtrosi,
    es_cotizacion: esCotizacion,
    archivo_adjunto: attachmentName,
    confianza: {
      id_contrato: confId,
      cliente: confCliente,
      nit_cliente: confNit,
      pais: countryInfo.conf,
      objeto: confObjeto,
      valor: confValor,
      moneda: confMoneda,
      fecha_inicio: confFechaInicio,
      fecha_fin: confFechaFin,
      requiere_poliza: confPoliza,
      tipo_poliza: requierePoliza ? confPoliza : 0.92,
    },
    notas,
  };
}

function jaccardSimilarity(a: string, b: string): number {
  const tokenize = (s: string) =>
    new Set(
      stripDiacritics(s.toLowerCase())
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length > 2),
    );
  const setA = tokenize(a);
  const setB = tokenize(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const w of setA) {
    if (setB.has(w)) intersection++;
  }
  return intersection / (setA.size + setB.size - intersection);
}

const ContratoConfianzaSchema = z
  .object({
    id_contrato: z.number().min(0).max(1).optional().describe("Confianza en [0, 1] para id_contrato"),
    cliente: z.number().min(0).max(1).optional().describe("Confianza en [0, 1] para cliente"),
    nit_cliente: z.number().min(0).max(1).optional().describe("Confianza en [0, 1] para nit_cliente"),
    pais: z.number().min(0).max(1).optional().describe("Confianza en [0, 1] para pais"),
    objeto: z.number().min(0).max(1).optional().describe("Confianza en [0, 1] para objeto"),
    valor: z.number().min(0).max(1).optional().describe("Confianza en [0, 1] para valor"),
    moneda: z.number().min(0).max(1).optional().describe("Confianza en [0, 1] para moneda"),
    fecha_inicio: z.number().min(0).max(1).optional().describe("Confianza en [0, 1] para fecha_inicio"),
    fecha_fin: z.number().min(0).max(1).optional().describe("Confianza en [0, 1] para fecha_fin"),
    requiere_poliza: z.number().min(0).max(1).optional().describe("Confianza en [0, 1] para requiere_poliza"),
    tipo_poliza: z.number().min(0).max(1).optional().describe("Confianza en [0, 1] para tipo_poliza"),
  })
  .optional()
  .describe("Mapa de confianza [0, 1] por campo devuelto por contratos_extraer");

export const ContratoInputSchema = z
  .object({
    id_contrato: z.string().nullish().describe("Identificador del contrato o null si no figura"),
    cliente: z.string().nullish().describe("Razón social de la contraparte"),
    nit_cliente: z.string().nullish().describe("NIT/RUC/RTN sin dígito de verificación ni puntos"),
    pais: z.string().nullish().describe("Código de país ISO2: CO, EC, PE, PA o HN"),
    objeto: z.string().nullish().describe("Objeto resumido del contrato (máx. 200 caracteres)"),
    valor: z.number().nullish().describe("Valor numérico sin separadores; 0 si es por demanda"),
    valor_indeterminado: z.boolean().optional().describe("True si el valor es indeterminado / por demanda"),
    moneda: z.string().nullish().describe("Código de moneda: COP, USD, PEN, PAB o HNL"),
    fecha_inicio: z.string().nullish().describe("Fecha inicio YYYY-MM-DD"),
    fecha_fin: z.string().nullish().describe("Fecha fin YYYY-MM-DD"),
    requiere_poliza: z.boolean().nullish().describe("True si exige constitución de póliza"),
    tipo_poliza: z.string().optional().describe("Lista de pólizas separadas por ';'"),
    estado_poliza: z.string().optional().describe("vigente | pendiente | vencida | no_aplica"),
    comercial: z.string().optional().describe("Nombre resuelto del comercial o remitente"),
    comercial_email: z.string().optional().describe("Correo del remitente"),
    comercial_registrado: z.boolean().optional().describe("True si el remitente existe en comerciales.json"),
    es_otrosi: z.boolean().optional().describe("True si el documento es un otrosí modificatorio"),
    es_cotizacion: z.boolean().optional().describe("True si el documento es una cotización"),
    archivo_adjunto: z.string().nullish().describe("Nombre del archivo adjunto principal"),
    confianza: ContratoConfianzaSchema,
  })
  .describe("Datos estructurados del contrato extraídos del mensaje");

type ContratoInput = z.infer<typeof ContratoInputSchema>;

interface ValidationOutcome {
  clasificacion: Clasificacion;
  id_contrato_existente?: string;
  requiere_revision: string[];
  diferencias: Array<{ campo: string; antes: string; despues: string }>;
  advertencias: string[];
  motivo_rechazo?: string;
  contrato_normalizado: ContratoInput;
}

async function loadMessageFromFixture(
  directory: string,
  mensajeId: string,
): Promise<{ correo: CorreoFixture; adjuntoPath: string | null; adjuntoName: string | null; text: string }> {
  if (!isSafeMessageId(mensajeId)) {
    throw new Error(`Identificador de mensaje inválido: "${mensajeId}"`);
  }
  const buzonRoot = path.join(directory, "fixtures", "reto-02", "buzon");
  const safeDir = resolveInside(buzonRoot, mensajeId);
  if (!safeDir) {
    throw new Error(`Identificador de mensaje inválido: "${mensajeId}"`);
  }
  let correoRaw: string;
  try {
    correoRaw = await fs.readFile(path.join(safeDir, "correo.json"), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`No existe el mensaje "${mensajeId}" en el buzón.`);
    }
    throw new Error(sanitizeError(err, directory));
  }
  const correo = JSON.parse(correoRaw) as CorreoFixture;
  const firstAdjunto = correo.adjuntos[0] ?? null;
  if (!firstAdjunto) {
    return { correo, adjuntoPath: null, adjuntoName: null, text: "" };
  }
  const adjuntoPath = resolveInside(safeDir, firstAdjunto);
  if (!adjuntoPath) {
    throw new Error(`Nombre de adjunto inseguro: ${firstAdjunto}`);
  }
  const text = await readAttachmentText(adjuntoPath);
  return { correo, adjuntoPath, adjuntoName: firstAdjunto, text };
}

function stripUndefinedEntries<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      (out as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}

async function evaluateValidation(
  directory: string,
  mensajeId: string,
  input: ContratoInput,
): Promise<{ ok: true; outcome: ValidationOutcome } | { ok: false; error: string }> {
  let msgData: Awaited<ReturnType<typeof loadMessageFromFixture>>;
  try {
    msgData = await loadMessageFromFixture(directory, mensajeId);
  } catch (err) {
    return { ok: false, error: sanitizeError(err, directory) };
  }

  const comerciales = await readComerciales(directory);
  const diskExtracted = extractContractData(
    msgData.text,
    msgData.correo,
    comerciales,
    msgData.adjuntoName,
  );
  const masterRows = await readMasterRows(directory);

  // Merge non-undefined fields on input with disk extraction baseline (handles partial Gemini calls)
  const cleanInput = stripUndefinedEntries(input);
  const cleanInputConf = input.confianza ? stripUndefinedEntries(input.confianza) : {};
  const merged: ContratoInput = {
    ...diskExtracted,
    ...cleanInput,
    confianza: {
      ...diskExtracted.confianza,
      ...cleanInputConf,
    },
  };

  // Validate formats (HU-6)
  if (merged.moneda != null && !VALID_MONEDAS.includes(merged.moneda as MonedaCodigo)) {
    return { ok: false, error: `Moneda desconocida: "${merged.moneda}". Permitidas: ${VALID_MONEDAS.join(", ")}.` };
  }
  if (merged.pais != null && !VALID_PAISES.includes(merged.pais as PaisCodigo)) {
    return { ok: false, error: `País inválido: "${merged.pais}". Permitidos: ${VALID_PAISES.join(", ")}.` };
  }
  if (merged.fecha_inicio != null && !parseIsoDateStrict(merged.fecha_inicio)) {
    return { ok: false, error: `fecha_inicio inválida: "${merged.fecha_inicio}". Formato requerido YYYY-MM-DD.` };
  }
  if (merged.fecha_fin != null && !parseIsoDateStrict(merged.fecha_fin)) {
    return { ok: false, error: `fecha_fin inválida: "${merged.fecha_fin}". Formato requerido YYYY-MM-DD.` };
  }

  // RN4: Rechazado
  if (
    !msgData.adjuntoName ||
    diskExtracted.es_cotizacion ||
    merged.es_cotizacion ||
    (!merged.cliente && !merged.objeto && !merged.es_otrosi)
  ) {
    const motivo = !msgData.adjuntoName
      ? "Correo sin archivo adjunto de contrato."
      : diskExtracted.es_cotizacion
        ? "El documento adjunto es una cotización, no un contrato firmado."
        : "El documento no contiene partes ni objeto contractual identificables.";
    return {
      ok: true,
      outcome: {
        clasificacion: "rechazado",
        requiere_revision: [],
        diferencias: [],
        advertencias: [],
        motivo_rechazo: motivo,
        contrato_normalizado: merged,
      },
    };
  }

  // Match against existing master rows (by id_contrato first, else nit_cliente + objeto similarity >= 0.9)
  let existingRow: MaestroRow | undefined;
  if (merged.id_contrato) {
    existingRow = masterRows.find(
      (r) => r.id_contrato.toUpperCase() === merged.id_contrato!.toUpperCase(),
    );
  }
  if (!existingRow && merged.nit_cliente && merged.objeto) {
    const normNit = normalizeNit(merged.nit_cliente);
    existingRow = masterRows.find(
      (r) =>
        normalizeNit(r.nit_cliente) === normNit &&
        jaccardSimilarity(r.objeto, merged.objeto!) >= 0.9,
    );
  }

  const advertencias: string[] = [];
  if (!diskExtracted.comercial_registrado) {
    advertencias.push(
      `Remitente "${msgData.correo.de}" no figura en comerciales.json (se registra sin bloquear).`,
    );
  }

  // If update/otrosí matches existing row, inherit unmodified fields so unchanged nulls don't trigger false review
  if (existingRow && (merged.es_otrosi || diskExtracted.es_otrosi)) {
    if (!merged.objeto || diskExtracted.objeto === null) {
      merged.objeto = existingRow.objeto;
      merged.confianza = { ...merged.confianza, objeto: 0.95 };
    }
    if (!merged.fecha_inicio || diskExtracted.fecha_inicio === null) {
      merged.fecha_inicio = existingRow.fecha_inicio;
      merged.confianza = { ...merged.confianza, fecha_inicio: 0.95 };
    }
    if (!merged.pais) {
      merged.pais = existingRow.pais as PaisCodigo;
      merged.confianza = { ...merged.confianza, pais: 0.95 };
    }
    if (!merged.tipo_poliza) {
      merged.tipo_poliza = existingRow.tipo_poliza;
    }
    if (!merged.estado_poliza) {
      merged.estado_poliza = existingRow.estado_poliza as EstadoPoliza;
    }
    if (merged.requiere_poliza === null || merged.requiere_poliza === undefined) {
      merged.requiere_poliza = existingRow.requiere_poliza === "true";
      merged.confianza = { ...merged.confianza, requiere_poliza: 0.95 };
    }
  }

  // RN1 / RN2 / RN3 classification
  let clasificacion: Clasificacion = "nuevo";
  const diferencias: Array<{ campo: string; antes: string; despues: string }> = [];

  if (existingRow) {
    const nextValor = String(merged.valor ?? existingRow.valor);
    const nextInicio = merged.fecha_inicio ?? existingRow.fecha_inicio;
    const nextFin = merged.fecha_fin ?? existingRow.fecha_fin;

    if (existingRow.valor !== nextValor) {
      diferencias.push({ campo: "valor", antes: existingRow.valor, despues: nextValor });
    }
    if (existingRow.fecha_inicio !== nextInicio) {
      diferencias.push({ campo: "fecha_inicio", antes: existingRow.fecha_inicio, despues: nextInicio });
    }
    if (existingRow.fecha_fin !== nextFin) {
      diferencias.push({ campo: "fecha_fin", antes: existingRow.fecha_fin, despues: nextFin });
    }

    if (!diskExtracted.es_otrosi && diferencias.length === 0) {
      clasificacion = "duplicado";
    } else {
      clasificacion = "actualizacion";
    }
  }

  // RN5: Check confidence < 0.8 against both input and deterministic baseline (prevents silent bypass)
  const fieldsToCheck: Array<keyof ContratoConfianza> = [
    "cliente",
    "nit_cliente",
    "pais",
    "objeto",
    "valor",
    "moneda",
    "fecha_inicio",
    "fecha_fin",
    "requiere_poliza",
  ];

  const requiereRevision: string[] = [];
  if (clasificacion !== "duplicado") {
    for (const field of fieldsToCheck) {
      const diskConf = diskExtracted.confianza[field];
      const inputConf = merged.confianza?.[field];
      const isInheritedOnUpdate =
        clasificacion === "actualizacion" &&
        existingRow !== undefined &&
        (field === "objeto" || field === "fecha_inicio" || field === "pais" || field === "requiere_poliza");

      const effectiveConf = isInheritedOnUpdate
        ? inputConf ?? diskConf
        : Math.min(diskConf, inputConf ?? diskConf);

      if (effectiveConf < 0.8) {
        requiereRevision.push(field);
      }
    }
  }

  // Check if user changed a low-confidence value explicitly compared to disk extraction (still require confirmación flag on registrar)
  if (merged.fecha_inicio && merged.fecha_fin && merged.fecha_fin < merged.fecha_inicio) {
    return {
      ok: false,
      error: `fecha_fin (${merged.fecha_fin}) no puede ser anterior a fecha_inicio (${merged.fecha_inicio}).`,
    };
  }

  return {
    ok: true,
    outcome: {
      clasificacion,
      ...(existingRow ? { id_contrato_existente: existingRow.id_contrato } : {}),
      requiere_revision: requiereRevision,
      diferencias,
      advertencias,
      contrato_normalizado: merged,
    },
  };
}

export const leer_buzon = {
  description:
    "Lista los mensajes pendientes del buzón de contratos que aún no han sido procesados.",
  args: {},
  async execute(_args: Record<string, never>, ctx: ToolContext): Promise<string> {
    try {
      const buzonDir = resolveInside(ctx.directory, path.join("fixtures", "reto-02", "buzon"));
      if (!buzonDir) {
        const msg = "Directorio de buzón inválido.";
        await appendLog(ctx.directory, ctx.sessionId, "contratos_leer_buzon", null, false, msg);
        return errJson(msg);
      }

      const procesados = await readProcesados(ctx.directory);
      const processedSet = new Set(procesados.map((p) => p.id));

      const entries = await fs.readdir(buzonDir, { withFileTypes: true });
      const msgFolders = entries
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();

      const mensajes: Array<{
        id: string;
        de: string;
        asunto: string;
        fecha: string;
        adjuntos: string[];
        tiene_contrato: boolean;
        clasificacion_preliminar?: string;
        motivo?: string;
      }> = [];

      for (const folder of msgFolders) {
        if (processedSet.has(folder)) continue;
        const correoPath = path.join(buzonDir, folder, "correo.json");
        try {
          const rawCorreo = await fs.readFile(correoPath, "utf-8");
          const correo = JSON.parse(rawCorreo) as CorreoFixture;
          const adjunto = correo.adjuntos[0] ?? "";
          let adjText = "";
          if (adjunto) {
            const adjPath = resolveInside(path.join(buzonDir, folder), adjunto);
            if (adjPath) {
              try {
                adjText = await readAttachmentText(adjPath);
              } catch {
                adjText = "";
              }
            }
          }
          const check = adjunto
            ? classifyAttachmentName(adjunto, adjText)
            : { tieneContrato: false, motivo: "Mensaje sin archivos adjuntos." };

          mensajes.push({
            id: correo.id,
            de: correo.de,
            asunto: correo.asunto,
            fecha: correo.fecha,
            adjuntos: correo.adjuntos,
            tiene_contrato: check.tieneContrato,
            ...(check.tieneContrato
              ? {}
              : { clasificacion_preliminar: "rechazado", motivo: check.motivo }),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Error leyendo correo.json";
          await appendLog(ctx.directory, ctx.sessionId, "contratos_leer_buzon", folder, false, msg);
        }
      }

      await appendLog(
        ctx.directory,
        ctx.sessionId,
        "contratos_leer_buzon",
        null,
        true,
        `${mensajes.length} mensaje(s) pendiente(s) en buzón.`,
      );
      return okJson({ mensajes, total_pendientes: mensajes.length });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Error inesperado leyendo el buzón";
      await appendLog(ctx.directory, ctx.sessionId, "contratos_leer_buzon", null, false, msg);
      return errJson(msg);
    }
  },
};

export const extraer = {
  description:
    "Extrae de forma determinista los datos estructurados y la confianza por campo del contrato adjunto en un mensaje.",
  args: {
    mensaje_id: z.string().min(1).describe("Identificador del mensaje en el buzón, por ejemplo msg-001"),
  },
  async execute(args: { mensaje_id: string }, ctx: ToolContext): Promise<string> {
    try {
      const { correo, adjuntoName, text } = await loadMessageFromFixture(
        ctx.directory,
        args.mensaje_id,
      );
      if (!adjuntoName || !text.trim()) {
        const errorMsg = `El mensaje ${args.mensaje_id} no tiene adjunto legible o su texto está vacío.`;
        await appendLog(
          ctx.directory,
          ctx.sessionId,
          "contratos_extraer",
          args.mensaje_id,
          false,
          errorMsg,
        );
        return errJson(errorMsg);
      }

      const comerciales = await readComerciales(ctx.directory);
      const extracted = extractContractData(text, correo, comerciales, adjuntoName);

      await appendLog(
        ctx.directory,
        ctx.sessionId,
        "contratos_extraer",
        args.mensaje_id,
        true,
        `Extraído ${extracted.id_contrato ?? "sin-id"} (${extracted.cliente ?? "sin-cliente"})`,
      );
      return okJson(extracted);
    } catch (err) {
      const msg = sanitizeError(err, ctx.directory);
      await appendLog(
        ctx.directory,
        ctx.sessionId,
        "contratos_extraer",
        args.mensaje_id,
        false,
        msg,
      );
      return errJson(msg);
    }
  },
};

export const validar = {
  description:
    "Valida el contrato extraído contra el maestro CSV, clasifica en nuevo, actualizacion, duplicado o rechazado, y lista campos con confianza < 0.8.",
  args: {
    mensaje_id: z.string().min(1).describe("Identificador del mensaje del buzón"),
    contrato: ContratoInputSchema,
  },
  async execute(
    args: { mensaje_id: string; contrato: ContratoInput },
    ctx: ToolContext,
  ): Promise<string> {
    try {
      const result = await evaluateValidation(ctx.directory, args.mensaje_id, args.contrato);
      if (!result.ok) {
        await appendLog(
          ctx.directory,
          ctx.sessionId,
          "contratos_validar",
          args.mensaje_id,
          false,
          result.error,
        );
        return errJson(result.error);
      }

      const { outcome } = result;
      if (outcome.clasificacion === "duplicado" || outcome.clasificacion === "rechazado") {
        await markProcesado(ctx.directory, {
          id: args.mensaje_id,
          estado: outcome.clasificacion,
          id_contrato: outcome.id_contrato_existente ?? outcome.contrato_normalizado.id_contrato,
          ...(outcome.motivo_rechazo ? { motivo: outcome.motivo_rechazo } : {}),
          ts: new Date().toISOString(),
        });
      }

      await appendLog(
        ctx.directory,
        ctx.sessionId,
        "contratos_validar",
        args.mensaje_id,
        true,
        `Clasificación: ${outcome.clasificacion}; revisión: [${outcome.requiere_revision.join(", ")}]`,
      );

      return okJson({
        clasificacion: outcome.clasificacion,
        ...(outcome.id_contrato_existente
          ? { id_contrato_existente: outcome.id_contrato_existente }
          : {}),
        requiere_revision: outcome.requiere_revision,
        diferencias: outcome.diferencias,
        advertencias: outcome.advertencias,
        ...(outcome.motivo_rechazo ? { motivo_rechazo: outcome.motivo_rechazo } : {}),
        contrato_normalizado: outcome.contrato_normalizado,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Error validando el contrato";
      await appendLog(
        ctx.directory,
        ctx.sessionId,
        "contratos_validar",
        args.mensaje_id,
        false,
        msg,
      );
      return errJson(msg);
    }
  },
};

export const registrar = {
  description:
    "Registra o actualiza un contrato validado en el maestro CSV, archiva el documento en SharePoint local, registra historial y marca el mensaje como procesado.",
  args: {
    mensaje_id: z.string().min(1).describe("Identificador del mensaje del buzón"),
    contrato: ContratoInputSchema,
    confirmado: z
      .boolean()
      .optional()
      .describe("Debe ser true únicamente cuando la usuaria confirmó explícitamente los campos en revisión"),
    fecha_registro: z
      .string()
      .optional()
      .describe("Fecha de registro YYYY-MM-DD opcional para ejecución determinista"),
  },
  async execute(
    args: {
      mensaje_id: string;
      contrato: ContratoInput;
      confirmado?: boolean;
      fecha_registro?: string;
    },
    ctx: ToolContext,
  ): Promise<string> {
    try {
      const validation = await evaluateValidation(ctx.directory, args.mensaje_id, args.contrato);
      if (!validation.ok) {
        await appendLog(
          ctx.directory,
          ctx.sessionId,
          "contratos_registrar",
          args.mensaje_id,
          false,
          validation.error,
        );
        return errJson(validation.error);
      }

      const { outcome } = validation;
      if (outcome.clasificacion === "rechazado") {
        const msg = outcome.motivo_rechazo ?? "Mensaje rechazado, no es registrable.";
        await appendLog(ctx.directory, ctx.sessionId, "contratos_registrar", args.mensaje_id, false, msg);
        return errJson(msg);
      }
      if (outcome.clasificacion === "duplicado") {
        const msg = `Contrato ${outcome.id_contrato_existente ?? ""} duplicado: sin escritura en el maestro.`;
        await appendLog(ctx.directory, ctx.sessionId, "contratos_registrar", args.mensaje_id, false, msg);
        return errJson(msg);
      }

      const isUserConfirmed =
        Boolean(args.confirmado) &&
        (ctx.allowConfirmado !== false ||
          (ctx.confirmedMessages?.includes(args.mensaje_id) ?? false));

      if (outcome.requiere_revision.length > 0 && !isUserConfirmed) {
        const msg = `requiere revisión: ${outcome.requiere_revision.join(", ")}`;
        await appendLog(ctx.directory, ctx.sessionId, "contratos_registrar", args.mensaje_id, false, msg);
        return errJson(msg);
      }

      const c = outcome.contrato_normalizado;
      if (!c.cliente || !c.nit_cliente || !c.pais || !c.objeto || c.valor == null || !c.moneda || !c.fecha_inicio || !c.fecha_fin) {
        const missing = [
          !c.cliente && "cliente",
          !c.nit_cliente && "nit_cliente",
          !c.pais && "pais",
          !c.objeto && "objeto",
          c.valor == null && "valor",
          !c.moneda && "moneda",
          !c.fecha_inicio && "fecha_inicio",
          !c.fecha_fin && "fecha_fin",
        ].filter(Boolean);
        const msg = `Faltan campos obligatorios para registrar: ${missing.join(", ")}`;
        await appendLog(ctx.directory, ctx.sessionId, "contratos_registrar", args.mensaje_id, false, msg);
        return errJson(msg);
      }

      if (args.fecha_registro && !parseIsoDateStrict(args.fecha_registro)) {
        const msg = `fecha_registro inválida: "${args.fecha_registro}"`;
        await appendLog(ctx.directory, ctx.sessionId, "contratos_registrar", args.mensaje_id, false, msg);
        return errJson(msg);
      }

      const rows = await readMasterRows(ctx.directory);
      const yearStart = c.fecha_inicio.slice(0, 4);
      let finalId = c.id_contrato;
      if (!finalId) {
        const autoCount = rows.filter((r) => r.id_contrato.startsWith(`AUTO-${yearStart}-`)).length + 1;
        finalId = `AUTO-${yearStart}-${String(autoCount).padStart(3, "0")}`;
      }

      // Copy attachment to out/sharepoint/Contratos/<año_inicio>/<cliente-slug>/<id_contrato>.<ext>
      const msgData = await loadMessageFromFixture(ctx.directory, args.mensaje_id);
      const ext = msgData.adjuntoName ? path.extname(msgData.adjuntoName) || ".txt" : ".txt";
      const slug = clientSlug(c.cliente);
      const relSharepointPath = `Contratos/${yearStart}/${slug}/${finalId}${ext}`;
      const absSharepointPath = path.join(ctx.directory, "out", "sharepoint", relSharepointPath);
      await fs.mkdir(path.dirname(absSharepointPath), { recursive: true });
      if (msgData.adjuntoPath) {
        await fs.copyFile(msgData.adjuntoPath, absSharepointPath);
      }

      const fechaRegistro = args.fecha_registro ?? msgData.correo.fecha.slice(0, 10);
      const requierePolizaBool = Boolean(c.requiere_poliza);
      const estadoPoliza: EstadoPoliza = requierePolizaBool
        ? ((c.estado_poliza as EstadoPoliza | undefined) ?? "pendiente")
        : "no_aplica";

      const newRow: MaestroRow = {
        id_contrato: finalId,
        cliente: c.cliente,
        nit_cliente: normalizeNit(c.nit_cliente),
        pais: c.pais,
        objeto: c.objeto.slice(0, 200),
        valor: String(Math.round(c.valor)),
        moneda: c.moneda,
        fecha_inicio: c.fecha_inicio,
        fecha_fin: c.fecha_fin,
        requiere_poliza: String(requierePolizaBool),
        tipo_poliza: requierePolizaBool ? c.tipo_poliza ?? "" : "",
        estado_poliza: estadoPoliza,
        comercial: c.comercial ?? msgData.correo.de,
        ruta_sharepoint: relSharepointPath,
        fecha_registro: fechaRegistro,
        fuente: "buzon",
      };

      const existingIdx = rows.findIndex(
        (r) => r.id_contrato.toUpperCase() === finalId!.toUpperCase(),
      );

      let accion: "creado" | "actualizado" = "creado";
      if (existingIdx >= 0) {
        accion = "actualizado";
        const prev = rows[existingIdx]!;
        rows[existingIdx] = {
          ...prev,
          valor: newRow.valor,
          moneda: newRow.moneda,
          fecha_fin: newRow.fecha_fin,
          ruta_sharepoint: newRow.ruta_sharepoint,
          fecha_registro: newRow.fecha_registro,
        };
      } else {
        rows.push(newRow);
      }

      await writeMasterRows(ctx.directory, rows);

      // Append to out/sharepoint/historial.jsonl
      const historialEntry = {
        ts: new Date().toISOString(),
        id_contrato: finalId,
        accion,
        cambios:
          accion === "actualizado"
            ? outcome.diferencias
            : [
                {
                  campo: "registro_inicial",
                  antes: null,
                  despues: {
                    valor: newRow.valor,
                    moneda: newRow.moneda,
                    fecha_inicio: newRow.fecha_inicio,
                    fecha_fin: newRow.fecha_fin,
                    confirmado_por_humano: isUserConfirmed && outcome.requiere_revision.length > 0,
                  },
                },
              ],
        mensaje_id: args.mensaje_id,
      };
      await fs.appendFile(
        path.join(ctx.directory, "out", "sharepoint", "historial.jsonl"),
        JSON.stringify(historialEntry) + "\n",
        "utf-8",
      );

      await markProcesado(ctx.directory, {
        id: args.mensaje_id,
        estado: accion,
        id_contrato: finalId,
        ts: new Date().toISOString(),
      });

      await appendLog(
        ctx.directory,
        ctx.sessionId,
        "contratos_registrar",
        args.mensaje_id,
        true,
        `${accion} ${finalId} -> ${relSharepointPath}`,
      );

      return okJson({
        id_contrato: finalId,
        accion,
        ruta_archivo: `out/sharepoint/${relSharepointPath}`,
        ruta_sharepoint: relSharepointPath,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Error registrando el contrato";
      await appendLog(
        ctx.directory,
        ctx.sessionId,
        "contratos_registrar",
        args.mensaje_id,
        false,
        msg,
      );
      return errJson(msg);
    }
  },
};

export const alertas = {
  description:
    "Genera el reporte out/alertas.md con contratos próximos a vencer (<= 60 días), pólizas pendientes y contratos registrados desde el 2026-05-30.",
  args: {
    hoy: z.string().describe("Fecha de referencia YYYY-MM-DD para el cálculo determinista de vencimientos"),
  },
  async execute(args: { hoy: string }, ctx: ToolContext): Promise<string> {
    try {
      if (!parseIsoDateStrict(args.hoy)) {
        const msg = `Fecha de referencia inválida: "${args.hoy}". Use formato YYYY-MM-DD.`;
        await appendLog(ctx.directory, ctx.sessionId, "contratos_alertas", null, false, msg);
        return errJson(msg);
      }

      const rows = await readMasterRows(ctx.directory);
      const corte = "2026-05-30";

      const vencen = rows
        .map((r) => ({
          id_contrato: r.id_contrato,
          cliente: r.cliente,
          fecha_fin: r.fecha_fin,
          dias_restantes: diffDaysIso(args.hoy, r.fecha_fin),
          valor: Number(r.valor),
          moneda: r.moneda,
          comercial: r.comercial,
        }))
        .filter((item) => !Number.isNaN(item.dias_restantes) && item.dias_restantes >= 0 && item.dias_restantes <= 60)
        .sort((a, b) => a.dias_restantes - b.dias_restantes);

      const vencidos = rows
        .map((r) => ({
          id_contrato: r.id_contrato,
          cliente: r.cliente,
          fecha_fin: r.fecha_fin,
          dias_vencido: -diffDaysIso(args.hoy, r.fecha_fin),
          comercial: r.comercial,
        }))
        .filter((item) => !Number.isNaN(item.dias_vencido) && item.dias_vencido > 0)
        .sort((a, b) => b.dias_vencido - a.dias_vencido);

      const polizasPendientes = rows
        .filter((r) => r.requiere_poliza === "true" && r.estado_poliza !== "vigente")
        .map((r) => ({
          id_contrato: r.id_contrato,
          cliente: r.cliente,
          tipo_poliza: r.tipo_poliza,
          estado_poliza: r.estado_poliza,
          fecha_fin: r.fecha_fin,
          comercial: r.comercial,
        }));

      const registradosDesdeCorte = rows
        .filter((r) => r.fecha_registro > corte)
        .map((r) => ({
          id_contrato: r.id_contrato,
          cliente: r.cliente,
          fecha_registro: r.fecha_registro,
          valor: Number(r.valor),
          moneda: r.moneda,
          estado_poliza: r.estado_poliza,
          comercial: r.comercial,
        }));

      const mdLines: string[] = [
        `# Reporte de Alertas de Contratos`,
        ``,
        `Fecha de corte del cálculo: **${args.hoy}** · Total contratos en maestro: **${rows.length}**`,
        ``,
        `## 1. Contratos que vencen en ≤ 60 días (${vencen.length})`,
        ``,
        ...(vencen.length > 0
          ? [
              `| ID | Cliente | Fecha fin | Días restantes | Valor | Comercial |`,
              `|---|---|---|---:|---:|---|`,
              ...vencen.map(
                (v) =>
                  `| ${v.id_contrato} | ${v.cliente} | ${v.fecha_fin} | ${v.dias_restantes} | ${v.moneda} ${v.valor.toLocaleString("en-US")} | ${v.comercial} |`,
              ),
            ]
          : [`_Sin contratos por vencer en los próximos 60 días._`]),
        ``,
        ...(vencidos.length > 0
          ? [
              `> **Nota de visibilidad:** Adicionalmente existen ${vencidos.length} contrato(s) ya vencidos antes de ${args.hoy}: ${vencidos.map((v) => `${v.id_contrato} (${v.cliente}, venció ${v.fecha_fin})`).join("; ")}.`,
              ``,
            ]
          : []),
        `## 2. Pólizas requeridas pendientes o no vigentes (${polizasPendientes.length})`,
        ``,
        ...(polizasPendientes.length > 0
          ? [
              `| ID | Cliente | Tipo de póliza | Estado | Vigencia hasta | Comercial |`,
              `|---|---|---|---|---|---|`,
              ...polizasPendientes.map(
                (p) =>
                  `| ${p.id_contrato} | ${p.cliente} | ${p.tipo_poliza} | ${p.estado_poliza} | ${p.fecha_fin} | ${p.comercial} |`,
              ),
            ]
          : [`_Todas las pólizas requeridas se encuentran vigentes._`]),
        ``,
        `## 3. Contratos registrados desde el ${corte} — gap cubierto (${registradosDesdeCorte.length})`,
        ``,
        ...(registradosDesdeCorte.length > 0
          ? [
              `| ID | Cliente | Fecha registro | Valor | Estado póliza | Comercial |`,
              `|---|---|---|---:|---|---|`,
              ...registradosDesdeCorte.map(
                (r) =>
                  `| ${r.id_contrato} | ${r.cliente} | ${r.fecha_registro} | ${r.moneda} ${r.valor.toLocaleString("en-US")} | ${r.estado_poliza} | ${r.comercial} |`,
              ),
            ]
          : [`_Sin contratos registrados desde ${corte}._`]),
        ``,
      ];

      await ensureOutDirs(ctx.directory);
      const outPath = path.join(ctx.directory, "out", "alertas.md");
      await fs.writeFile(outPath, mdLines.join("\n"), "utf-8");

      await appendLog(
        ctx.directory,
        ctx.sessionId,
        "contratos_alertas",
        null,
        true,
        `Generado out/alertas.md: ${vencen.length} vencen<=60d, ${polizasPendientes.length} pólizas pendientes, ${registradosDesdeCorte.length} desde corte`,
      );

      return okJson({
        ruta: "out/alertas.md",
        vencen,
        polizas_pendientes: polizasPendientes,
        registrados_desde_corte: registradosDesdeCorte,
        vencidos_referencia: vencidos,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Error generando reporte de alertas";
      await appendLog(ctx.directory, ctx.sessionId, "contratos_alertas", null, false, msg);
      return errJson(msg);
    }
  },
};

export const leer_pdf = {
  description:
    "Extrae el texto plano de un archivo PDF nativo dado su camino relativo dentro del proyecto.",
  args: {
    ruta: z.string().min(1).describe("Ruta relativa al archivo PDF dentro del directorio del proyecto"),
  },
  async execute(args: { ruta: string }, ctx: ToolContext): Promise<string> {
    try {
      const target = resolveInside(ctx.directory, args.ruta);
      if (!target) {
        const msg = `Ruta inválida o fuera del proyecto: ${args.ruta}`;
        await appendLog(ctx.directory, ctx.sessionId, "contratos_leer_pdf", null, false, msg);
        return errJson(msg);
      }
      const texto = await readAttachmentText(target);
      if (!texto.trim()) {
        const msg = `El archivo "${args.ruta}" no contiene texto extraíble (posible PDF escaneado).`;
        await appendLog(ctx.directory, ctx.sessionId, "contratos_leer_pdf", null, false, msg);
        return errJson(msg);
      }
      await appendLog(
        ctx.directory,
        ctx.sessionId,
        "contratos_leer_pdf",
        null,
        true,
        `Leído PDF ${args.ruta} (${texto.length} caracteres)`,
      );
      return okJson({ texto });
    } catch (err) {
      const msg =
        (err as NodeJS.ErrnoException).code === "ENOENT"
          ? `No existe el archivo "${args.ruta}".`
          : sanitizeError(err, ctx.directory);
      await appendLog(ctx.directory, ctx.sessionId, "contratos_leer_pdf", null, false, msg);
      return errJson(msg);
    }
  },
};
