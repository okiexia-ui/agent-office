// Data structure version of the office state.json, kept in the top-level `schemaVersion` field.
// A missing field means Agent Office / Harness 2.16 data (treated as 1). Version 2 is data
// written by the 3.0 app with the 32-member roster; 2.16 cannot read it. Version 3 moves finished
// board cards into the task archive in office.sqlite (scripts/task-archive.mjs), so state.json
// alone no longer lists every task. The launcher backs up the data directory before raising the
// version and runs the migration (see scripts/office-backup.mjs).
// Other modules import this constant or mirror its value with a comment pointing here.
export const SCHEMA_VERSION = 3;
export const LEGACY_SCHEMA_VERSION = 1;
// The first version whose finished tasks may live in the office.sqlite task archive.
export const TASK_ARCHIVE_SCHEMA_VERSION = 3;

export function schemaVersionOf(state) {
  const value = state?.schemaVersion;
  return Number.isSafeInteger(value) && value > 0 ? value : LEGACY_SCHEMA_VERSION;
}
