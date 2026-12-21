# Backlog — Pattern Discovery

Base histórica del 2026-07-19, tras north star (F0–F4), ciclo backfill (B1–B3),
ciclo de calidad (Q1–Q3), y **SDD mining-signal-quality** (T1/T2/T3/T6 
implementados). Ledger detallado de ejecución en
`.superpowers/sdd/progress.md` (local); diseño en
`docs/superpowers/specs/2026-07-17-pattern-discovery-northstar-design.md`.

## Escalera de discovery — estado

| Nivel | Superficie | Estado |
|---|---|---|
| 1. Agregación eje fijo | `patterns --kind commands\|failures [--trend]` | ✅ completo |
| 2. Contenido en eje fijo | `--kind templates` (Drain v2, min-support) | ✅ con supply parcial (ver T2) |
| 3. Estructura temporal | `--kind sequences` (PrefixSpan, categorías v2) | ✅ con ruido SHELL_OTHER (ver T1) |
| 4a. Errores de proceso | `--kind corrections` (4 detectores) | Implementado; sin medición humana verificable (T4) |
| 4b. Loop de clasificación | `annotate` + `--pending` | Implementado y probado offline; operación a escala y procedencia de etiquetas pendientes (T5) |
| 4c. Taxonomía emergente | `label_enum` freeze | No implementado; depende de T4/T5 |
| 5. Descubrimiento de eje | clustering semántico (F5) | ❌ diferido; infra vectorial dormida en repo |
| 6. Discovery → regla | matching formalizado de patrones validados | ❌ no diseñado |

## Tareas accionables (orden sugerido)

- **T1 — VAR= stripping en command_head** ✅ **COMPLETO**: la extracción toma `SP=/path;` como command_head; 
  strip de prefijos `VAR=` en `commandHead()` (reader) implementado + backfill de heads históricos activado 
  (extraction_version v2). Destraba la señal real de sequences (SHELL_OTHER share esperado caiga de 72%).
- **T2 — Re-minado de templates del corpus histórico** ✅ **COMPLETO**: el minado v2 (error-only) se 
  aplica automáticamente; archivos con v1 templates se re-minan incrementalmente via `StaleTemplatePaths()` 
  y `BackfillDerived()` con upsert semantics (normalization_version bump a v2, template_matches idempotent).
- **T3 — Epoch visibility** ✅ **COMPLETO**: `normalization_version` expuesto en output de `--kind templates` 
  (TemplateRow JSON/robot/text) para distinguir épocas de minado de templates;
  la procedencia de la calibración de correcciones se registra por separado.
- **T4 — Medición pendiente (requiere humano)**: no hay un informe previo
  verificable en el repo. Revisar el muestreo, etiquetar 50 candidatos reales,
  medir precisión por detector y revisar los umbrales con
  [el protocolo de calibración](eval/corrections-calibration.md). El smoke test
  sintético no sustituye la medición ni habilita el loop real.
- **T5 — Procedencia y primer loop real**: después de T4, acordar cómo conservar
  quién etiquetó, con qué guía y desde qué corpus/versión. `annotate` acepta
  texto libre y reemplaza la etiqueta del mismo mensaje/kind; no distingue
  etiqueta humana de etiqueta de agente ni conserva historial de revisión.
- **Nivel 4c — Taxonomía pendiente**: revisar etiquetas reales con procedencia,
  acordar categorías, casos ambiguos y reglas de migración antes de congelar
  `label_enum`. Las etiquetas sintéticas no alimentan la taxonomía.
- **T6 — Fix fixture reresolve** ✅ **COMPLETO**: tests de reresolve-projects ejercitan ambas ramas 
  (decode-success + registry-match) via fixture path con marker `/.claude/projects/` y companion test 
  de upsert semantics.
- **T7 — F5 clustering** (solo si 1-4 dejan hambre): generación de embeddings
  (sidecar opt-in) sobre la infra existente (chunks/VectorSearch/RRF).
- **T8 — Nivel 6, discovery→regla**: sin diseñar; patrones validados del loop
  se formalizan como reglas vigilables. Esperar a tener patrones validados.

## Reconciliación offline ([#310](https://github.com/pablontiv/backscroll/issues/310))

[O18 — Workspace bucketing por cwd](roadmap/O18-cwd-project-identification/README.md)
está implementado y es independiente de T4/T5. La
[prueba sintética de correcciones](eval/corrections-calibration.md#offline-smoke-test-no-calibration)
cubre el circuito extractor → contexto → etiqueta → reanudación sin sesiones
privadas ni una base de datos activa.

Criterios originales:

- Trace parsed cwd through cmd/backscroll/sync_helpers.go and projects.Identify with fixtures for cwd, missing cwd and fallback. Expected: focused Go tests record the implemented cases and docs/roadmap/O18-cwd-project-identification reflects any real gaps.
- Compare docs/backlog.md and docs/eval/corrections-calibration.md to the existing extractor, detector tests and annotate command. Expected: a synthetic sample exercises extraction and classification offline, with outstanding measurement, label provenance and taxonomy prerequisites listed separately. Do not claim real calibration from fixtures.

La reconciliación usa solo inputs versionados y una base descartable. No incluye
acceso a sesiones privadas, escritura en una base activa, creación de ground
truth, cambios de umbrales ni clustering.

## Deuda menor registrada

- `--trend` limitado a commands/failures (por diseño, documentado).
- exit_code con supply casi nulo (texto Bash rara vez trae "exit code N").
- `backscroll export`/backup: DB perenne con datos irremplazables sin
  historia de respaldo (named future slice del north star).
