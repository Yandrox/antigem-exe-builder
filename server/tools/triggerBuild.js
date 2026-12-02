/**
 * triggerBuild.js
 * Tool exe_trigger_build: valida el repo público, se asegura de que exista
 * el workflow y dispara un build en GitHub Actions.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { githubClient, dispatchWorkflow, getFile, getRepo, listWorkflowRuns, putFile } from '../lib/github.js';
import { detectProjectTypeDetailed } from '../lib/detect.js';
import {
  MCPError,
  ValidationError,
  WorkflowError,
  NAME_PATTERN,
  PROJECT_TYPES,
  REF_PATTERN,
  validateInput,
} from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('tool:triggerBuild');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKFLOW_PATH = '.github/workflows/build-exe.yml';
const WORKFLOW_ID = 'build-exe.yml';
const TEMPLATE_PATH = path.resolve(__dirname, '../../templates/build-exe.yml');

/** Espera asíncrona reutilizable. */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Esquema de entrada del tool. */
export const inputSchema = {
  type: 'object',
  properties: {
    owner: { type: 'string', description: 'Dueño del repositorio (usuario u organización).' },
    repo: { type: 'string', description: 'Nombre del repositorio público.' },
    ref: { type: 'string', description: 'Rama, tag o SHA a compilar.', default: 'main' },
    projectType: {
      type: 'string',
      enum: PROJECT_TYPES,
      description: 'Tipo de proyecto; si se omite se detecta automáticamente.',
    },
  },
  required: ['owner', 'repo'],
};

/** Validación declarativa de los argumentos. */
const schema = {
  owner: {
    type: 'string',
    required: true,
    pattern: NAME_PATTERN,
    minLength: 1,
    maxLength: 100,
    hint: 'owner es el usuario u organización de GitHub, por ejemplo "octocat".',
  },
  repo: {
    type: 'string',
    required: true,
    pattern: NAME_PATTERN,
    minLength: 1,
    maxLength: 100,
    hint: 'repo es el nombre del repositorio, por ejemplo "hello-world".',
  },
  ref: { type: 'string', pattern: REF_PATTERN, maxLength: 200, default: 'main' },
  projectType: { type: 'string', enum: PROJECT_TYPES },
};

/** Lee el workflow desde templates/ (cacheado en memoria). */
let cachedTemplate = null;
async function readTemplate() {
  if (cachedTemplate) return cachedTemplate;
  try {
    cachedTemplate = await fs.readFile(TEMPLATE_PATH, 'utf8');
    return cachedTemplate;
  } catch (error) {
    throw new MCPError(
      'TEMPLATE_MISSING',
      `No se pudo leer la plantilla del workflow (${TEMPLATE_PATH}).`,
      'El MCP está instalado de forma incompleta: reinstala antigem-exe-builder desde AntiGem.',
      {}
    );
  }
}

/**
 * Garantiza que el repo tenga .github/workflows/build-exe.yml.
 * Si falta, lo crea con un commit en la rama por defecto.
 *
 * @param {import('@octokit/rest').Octokit} octokit Cliente.
 * @param {{owner: string, repo: string, defaultBranch: string}} params
 * @returns {Promise<{injected: boolean}>}
 */
export async function ensureWorkflow(octokit, { owner, repo, defaultBranch }) {
  const existing = await getFile(octokit, owner, repo, WORKFLOW_PATH, defaultBranch);
  if (existing) {
    if (!/workflow_dispatch\s*:/.test(existing.content)) {
      throw new WorkflowError(
        `El workflow ${WORKFLOW_PATH} existe en ${owner}/${repo} pero no tiene "workflow_dispatch".`,
        'Borra ese archivo en el repo y vuelve a ejecutar exe_build_all para que se inyecte la plantilla correcta, o añade workflow_dispatch manualmente.'
      );
    }
    return { injected: false };
  }

  const template = await readTemplate();
  log.info('Inyectando workflow en el repo', { owner, repo, branch: defaultBranch });
  try {
    await putFile(octokit, {
      owner,
      repo,
      path: WORKFLOW_PATH,
      content: template,
      message: 'chore: añadir workflow de compilación .exe (antigem-exe-builder)',
      branch: defaultBranch,
    });
  } catch (error) {
    if (error?.code === 'GITHUB_AUTH' || error?.status === 409) {
      throw new ValidationError(
        `No se pudo escribir el workflow en ${owner}/${repo}: el PAT no tiene permiso de escritura.`,
        'Usa un PAT con scope "repo" de una cuenta que pueda hacer push al repositorio, o añade .github/workflows/build-exe.yml manualmente.'
      );
    }
    throw error;
  }
  return { injected: true };
}

/**
 * Espera a que GitHub registre el run recién disparado y devuelve el más nuevo.
 * Se compara contra los IDs existentes ANTES del dispatch en lugar de usar
 * fechas: el reloj del teléfono puede no coincidir con el de GitHub.
 *
 * @param {import('@octokit/rest').Octokit} octokit Cliente.
 * @param {{owner: string, repo: string, ref: string, knownRunIds: Set<number>}} params
 * @param {number} [maxAttempts=10]
 * @returns {Promise<{runId: number, status: string, htmlUrl: string}>}
 */
async function waitForNewRun(octokit, { owner, repo, ref, knownRunIds }, maxAttempts = 10) {
  let lastSeen = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const runs = await listWorkflowRuns(octokit, { owner, repo, workflowId: WORKFLOW_ID });
    lastSeen = runs;
    const fresh = runs.filter((run) => !knownRunIds.has(run.id));
    const candidate =
      fresh.find((run) => run.head_branch === ref) ||
      fresh.find((run) => run.head_sha && ref.length >= 7 && run.head_sha.startsWith(ref)) ||
      (attempt >= 5 ? fresh[0] : undefined);

    if (candidate) {
      return { runId: candidate.id, status: candidate.status, htmlUrl: candidate.html_url };
    }
    await sleep(2000);
  }
  throw new WorkflowError(
    'GitHub aceptó el dispatch pero no apareció ningún run nuevo en el workflow.',
    'Revisa la pestaña Actions del repo: puede que el workflow esté deshabilitado o que la rama no tenga el archivo build-exe.yml. Vuelve a intentarlo en unos segundos.',
    { owner, repo, ref, runsVistos: lastSeen.map((r) => r.id) }
  );
}

/**
 * Handler del tool exe_trigger_build.
 *
 * @param {object} rawArgs Argumentos del agente.
 * @param {{token: string, defaultTimeoutMs: number}} ctx Contexto del servidor.
 */
export async function handler(rawArgs, ctx) {
  const args = validateInput(rawArgs, schema, 'exe_trigger_build');
  const { owner, repo } = args;
  const ref = args.ref || 'main';

  try {
    const octokit = githubClient(ctx.token);

    // 1. El repo debe existir y ser público.
    const { data: repoData } = await getRepo(octokit, owner, repo);
    if (repoData.private) {
      throw new ValidationError(
        `El repositorio ${owner}/${repo} es privado.`,
        'Solo se soportan repos públicos para builds ilimitados y gratuitos. Hazlo público en Settings → General → Danger Zone → Change visibility.'
      );
    }
    if (repoData.archived) {
      throw new ValidationError(
        `El repositorio ${owner}/${repo} está archivado y no acepta workflows.`,
        'Desarchívalo en Settings → General → Danger Zone → Unarchive this repository.'
      );
    }
    if (repoData.disabled) {
      throw new ValidationError(`El repositorio ${owner}/${repo} está deshabilitado en GitHub.`, 'Reactívalo o usa otro repo.');
    }

    const defaultBranch = repoData.default_branch || 'main';

    // 2. Tipo de proyecto: explícito o detectado.
    let projectType = args.projectType;
    let evidence = [];
    if (!projectType) {
      const detection = await detectProjectTypeDetailed(octokit, owner, repo, ref);
      projectType = detection.projectType;
      evidence = detection.evidence;
    }
    log.info('Preparando build', { owner, repo, ref, projectType });

    // 3. Workflow presente (se inyecta si falta).
    const { injected } = await ensureWorkflow(octokit, { owner, repo, defaultBranch });

    // 4. Baseline de runs y dispatch.
    const baseline = await listWorkflowRuns(octokit, { owner, repo, workflowId: WORKFLOW_ID });
    const knownRunIds = new Set(baseline.map((run) => run.id));
    try {
      await dispatchWorkflow(octokit, {
        owner,
        repo,
        workflowId: WORKFLOW_ID,
        ref,
        inputs: { project_type: projectType },
      });
    } catch (error) {
      if (error?.status === 422) {
        throw new WorkflowError(
          `GitHub rechazó el dispatch en ${owner}/${repo}@${ref} (HTTP 422).`,
          'Comprueba que la ref exista, que el workflow tenga "workflow_dispatch" con el input "project_type" y que Actions esté habilitado en el repo.',
          { owner, repo, ref }
        );
      }
      throw error;
    }

    // 5. Espera breve y recupera el run (por IDs nuevos, no por fecha).
    await sleep(3000);
    const run = await waitForNewRun(octokit, { owner, repo, ref, knownRunIds });

    return {
      ok: true,
      runId: run.runId,
      projectType,
      evidence,
      workflowInjected: injected,
      status: run.status || 'queued',
      htmlUrl: run.htmlUrl,
      owner,
      repo,
      ref,
    };
  } catch (error) {
    log.error('exe_trigger_build falló', { owner, repo, code: error?.code, message: error?.message });
    throw error;
  }
}

export default { name: 'exe_trigger_build', inputSchema, handler };
