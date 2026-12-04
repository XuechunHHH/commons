// @commons/core/sync: the sync protocol, bucket hashes, the device's sync
// client with its outbox, and the checks a device runs on what it receives
// (LLD-04). The relay (packages/relay-core) uses the protocol and buckets.

export {
  BUCKET_ID_DIGITS,
  BUCKET_PATTERN,
  BucketIndex,
  bucketHash,
  bucketOf,
  differingBuckets,
} from "./buckets.js";
export {
  ACK_TIMES_KEPT,
  fetchInviteBundle,
  INVITE_FETCH_TIMEOUT_MS,
  OUTBOX_RETRY_MS,
  RECONNECT_INITIAL_MS,
  RECONNECT_MAX_MS,
  reconnectDelay,
  type SocketFactory,
  SyncClient,
  type SyncClientOptions,
  type SyncSocket,
  type SyncState,
  type SyncStatus,
} from "./client.js";
export {
  EventIntake,
  type EventSink,
  type Incoming,
  type IntakeOptions,
  type IntakeOutcome,
  type IntakeStatus,
  isSyncable,
  NotSyncableError,
  type SealForSyncInput,
  sealForSync,
} from "./intake.js";
export {
  InviteLedger,
  type InviteSpend,
  inviteWinner,
  ManifestChain,
  MEMBERSHIP_EVENT_KINDS,
  membershipAuthorizer,
  SyncMembership,
  type SyncMembershipOptions,
} from "./membership.js";
export {
  CHALLENGE_BYTES,
  type ClientMessage,
  encodeMessage,
  type HelloMessage,
  MAX_BUCKETS,
  MAX_BUNDLE_LENGTH,
  MAX_ENVELOPE_LENGTH,
  MAX_IDS_PER_MESSAGE,
  MAX_MESSAGE_LENGTH,
  MAX_PUT_ENVELOPES,
  newChallenge,
  PERMANENT_REJECTS,
  PROJECT_PATH_PREFIX,
  ProtocolError,
  type PutMessage,
  parseClientMessage,
  parseRelayMessage,
  projectFromPath,
  projectPath,
  REJECT_REASONS,
  type RejectReason,
  type RelayMessage,
  signHello,
  verifyHello,
} from "./protocol.js";
export { MemorySyncStore, type StoredEnvelope, type SyncStore } from "./store.js";
