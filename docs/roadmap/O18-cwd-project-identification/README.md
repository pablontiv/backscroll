---
tipo: outcome
estado: Completed
---
# Workspace bucketing por cwd

**Implementado.** El problema original (el cwd de la sesión no llegaba a
`projects.Identify`) ya no describe el pipeline. [T001](T001-plumb-session-cwd-to-identify.md)
y [T002](T002-map-cwd-in-claude-preset.md) registran el plan declarativo de la
época; el preset Claude actual selecciona el lector nativo (`format = "claude"`),
que lee `cwd` directamente, no un selector `Map.Project`.

## Ruta actual

1. Claude y Pi conservan el primer `cwd` no vacío a nivel de archivo; OMP y Codex
   lo obtienen de sus metadatos de sesión. Los lectores lo pasan como
   `ParsedFile.Cwd` a [`cmd/backscroll/sync_helpers.go`](../../../cmd/backscroll/sync_helpers.go).
2. Sync llama a [`projects.Identify`](../../../internal/projects/projects.go) con
   ese cwd, o con el path descubierto (`ref`) si falta el cwd del archivo.
   `Identify` prefiere un hint local `.backscroll/project.toml`, luego un match
   inequívoco en `projects.toml` (root, alias o patrón de worktree), y si no hay
   match usa el último componente saneado. No reintenta con `ref` si había cwd
   pero este no coincide con el registro.
3. Para registros con identidad de sesión nativa, sync usa el cwd por mensaje
   cuando existe (OpenCode usa `session.directory`; Antigravity, metadata
   verificada). Una sesión identificada sin cwd nativo no hereda el proyecto de
   un archivo contenedor compartido. `project_evidence` distingue cwd nativo,
   match de registro por path, fallback por path y evidencia desconocida.
   `native_cwd` indica de dónde salió el path, no que haya un match de registro.

## Evidencia offline y límites

```bash
go test ./cmd/backscroll -run '^TestWorkspaceAttributionFromParsedCwd$' -count=1
```

El test ingiere fixtures Claude con el preset del repo en una SQLite temporal y
comprueba `project` y `project_evidence`: cwd registrado gana sobre el path de
archivo registrado; un hint del cwd gana sobre el root del registro; cwd no
registrado usa su basename; sin cwd, el path puede coincidir con el registro o
terminar como basename saneado del archivo (incluida la extensión sin el punto).
Para el ciclo de vida del dato ya indexado, ver
`TestClaudeProjectProofSurvivesExpiredSourceRebuild`.

El fallback no prueba cuál fue el workspace real. Si un input nunca expuso un
cwd, o una fila histórica sin prueba perdió su fuente, no se puede reconstruir
ese cwd; un alias explícito puede resolver un path conocido de otro host, pero no
se infiere equivalencia por sufijo ni por mayúsculas. El replay de fuentes aún
disponibles es incremental. Ver [configuración y evidencia histórica](../../configuration.md#project-identity-registry)
y [contratos de los lectores](../../input-contract.md). No queda pendiente el
plumbing de O18; estos son límites de la evidencia de entrada.
