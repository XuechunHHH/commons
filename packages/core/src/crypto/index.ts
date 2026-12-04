// Device keys, the encrypted envelope, the relay manifest, invites, key
// rotation, retraction, recovery codes, and key storage (LLD-05).
// Everything uses libsodium-wrappers-sumo, plus Web Crypto for the browser
// key store's non-extractable wrapping key.
//
// Test-only functions that take fixed randomness (`sealEnvelopeWith`,
// `sealRecoveryKitWith`, `deviceKeysFromSeeds`) are not exported here.

export { CryptoFormatError, CryptoVerifyError } from "./bytes.js";
export {
  AEAD_NONCE_BYTES,
  ENVELOPE_VERSION,
  type Envelope,
  envelopeHash,
  type KeyRecord,
  MAX_EVENT_BYTES,
  type Opened,
  type OpenInput,
  openEnvelope,
  parseEnvelope,
  parseKeyRecord,
  type Sealed,
  type SealInput,
  sealEnvelope,
  verifyEnvelopeSignature,
} from "./envelope.js";
export {
  type CreatedInvite,
  type CreateInviteInput,
  createInvite,
  DEFAULT_INVITE_TTL_MS,
  type InviteBundle,
  type InviteContents,
  inviteBundleId,
  type OpenInviteInput,
  openInviteBundle,
  parseInviteLink,
} from "./invite.js";
export {
  type DeviceKeys,
  deviceIdOf,
  type ExportedDeviceKeys,
  exportDeviceKeys,
  generateDeviceKeys,
  generateProjectId,
  generateProjectKey,
  importDeviceKeys,
  memberIdOf,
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
  createGenesisManifest,
  createNextManifest,
  type GateResult,
  type InviteEntry,
  type ManifestContents,
  manifestHash,
  parseManifest,
  RelayGate,
  type RelayManifest,
  type RelayManifestBody,
  verifyManifest,
} from "./manifest.js";
export {
  createRecoveryCode,
  openRecoveryKit,
  parseRecoveryCode,
  type RecoveredProjectKey,
  type RecoveryKit,
  sealRecoveryKit,
} from "./recovery.js";
export {
  InMemoryKeyRecordStore,
  type KeyRecordStore,
  type RetractableStore,
  retractEvent,
} from "./retraction.js";
export {
  openRotatedProjectKey,
  type Rotation,
  type RotationRecipient,
  rotateProjectKey,
  type SealedProjectKey,
} from "./rotation.js";
export { cryptoReady } from "./sodium.js";
