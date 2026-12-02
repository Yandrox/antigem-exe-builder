---
name: build-exe
description: Compila un repositorio público de GitHub a un .exe de Windows usando GitHub Actions gratuitos y lo descarga al teléfono. Úsala cuando el usuario pida un ejecutable de Windows a partir de código fuente en GitHub.
---

# build-exe

## Cuándo usar esta skill

Usa esta skill cuando el usuario:

- Pide "compila este repo a .exe", "quiero un .exe de Windows" o "genera el ejecutable".
- Tiene código en un repositorio **público** de GitHub (C++, Python, Rust, Go o Node.js) y quiere el binario de Windows.
- Quiere descargar el .exe directamente al teléfono.

**No la uses** si el repo es privado (los builds ilimitados requieren repos públicos), si ya existe un .exe publicado en Releases, o si el usuario quiere un ejecutable de Linux/Android.

## Pre-requisitos

1. **PAT de GitHub** con scopes `repo` y `workflow`, configurado en AntiGem como `config.githubToken` de este MCP.
   - Créalo en <https://github.com/settings/tokens> → Generate new token (classic) → marca `repo` y `workflow`.
   - Fine-grained tokens también sirven si dan acceso al repo con permiso *Actions: read and write* y *Contents: read and write*.
2. **Repositorio público**. El MCP lo verifica y falla con un hint si es privado.
3. **Actions habilitado** en el repo (lo está por defecto en repos públicos).
4. El PAT debe poder hacer *push* al repo si falta el workflow, porque el MCP lo inyecta con un commit. Si no puede, añade `.github/workflows/build-exe.yml` a mano (contenido en `templates/build-exe.yml`).

## Flujo recomendado

```
exe_build_all({ owner, repo, ref?, savePath, timeoutMs? })
```

Es el tool por defecto: dispara el build, espera y descarga el .exe.

1. Pide al usuario solo lo imprescindible: `owner/repo` y dónde guardar (`savePath`, por ejemplo `/sdcard/Download/app.exe`).
2. Llama a `exe_build_all`.
3. **Si la respuesta trae `pending: true`**, no es un error: el build o la descarga siguen en marcha. Vuelve a llamar al **mismo tool con los argumentos de `nextCall`** (incluye `runId`) hasta recibir `stage: "completed"`.
   - Cada llamada MCP se limita a ~50 s para no chocar con el timeout del cliente; un build de Windows suele necesitar 2–4 llamadas.
   - **Nunca relances el build** en este punto: reutiliza el `runId`.
4. Si responde `ok: true` y `stage: "completed"`, muestra `savedPath`, `sizeBytes`, `runId` y `htmlUrl`.
5. Si responde `isError: true`, lee `error`, `hint` y `details.stage` y actúa según la tabla de abajo.

Estados posibles de `stage`:

| `stage` | Significado | Acción |
| --- | --- | --- |
| `building` | Compilando (o en cola) | Repetir la llamada con `nextCall` |
| `downloading` | Descargando el artifact (`percent`) | Repetir la llamada con `nextCall` |
| `completed` | .exe guardado | Mostrar resultado al usuario |

### ¿Cuándo usar los tools individuales?

Solo si se necesita control fino:

| Situación | Secuencia |
| --- | --- |
| El usuario quiere ver el progreso | `exe_trigger_build` → `exe_check_build` (sin esperar) → repetir check |
| El build tardó más que el timeout | `exe_check_build({ runId, waitForCompletion: true, timeoutMs })` (no relanzar) |
| El .exe ya existe y solo falta descargarlo | `exe_download({ runId, savePath })` |
| Otro runner ya hizo el build | `exe_download` con el `runId` existente |

> `exe_check_build` con `waitForCompletion: true` espera como máximo ~55 s por llamada y devuelve `pending: true` si sigue en marcha: repite con el mismo `runId`.

## Parámetros

### `exe_build_all`

| Campo | Tipo | Obligatorio | Notas |
| --- | --- | --- | --- |
| `owner` | string | sí | Usuario u organización (`^[a-zA-Z0-9._-]+$`, 1–100) |
| `repo` | string | sí | Nombre del repo público |
| `ref` | string | no | Rama/tag/SHA; por defecto `main` |
| `savePath` | string | sí | `/sdcard/...`, `/storage/...` o `/data/data/...`; se rechaza `..` |
| `timeoutMs` | number | no | 60000–7200000; por defecto 1800000 (30 min) |
| `projectType` | enum | no | `cpp`, `python`, `rust`, `go`, `node`; si falta se detecta |
| `runId` | integer | no | Continuar un build ya lanzado (lo devuelve una respuesta `pending`) |

### `exe_trigger_build`

| Campo | Tipo | Obligatorio | Notas |
| --- | --- | --- | --- |
| `owner` | string | sí | |
| `repo` | string | sí | |
| `ref` | string | no | Por defecto `main` |
| `projectType` | enum | no | Fuerza el tipo si la detección falla |

### `exe_check_build`

| Campo | Tipo | Obligatorio | Notas |
| --- | --- | --- | --- |
| `owner` | string | sí | |
| `repo` | string | sí | |
| `runId` | integer | sí | El que devuelve `exe_trigger_build` |
| `waitForCompletion` | boolean | no | Por defecto `false` |
| `timeoutMs` | number | no | Solo aplica si espera |

### `exe_download`

| Campo | Tipo | Obligatorio | Notas |
| --- | --- | --- | --- |
| `owner` | string | sí | |
| `repo` | string | sí | |
| `runId` | integer | sí | Build ya completado con `success` |
| `savePath` | string | sí | Ruta final o directorio |

## Errores comunes → acción sugerida

| `error` | Significado | Qué hacer |
| --- | --- | --- |
| `GITHUB_AUTH` | PAT inválido, expirado o sin scopes | Regenerar el PAT con `repo` + `workflow` y actualizarlo en AntiGem. |
| `GITHUB_NOT_FOUND` | Repo/ref/run inexistente o sin acceso | Verificar `owner/repo`, que la rama exista y que el PAT tenga acceso. |
| `VALIDATION_ERROR` (repo privado) | El repo no es público | Hacerlo público (Settings → General → Change visibility) o usar otro flujo. |
| `VALIDATION_ERROR` (savePath) | Ruta fuera de `/sdcard`, `/storage`, `/data/data` o con `..` | Usar p. ej. `/sdcard/Download/app.exe`. |
| `VALIDATION_ERROR` (tipo no detectado) | No hay marcadores de proyecto | Pasar `projectType` explícito o añadir el archivo de configuración. |
| `BUILD_TIMEOUT` | El build no terminó a tiempo | Subir `timeoutMs` y repetir `exe_check_build` (no relanzar) o abrir `htmlUrl`. |
| `WORKFLOW_ERROR` | `conclusion` distinta de `success` o 422 al disparar | Abrir `htmlUrl`, corregir el step que falló y reintentar. |
| `ARTIFACT_MISSING` | No hay .exe en los artifacts (o expiraron) | Revisar `htmlUrl`: el build falló antes del upload o no generó `dist/*.exe`. |
| `GITHUB_REQUEST` | Red caída, 5xx o rate limit tras reintentos | Reintentar en unos minutos; revisar la conexión. |
| `TEMPLATE_MISSING` | Instalación incompleta del MCP | Reinstalar `antigem-exe-builder` desde AntiGem. |

## Ejemplos de llamadas

**Todo en uno (recomendado):**

```json
{
  "name": "exe_build_all",
  "arguments": {
    "owner": "Yandrox",
    "repo": "mi-script-python",
    "savePath": "/sdcard/Download/mi-script.exe",
    "timeoutMs": 1800000
  }
}
```

**Compilar sin esperar y consultar después:**

```json
{ "name": "exe_trigger_build", "arguments": { "owner": "Yandrox", "repo": "mi-app-go", "ref": "main" } }
```

```json
{ "name": "exe_check_build", "arguments": { "owner": "Yandrox", "repo": "mi-app-go", "runId": 123456789, "waitForCompletion": true } }
```

**Descargar un build ya terminado:**

```json
{ "name": "exe_download", "arguments": { "owner": "Yandrox", "repo": "mi-app-go", "runId": 123456789, "savePath": "/sdcard/Download" } }
```

**Continuar un build o descarga pendiente (importante):**

Si `exe_build_all` responde `pending: true`, repite exactamente esto hasta que `stage` sea `completed`:

```json
{
  "name": "exe_build_all",
  "arguments": {
    "owner": "Yandrox",
    "repo": "mi-app-go",
    "savePath": "/sdcard/Download/mi-app.exe",
    "runId": 123456789
  }
}
```

## Buenas prácticas al responder al usuario

- Di siempre el `htmlUrl` del run: es la fuente de verdad si algo falla.
- Al terminar, muestra la ruta `savedPath` y el tamaño en MB.
- Recuerda que un .exe de Windows no se ejecuta en Android: se descarga para pasarlo a un PC (o abrirlo con Wine/Box64).
- Los artifacts caducan a los 7 días en este workflow; si expiró, vuelve a compilar.
