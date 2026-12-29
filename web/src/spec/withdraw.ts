// The inbox.withdraw proposal of inbox.md part 8: a proposal of another kind that also names the
// items this browser took back. The builder writes its canonical bytes; the strict reader is for
// tests, because the browser keeps its own copy of an entry without the wrapper. No window, no
// document.

import { type Bytes, utf8 } from "../crypto/bytes";
import { type DecodedProposal, decodeChange } from "./changes";
import { maxProposalBytes } from "./inbox";
import { JsonSyntaxError, type JsonValue, decodeUtf8, hasExactly, isObject, parseJson } from "./json";
import { anyLoneSurrogate, malformed, reject } from "./proposal";
import { validUuid } from "./webpair";

export const withdrawKind = "inbox.withdraw";
export const withdrawVersion = 1;
/** The snapshot's `accepts` entry of a phone that reads the list (mirror.md section 9). */
export const withdrawAccepted = "inbox.withdraw.v1";
/** The most items one list names. */
export const maxWithdrawn = 100;

const before = `{"kind":"${withdrawKind}","proposal":`;
const between = `,"v":${withdrawVersion},"withdrawn":[`;
const after = "]}";
/** A quoted UUID and the comma after it. */
const bytesPerItem = 36 + 2 + 1;

/** How many items a list around a proposal of this many bytes can name. */
export function withdrawRoom(proposalBytes: number): number {
  const left = maxProposalBytes - proposalBytes - before.length - between.length - after.length;

  return Math.max(0, Math.min(maxWithdrawn, Math.floor((left + 1) / bytesPerItem)));
}

/** The canonical bytes around the bytes of a proposal of another kind. It does not validate. */
export function encodeWithdraw(proposal: Bytes, withdrawn: readonly string[]): Bytes {
  return utf8(before + decodeUtf8(proposal) + between + withdrawn.map((id) => `"${id}"`).join(",") + after);
}

/** Step 7 for an inbox.withdraw: the wrapper and its list first, then the proposal inside. */
export function decodeWithdraw(bytes: Bytes): { proposal: DecodedProposal; withdrawn: string[] } {
  let value: JsonValue;
  try {
    value = parseJson(decodeUtf8(bytes), "reject").value;
  } catch (error) {
    if (error instanceof JsonSyntaxError) {
      throw malformed(`not one strict JSON object: ${error.message}`);
    }
    throw error;
  }
  if (!isObject(value) || anyLoneSurrogate(value) || value.kind !== withdrawKind) {
    throw malformed("not one inbox.withdraw object");
  }
  if (typeof value.v !== "number" || value.v < 1) {
    throw malformed("v");
  }
  if (value.v !== withdrawVersion) {
    throw reject("unsupported", `kind ${withdrawKind}, v ${value.v}`);
  }
  if (!hasExactly(value, ["kind", "proposal", "v", "withdrawn"])) {
    throw malformed("wrong member set");
  }
  const list = value.withdrawn;
  if (!Array.isArray(list) || list.length < 1 || list.length > maxWithdrawn) {
    throw malformed("withdrawn");
  }
  const seen = new Set<string>();
  for (const [i, id] of list.entries()) {
    if (typeof id !== "string" || !validUuid(id) || seen.has(id)) {
      throw malformed(`withdrawn[${i}]`);
    }
    seen.add(id);
  }
  const inner = value.proposal;
  if (!isObject(inner) || inner.kind === withdrawKind) {
    throw malformed("proposal");
  }

  return { proposal: decodeChange(utf8(JSON.stringify(inner))), withdrawn: [...seen] };
}
