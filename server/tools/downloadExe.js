/**
 * downloadExe.js
 * Tool exe_download: descarga el artifact del run y guarda el .exe en el teléfono.
 */

import fs from 'node:fs/promises';
import { githubClient, getWorkflowRun, listRunArtifacts } from '../lib/github.js';
import { saveArtifact, listExeInZip, ensureArtifactZip, cleanupArtifactZip } from '../lib/artifacts.js';
import { ArtifactMissingError, WorkflowError, NAME_PATTERN, validateInput } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('tool:downloadExe');

export const inputSchema = {
  type: 'object',
  properties: {
    owner: { type: 'string', description: 'Dueño del repositorio.' },
    repo: { type: 'string', description: 'Nombre del repositorio.' },
    runId: { type: 'number', description: 'ID del workflow run ya completado con éxito.' },
    savePath: {
      type: 'string',
      description: 'Ruta de destino, por ejemplo /sdcard/Download/mi-app.exe o un directorio.',
    },
  },
  required: ['owner', 'repo', 'runId', 'savePath'],
};

const schema = {
  owner: { type: 'string', required: true, pattern: NAME_PATTERN, minLength: 1, maxLength: 100 },
  repo: { type: 'string', required: true, pattern: NAME_PATTERN, minLength: 1, maxLength: 100 },
  runId: { type: 'integer', required: true, min: 1 },
  savePath: {
    type: 'string',
    required: true,
    minLength: 1,
    maxLength: 500,
    hint: 'Ejemplo: /sdcard/Download/app.exe (debe quedar dentro de /sdcard, /storage o /data/data).',
  },
};

/**
 * Elige el artifact más adecuado: primero el llamado "windows-exe",
 * luego cualquiera que no esté expirado.
 *
 * @param {Array<object>} artifacts Lista de artifacts.
 */
function pickArtifact(artifacts) {
  const alive = artifacts.filter((artifact) => !artifact.expired);
  if (alive.length === 0) return null;
  return alive.find((artifact) => artifact.name === 'windows-exe') || alive[0];
}

/**
 * Descarga y guarda el .exe de un run.
 *
 * @param {object} rawArgs Argumentos del agente.
 * @param {{token: string}} ctx Contexto.
 */
export async function handler(rawArgs, ctx, budgetOverrideMs) {
  const args = validateInput(rawArgs, schema, 'exe_download');
  const { owner, repo, runId, savePath } = args;

  try {
    const octokit = githubClient(ctx.token);

    // 1. El build debe haber terminado con éxito.
    const run = await getWorkflowRun(octokit, { owner, repo, runId });
    if (run.status !== 'completed') {
      throw new WorkflowError(
        `El build ${owner}/${repo}#${runId} todavía está en estado "${run.status}".`,
        'Espera a que termine con exe_check_build (waitForCompletion=true) y luego descarga.',
        { owner, repo, runId, htmlUrl: run.html_url, status: run.status }
      );
    }
    if (run.conclusion !== 'success') {
      throw new WorkflowError(
        `El build ${owner}/${repo}#${runId} terminó con conclusión "${run.conclusion}", no se puede descargar el .exe.`,
        'Abre el htmlUrl del run, corrige el error y vuelve a compilar. Si el código compila pero no hay .exe, revisa la ruta "dist/*.exe" del workflow.',
        { owner, repo, runId, htmlUrl: run.html_url, conclusion: run.conclusion }
      );
    }

    // 2. Localizar el artifact.
    const artifacts = await listRunArtifacts(octokit, { owner, repo, runId });
    log.debug('Artifacts del run', { runId, count: artifacts.length });
    if (artifacts.length === 0) {
      throw new ArtifactMissingError(
        `El run ${runId} no tiene artifacts.`,
        'El workflow no llegó a subir el .exe. Abre el htmlUrl y revisa que exista el step "upload-artifact" con la ruta "dist/*.exe".',
        { owner, repo, runId, htmlUrl: run.html_url }
      );
    }

    const artifact = pickArtifact(artifacts);
    if (!artifact) {
      throw new ArtifactMissingError(
        `Todos los artifacts del run ${runId} han expirado.`,
        'Los artifacts caducan a los 90 días. Vuelve a lanzar el build con exe_build_all.',
        { owner, repo, runId, htmlUrl: run.html_url, artifacts: artifacts.map((a) => a.name) }
      );
    }

    // 3. Descargar por trozos (reanudable si la red o el cliente cortan).
    const rawBudget = Number(process.env.DOWNLOAD_BUDGET_MS);
    const envBudget = Number.isFinite(rawBudget) && rawBudget > 0 ? Math.min(Math.max(rawBudget, 5000), 50000) : 40000;
    const budgetMs = Math.min(envBudget, Math.max(5000, budgetOverrideMs ?? envBudget));
    const zipState = await ensureArtifactZip({ token: ctx.token, owner, repo, runId, artifactId: artifact.id }, budgetMs);

    if (!zipState.complete) {
      return {
        ok: true,
        pending: true,
        stage: 'downloading',
        owner,
        repo,
        runId,
        artifactName: artifact.name,
        receivedBytes: zipState.received,
        totalBytes: zipState.total,
        percent: zipState.percent,
        htmlUrl: run.html_url,
        savedPath: null,
        hint: `Descarga al ${zipState.percent}% (${zipState.received}/${zipState.total} bytes). Vuelve a llamar al mismo tool (exe_build_all o exe_download) con los mismos argumentos: continúa desde donde se quedó, no reinicia.`,
        nextCall: { name: 'exe_download', arguments: { owner, repo, runId, savePath } },
      };
    }

    const zipBuffer = await fs.readFile(zipState.path);
    const exeNames = listExeInZip(zipBuffer);
    if (exeNames.length === 0) {
      throw new ArtifactMissingError(
        `El artifact "${artifact.name}" (${artifact.size_in_bytes} bytes) no contiene ningún .exe.`,
        'Revisa el workflow: debe compilar el ejecutable en dist/ y subirlo. En Python con PyInstaller, usa --onefile y copia el resultado a dist/.',
        { owner, repo, runId, htmlUrl: run.html_url, artifact: artifact.name }
      );
    }

    const saved = await saveArtifact(zipBuffer, savePath);
    await cleanupArtifactZip(zipState.path);
    log.info('exe descargado', { owner, repo, runId, savedPath: saved.savedPath, sizeBytes: saved.sizeBytes });

    return {
      ok: true,
      savedPath: saved.savedPath,
      sizeBytes: saved.sizeBytes,
      exeName: saved.exeName,
      artifactName: artifact.name,
      runId,
      htmlUrl: run.html_url,
      owner,
      repo,
    };
  } catch (error) {
    log.error('exe_download falló', { owner, repo, runId, code: error?.code, message: error?.message });
    throw error;
  }
}

export default { name: 'exe_download', inputSchema, handler };
