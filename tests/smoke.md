# Smoke tests — antigem-exe-builder

Pruebas manuales mínimas para validar el MCP antes de publicarlo o después de cambiar código.

## 0. Preparación

### Repo de ejemplo

Crea un repo **público** con un script Python sencillo (`hello.py`):

```python
# hello.py
print("Hola desde el .exe generado por antigem-exe-builder")
input("Pulsa Enter para salir...")
```

Y opcionalmente:

```
requirements.txt   # vacío o con dependencias
```

No hace falta añadir el workflow: el MCP inyecta `.github/workflows/build-exe.yml` si falta.

### Variables de entorno

```bash
export GITHUB_TOKEN=ghp_tu_pat_con_repo_y_workflow
export LOG_LEVEL=debug        # opcional, para ver todo el detalle
```

### Comprobaciones previas

```bash
node --version                 # >= 18
npm install
npm run check                  # node --check de todos los módulos
```

---

## 1. Arranque del servidor (stdio)

El MCP habla JSON-RPC por **stdout**; los logs van por **stderr**. Para probar a mano:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke","version":"1.0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
| GITHUB_TOKEN=ghp_xxx node server/index.js 2>/tmp/mcp.log
```

**Esperado**

- En stdout: respuesta `initialize` con `serverInfo.name = "antigem-exe-builder"` y respuesta `tools/list` con 4 tools:
  `exe_build_all`, `exe_trigger_build`, `exe_check_build`, `exe_download`.
- En stderr (`cat /tmp/mcp.log`): `antigem-exe-builder v1.0.0 iniciado` y logs `[ISO] [INFO] …`.
- El token no aparece nunca completo.

---

## 2. Verificar cada tool

Estas son las llamadas que hace el agente. Puedes reproducirlas con el cliente MCP de `@modelcontextprotocol/sdk` o directamente desde AntiGem.

### 2.1 `exe_trigger_build`

```json
{
  "name": "exe_trigger_build",
  "arguments": { "owner": "Yandrox", "repo": "mi-repo-ejemplo", "ref": "main" }
}
```

**Esperado**

```json
{
  "ok": true,
  "runId": 1234567890,
  "projectType": "python",
  "workflowInjected": true,
  "status": "queued",
  "htmlUrl": "https://github.com/…/actions/runs/1234567890"
}
```

Verifica en GitHub que se creó `.github/workflows/build-exe.yml` (si faltaba) y que el run está en cola.

### 2.2 `exe_check_build` (sin esperar)

```json
{
  "name": "exe_check_build",
  "arguments": { "owner": "Yandrox", "repo": "mi-repo-ejemplo", "runId": 1234567890 }
}
```

**Esperado:** `status` (`queued` / `in_progress` / `completed`), `conclusion` (`null` o `success`), `htmlUrl`, `elapsedSeconds`.

### 2.3 `exe_check_build` (esperando)

```json
{
  "name": "exe_check_build",
  "arguments": {
    "owner": "Yandrox",
    "repo": "mi-repo-ejemplo",
    "runId": 1234567890,
    "waitForCompletion": true,
    "timeoutMs": 1800000
  }
}
```

**Esperado:** devuelve cuando `status = completed` y `conclusion = success`, o lanza `BUILD_TIMEOUT` con `htmlUrl` (nunca un stack trace).

### 2.4 `exe_download`

```json
{
  "name": "exe_download",
  "arguments": {
    "owner": "Yandrox",
    "repo": "mi-repo-ejemplo",
    "runId": 1234567890,
    "savePath": "/sdcard/Download/hello.exe"
  }
}
```

**Esperado**

```json
{ "ok": true, "savedPath": "/sdcard/Download/hello.exe", "sizeBytes": 8000000, "exeName": "hello.exe" }
```

Comprueba en el teléfono:

```bash
ls -lh /sdcard/Download/hello.exe
file /sdcard/Download/hello.exe       # PE32+ executable (console) x86-64, for MS Windows
```

### 2.5 `exe_build_all` (flujo recomendado)

```json
{
  "name": "exe_build_all",
  "arguments": {
    "owner": "Yandrox",
    "repo": "mi-repo-ejemplo",
    "savePath": "/sdcard/Download/hello.exe",
    "timeoutMs": 1800000
  }
}
```

**Esperado:** `ok: true`, `stage: "completed"`, `projectType`, `conclusion: "success"`, `savedPath`, `sizeBytes`, `elapsedSeconds`.

> **Importante:** si devuelve `pending: true` (lo normal, un build tarda más que los 60 s del cliente MCP), repite la llamada con los argumentos de `nextCall` (incluyen `runId`) hasta `stage: "completed"`. Nunca relances el build.

---

## 3. Casos de error (deben devolver `isError: true` con `{ error, message, hint }`)

| Caso | Llamada | `error` esperado |
| --- | --- | --- |
| Repo privado | `exe_build_all` con un repo privado | `VALIDATION_ERROR` |
| Repo inexistente | `owner: "Yandrox", repo: "no-existe-xyz"` | `GITHUB_NOT_FOUND` |
| PAT inválido | `GITHUB_TOKEN=ghp_invalido` | `GITHUB_AUTH` |
| Path traversal | `savePath: "/sdcard/../etc/x.exe"` | `VALIDATION_ERROR` |
| Ruta no permitida | `savePath: "/etc/x.exe"` | `VALIDATION_ERROR` |
| Ref inexistente | `ref: "rama-que-no-existe"` | `WORKFLOW_ERROR` (422) |
| Timeout corto | `timeoutMs: 60000` en un build lento | `BUILD_TIMEOUT` + `htmlUrl` |
| Tool inexistente | `"name": "exe_foo"` | `VALIDATION_ERROR` |
| Run sin artifacts | `exe_download` sobre un run fallido | `WORKFLOW_ERROR` o `ARTIFACT_MISSING` |

Ninguna respuesta debe contener stack traces ni el PAT.

---

## 4. Verificar el workflow inyectado

En GitHub → repo → **Actions → Build Windows EXE → Run workflow**:

1. `project_type = python` → debe generar `windows-exe` con `hello.exe`.
2. Repite con un repo C++, Rust, Go y Node si los tienes:
   - `cpp` (con `main.cpp`) → `g++ -static`
   - `rust` (`Cargo.toml`) → `cargo build --release`
   - `go` (`go.mod`) → `CGO_ENABLED=0 go build`
   - `node` (`package.json`) → `npx pkg`
3. El artifact debe llamarse exactamente `windows-exe` y contener `*.exe`.

---

## 5. Checklist final

- [ ] `npm run check` pasa sin errores de sintaxis.
- [ ] `tools/list` devuelve exactamente 4 tools con `inputSchema` válido.
- [ ] `initialize` responde con `serverInfo.name = antigem-exe-builder`.
- [ ] Los logs van a stderr y `stdout` solo contiene JSON-RPC.
- [ ] El PAT se enmascara (`ghp_***`) en los logs.
- [ ] Repo privado → `VALIDATION_ERROR` con hint claro.
- [ ] Workflow inyectado cuando faltaba.
- [ ] `exe_build_all` completa las 3 etapas y guarda el `.exe`.
- [ ] El archivo guardado existe y es un PE de Windows (`file`).
- [ ] `savePath` con `..` o fuera de `/sdcard|/storage|/data/data` se rechaza.
- [ ] Un run fallido devuelve `htmlUrl` y ningún stack trace.
- [ ] Timeout devuelve `BUILD_TIMEOUT` (y no se relanza el build).
- [ ] `README.md`, `manifest.json` y `skills/build-exe.md` están presentes en el repo público.
