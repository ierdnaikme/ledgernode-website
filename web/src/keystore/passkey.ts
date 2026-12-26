// WebAuthn with the PRF extension (D2), on the main thread. Enrollment creates a discoverable,
// user-verified ES256 passkey for this host and evaluates PRF over a random 32-byte salt. Unlock
// evaluates PRF again with the stored credential and salt. A browser whose passkey yields no 32-byte
// PRF output is unsupported: there is no weaker fallback.

import type { Bytes } from "../crypto/bytes";
import { prfLength } from "./wrap";

/** This browser or its passkey provider cannot give the PRF output D2 requires. */
export class PasskeyUnsupported extends Error {
  override name = "PasskeyUnsupported";
}

export interface Enrollment {
  credentialId: Bytes;
  prfSalt: Bytes;
  /** 32 bytes. The caller turns it into the wrapping key, which zeroes it. */
  prfOutput: Bytes;
}

function randomBytes(length: number): Bytes {
  return crypto.getRandomValues(new Uint8Array(length));
}

/** Copies a BufferSource into a fresh Bytes and zeroes the source buffer. */
function takeBytes(source: BufferSource): Bytes {
  const view = source instanceof ArrayBuffer ? new Uint8Array(source) : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  const copy = new Uint8Array(view);
  view.fill(0);

  return copy;
}

function prfFirst(results: AuthenticationExtensionsClientOutputs): Bytes | undefined {
  const first = results.prf?.results?.first;

  return first === undefined ? undefined : takeBytes(first);
}

/** Verifies the WebAuthn authenticatorData flags byte (offset 32) has the UV bit (0x04) set. */
function requireUserVerified(authDataBuffer: ArrayBuffer): void {
  const authData = new Uint8Array(authDataBuffer);
  if (authData.length < 37 || (authData[32]! & 0x04) === 0) {
    throw new PasskeyUnsupported("passkey did not perform user verification");
  }
}

/** True when the page can use WebAuthn at all. PRF support is only known after a ceremony. */
export function webAuthnAvailable(): boolean {
  return typeof PublicKeyCredential !== "undefined" && typeof navigator.credentials?.create === "function";
}

/**
 * Creates the passkey and evaluates PRF. If create returns no PRF result, one get with the same
 * evaluation follows. Throws PasskeyUnsupported when neither gives 32 bytes.
 */
export async function enrollPasskey(userName: string): Promise<Enrollment> {
  if (!webAuthnAvailable()) {
    throw new PasskeyUnsupported("WebAuthn is not available");
  }
  const prfSalt = randomBytes(32);
  const credential = await navigator.credentials.create({
    publicKey: {
      rp: { id: location.hostname, name: "LedgerNode" },
      user: { id: randomBytes(16), name: userName, displayName: userName },
      challenge: randomBytes(32),
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
      attestation: "none",
      extensions: { prf: { eval: { first: prfSalt } } },
    },
  });
  if (!(credential instanceof PublicKeyCredential)) {
    throw new PasskeyUnsupported("no credential was created");
  }
  const credentialId = new Uint8Array(credential.rawId);
  let prfOutput = prfFirst(credential.getClientExtensionResults());
  if (prfOutput !== undefined) {
    if (
      credential.response instanceof AuthenticatorAttestationResponse &&
      typeof credential.response.getAuthenticatorData === "function"
    ) {
      try {
        requireUserVerified(credential.response.getAuthenticatorData());
      } catch (error) {
        prfOutput.fill(0);
        throw error;
      }
    }
  } else {
    prfOutput = await evaluatePrf(credentialId, prfSalt);
  }
  if (prfOutput.length !== prfLength) {
    prfOutput.fill(0);
    throw new PasskeyUnsupported(`the PRF output is ${prfOutput.length} bytes`);
  }

  return { credentialId, prfSalt, prfOutput };
}

/** Evaluates PRF with the stored credential and salt. Throws PasskeyUnsupported without a result. */
export async function evaluatePrf(credentialId: Bytes, prfSalt: Bytes): Promise<Bytes> {
  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge: randomBytes(32),
      rpId: location.hostname,
      allowCredentials: [{ type: "public-key", id: credentialId }],
      userVerification: "required",
      extensions: { prf: { eval: { first: prfSalt } } },
    },
  });
  if (!(assertion instanceof PublicKeyCredential)) {
    throw new PasskeyUnsupported("no assertion was returned");
  }
  const output = prfFirst(assertion.getClientExtensionResults());
  if (!(assertion.response instanceof AuthenticatorAssertionResponse)) {
    output?.fill(0);
    throw new PasskeyUnsupported("unexpected assertion response");
  }
  try {
    requireUserVerified(assertion.response.authenticatorData);
  } catch (error) {
    output?.fill(0);
    throw error;
  }
  if (output === undefined) {
    throw new PasskeyUnsupported("the passkey returned no PRF output");
  }
  if (output.length !== prfLength) {
    output.fill(0);
    throw new PasskeyUnsupported(`the PRF output is ${output.length} bytes`);
  }

  return output;
}
