// Device keys, the encrypted envelope, the relay manifest, invites, key
// rotation, retraction, recovery codes, and key storage (LLD-05).
// Everything uses libsodium-wrappers-sumo, plus Web Crypto for the browser
// key store's non-extractable wrapping key.
//
// Test-only functions that take fixed randomness (`sealEnvelopeWith`,
// `createInviteWith`, `createProjectWith`, `sealRecoveryKitWith`,
// `deviceKeysFromSeeds`) are not exported here.

export {
  CryptoFormatError,
  CryptoVerifyError,
  type EncodedField,
  MAX_JSON_DEPTH,
  parseDecryptedJson,
} from "./bytes.js";
export { type ProvenDeviceKeys, proveDeviceKeys, verifyDeviceProof } from "./device-proof.js";
export { DeviceRegistry } from "./devices.js";
export {
  AEAD_NONCE_BYTES,
  ENVELOPE_VERSION,
  type Envelope,
  envelopeHash,
  KEY_RECORD_VERSION,
  type KeyRecord,
  MAX_EVENT_BYTES,
  type OpenEnvelopeInput,
  type OpenedEnvelope,
  openEnvelope,
  parseEnvelope,
  parseKeyRecord,
  type SealEnvelopeInput,
  type SealedEnvelope,
  type SignerKind,
  sealEnvelope,
  verifyEnvelopeSignature,
  verifyKeyRecord,
} from "./envelope.js";
export {
  type CreatedInvite,
  type CreateInviteInput,
  createInvite,
  DEFAULT_INVITE_TTL_MS,
  INVITE_PATH,
  type InviteBundle,
  type InviteContents,
  type InviteLink,
  inviteBundleId,
  JOIN_FRAGMENT_KEY,
  type OpenInviteInput,
  openInviteBundle,
  parseInviteLink,
} from "./invite.js";
export {
  type BoxKeyPair,
  type DeviceKeys,
  deviceIdOf,
  type ExportedDeviceKeys,
  exportDeviceKeys,
  generateDeviceKeys,
  generateProjectKey,
  importDeviceKeys,
  memberIdOf,
  projectKeyId,
  type SigningKeyPair,
} from "./keys.js";
export {
  DEVICE_KEYS_SECRET,
  InMemorySecretStore,
  loadDeviceKeys,
  loadProjectKey,
  projectKeySecretName,
  type SecretStore,
  saveDeviceKeys,
  saveProjectKey,
} from "./keystore.js";
export { IndexedDbSecretStore, type IndexedDbSecretStoreOptions } from "./keystore-indexeddb.js";
export {
  type CreatedProject,
  createNextManifest,
  createProject,
  type InviteEntry,
  type ManifestContents,
  manifestHash,
  parseManifest,
  RelayGate,
  type RelayGateResult,
  type RelayManifest,
  type RelayManifestBody,
  type RelayRejectReason,
  type SpentInvite,
  verifyManifest,
} from "./manifest.js";
export {
  claimsInviteSpend,
  isInviteMemberAdded,
  MembershipLog,
  type MembershipOutcome,
  type MembershipRecord,
  type MembershipRefusal,
  type ReadonlyDeviceRegistry,
} from "./membership-log.js";
export {
  CRYPTO_SIZES,
  type CryptoPrimitives,
  cryptoPrimitives,
  type SealContext,
} from "./primitives.js";
export {
  createRecoveryCode,
  type OpenRecoveryKitInput,
  openRecoveryKit,
  parseRecoveryCode,
  type RecoveredKeys,
  type RecoveredProjectKey,
  type RecoveryKit,
  type SealRecoveryKitInput,
  sealRecoveryKit,
} from "./recovery.js";
export {
  InMemoryKeyRecordStore,
  type KeyRecordStore,
  type RetractableStore,
  retractEvent,
} from "./retraction.js";
export {
  type KeyRotation,
  KeyRotationError,
  type KeyRotationRefusal,
  type OpenRotatedKeyInput,
  openRotatedProjectKey,
  parseKeyRotation,
  type RotatedProjectKey,
  type RotateProjectKeyInput,
  type RotationContext,
  type RotationRecipient,
  rotateProjectKey,
  type SealedProjectKey,
  verifyKeyRotation,
} from "./rotation.js";
export { cryptoReady } from "./sodium.js";
export {
  isProjectSubkey,
  PROJECT_SUBKEY,
  type ProjectSubkey,
  type ProjectSubkeyPurpose,
  projectSubkey,
  wipeSubkey,
} from "./subkeys.js";
export { MAX_LIST_LENGTH as MAX_MANIFEST_LIST_LENGTH } from "./validate.js";
