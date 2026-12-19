export {
  MGSTAGE_ALLOWED_HOSTS,
  MGSTAGE_SOURCE_DESCRIPTOR,
} from './descriptor.js';
export {
  detectMgstageHtmlRestriction,
  normalizeMgstageSku,
  parseMgstageCatalogJson,
  parseMgstageRankingHtml,
  type MgstageCatalogSort,
  type MgstageCategory,
  type MgstageParseResult,
  type MgstageParsedPage,
  type MgstageRankingTerm,
  type ParseMgstageOptions,
} from './parser.js';
export {
  MgstageSourceRuntime,
  type MgstageRuntimeOptions,
} from './runtime.js';
