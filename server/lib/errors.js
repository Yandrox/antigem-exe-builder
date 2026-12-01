/**
 * errors.js
 * Errores de dominio del MCP. Cada error lleva:
 *  - code: identificador estable para el agente (ej. "GITHUB_AUTH")
 *  - message: explicación legible
 *  - hint: acción concreta que el agente debe sugerir al usuario
 *
 * Nunca se exponen stack traces al agente: solo code + message + hint.
 */

/** Error base del que heredan todos los errores del MCP. */
export class MCPError extends Error {
  /**
   * @param {string} code Código estable del error.
   * @param {string} message Mensaje legible.
   * @param {string} [hint] Sugerencia accionable para el agente.
   * @param {object} [meta] Datos extra (htmlUrl, runId, etapa...). Nunca secretos.
   */
  constructor(code, message, hint = '', meta = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.hint = hint;
    this.meta = meta;
  }

  /** Representación segura que se devuelve al agente. */
  toJSON() {
    const payload = { error: this.code, message: this.message, hint: this.hint };
    // Solo se añaden metadatos no sensibles y útiles para el agente.
    if (this.meta && Object.keys(this.meta).length > 0) {
      payload.details = this.meta;
    }
    return payload;
  }
}

/** Entrada inválida de un tool (se falla de inmediato, sin reintentos). */
export class ValidationError extends MCPError {
  constructor(message, hint = '', meta = {}) {
    super('VALIDATION_ERROR', message, hint || 'Revisa los argumentos y vuelve a intentarlo con valores válidos.', meta);
  }
}

/** El PAT es inválido, expiró o no tiene los scopes necesarios. */
export class GitHubAuthError extends MCPError {
  constructor(message, hint = '', meta = {}) {
    super(
      'GITHUB_AUTH',
      message,
      hint ||
        'Regenera el PAT en https://github.com/settings/tokens con los scopes "repo" y "workflow" y actualiza la configuración del MCP en AntiGem.',
      meta
    );
  }
}

/** El recurso no existe o el token no tiene acceso (GitHub devuelve 404 en ambos casos). */
export class GitHubNotFoundError extends MCPError {
  constructor(message, hint = '', meta = {}) {
    super(
      'GITHUB_NOT_FOUND',
      message,
      hint || 'Verifica el owner y el repo, que el repositorio exista y que el PAT tenga acceso. Si es privado, hazlo público.',
      meta
    );
  }
}

/** Se agotó el tiempo de espera del build. */
export class BuildTimeoutError extends MCPError {
  constructor(message, hint = '', meta = {}) {
    super(
      'BUILD_TIMEOUT',
      message,
      hint ||
        'Aumenta timeoutMs (máx 7200000) o revisa los logs del run en el htmlUrl devuelto. Los primeros runs de un repo pueden tardar más.',
      meta
    );
  }
}

/** No se encontró ningún .exe en los artifacts del run. */
export class ArtifactMissingError extends MCPError {
  constructor(message, hint = '', meta = {}) {
    super(
      'ARTIFACT_MISSING',
      message,
      hint ||
        'El build probablemente falló antes de generar el .exe. Abre el htmlUrl del run, revisa los logs y corrige el proyecto. También verifica que el workflow suba "dist/*.exe".',
      meta
    );
  }
}

/** Fallo del workflow de GitHub Actions (conclusion distinta de success). */
export class WorkflowError extends MCPError {
  constructor(message, hint = '', meta = {}) {
    super(
      'WORKFLOW_ERROR',
      message,
      hint || 'Abre el htmlUrl del run, revisa el step que falló y corrige el código del proyecto o el workflow.',
      meta
    );
  }
}

/** Error de red/API ya agotados los reintentos. */
export class GitHubRequestError extends MCPError {
  constructor(message, hint = '', meta = {}) {
    super(
      'GITHUB_REQUEST',
      message,
      hint || 'Comprueba la conexión a internet y reintenta. Si persiste, GitHub podría estar caído: https://www.githubstatus.com',
      meta
    );
  }
}

/**
 * Convierte cualquier error de Octokit o de Node en un MCPError con código y hint.
 *
 * @param {unknown} error Error original.
 * @param {{context?: string, owner?: string, repo?: string, runId?: number}} [info] Contexto útil.
 * @returns {MCPError}
 */
export function normalizeError(error, info = {}) {
  if (error instanceof MCPError) return error;

  const status = error?.status ?? error?.response?.status;
  const meta = {};
  if (typeof status === 'number') meta.status = status;
  if (info.owner) meta.owner = info.owner;
  if (info.repo) meta.repo = info.repo;
  if (info.runId !== undefined) meta.runId = info.runId;

  if (status === 401 || status === 403) {
    const remaining = error?.response?.headers?.['x-ratelimit-remaining'];
    if (status === 403 && remaining === '0') {
      return new GitHubRequestError(
        'Límite de peticiones de GitHub agotado (rate limit).',
        'Espera unos minutos y reintenta. Los repos públicos tienen límites de API aunque los builds sean gratis.',
        meta
      );
    }
    return new GitHubAuthError(
      `GitHub rechazó la autenticación (HTTP ${status}). ${error?.message || ''}`.trim(),
      '',
      meta
    );
  }

  if (status === 404) {
    return new GitHubNotFoundError(
      `No se encontró el recurso en GitHub (HTTP 404). ${error?.message || ''}`.trim(),
      '',
      meta
    );
  }

  if (status === 422) {
    return new ValidationError(`GitHub rechazó los datos enviados (HTTP 422). ${error?.message || ''}`.trim(), '', meta);
  }

  const code = error?.code || '';
  if (code === 'ENOTFOUND' || code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EAI_AGAIN') {
    return new GitHubRequestError(`Error de red al contactar GitHub (${code}).`, '', meta);
  }

  if (typeof status === 'number' && status >= 500) {
    return new GitHubRequestError(`GitHub devolvió un error del servidor (HTTP ${status}) tras agotar los reintentos.`, '', meta);
  }

  return new MCPError(
    'INTERNAL_ERROR',
    `${info.context ? `[${info.context}] ` : ''}${error?.message || 'Error desconocido'}`,
    'Reintenta la operación. Si el problema persiste, revisa los logs del MCP en AntiGem.',
    meta
  );
}

/* ───────────────────────── Validación de entradas ───────────────────────── */

/**
 * Valida y normaliza la entrada de un tool a partir de un esquema declarativo.
 *
 * Esquema admitido por campo:
 *  {
 *    type: 'string' | 'integer' | 'number' | 'boolean',
 *    required?: boolean,
 *    default?: any,
 *    pattern?: RegExp,
 *    minLength?: number, maxLength?: number,
 *    min?: number, max?: number,
 *    enum?: any[],
 *    trim?: boolean (por defecto true en strings),
 *    hint?: string (se añade a la sugerencia del error)
 *  }
 *
 * @param {unknown} input Entrada recibida del agente.
 * @param {Record<string, object>} schema Esquema de validación.
 * @param {string} [toolName] Nombre del tool, para mensajes más claros.
 * @returns {Record<string, any>} Objeto normalizado (solo campos del esquema).
 * @throws {ValidationError}
 */
export function validateInput(input, schema, toolName = 'tool') {
  if (input === undefined || input === null) input = {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError(`${toolName}: los argumentos deben ser un objeto JSON.`);
  }

  const output = {};

  for (const [key, rule] of Object.entries(schema)) {
    let value = input[key];
    const missing = value === undefined || value === null;

    if (missing || (typeof value === 'string' && value.trim() === '' && rule.type !== 'string')) {
      if (rule.required) {
        throw new ValidationError(
          `${toolName}: falta el campo obligatorio "${key}".`,
          rule.hint || `Proporciona "${key}" (${rule.type}).`
        );
      }
      if ('default' in rule) {
        output[key] = rule.default;
        continue;
      }
      continue;
    }

    switch (rule.type) {
      case 'string': {
        if (typeof value !== 'string') {
          throw new ValidationError(`${toolName}: "${key}" debe ser un texto.`, rule.hint || '');
        }
        const text = rule.trim === false ? value : value.trim();
        if (rule.required && text === '') {
          throw new ValidationError(
            `${toolName}: "${key}" no puede estar vacío.`,
            rule.hint || `Proporciona un valor válido para "${key}".`
          );
        }
        if (text === '' && !rule.required) break;
        if (rule.minLength !== undefined && text.length < rule.minLength) {
          throw new ValidationError(
            `${toolName}: "${key}" debe tener al menos ${rule.minLength} caracteres.`,
            rule.hint || ''
          );
        }
        if (rule.maxLength !== undefined && text.length > rule.maxLength) {
          throw new ValidationError(
            `${toolName}: "${key}" no puede superar ${rule.maxLength} caracteres.`,
            rule.hint || ''
          );
        }
        if (rule.pattern && !rule.pattern.test(text)) {
          throw new ValidationError(
            `${toolName}: "${key}" contiene caracteres no permitidos (${JSON.stringify(text)}).`,
            rule.hint || `El formato válido es ${rule.pattern}.`
          );
        }
        output[key] = text;
        break;
      }

      case 'integer': {
        const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
        if (typeof num !== 'number' || !Number.isInteger(num)) {
          throw new ValidationError(`${toolName}: "${key}" debe ser un número entero.`, rule.hint || '');
        }
        if (rule.min !== undefined && num < rule.min) {
          throw new ValidationError(`${toolName}: "${key}" debe ser >= ${rule.min}.`, rule.hint || '');
        }
        if (rule.max !== undefined && num > rule.max) {
          throw new ValidationError(`${toolName}: "${key}" debe ser <= ${rule.max}.`, rule.hint || '');
        }
        output[key] = num;
        break;
      }

      case 'number': {
        const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
        if (typeof num !== 'number' || !Number.isFinite(num)) {
          throw new ValidationError(`${toolName}: "${key}" debe ser un número.`, rule.hint || '');
        }
        if (rule.min !== undefined && num < rule.min) {
          throw new ValidationError(`${toolName}: "${key}" debe ser >= ${rule.min}.`, rule.hint || '');
        }
        if (rule.max !== undefined && num > rule.max) {
          throw new ValidationError(`${toolName}: "${key}" debe ser <= ${rule.max}.`, rule.hint || '');
        }
        output[key] = num;
        break;
      }

      case 'boolean': {
        if (typeof value === 'boolean') {
          output[key] = value;
        } else if (value === 'true' || value === '1') {
          output[key] = true;
        } else if (value === 'false' || value === '0') {
          output[key] = false;
        } else {
          throw new ValidationError(`${toolName}: "${key}" debe ser true o false.`, rule.hint || '');
        }
        break;
      }

      default:
        throw new ValidationError(`${toolName}: tipo de validación desconocido para "${key}".`);
    }

    if (rule.enum && !rule.enum.includes(output[key])) {
      throw new ValidationError(
        `${toolName}: "${key}" debe ser uno de: ${rule.enum.join(', ')}.`,
        rule.hint || ''
      );
    }
  }

  return output;
}

/** Patrón oficial para owner/repo de GitHub. */
export const NAME_PATTERN = /^[a-zA-Z0-9._-]+$/;

/** Patrón permitido para refs (ramas, tags, SHAs). */
export const REF_PATTERN = /^[a-zA-Z0-9._/-]+$/;

/** Tipos de proyecto soportados por el workflow. */
export const PROJECT_TYPES = ['cpp', 'python', 'rust', 'go', 'node'];

export default MCPError;
