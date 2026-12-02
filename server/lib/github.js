/**
 * github.js
 * Cliente de GitHub con reintentos y traducción de errores.
 *
 * Reglas:
 *  - Reintentos con backoff exponencial (1s, 2s, 4s) SOLO para errores
 *    retryables: 5xx, 429, 408 y errores de red.
 *  - 401/403 → GitHubAuthError. 404 → GitHubNotFoundError. 422 → ValidationError.
 *  - El token NUNCA se registra en logs.
 */

import { Octokit } from '@octokit/rest';
import { createLogger, maskSecret } from './logger.js';
import { normalizeError, GitHubRequestError } from './errors.js';

const log = createLogger('github');

/** Códigos de red de Node que merece la pena reintentar. */
const RETRYABLE_NETWORK_CODES = new Set(['ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNABORTED', 'EPIPE']);

/**
 * Decide si un error de GitHub/red es retryable.
 *
 * @param {unknown} error Error original.
 * @returns {boolean}
 */
export function isRetryable(error) {
  const status = error?.status ?? error?.response?.status;
  if (status === 429 || status === 408) return true;
  if (typeof status === 'number' && status >= 500) return true;
  if (status === 403) {
    // 403 por rate limit (no por permisos) sí es retryable.
    const remaining = error?.response?.headers?.['x-ratelimit-remaining'];
    return remaining === '0';
  }
  if (RETRYABLE_NETWORK_CODES.has(error?.code)) return true;
  if (/socket hang up|network|fetch failed|ECONNRESET|timeout/i.test(String(error?.message || ''))) return true;
  return false;
}

/** Espera asíncrona (sin dependencias externas). */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Calcula el retardo de un reintento: backoff exponencial 1s, 2s, 4s…
 * Respeta Retry-After / x-ratelimit-reset cuando GitHub los envía.
 *
 * @param {unknown} error Error que provocó el reintento.
 * @param {number} attempt Número de intento (1 = primer reintento).
 * @returns {number} Milisegundos a esperar.
 */
export function retryDelayMs(error, attempt) {
  const retryAfter = Number(error?.response?.headers?.['retry-after']);
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(retryAfter * 1000, 60000);
  }
  const reset = Number(error?.response?.headers?.['x-ratelimit-reset']);
  if (Number.isFinite(reset) && reset > 0) {
    const wait = reset * 1000 - Date.now();
    if (wait > 0) return Math.min(wait, 60000);
  }
  return 1000 * 2 ** (attempt - 1);
}

/**
 * Ejecuta una función async con reintentos y backoff exponencial.
 *
 * @template T
 * @param {() => Promise<T>} fn Operación a ejecutar.
 * @param {number} [maxRetries=3] Número máximo de reintentos (no cuenta el primer intento).
 * @param {{label?: string, onRetry?: (attempt: number, delayMs: number, error: unknown) => void}} [options]
 * @returns {Promise<T>}
 */
export async function withRetry(fn, maxRetries = 3, options = {}) {
  // Tolerancia: permite withRetry(fn, { label }) por error de llamada.
  if (maxRetries && typeof maxRetries === 'object') {
    options = maxRetries;
    maxRetries = 3;
  }
  const retries = Number.isInteger(maxRetries) && maxRetries >= 0 ? maxRetries : 3;
  const label = options.label || 'github-request';
  let lastError;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const canRetry = attempt < retries && isRetryable(error);
      if (!canRetry) break;

      const delay = retryDelayMs(error, attempt + 1);
      log.warn(`${label}: intento ${attempt + 1} falló, reintentando en ${delay}ms`, {
        status: error?.status,
        message: error?.message,
      });
      if (typeof options.onRetry === 'function') options.onRetry(attempt + 1, delay, error);
      await sleep(delay);
    }
  }

  throw lastError;
}

/**
 * Crea un cliente de Octokit autenticado.
 *
 * @param {string} token PAT de GitHub con scopes repo + workflow.
 * @returns {Octokit}
 */
export function githubClient(token) {
  if (!token || typeof token !== 'string') {
    throw normalizeError(new Error('Falta el token de GitHub'), { context: 'githubClient' });
  }
  log.debug('Creando cliente de GitHub', { token: maskSecret(token) });

  return new Octokit({
    auth: token,
    userAgent: 'antigem-exe-builder/1.0.0',
    request: { timeout: 30000 },
  });
}

/**
 * Envuelve una operación de GitHub con reintentos y normalización de errores.
 *
 * @template T
 * @param {() => Promise<T>} fn Operación.
 * @param {{label?: string, context?: string, owner?: string, repo?: string, runId?: number, maxRetries?: number}} [info]
 * @returns {Promise<T>}
 */
export async function githubRequest(fn, info = {}) {
  try {
    return await withRetry(fn, info.maxRetries ?? 3, { label: info.label });
  } catch (error) {
    throw normalizeError(error, info);
  }
}

/* ───────────────────────── Helpers de alto nivel ───────────────────────── */

/**
 * Obtiene metadatos del repositorio.
 *
 * @param {Octokit} octokit Cliente.
 * @param {string} owner Dueño.
 * @param {string} repo Nombre del repo.
 */
export function getRepo(octokit, owner, repo) {
  return githubRequest(() => octokit.repos.get({ owner, repo }), {
    label: `repos.get ${owner}/${repo}`,
    context: 'getRepo',
    owner,
    repo,
  });
}

/**
 * Lee un archivo del repo. Devuelve null si no existe.
 *
 * @param {Octokit} octokit Cliente.
 * @param {string} owner Dueño.
 * @param {string} repo Repo.
 * @param {string} path Ruta dentro del repo.
 * @param {string} [ref] Rama o SHA.
 * @returns {Promise<{content: string, sha: string} | null>}
 */
export async function getFile(octokit, owner, repo, path, ref) {
  try {
    const { data } = await githubRequest(
      () => octokit.repos.getContent({ owner, repo, path, ...(ref ? { ref } : {}) }),
      { label: `repos.getContent ${owner}/${repo}/${path}`, context: 'getFile', owner, repo }
    );
    if (Array.isArray(data) || data.type !== 'file') return null;
    return { content: Buffer.from(data.content, 'base64').toString('utf8'), sha: data.sha };
  } catch (error) {
    if (error?.code === 'GITHUB_NOT_FOUND') return null;
    throw error;
  }
}

/**
 * Crea o actualiza un archivo en el repo mediante un commit.
 *
 * @param {Octokit} octokit Cliente.
 * @param {{owner: string, repo: string, path: string, content: string, message: string, branch: string, sha?: string}} params
 * @returns {Promise<{sha: string, url: string}>}
 */
export async function putFile(octokit, { owner, repo, path, content, message, branch, sha }) {
  const { data } = await githubRequest(
    () =>
      octokit.repos.createOrUpdateFileContents({
        owner,
        repo,
        path,
        message,
        branch,
        content: Buffer.from(content, 'utf8').toString('base64'),
        ...(sha ? { sha } : {}),
      }),
    { label: `repos.createOrUpdateFileContents ${owner}/${repo}/${path}`, context: 'putFile', owner, repo }
  );
  return { sha: data.commit.sha, url: data.commit.html_url };
}

/**
 * Lista el árbol recursivo del repo (una sola llamada).
 *
 * @param {Octokit} octokit Cliente.
 * @param {string} owner Dueño.
 * @param {string} repo Repo.
 * @param {string} [ref] Rama o SHA.
 * @returns {Promise<Array<{path: string, type: string, size?: number}>>}
 */
export async function getTree(octokit, owner, repo, ref = 'main') {
  const { data } = await githubRequest(() => octokit.git.getTree({ owner, repo, tree_sha: ref, recursive: '1' }), {
    label: `git.getTree ${owner}/${repo}@${ref}`,
    context: 'getTree',
    owner,
    repo,
  });
  return (data.tree || []).map((item) => ({ path: item.path, type: item.type, size: item.size }));
}

/** Devuelve la rama por defecto del repo. */
export async function getDefaultBranch(octokit, owner, repo) {
  const { data } = await getRepo(octokit, owner, repo);
  return data.default_branch || 'main';
}

/**
 * Dispara un workflow_dispatch.
 *
 * @param {Octokit} octokit Cliente.
 * @param {{owner: string, repo: string, workflowId: string, ref: string, inputs?: Record<string,string>}} params
 */
export function dispatchWorkflow(octokit, { owner, repo, workflowId, ref, inputs = {} }) {
  return githubRequest(
    () => octokit.actions.createWorkflowDispatch({ owner, repo, workflow_id: workflowId, ref, inputs }),
    { label: `actions.createWorkflowDispatch ${owner}/${repo}`, context: 'dispatchWorkflow', owner, repo }
  );
}

/**
 * Lista los runs de un workflow, ordenados por más reciente.
 *
 * @param {Octokit} octokit Cliente.
 * @param {{owner: string, repo: string, workflowId: string, branch?: string}} params
 */
export async function listWorkflowRuns(octokit, { owner, repo, workflowId, branch }) {
  const { data } = await githubRequest(
    () =>
      octokit.actions.listWorkflowRuns({
        owner,
        repo,
        workflow_id: workflowId,
        ...(branch ? { branch } : {}),
        per_page: 10,
      }),
    { label: `actions.listWorkflowRuns ${owner}/${repo}`, context: 'listWorkflowRuns', owner, repo }
  );
  return data.workflow_runs || [];
}

/**
 * Obtiene un run concreto.
 *
 * @param {Octokit} octokit Cliente.
 * @param {{owner: string, repo: string, runId: number}} params
 */
export async function getWorkflowRun(octokit, { owner, repo, runId }) {
  const { data } = await githubRequest(() => octokit.actions.getWorkflowRun({ owner, repo, run_id: runId }), {
    label: `actions.getWorkflowRun ${owner}/${repo}#${runId}`,
    context: 'getWorkflowRun',
    owner,
    repo,
    runId,
  });
  return data;
}

/**
 * Lista los artifacts de un run.
 *
 * @param {Octokit} octokit Cliente.
 * @param {{owner: string, repo: string, runId: number}} params
 * @returns {Promise<Array<{id: number, name: string, size_in_bytes: number, expired: boolean, archive_download_url: string}>>}
 */
export async function listRunArtifacts(octokit, { owner, repo, runId }) {
  const { data } = await githubRequest(() => octokit.actions.listWorkflowRunArtifacts({ owner, repo, run_id: runId }), {
    label: `actions.listWorkflowRunArtifacts ${owner}/${repo}#${runId}`,
    context: 'listRunArtifacts',
    owner,
    repo,
    runId,
  });
  return data.artifacts || [];
}

/**
 * Descarga un artifact y devuelve el ZIP como Buffer.
 * La URL de descarga redirige a un storage externo, por eso se pide con el
 * token y sin seguir redirecciones manualmente: Octokit ya las gestiona.
 *
 * @param {Octokit} octokit Cliente.
 * @param {{owner: string, repo: string, artifactId: number}} params
 * @returns {Promise<Buffer>}
 */
export async function downloadArtifact(octokit, { owner, repo, artifactId }) {
  const response = await githubRequest(
    () =>
      octokit.request('GET /repos/{owner}/{repo}/actions/artifacts/{artifact_id}/{archive_format}', {
        owner,
        repo,
        artifact_id: artifactId,
        archive_format: 'zip',
      }),
    { label: `actions.downloadArtifact ${owner}/${repo}#${artifactId}`, context: 'downloadArtifact', owner, repo }
  );
  const data = response.data;
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

/**
 * Obtiene la URL firmada de descarga de un artifact sin seguir la redirección.
 * Así el token solo se envía a api.github.com, nunca al storage externo.
 *
 * @param {string} token PAT.
 * @param {{owner: string, repo: string, artifactId: number}} params
 * @returns {Promise<string>} URL firmada (caduca en ~1 min).
 */
export async function getArtifactLocation(token, { owner, repo, artifactId }) {
  const url = `https://api.github.com/repos/${owner}/${repo}/actions/artifacts/${artifactId}/zip`;
  let response;
  try {
    response = await withRetry(
      () =>
        fetch(url, {
          method: 'GET',
          redirect: 'manual',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'antigem-exe-builder/1.0.0',
          },
        }),
      3,
      { label: `artifact location ${owner}/${repo}#${artifactId}` }
    );
  } catch (error) {
    throw new GitHubRequestError(`No se pudo obtener la URL del artifact: ${error?.message || 'error de red'}`, '', { owner, repo });
  }

  if (response.status === 302 || response.status === 301 || response.status === 307) {
    const location = response.headers.get('location');
    if (location) return location;
  }
  if (response.status >= 400) {
    throw normalizeError(Object.assign(new Error(`HTTP ${response.status} al pedir el artifact`), { status: response.status }), {
      owner,
      repo,
    });
  }
  throw new GitHubRequestError('GitHub no devolvió una URL de descarga para el artifact.', 'Reintenta; si persiste, vuelve a compilar.', {
    owner,
    repo,
  });
}

/**
 * Descarga un trozo de artifact con Range, respetando un presupuesto de tiempo.
 * Permite reanudar descargas cortadas por red lenta o por el timeout del cliente MCP.
 *
 * @param {string} token PAT.
 * @param {{owner: string, repo: string, artifactId: number, offset?: number, deadline?: number}} params
 * @returns {Promise<{data: Buffer, received: number, total: number, complete: boolean, restarted: boolean, aborted: boolean}>}
 */
export async function downloadArtifactRange(token, { owner, repo, artifactId, offset = 0, deadline = Date.now() + 45000 }) {
  const location = await getArtifactLocation(token, { owner, repo, artifactId });
  const headers = { 'User-Agent': 'antigem-exe-builder/1.0.0' };
  if (offset > 0) headers.Range = `bytes=${offset}-`;

  let response;
  try {
    response = await fetch(location, { headers, redirect: 'follow' });
  } catch (error) {
    throw new GitHubRequestError(`Conexión interrumpida al descargar el artifact: ${error?.message || 'error de red'}`, '', {
      owner,
      repo,
    });
  }

  const restarted = offset > 0 && response.status === 200;
  if (!response.ok && response.status !== 206) {
    throw new GitHubRequestError(`El storage del artifact respondió HTTP ${response.status}.`, 'Reintenta la descarga en unos segundos.', {
      owner,
      repo,
    });
  }

  const contentRange = response.headers.get('content-range') || '';
  const rangeMatch = /\/(\d+)\s*$/.exec(contentRange);
  const contentLength = Number(response.headers.get('content-length') || 0);
  const total = rangeMatch ? Number(rangeMatch[1]) : (restarted ? contentLength : contentLength + offset);

  const chunks = [];
  let inChunk = 0;
  let aborted = false;
  if (response.body) {
    const reader = response.body.getReader();
    let firstChunk = true;
    try {
      while (true) {
        // Siempre se lee al menos un trozo, aunque el presupuesto ya expirara
        // mientras se obtenía la URL firmada.
        if (!firstChunk && Date.now() >= deadline) {
          aborted = true;
          try {
            await reader.cancel();
          } catch {
            // La cancelación puede fallar si el stream ya terminó.
          }
          break;
        }
        const { done, value } = await reader.read();
        if (done) break;
        const buffer = Buffer.from(value);
        chunks.push(buffer);
        inChunk += buffer.length;
        firstChunk = false;
        if (total > 0 && offset + inChunk >= total) break;
      }
    } catch (error) {
      // Se conserva lo descargado para reanudar en la siguiente llamada.
      aborted = true;
      log.warn('Descarga interrumpida, se reanudará', { received: inChunk, offset, message: error?.message });
    }
  }

  const data = Buffer.concat(chunks);
  const base = restarted ? 0 : offset;
  return {
    data,
    received: data.length,
    total: total || base + data.length,
    complete: total > 0 ? base + data.length >= total : false,
    restarted,
    aborted,
  };
}

/**
 * Comprueba los scopes del token consultando al propio usuario.
 * No es imprescindible, pero permite un hint mucho más preciso.
 *
 * @param {Octokit} octokit Cliente.
 * @returns {Promise<{login: string, scopes: string[]}>}
 */
export async function getTokenInfo(octokit) {
  const response = await githubRequest(() => octokit.users.getAuthenticated(), {
    label: 'users.getAuthenticated',
    context: 'getTokenInfo',
  });
  const rawScopes = response.headers?.['x-oauth-scopes'] || '';
  return {
    login: response.data?.login || '',
    scopes: rawScopes.split(',').map((s) => s.trim()).filter(Boolean),
  };
}

export default githubClient;
