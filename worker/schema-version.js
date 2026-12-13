// Data structure version of the office state.json, kept in the top-level `schemaVersion` field.
// A missing field means Agent Office / Harness 2.16 data (treated as 1). Version 2 is data
// written by the 3.0 app with the 32-member roster; 2.16 cannot read it, so the launcher backs
// up the data directory before raising the version (see scripts/office-backup.mjs).
// Other modules import this constant or mirror its value with a comment pointing here.
export const SCHEMA_VERSION = 2;
export const LEGACY_SCHEMA_VERSION = 1;

export function schemaVersionOf(state) {
  const value = state?.schemaVersion;
  return Number.isSafeInteger(value) && value > 0 ? value : LEGACY_SCHEMA_VERSION;
}
