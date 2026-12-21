export {
  TELEGRAM_SOURCE_DESCRIPTOR,
  TELEGRAM_SOURCE_ID,
  parseTelegramChannelIdentifier,
  type ParsedTelegramChannel,
} from './descriptor.js';

export {
  NodeSqliteDatabaseAdapter,
  NodeSqliteStorage,
  NodeSqliteStorageDriver,
  type NodeSqliteStorageOptions,
} from './storage.js';

export { NodeWasmCryptoProvider, SIMD_AVAILABLE } from './crypto.js';
export {
  NodeTcpTransport,
  TelegramTransportError,
  matchesNoProxy,
  resolveTelegramProxyConfig,
  type NodeTcpTransportOptions,
  type ResolvedTelegramProxy,
  type TelegramTransportErrorOptions,
} from './transport.js';
export {
  ShiomeNodePlatform,
  type ShiomeNodePlatformOptions,
} from './platform.js';

export {
  AUTH_INVALIDATION_RPC_ERRORS,
  MtcuteTelegramClientAdapter,
  TelegramAccountCredentialsSchema,
  TelegramUnsupportedPeerError,
  assertBroadcastChannelEntity,
  classifyTelegramEntityKind,
  classifyTelegramError,
  createMtcuteTelegramClientAdapter,
  describeUnsupportedTelegramPeer,
  extractTelegramFloodSeconds,
  isTelegramAuthInvalidationError,
  type ClassifiedTelegramError,
  type TelegramAccountCredentials,
  type TelegramAuthorizedUser,
  type TelegramClientAdapter,
  type TelegramClientFactory,
  type TelegramClientFactoryOptions,
  type TelegramRawPeerEntity,
  type TelegramResolvedChannel,
  type TelegramResolvedEntityKind,
  type TelegramSendCodeResult,
} from './client.js';

export {
  extractTelegramRawMessage,
  extractTelegramSignals,
  parseTelegramMessage,
  parseTelegramSignals,
  type ExtractedTelegramSignals,
  type TelegramMatchKind,
  type TelegramMessageParseOptions,
} from './parser.js';

export {
  TelegramSourceRuntime,
  type ManagedTelegramAccount,
  type TelegramRuntimeOptions,
} from './runtime.js';

export {
  Long,
  Message,
  MtPeerNotFoundError,
  MtTimeoutError,
  PeersIndex,
  TransportError,
  tl,
} from '@mtcute/core';
export { parseBasicDcOption } from '@mtcute/core/utils.js';
