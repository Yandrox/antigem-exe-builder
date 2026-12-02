/**
 * artifacts.js
 * Guardado seguro de los .exe descargados desde los artifacts de GitHub.
 *
 * Seguridad:
 *  - Se rechaza cualquier savePath con "..".
 *  - Solo se permite escribir dentro de /storage, /sdcard, /data/data,
 *    /data/user/0 o el directorio de trabajo del MCP.
 *  - Nunca se confía en las rutas internas del ZIP (protección zip-slip):
 *    el archivo se escribe con el nombre que elijamos, no con el del ZIP.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import AdmZip from 'adm-zip';
import { ValidationError, ArtifactMissingError } from './errors.js';
import { createLogger } from './logger.js';
import { downloadArtifactRange } from './github.js';

const log = createLogger('artifacts');

/** Raíces permitidas para guardar archivos. */
const ALLOWED_ROOTS = ['/storage', '/sdcard', '/data/data', '/data/user/0'];

/**
 * Devuelve las raíces permitidas, resolviendo symlinks cuando sea posible
 * (por ejemplo /sdcard → /storage/emulated/0).
 *
 * @returns {Promise<string[]>}
 */
async function resolvedAllowedRoots() {
  const roots = new Set(ALLOWED_ROOTS);
  roots.add(process.cwd());
  roots.add(os.homedir());
  for (const root of [...roots]) {
    try {
      roots.add(await fs.realpath(root));
    } catch {
      // Si la raíz no existe en este dispositivo, se ignora.
    }
  }
  return [...roots];
}

/**
 * Valida y normaliza una ruta de guardado.
 *
 * @param {string} savePath Ruta pedida por el agente.
 * @returns {Promise<{absolutePath: string, isDirectory: boolean}>}
 */
export async function sanitizeSavePath(savePath) {
  if (typeof savePath !== 'string' || savePath.trim() === '') {
    throw new ValidationError('savePath es obligatorio.', 'Indica, por ejemplo, /sdcard/Download/mi-app.exe');
  }

  const trimmed = savePath.trim();

  // 1. Rechazo explícito de traversal, en cualquier forma.
  const segments = trimmed.split(/[\\/]+/);
  if (segments.includes('..')) {
    throw new ValidationError(
      'savePath no puede contener ".." (intento de path traversal bloqueado).',
      'Usa una ruta absoluta dentro de /sdcard, /storage o /data/data, o una ruta relativa simple.'
    );
  }
  if (trimmed.includes('\0')) {
    throw new ValidationError('savePath contiene caracteres nulos.', 'Usa una ruta de archivo normal.');
  }

  const isDirectoryHint = /[\\/]$/.test(trimmed);
  const absolute = path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(process.cwd(), trimmed);

  // 2. Debe quedar dentro de una raíz permitida.
  const roots = await resolvedAllowedRoots();
  let effective = absolute;
  try {
    effective = await fs.realpath(absolute);
  } catch {
    // Aún no existe: se valida el directorio padre existente más cercano.
    let parent = path.dirname(absolute);
    while (parent && parent !== path.dirname(parent)) {
      try {
        effective = path.join(await fs.realpath(parent), path.relative(parent, absolute));
        break;
      } catch {
        parent = path.dirname(parent);
      }
    }
  }

  const allowed = roots.some((root) => effective === root || effective.startsWith(root + path.sep));
  if (!allowed) {
    throw new ValidationError(
      `savePath "${savePath}" está fuera de las ubicaciones permitidas.`,
      'Guarda dentro de /sdcard (por ejemplo /sdcard/Download/app.exe), /storage o /data/data, o usa una ruta relativa al directorio del MCP.'
    );
  }

  // 3. ¿Es un directorio? Por barra final o porque ya existe como directorio.
  let isDirectory = isDirectoryHint;
  try {
    const stat = await fs.stat(absolute);
    if (stat.isDirectory()) isDirectory = true;
  } catch {
    // No existe todavía; se decide por la barra final o la extensión.
    if (!isDirectory) {
      isDirectory = path.extname(absolute) === '' && process.env.EXE_SAVEPATH_AS_DIR === '1';
    }
  }

  return { absolutePath: absolute, isDirectory };
}

/**
 * Busca la primera entrada .exe dentro de un ZIP cargado en memoria.
 *
 * @param {AdmZip} zip ZIP cargado.
 * @returns {AdmZip.IZipEntry | null}
 */
function findFirstExe(zip) {
  const entries = zip
    .getEntries()
    .filter((entry) => !entry.isDirectory && /\.exe$/i.test(entry.entryName))
    // Orden estable: menos profundidad primero, luego alfabético.
    .sort((a, b) => {
      const depth = a.entryName.split('/').length - b.entryName.split('/').length;
      return depth !== 0 ? depth : a.entryName.localeCompare(b.entryName);
    });
  return entries[0] || null;
}

/**
 * Extrae el primer .exe del ZIP y lo guarda en savePath.
 *
 * @param {Buffer} zipBuffer Contenido del artifact (.zip).
 * @param {string} savePath Ruta de destino (archivo .exe o directorio).
 * @returns {Promise<{savedPath: string, sizeBytes: number, exeName: string, htmlUrl?: string}>}
 */
export async function saveArtifact(zipBuffer, savePath) {
  try {
    if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length === 0) {
      throw new ArtifactMissingError('El artifact descargado está vacío.', '');
    }

    let zip;
    try {
      zip = new AdmZip(zipBuffer);
    } catch (error) {
      throw new ArtifactMissingError(
        `El artifact no es un ZIP válido: ${error?.message || 'formato desconocido'}`,
        'Vuelve a descargar el artifact; si persiste, revisa el paso "upload-artifact" del workflow.'
      );
    }

    const exeEntry = findFirstExe(zip);
    if (!exeEntry) {
      const names = zip.getEntries().map((e) => e.entryName).slice(0, 15);
      throw new ArtifactMissingError(
        `El artifact no contiene ningún archivo .exe. Contenido: ${names.join(', ') || '(vacío)'}`,
        'Verifica que el workflow genere el .exe en dist/ y que lo suba con la ruta "dist/*.exe".'
      );
    }

    const { absolutePath, isDirectory } = await sanitizeSavePath(savePath);

    // Nunca se usa la ruta interna del ZIP para escribir (zip-slip).
    const zipExeName = path.basename(exeEntry.entryName);
    const finalPath = isDirectory ? path.join(absolutePath, zipExeName) : ensureExeExtension(absolutePath);

    await fs.mkdir(path.dirname(finalPath), { recursive: true });

    const data = exeEntry.getData();
    await fs.writeFile(finalPath, data);

    const stat = await fs.stat(finalPath);
    log.info('Artifact guardado', { path: finalPath, sizeBytes: stat.size, fromZip: exeEntry.entryName });

    return { savedPath: finalPath, sizeBytes: stat.size, exeName: zipExeName };
  } catch (error) {
    log.error('Error guardando el artifact', { message: error?.message, code: error?.code });
    throw error;
  }
}

/** Asegura que la ruta final termine en .exe. */
function ensureExeExtension(filePath) {
  return /\.exe$/i.test(filePath) ? filePath : `${filePath}.exe`;
}

/**
 * Lista los .exe dentro de un ZIP sin extraerlos. Útil para diagnósticos.
 *
 * @param {Buffer} zipBuffer Contenido del artifact.
 * @returns {string[]}
 */
export function listExeInZip(zipBuffer) {
  try {
    const zip = new AdmZip(zipBuffer);
    return zip
      .getEntries()
      .filter((entry) => !entry.isDirectory && /\.exe$/i.test(entry.entryName))
      .map((entry) => entry.entryName);
  } catch {
    return [];
  }
}

/** Carpeta donde se guardan las descargas parciales. */
function partialDir() {
  return path.join(os.tmpdir(), 'antigem-exe-builder');
}

/** Nombre seguro para el archivo parcial. */
function partialFileName({ owner, repo, runId, artifactId }) {
  const safe = (value) => String(value).replace(/[^a-zA-Z0-9._-]/g, '_');
  return `${safe(owner)}-${safe(repo)}-${runId}-${artifactId}.zip`;
}

/**
 * Descarga (o continúa) el ZIP de un artifact por trozos, respetando el
 * presupuesto de tiempo de una petición MCP. Devuelve complete=false si aún
 * falta contenido; la siguiente llamada reanuda desde el byte actual.
 *
 * @param {{token: string, owner: string, repo: string, runId: number, artifactId: number}} params
 * @param {number} [budgetMs=40000] Tiempo máximo de descarga en esta llamada.
 * @returns {Promise<{path: string, complete: boolean, received: number, total: number, percent: number}>}
 */
export async function ensureArtifactZip({ token, owner, repo, runId, artifactId }, budgetMs = 40000) {
  const dir = partialDir();
  await fs.mkdir(dir, { recursive: true });
  const partPath = path.join(dir, partialFileName({ owner, repo, runId, artifactId }));

  let received = 0;
  try {
    received = (await fs.stat(partPath)).size;
  } catch {
    received = 0;
  }

  const deadline = Date.now() + Math.max(5000, budgetMs);
  let total = 0;
  let attempts = 0;

  while (Date.now() < deadline && attempts < 50) {
    attempts += 1;
    let chunk;
    try {
      chunk = await downloadArtifactRange(token, { owner, repo, artifactId, offset: received, deadline });
    } catch (error) {
      // Si ya hay progreso, no se pierde: se devuelve lo descargado.
      if (received > 0) {
        log.warn('Descarga interrumpida; se reanudará', { received, message: error?.message });
        break;
      }
      throw error;
    }

    total = chunk.total || total;
    if (chunk.data.length > 0) {
      if (chunk.restarted) {
        await fs.writeFile(partPath, chunk.data);
        received = chunk.data.length;
      } else {
        await fs.appendFile(partPath, chunk.data);
        received += chunk.data.length;
      }
    }

    if (chunk.complete || (total > 0 && received >= total)) {
      log.info('ZIP de artifact descargado', { owner, repo, runId, artifactId, received, total });
      return { path: partPath, complete: true, received, total, percent: 100 };
    }

    if (chunk.data.length === 0) break; // sin progreso: se reintentará luego
  }

  const percent = total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 0;
  log.info('Descarga parcial del artifact', { owner, repo, runId, artifactId, received, total, percent });
  return { path: partPath, complete: false, received, total, percent };
}

/**
 * Elimina el ZIP parcial una vez extraído el .exe.
 *
 * @param {string} partPath Ruta del ZIP parcial.
 */
export async function cleanupArtifactZip(partPath) {
  try {
    await fs.unlink(partPath);
  } catch {
    // Si ya no existe, no hay nada que limpiar.
  }
}

export default saveArtifact;
