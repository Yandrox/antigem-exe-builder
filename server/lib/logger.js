/**
 * logger.js
 * Logger minimalista que escribe SIEMPRE a stderr.
 *
 * Importante: stdout es el canal del protocolo MCP (JSON-RPC). Escribir
 * cualquier cosa que no sea un mensaje MCP válido en stdout rompe la
 * comunicación con AntiGem, por eso este logger nunca usa console.log.
 */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * Nivel mínimo a mostrar. Se puede subir con LOG_LEVEL=debug|info|warn|error.
 * Por defecto "info".
 */
function resolveLevel() {
  const raw = (process.env.LOG_LEVEL || 'info').toLowerCase();
  return Object.prototype.hasOwnProperty.call(LEVELS, raw) ? raw : 'info';
}

const MIN_LEVEL = LEVELS[resolveLevel()];

/**
 * Enmascara secretos (PATs, tokens) para que nunca aparezcan en los logs.
 * Conserva un prefijo reconocible para poder depurar.
 *
 * @param {unknown} value Valor a enmascarar.
 * @returns {string} Versión segura del valor.
 */
export function maskSecret(value) {
  if (value === undefined || value === null) return '';
  const text = String(value);
  if (text.length === 0) return '';
  // Tokens clásicos de GitHub (ghp_, gho_, ghu_, ghs_, ghr_) y fine-grained (github_pat_).
  const prefixMatch = text.match(/^(github_pat_|ghp_|gho_|ghu_|ghs_|ghr_)/);
  if (prefixMatch) {
    return `${prefixMatch[1]}***`;
  }
  // Cualquier otra cadena larga se considera potencialmente sensible.
  if (text.length > 8) {
    return `${text.slice(0, 4)}***`;
  }
  return '***';
}

/**
 * Sustituye tokens conocidos dentro de un texto libre (URLs, mensajes, etc.).
 *
 * @param {unknown} text Texto a sanitizar.
 * @param {string} [token] Token concreto que se quiere ocultar, si se conoce.
 * @returns {string} Texto sin secretos.
 */
export function redact(text, token) {
  let out = String(text ?? '');
  if (token && token.length > 0) {
    out = out.split(token).join(maskSecret(token));
  }
  // Barrido genérico por si el token aparece sin haberlo pasado explícitamente.
  return out
    .replace(/github_pat_[A-Za-z0-9_]{10,}/g, 'github_pat_***')
    .replace(/gh[pousr]_[A-Za-z0-9]{20,}/g, 'ghp_***');
}

/** Serializa detalles de forma segura (sin objetos circulares ni secretos). */
function safeDetails(details) {
  if (details === undefined) return undefined;
  if (details instanceof Error) {
    return { name: details.name, message: redact(details.message), code: details.code };
  }
  if (typeof details === 'object') {
    try {
      return JSON.parse(redact(JSON.stringify(details)));
    } catch {
      return redact(String(details));
    }
  }
  return redact(String(details));
}

function write(level, message, details, scope) {
  if (LEVELS[level] < MIN_LEVEL) return;
  const timestamp = new Date().toISOString();
  const prefix = scope ? `[${scope}] ` : '';
  const safeMessage = redact(message);
  const extra = details === undefined ? '' : ` ${JSON.stringify(safeDetails(details))}`;
  process.stderr.write(`[${timestamp}] [${level.toUpperCase()}] ${prefix}${safeMessage}${extra}\n`);
}

/**
 * Crea un logger, opcionalmente con un ámbito (nombre del módulo/tool).
 *
 * @param {string} [scope] Etiqueta que se añade delante de cada mensaje.
 */
export function createLogger(scope) {
  return {
    debug: (message, details) => write('debug', message, details, scope),
    info: (message, details) => write('info', message, details, scope),
    warn: (message, details) => write('warn', message, details, scope),
    error: (message, details) => write('error', message, details, scope),
    child: (subScope) => createLogger(scope ? `${scope}:${subScope}` : subScope),
  };
}

/** Logger por defecto sin ámbito. */
export const logger = createLogger('antigem-exe-builder');

export default logger;
