#!/usr/bin/env node
/**
 * index.js
 * Punto de entrada del MCP antigem-exe-builder.
 *
 * Expone 4 tools por stdio (JSON-RPC) y escribe todos los logs por stderr.
 * La compilación real ocurre en GitHub Actions: aquí solo se orquesta.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import triggerBuild from './tools/triggerBuild.js';
import checkBuild from './tools/checkBuild.js';
import downloadExe from './tools/downloadExe.js';
import buildAll from './tools/buildAll.js';
import { MCPError, ValidationError, normalizeError } from './lib/errors.js';
import { createLogger, maskSecret } from './lib/logger.js';

const log = createLogger('server');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.HOME || '';

/** Versión real desde package.json (con fallback si no se puede leer). */
function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'));
    return pkg.version || '1.0.0';
  } catch {
    return '1.0.0';
  }
}
const VERSION = readVersion();

/* ───────────────────────────── Configuración ───────────────────────────── */

/**
 * Carga la configuración desde, por orden de prioridad:
 *  1. Variables de entorno (las inyecta AntiGem al instalar el MCP).
 *  2. ~/.antigem-exe-builder/config.json (útil para pruebas locales).
 *
 * @returns {{token: string, defaultTimeoutMs: number, source: string}}
 */
function loadConfig() {
  const envToken = process.env.GITHUB_TOKEN || process.env.GITHUB_PAT || process.env.GH_TOKEN || '';
  const envTimeout = Number(process.env.DEFAULT_TIMEOUT_MS);

  let fileConfig = {};
  const configPath = path.join(HOME, '.antigem-exe-builder', 'config.json');
  try {
    fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    // Sin archivo de configuración: se usan solo variables de entorno.
  }

  const token = envToken || fileConfig.githubToken || '';
  const timeoutCandidate = Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : Number(fileConfig.defaultTimeoutMs);
  const defaultTimeoutMs =
    Number.isFinite(timeoutCandidate) && timeoutCandidate >= 60000 && timeoutCandidate <= 7200000 ? timeoutCandidate : 1800000;

  return { token: String(token), defaultTimeoutMs, source: envToken ? 'env' : fileConfig.githubToken ? 'file' : 'none' };
}

/** Contexto que reciben los tools. */
let ctx = { token: '', defaultTimeoutMs: 1800000 };

/**
 * Devuelve el contexto validando que haya token.
 * Se valida en cada llamada para que el agente reciba un error claro.
 */
function getContext() {
  if (!ctx.token) {
    throw new ValidationError(
      'No hay token de GitHub configurado para antigem-exe-builder.',
      'Configura el PAT en AntiGem (config.githubToken) o exporta GITHUB_TOKEN con scopes "repo" y "workflow". Luego reinicia el MCP.',
      { configSource: ctx.source }
    );
  }
  return ctx;
}

/* ───────────────────────────── Registro de tools ───────────────────────────── */

const TOOLS = [buildAll, triggerBuild, checkBuild, downloadExe];

/** Metadata pública de cada tool para "tools/list". */
const toolDescriptors = TOOLS.map((tool) => ({
  name: tool.name,
  description: describeTool(tool.name),
  inputSchema: tool.inputSchema,
}));

/** Descripciones enriquecidas (el agente las ve en tools/list). */
function describeTool(name) {
  switch (name) {
    case 'exe_build_all':
      return 'RECOMENDADO. Compila un repo público a .exe con GitHub Actions, espera y descarga el ejecutable. Si el build sigue en marcha devuelve { pending: true, runId }: vuelve a llamarlo con ese runId para continuar (no lo relances).';
    case 'exe_trigger_build':
      return 'Dispara solo la compilación de un repo público (detecta o recibe el tipo de proyecto, inyecta el workflow si falta) y devuelve el runId. Usa exe_build_all salvo que necesites control fino.';
    case 'exe_check_build':
      return 'Consulta el estado de un run y, opcionalmente, espera hasta 55 s por tramo. Si sigue en marcha devuelve pending=true con el mismo runId para volver a consultar. Devuelve status, conclusion, htmlUrl y elapsedSeconds.';
    case 'exe_download':
      return 'Descarga el artifact de un run ya completado con éxito y guarda el .exe en savePath (/sdcard, /storage o /data/data).';
    default:
      return '';
  }
}

/* ───────────────────────────── Servidor MCP ───────────────────────────── */

const server = new Server(
  { name: 'antigem-exe-builder', version: VERSION },
  { capabilities: { tools: {} } }
);

/** tools/list */
server.setRequestHandler(ListToolsRequestSchema, async () => {
  log.debug('tools/list solicitado', { count: toolDescriptors.length });
  return { tools: toolDescriptors };
});

/** tools/call */
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request?.params?.name;
  const args = request?.params?.arguments ?? {};
  const started = Date.now();

  log.info(`tools/call ${name}`, { args: Object.keys(args) });

  try {
    const tool = TOOLS.find((candidate) => candidate.name === name);
    if (!tool) {
      throw new ValidationError(
        `Tool desconocido: "${name}".`,
        `Tools disponibles: ${TOOLS.map((t) => t.name).join(', ')}.`
      );
    }

    const result = await tool.handler(args, getContext());
    const elapsedMs = Date.now() - started;
    log.info(`tools/call ${name} completado`, { elapsedMs });

    return {
      content: [{ type: 'text', text: JSON.stringify({ ...result, elapsedMs }, null, 2) }],
      isError: false,
    };
  } catch (error) {
    const normalized = error instanceof MCPError ? error : normalizeError(error, { context: name });
    const payload = normalized.toJSON();
    const elapsedMs = Date.now() - started;

    // Nunca se exponen stack traces al agente: solo code + message + hint.
    log.error(`tools/call ${name} falló`, {
      code: payload.error,
      message: payload.message,
      elapsedMs,
      details: payload.details,
    });

    return {
      content: [{ type: 'text', text: JSON.stringify({ ...payload, elapsedMs }, null, 2) }],
      isError: true,
    };
  }
});

/* ───────────────────────────── Arranque ───────────────────────────── */

async function main() {
  const config = loadConfig();
  ctx = config;
  log.info('Configuración cargada', {
    token: maskSecret(config.token) || '(sin token)',
    source: config.source,
    defaultTimeoutMs: config.defaultTimeoutMs,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Mensaje exigido por la especificación del proyecto (siempre a stderr).
  process.stderr.write(`antigem-exe-builder v${VERSION} iniciado\n`);
  log.info('Servidor MCP escuchando por stdio', { tools: toolDescriptors.map((t) => t.name) });
}

/** Apagado limpio. */
async function shutdown(signal) {
  log.info(`Recibida señal ${signal}, cerrando…`);
  try {
    await server.close();
  } catch (error) {
    log.warn('Error cerrando el servidor', { message: error?.message });
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (error) => {
  log.error('Excepción no capturada', { message: error?.message, code: error?.code });
});
process.on('unhandledRejection', (reason) => {
  log.error('Promesa rechazada sin manejar', { message: reason instanceof Error ? reason.message : String(reason) });
});

main().catch((error) => {
  log.error('No se pudo iniciar el servidor', { message: error?.message, code: error?.code });
  process.exit(1);
});
