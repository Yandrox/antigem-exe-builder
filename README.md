# antigem-exe-builder

MCP for **AntiGem** that compiles public GitHub repositories into Windows `.exe` files using **free GitHub Actions** and downloads the executable to the phone.

- It does not compile on the phone: it orchestrates GitHub Actions.
- No credit cards, no paid services, no secrets in the repo.
- Public repos → free and unlimited Actions minutes.
- Supports **C++**, **Python**, **Rust**, **Go**, and **Node.js**.

[Read the README in Spanish](./docs/README.es.md)

## How it works

```
AntiGem (MCP) ──► GitHub API ──► GitHub Actions (windows-latest) ──► artifact windows-exe
       ▲                                                                   │
       └──────────────── downloads and saves the .exe to the phone ◄───────┘
```

1. The MCP verifies that the repo is public and detects the project type.
2. If `.github/workflows/build-exe.yml` is missing, it injects it with a commit.
3. It triggers `workflow_dispatch` with the `project_type` input.
4. It waits for the build to finish.
5. It downloads the `windows-exe` artifact, extracts the `.exe`, and saves it to `savePath`.

## Requirements

| Requirement | Detail |
| --- | --- |
| AntiGem | Version with stdio MCP support |
| Node.js | ≥ 18 (bundled with AntiGem) |
| GitHub PAT | `repo` + `workflow` scopes (or fine-grained with Actions and Contents: read/write) |
| Public repo | Free unlimited builds are for public repos |
| Push access to the repo | Only if the workflow is missing and the MCP must inject it |

## Installation

### From GitHub (AntiGem)

1. Open AntiGem → **Settings → Extensions/MCP**.
2. Add an MCP from a repository with the URL:

   ```
   https://github.com/Yandrox/antigem-exe-builder
   ```

3. AntiGem will download the repo, run `npm install`, and start `node server/index.js`.
4. In the MCP settings, fill in:
   - **githubToken** (required, secret): your PAT.
   - **defaultTimeoutMs** (optional): `1800000` by default.
5. Restart the MCP and check that the 4 tools appear.

### Manual installation (development)

```bash
git clone https://github.com/Yandrox/antigem-exe-builder.git
cd antigem-exe-builder
npm install
export GITHUB_TOKEN=ghp_your_token
npm start        # logs to stderr, MCP protocol over stdout
```

## Generating the PAT step by step

1. Go to <https://github.com/settings/tokens>.
2. **Generate new token → Generate new token (classic)**.
3. Name: `antigem-exe-builder`.
4. Expiration: whichever you prefer (30–90 days).
5. Check the scopes:
   - ✅ `repo` (read repos, commit the workflow, download artifacts)
   - ✅ `workflow` (trigger `workflow_dispatch`)
6. **Generate token** and copy the value (`ghp_…`): it is shown only once.
7. Paste it into AntiGem as `githubToken`. The MCP masks it in logs as `ghp_***`.

> If you use *fine-grained tokens*: select the repo, and in permissions set **Actions: Read and write**, **Contents: Read and write**, and **Metadata: Read**.

## Usage

```
User:  "compile https://github.com/Yandrox/mi-script to an .exe and save it to Downloads"
Agent: exe_build_all({ owner: "Yandrox", repo: "mi-script", savePath: "/sdcard/Download/mi-script.exe" })
```

Since a Windows build takes longer than the typical MCP client timeout (60 s), each tool works in chunks of ~50 s and returns `pending: true` with a `nextCall`. The agent repeats the call with the `runId` until `stage` is `completed`:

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

Correct final response:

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

## Tools

| Tool | When to use it | Input |
| --- | --- | --- |
| `exe_build_all` | **Recommended.** All-in-one | `owner`, `repo`, `savePath`, `ref?`, `timeoutMs?`, `projectType?`, `runId?` (continue) |
| `exe_trigger_build` | Only trigger and get `runId` | `owner`, `repo`, `ref?`, `projectType?` |
| `exe_check_build` | Check or wait for a run | `owner`, `repo`, `runId`, `waitForCompletion?`, `timeoutMs?` |
| `exe_download` | Download an already successful run | `owner`, `repo`, `runId`, `savePath` |

### Detected project types

| Type | Markers | Build |
| --- | --- | --- |
| `python` | `pyproject.toml`, `requirements.txt`, `setup.py`, `*.py` | PyInstaller `--onefile` |
| `cpp` | `CMakeLists.txt`, `Makefile`, `*.cpp`, `*.c` | CMake/Make or `g++ -static` (MinGW) |
| `rust` | `Cargo.toml` | `cargo build --release` |
| `go` | `go.mod` | `go build` (`CGO_ENABLED=0`) |
| `node` | `package.json` | `npx pkg` (node18-win-x64) |

## Errors and troubleshooting

| Code | Cause | Solution |
| --- | --- | --- |
| `GITHUB_AUTH` | Invalid PAT or missing scopes | Regenerate with `repo` + `workflow` |
| `GITHUB_NOT_FOUND` | Repo/ref does not exist or no access | Check `owner/repo` and the branch |
| `VALIDATION_ERROR` | Private repo, unsafe `savePath`, type not detected | Make the repo public, use `/sdcard/...`, pass `projectType` |
| `BUILD_TIMEOUT` | The build did not finish | Increase `timeoutMs` and retry `exe_check_build` |
| `WORKFLOW_ERROR` | Failed build or rejected dispatch | Open `htmlUrl` and fix the step |
| `ARTIFACT_MISSING` | No `.exe` or it expired | Check `htmlUrl`; rebuild |
| `GITHUB_REQUEST` | Network/5xx/rate limit | Retry later |
| `TEMPLATE_MISSING` | Incomplete installation | Reinstall the MCP |

## Security

- The PAT is never logged: it is masked (`ghp_***`).
- `savePath` is validated against path traversal (`..`) and only allows `/storage`, `/sdcard`, `/data/data`, `/data/user/0`, or the cwd.
- Artifact ZIPs are extracted in memory and **only** the chosen `.exe` is written, with a sanitized name (zip-slip protection).
- The workflow uses no secrets or credentials.
- All GitHub calls retry with exponential backoff (max. 3) only on retryable errors.

## Structure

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

## License

GNU Affero General Public License v3.0 or later — see [LICENSE](LICENSE).