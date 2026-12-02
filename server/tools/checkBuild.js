/**
 * checkBuild.js
 * Tool exe_check_build: consulta el estado de un run y, opcionalmente,
 * espera hasta que termine o se agote el timeout.
 */

import { githubClient, getWorkflowRun } from '../lib/github.js';
import { BuildTimeoutError, NAME_PATTERN, validateInput } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('tool:checkBuild');

const POLL_INTERVAL_MS = 15000;
/**
 * Máximo que un tool bloquea una sola petición MCP. La mayoría de clientes
 * MCP (incluido el SDK) cortan a los 60 s; un build de Windows tarda más,
 * así que se trabaja por tramos y se devuelve un estado reanudable.
 */
export const MAX_BLOCK_MS = 55000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const inputSchema = {
  type: 'object',
  properties: {
    owner: { type: 'string', description: 'Dueño del repositorio.' },
    repo: { type: 'string', description: 'Nombre del repositorio.' },
    runId: { type: 'number', description: 'ID numérico del workflow run.' },
    waitForCompletion: {
      type: 'boolean',
      description: 'Si es true, espera hasta que el build termine o se agote el timeout.',
      default: false,
    },
    timeoutMs: {
      type: 'number',
      description: 'Tiempo máximo de espera en milisegundos (60000–7200000).',
    },
  },
  required: ['owner', 'repo', 'runId'],
};

const schema = {
  owner: { type: 'string', required: true, pattern: NAME_PATTERN, minLength: 1, maxLength: 100 },
  repo: { type: 'string', required: true, pattern: NAME_PATTERN, minLength: 1, maxLength: 100 },
  runId: {
    type: 'integer',
    required: true,
    min: 1,
    hint: 'runId es el número que devuelve exe_trigger_build.',
  },
  waitForCompletion: { type: 'boolean', default: false },
  timeoutMs: { type: 'number', min: 60000, max: 7200000 },
};

/**
 * Calcula segundos transcurridos usando SOLO fechas de GitHub.
 * No se usa el reloj local porque puede estar desfasado del servidor.
 */
function elapsedSeconds(run) {
  const start = new Date(run.run_started_at || run.created_at || 0).getTime();
  const end = new Date(run.updated_at || run.run_started_at || run.created_at || 0).getTime();
  if (!start || !end || end < start) return 0;
  return Math.round((end - start) / 1000);
}

/**
 * Construye la respuesta pública a partir del run de GitHub.
 *
 * @param {object} run Run de la API.
 */
function toResult(run) {
  const result = {
    ok: run.status === 'completed' && run.conclusion === 'success',
    runId: run.id,
    status: run.status,
    conclusion: run.conclusion ?? null,
    htmlUrl: run.html_url,
    elapsedSeconds: elapsedSeconds(run),
    startedAt: run.run_started_at ?? null,
    updatedAt: run.updated_at ?? null,
  };
  if (run.status === 'completed' && run.conclusion !== 'success') {
    result.message = `El build terminó con conclusión "${run.conclusion}".`;
    result.hint = 'Abre htmlUrl, revisa el step que falló y corrige el proyecto o el workflow antes de reintentar.';
  }
  if (run.status !== 'completed') {
    result.message = `El build sigue en estado "${run.status}".`;
    result.hint = 'Vuelve a llamar a exe_check_build con waitForCompletion=true o consulta htmlUrl.';
  }
  return result;
}

/**
 * Consulta (y opcionalmente espera) un run.
 *
 * @param {object} rawArgs Argumentos del agente.
 * @param {{token: string, defaultTimeoutMs: number}} ctx Contexto.
 */
export async function handler(rawArgs, ctx, blockMsOverride) {
  const args = validateInput(rawArgs, schema, 'exe_check_build');
  const { owner, repo, runId } = args;
  const wait = args.waitForCompletion === true;
  const timeoutMs = args.timeoutMs ?? ctx.defaultTimeoutMs ?? 1800000;
  // Un solo request MCP nunca debe bloquear más de ~55 s (o menos si el
  // llamador comparte un presupuesto global, como hace exe_build_all).
  const blockMs = Math.max(3000, Math.min(timeoutMs, MAX_BLOCK_MS, blockMsOverride ?? MAX_BLOCK_MS));
  const deadline = Date.now() + blockMs;

  try {
    const octokit = githubClient(ctx.token);

    let run = await getWorkflowRun(octokit, { owner, repo, runId });
    log.debug('Estado inicial del run', { owner, repo, runId, status: run.status });

    if (!wait) return toResult(run);

    while (run.status !== 'completed' && Date.now() < deadline) {
      await sleep(Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())));
      if (Date.now() >= deadline) break;
      run = await getWorkflowRun(octokit, { owner, repo, runId });
      log.debug('Polling del run', { runId, status: run.status, conclusion: run.conclusion });
    }

    if (run.status !== 'completed') {
      // Si el timeout pedido cabe en este request, ya se agotó de verdad.
      if (timeoutMs <= MAX_BLOCK_MS) {
        throw new BuildTimeoutError(
          `El build ${owner}/${repo}#${runId} no terminó en ${Math.round(timeoutMs / 1000)}s (estado: ${run.status}).`,
          'Aumenta timeoutMs y vuelve a llamar a exe_check_build; no hace falta relanzar el build. También puedes revisar el progreso en htmlUrl.',
          { owner, repo, runId, htmlUrl: run.html_url, status: run.status, elapsedSeconds: elapsedSeconds(run) }
        );
      }
      // Tramos largos: se devuelve el progreso para que el agente continúe.
      return {
        ...toResult(run),
        pending: true,
        waitedMs: blockMs,
        hint: 'El build sigue en marcha. Vuelve a llamar a exe_check_build con el mismo runId (waitForCompletion=true) para seguir esperando; no lo relances.',
      };
    }

    return toResult(run);
  } catch (error) {
    log.error('exe_check_build falló', { owner, repo, runId, code: error?.code, message: error?.message });
    throw error;
  }
}

export default { name: 'exe_check_build', inputSchema, handler };
