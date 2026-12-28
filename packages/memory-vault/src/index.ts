export { VaultError, type VaultErrorCode } from "./errors";
export {
  type ExportVaultOptions,
  exportVault,
  factNotePath,
  graphCommunityPath,
  graphFilePath,
  graphIndexPath,
  mentionTokens,
  projectNotePath,
  readManifest,
  skillNotePath,
} from "./export";
export { type ImportVaultOptions, importVault } from "./import";
export {
  BODY_MARKER,
  NoteParseError,
  type ParsedNote,
  parseNote,
  RELATED_MARKER,
  renderNote,
  wikilink,
} from "./notes";
export {
  assertVaultDirectory,
  encodeSegment,
  encodeSourcePath,
  resolveInside,
  VaultPathError,
} from "./paths";
export {
  detectSyncConflicts,
  exportKnowledgeBundle,
  importKnowledgeBundle,
  type KnowledgeBundle,
  KnowledgeBundleSchema,
  type KnowledgeExportInput,
  type KnowledgeImportOptions,
  type KnowledgeKind,
  type KnowledgeLocalState,
  type KnowledgeTarget,
  type KnowledgeValidationIssue,
  type ModelSwitchInput,
  PORTABILITY_BUNDLE_VERSION,
  type PortabilityModel,
  type PortabilityScope,
  type PortableKnowledge,
  planModelSwitch,
  resolveSyncConflicts,
  type SkillPortability,
  type SyncConflict,
  type SyncConflictOverride,
  type SyncConflictPolicy,
  type SyncConflictReason,
  validateKnowledgeBundle,
} from "./portability";
export { type ScannedNote, scanVault, type VaultScan } from "./scan";
export * from "./schema";
export { type VaultStatusOptions, vaultStatus } from "./status";
export type { VaultMemoryStore, VaultSkillStore, VaultStores } from "./stores";
export { emitYaml, parseYaml, YamlParseError, type YamlValue } from "./yaml";
