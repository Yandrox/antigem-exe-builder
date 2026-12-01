/**
 * buildAll.js
 * Tool exe_build_all: todo en uno. Dispara el build, espera y descarga el .exe.
 * Es el tool recomendado para el agente.
 */

import { NAME_PATTERN, PROJECT_TYPES, REF_PATTERN, WorkflowError, validateInput } from '../lib/errors.js';
import { handler as triggerHandler } from './triggerBuild.js';
import { handler as checkHandler } from './checkBuild.js';
import { handler as downloadHandler } from './downloadExe.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('tool:buildAll');

export const inputSchema = {
  type: 'object',
  properties: {
    owner: { type: 'string', description: 'Dueño del repositorio público.' },
    repo: { type: 'string', description: 'Nombre del repositorio público.' },
    ref: { type: 'string', description: 'Rama, tag o SHA a compilar.', default: 'main' },
    savePath: { type: 'string', description: 'Dónde guardar el .exe, por ejemplo /sdcard/Download/app.exe.' },
    timeoutMs: {
      type: 'number',
      description: 'Tiempo máximo de espera del build en milisegundos (60000–7200000).',
    },
    projectType: {
      type: 'string',
      enum: PROJECT_TYPES,
      description: 'Fuerza el tipo de proyecto; si se omite se detecta solo.',
    },
  },
  required: ['owner', 'repo', 'savePath'],
};

const schema = {
  owner: { type: 'string', required: true, pattern: NAME_PATTERN, minLength: 1, maxLength: 100 },
  repo: { type: 'string', required: true, pattern: NAME_PATTERN, minLength: 1, maxLength: 100 },
  ref: { type: 'string', pattern: REF_PATTERN, maxLength: 200, default: 'main' },
  savePath: { type: 'string', required: true, minLength: 1, maxLength: 500 },
  timeoutMs: { type: 'number', min: 60000, max: 7200000 },
  projectType: { type: 'string', enum: PROJECT_TYPES },
};

/**
 * Ejecuta una etapa y, si falla, adjunta la etapa al error para que el agente
 * sepa exactamente dónde se rompió el flujo.
 *
 * @template T
 * @param {string} stage Nombre de la etapa.
 * @param {() => Promise<T>} fn Etapa.
 * @param {object} state Estado compartido (runId/htmlUrl).
 * @returns {Promise<T>}
 */
async function stageRun(stage, fn, state) {
  try {
    return await fn();
  } catch (error) {
    if (error && typeof error === 'object') {
      error.meta = { ...(error.meta || {}), stage, ...state };
    }
    log.error(`Etapa "${stage}" falló`, { code: error?.code, message: error?.message });
    throw error;
  }
}

/**
 * Handler del tool exe_build_all.
 *
 * @param {object} rawArgs Argumentos del agente.
 * @param {{token: string, defaultTimeoutMs: number}} ctx Contexto.
 */
export async function handler(rawArgs, ctx) {
  const args = validateInput(rawArgs, schema, 'exe_build_all');
  const { owner, repo, savePath } = args;
  const ref = args.ref || 'main';
  const timeoutMs = args.timeoutMs ?? ctx.defaultTimeoutMs ?? 1800000;
  const state = {};

  // 1. Disparar el build.
  const triggered = await stageRun(
    'trigger',
    () => triggerHandler({ owner, repo, ref, projectType: args.projectType }, ctx),
    state
  );
  state.runId = triggered.runId;
  state.htmlUrl = triggered.htmlUrl;

  // 2. Esperar a que termine.
  const checked = await stageRun(
    'check',
    () => checkHandler({ owner, repo, runId: triggered.runId, waitForCompletion: true, timeoutMs }, ctx),
    state
  );

  if (!checked.ok) {
    // El build terminó mal: se devuelve el htmlUrl para que el agente lo muestre.
    throw new WorkflowError(
      `El build ${owner}/${repo}#${triggered.runId} terminó con conclusión "${checked.conclusion}".`,
      checked.hint || 'Abre el htmlUrl del run y revisa los logs.',
      {
        stage: 'check',
        owner,
        repo,
        runId: triggered.runId,
        htmlUrl: checked.htmlUrl,
        conclusion: checked.conclusion,
      }
    );
  }

  // 3. Descargar el .exe.
  const downloaded = await stageRun(
    'download',
    () => downloadHandler({ owner, repo, runId: triggered.runId, savePath }, ctx),
    state
  );

  return {
    ok: true,
    stage: 'completed',
    owner,
    repo,
    ref,
    runId: triggered.runId,
    projectType: triggered.projectType,
    workflowInjected: triggered.workflowInjected,
    conclusion: checked.conclusion,
    elapsedSeconds: checked.elapsedSeconds,
    htmlUrl: checked.htmlUrl,
    savedPath: downloaded.savedPath,
    sizeBytes: downloaded.sizeBytes,
    exeName: downloaded.exeName,
  };
}

export default { name: 'exe_build_all', inputSchema, handler };
