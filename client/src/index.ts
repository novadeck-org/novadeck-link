// SPDX-License-Identifier: GPL-3.0-or-later
// Shared by both roles: versions, close codes, advice, byte helpers.
export { adviseClose, parseReason, type Advice, type Ending } from "./close.ts"
export { channelVersions, oldestSafeVersion, Close } from "./constants.ts"
export { b64u, fromB64u } from "./bytes.ts"
export { deviceIdOf } from "./proofs.ts"
