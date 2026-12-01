/**
 * detect.js
 * Detección del tipo de proyecto de un repositorio inspeccionando su árbol.
 *
 * Tipos soportados: cpp, python, rust, go, node, unknown.
 */

import { ValidationError } from './errors.js';
import { getTree, getDefaultBranch } from './github.js';
import { createLogger } from './logger.js';

const log = createLogger('detect');

/** Marcadores por tipo, en orden de prioridad (gana el primero que aparezca). */
const RULES = [
  {
    type: 'python',
    files: ['pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg', 'Pipfile'],
    ext: ['.py'],
  },
  { type: 'rust', files: ['Cargo.toml'], ext: ['.rs'] },
  { type: 'go', files: ['go.mod'], ext: ['.go'] },
  { type: 'node', files: ['package.json'], ext: [] },
  {
    type: 'cpp',
    files: ['CMakeLists.txt', 'Makefile', 'makefile', 'meson.build'],
    ext: ['.cpp', '.cc', '.cxx', '.c', '.hpp', '.h'],
  },
];

/** Archivos que no deben contar como código fuente real. */
const IGNORED_DIRS = ['node_modules/', 'vendor/', 'target/', 'dist/', 'build/', '.git/'];

/**
 * Comprueba si una ruta del árbol coincide con un marcador de la raíz
 * (o de un subdirectorio de primer nivel, p. ej. "app/requirements.txt").
 *
 * @param {string} filePath Ruta del archivo.
 * @param {string} marker Nombre del marcador.
 */
function matchesMarker(filePath, marker) {
  if (filePath === marker) return true;
  // Solo se acepta un nivel de anidamiento para no confundir dependencias.
  const parts = filePath.split('/');
  if (parts.length === 2 && parts[1] === marker) return true;
  return false;
}

/**
 * Comprueba si una ruta es código fuente con una extensión dada, evitando
 * directorios de dependencias/build.
 *
 * @param {string} filePath Ruta del archivo.
 * @param {string[]} extensions Extensiones aceptadas (con punto).
 */
function hasSourceExtension(filePath, extensions) {
  if (IGNORED_DIRS.some((dir) => filePath.includes(dir))) return false;
  return extensions.some((ext) => filePath.toLowerCase().endsWith(ext));
}

/**
 * Detecta el tipo de proyecto con evidencia (archivos que lo delataron).
 *
 * @param {import('@octokit/rest').Octokit} octokit Cliente de GitHub.
 * @param {string} owner Dueño del repo.
 * @param {string} repo Nombre del repo.
 * @param {string} [ref] Rama o SHA; si se omite se usa la rama por defecto.
 * @returns {Promise<{projectType: string, evidence: string[], ref: string}>}
 */
export async function detectProjectTypeDetailed(octokit, owner, repo, ref) {
  try {
    const branch = ref || (await getDefaultBranch(octokit, owner, repo));
    log.debug('Inspeccionando árbol', { owner, repo, ref: branch });

    let tree;
    try {
      tree = await getTree(octokit, owner, repo, branch);
    } catch (error) {
      if (error?.code === 'GITHUB_NOT_FOUND') {
        throw new ValidationError(
          `No se pudo leer el árbol de ${owner}/${repo} en la ref "${branch}".`,
          'Verifica que la rama/ref exista y que el repositorio no esté vacío.'
        );
      }
      throw error;
    }

    if (!tree || tree.length === 0) {
      throw new ValidationError(
        `El repositorio ${owner}/${repo} está vacío o la ref "${branch}" no tiene archivos.`,
        'Sube el código del proyecto a la rama indicada antes de compilar.'
      );
    }

    const files = tree.filter((item) => item.type === 'blob').map((item) => item.path);

    for (const rule of RULES) {
      const evidence = [];
      for (const marker of rule.files) {
        if (files.some((path) => matchesMarker(path, marker))) evidence.push(marker);
      }
      if (evidence.length > 0) {
        log.info('Tipo de proyecto detectado', { owner, repo, projectType: rule.type, evidence });
        return { projectType: rule.type, evidence, ref: branch };
      }
    }

    // Segundo paso: repos sin archivo de configuración pero con código fuente.
    for (const rule of RULES) {
      if (rule.ext.length === 0) continue;
      const evidence = files.filter((path) => hasSourceExtension(path, rule.ext)).slice(0, 5);
      if (evidence.length > 0) {
        log.info('Tipo detectado por extensión de código', { owner, repo, projectType: rule.type, evidence });
        return { projectType: rule.type, evidence, ref: branch };
      }
    }

    throw new ValidationError(
      `No se pudo detectar el tipo de proyecto en ${owner}/${repo}@${branch}. Archivos encontrados: ${files
        .slice(0, 10)
        .join(', ')}${files.length > 10 ? '…' : ''}`,
      'Añade pyproject.toml/requirements.txt (Python), Cargo.toml (Rust), go.mod (Go), package.json (Node) o CMakeLists.txt (C++), o pasa projectType explícitamente.'
    );
  } catch (error) {
    log.error('Error detectando el tipo de proyecto', { owner, repo, message: error?.message, code: error?.code });
    throw error;
  }
}

/**
 * Detecta el tipo de proyecto y devuelve solo el identificador.
 *
 * @param {import('@octokit/rest').Octokit} octokit Cliente de GitHub.
 * @param {string} owner Dueño del repo.
 * @param {string} repo Nombre del repo.
 * @param {string} [ref] Rama o SHA.
 * @returns {Promise<'cpp'|'python'|'rust'|'go'|'node'>}
 */
export async function detectProjectType(octokit, owner, repo, ref) {
  const { projectType } = await detectProjectTypeDetailed(octokit, owner, repo, ref);
  return projectType;
}

export default detectProjectType;
