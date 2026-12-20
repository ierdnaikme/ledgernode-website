// The one error class of the spec codecs. Its code is part of the contract (conventions.md
// section 11): stable, lowercase ASCII, never translated. User interfaces map codes to catalog
// strings. No window, no document.

/** Every code the browser can raise, from web-pair.md, envelope.md and mirror.md. */
export type SpecCode =
  // web-pair.md, "Payload error codes"
  | "payload.malformed"
  | "payload.unsupported"
  | "payload.bad_origin"
  | "payload.bad_key"
  | "payload.bad_label"
  | "payload.bad_id"
  | "payload.bad_secret"
  | "payload.bad_token"
  | "payload.bad_mac"
  | "pair.origin_mismatch"
  | "pair.mac_mismatch"
  // envelope.md, section 7
  | "envelope.malformed"
  | "header.malformed"
  | "header.not_canonical"
  | "header.unsupported"
  | "header.wrong_installation"
  | "header.wrong_phone_key"
  | "signature.invalid"
  | "version.rollback"
  | "version.replay"
  | "recipient.missing"
  | "recipient.open_failed"
  | "content.open_failed"
  | "content.inflate_failed"
  | "content.length_mismatch"
  // mirror.md, section 8
  | "mirror.malformed"
  | "mirror.constraint"
  // inbox.md, section 1.4 (the codes the envelope does not already have)
  | "item.malformed"
  | "header.unknown_browser"
  // inbox.md, section 2.4: "proposal." plus the structural reason
  | "proposal.malformed"
  | "proposal.unsupported"
  | "proposal.amount_invalid"
  | "proposal.split_invalid"
  | "proposal.transfer_invalid"
  | "proposal.text_invalid"
  | "proposal.date_invalid"
  // inbox.md part 6.5 (Phase 3)
  | "proposal.change_invalid";

/** Where a mirror.constraint failure happened: the table and the zero-based row index. */
export interface ConstraintLocation {
  table: string;
  row: number;
}

export class SpecError extends Error {
  override name = "SpecError";
  readonly code: SpecCode;
  /** Set for mirror.constraint only. */
  readonly location: ConstraintLocation | undefined;

  constructor(code: SpecCode, detail: string, options?: { location?: ConstraintLocation; cause?: unknown }) {
    super(`${code}: ${detail}`, options?.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.location = options?.location;
  }
}
