# antigem-exe-builder

MCP para **AntiGem** que compila repositorios públicos de GitHub a archivos `.exe` de Windows usando **GitHub Actions gratuitos** y descarga el ejecutable al teléfono.

- No compila en el teléfono: orquesta GitHub Actions.
- Sin tarjetas, sin servicios de pago, sin secrets en el repo.
- Repos públicos → minutos de Actions gratuitos e ilimitados.
- Soporta **C++**, **Python**, **Rust**, **Go** y **Node.js**.

[Leer el README en Inglés](../README.md)

## Cómo funciona

```
AntiGem (MCP) ──► GitHub API ──► GitHub Actions (windows-latest) ──► artifact windows-exe
       ▲                                                                   │
       └──────────────── descarga y guarda el .exe en el teléfono ◄────────┘
```

1. El MCP verifica que el repo sea público y detecta el tipo de proyecto.
2. Si falta `.github/workflows/build-exe.yml`, lo inyecta con un commit.
3. Dispara `workflow_dispatch` con el input `project_type`.
4. Espera a que el build termine.
5. Descarga el artifact `windows-exe`, extrae el `.exe` y lo guarda en `savePath`.

## Requisitos

| Requisito | Detalle |
| --- | --- |
| AntiGem | Versión con soporte de MCP por stdio |
| Node.js | ≥ 18 (incluido en AntiGem) |
| PAT de GitHub | Scopes `repo` + `workflow` (o fine-grained con Actions y Contents: read/write) |
| Repo público | Los builds gratuitos ilimitados son para repos públicos |
| Acceso de push al repo | Solo si falta el workflow y el MCP debe inyectarlo |

## Instalación

### Desde GitHub (AntiGem)

1. Abre AntiGem → **Ajustes → Extensiones/MCP**.
2. Añade un MCP desde repositorio con la URL:

   ```
   https://github.com/Yandrox/antigem-exe-builder
   ```

3. AntiGem descargará el repo, ejecutará `npm install` y arrancará `node server/index.js`.
4. En la configuración del MCP, rellena:
   - **githubToken** (obligatorio, secreto): tu PAT.
   - **defaultTimeoutMs** (opcional): `1800000` por defecto.
5. Reinicia el MCP y comprueba que aparecen las 4 herramientas.

### Instalación manual (desarrollo)

```bash
git clone https://github.com/Yandrox/antigem-exe-builder.git
cd antigem-exe-builder
npm install
export GITHUB_TOKEN=ghp_tu_token
npm start        # logs por stderr, protocolo MCP por stdout
```

## Generar el PAT paso a paso

1. Entra en <https://github.com/settings/tokens>.
2. **Generate new token → Generate new token (classic)**.
3. Nombre: `antigem-exe-builder`.
4. Expiración: la que prefieras (30–90 días).
5. Marca los scopes:
   - ✅ `repo` (leer repos, hacer commit del workflow, descargar artifacts)
   - ✅ `workflow` (disparar `workflow_dispatch`)
6. **Generate token** y copia el valor (`ghp_…`): solo se muestra una vez.
7. Pégalo en AntiGem como `githubToken`. El MCP lo enmascara en los logs como `ghp_***`.

> Si usas *fine-grained tokens*: selecciona el repo y, en permisos, pon **Actions: Read and write**, **Contents: Read and write** y **Metadata: Read**.

## Uso

```
Usuario: "compila https://github.com/Yandrox/mi-script a un .exe y guárdalo en Descargas"
Agente:  exe_build_all({ owner: "Yandrox", repo: "mi-script", savePath: "/sdcard/Download/mi-script.exe" })
```

Como un build de Windows tarda más que el timeout típico de un cliente MCP (60 s), cada herramienta trabaja en tramos de ~50 s y devuelve `pending: true` con un `nextCall`. El agente repite la llamada con el `runId` hasta que `stage` sea `completed`:

```json
{
  "ok": true,
  "pending": true,
  "stage": "building",
  "runId": 1234567890,
  "status": "in_progress",
  "htmlUrl": "https://github.com/Yandrox/mi-script/actions/runs/1234567890",
  "nextCall": { "name": "exe_build_all", "arguments": { "...": "...", "runId": 1234567890 } }
}
```

Respuesta final correcta:

```json
{
  "ok": true,
  "stage": "completed",
  "runId": 1234567890,
  "projectType": "python",
  "conclusion": "success",
  "elapsedSeconds": 74,
  "htmlUrl": "https://github.com/Yandrox/mi-script/actions/runs/1234567890",
  "savedPath": "/sdcard/Download/mi-script.exe",
  "sizeBytes": 8343552
}
```

## Herramientas

| Herramienta | Cuándo usarla | Entrada |
| --- | --- | --- |
| `exe_build_all` | **Recomendado.** Todo en uno | `owner`, `repo`, `savePath`, `ref?`, `timeoutMs?`, `projectType?`, `runId?` (continuar) |
| `exe_trigger_build` | Solo disparar y obtener `runId` | `owner`, `repo`, `ref?`, `projectType?` |
| `exe_check_build` | Consultar o esperar un run | `owner`, `repo`, `runId`, `waitForCompletion?`, `timeoutMs?` |
| `exe_download` | Descargar un run ya exitoso | `owner`, `repo`, `runId`, `savePath` |

### Tipos de proyecto detectados

| Tipo | Marcadores | Compilación |
| --- | --- | --- |
| `python` | `pyproject.toml`, `requirements.txt`, `setup.py`, `*.py` | PyInstaller `--onefile` |
| `cpp` | `CMakeLists.txt`, `Makefile`, `*.cpp`, `*.c` | CMake/Make o `g++ -static` (MinGW) |
| `rust` | `Cargo.toml` | `cargo build --release` |
| `go` | `go.mod` | `go build` (`CGO_ENABLED=0`) |
| `node` | `package.json` | `npx pkg` (node18-win-x64) |

## Errores y solución

| Código | Causa | Solución |
| --- | --- | --- |
| `GITHUB_AUTH` | PAT inválido o sin scopes | Regenerar con `repo` + `workflow` |
| `GITHUB_NOT_FOUND` | Repo/ref inexistente o sin acceso | Revisar `owner/repo` y la rama |
| `VALIDATION_ERROR` | Repo privado, `savePath` inseguro, tipo no detectado | Hacer público el repo, usar `/sdcard/...`, pasar `projectType` |
| `BUILD_TIMEOUT` | El build no terminó | Subir `timeoutMs` y repetir `exe_check_build` |
| `WORKFLOW_ERROR` | Build fallido o dispatch rechazado | Abrir `htmlUrl` y corregir el step |
| `ARTIFACT_MISSING` | No hay `.exe` o expiró | Revisar `htmlUrl`; recompilar |
| `GITHUB_REQUEST` | Red/5xx/rate limit | Reintentar más tarde |
| `TEMPLATE_MISSING` | Instalación incompleta | Reinstalar el MCP |

## Seguridad

- El PAT nunca se registra: se enmascara (`ghp_***`).
- `savePath` se valida contra path traversal (`..`) y solo permite `/storage`, `/sdcard`, `/data/data`, `/data/user/0` o el cwd.
- Los ZIP de artifacts se extraen en memoria y se escribe **solo** el `.exe` elegido, con nombre saneado (protección zip-slip).
- El workflow no usa secrets ni credenciales.
- Todas las llamadas a GitHub reintentan con backoff exponencial (máx. 3) solo en errores retryables.

## Estructura

```
antigem-exe-builder/
├── manifest.json
├── package.json
├── .gitignore
├── LICENSE
├── README.md
├── docs/
│   └── README.es.md
├── server/
│   ├── index.js
│   ├── lib/
│   │   ├── github.js
│   │   ├── detect.js
│   │   ├── artifacts.js
│   │   ├── errors.js
│   │   └── logger.js
│   └── tools/
│       ├── triggerBuild.js
│       ├── checkBuild.js
│       ├── downloadExe.js
│       └── buildAll.js
├── templates/
│   └── build-exe.yml
├── skills/
│   └── build-exe.md
└── tests/
    └── smoke.md
```

## Licencia

GNU Affero General Public License v3.0 or later — ver [LICENSE](LICENSE).