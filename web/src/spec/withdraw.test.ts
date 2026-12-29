import vectors from "../../../spec/vectors/withdraw-v1.json";
import { utf8 } from "../crypto/bytes";
import { describe, expect, it } from "../test/runner";
import { decodeChange } from "./changes";
import { SpecError } from "./errors";
import { maxProposalBytes } from "./inbox";
import { decodeUtf8 } from "./json";
import { proposalReason } from "./proposal";
import { decodeWithdraw, encodeWithdraw, maxWithdrawn, withdrawKind, withdrawRoom } from "./withdraw";

interface Case {
  name: string;
  input: string;
  expect: { ok: boolean; canonical?: boolean; proposal?: string; withdrawn?: string[]; reason?: string; code?: string };
}

/** What a reader does with any plaintext: the kind chooses the decoder. */
function decode(input: string): unknown {
  return (JSON.parse(input) as { kind?: unknown }).kind === withdrawKind ? decodeWithdraw(utf8(input)) : decodeChange(utf8(input));
}

describe("withdraw-v1 cases", () => {
  for (const c of vectors.cases as Case[]) {
    it(c.name, () => {
      if (!c.expect.ok) {
        let caught: unknown;
        try {
          decode(c.input);
        } catch (error) {
          caught = error;
        }
        expect(caught instanceof SpecError ? caught.code : "accepted").toBe(c.expect.code);
        expect(proposalReason(caught)).toBe(c.expect.reason);

        return;
      }
      const { proposal, withdrawn } = decodeWithdraw(utf8(c.input));
      const inner = utf8(c.expect.proposal!);
      expect(withdrawn).toEqual(c.expect.withdrawn);
      expect(JSON.stringify(proposal)).toBe(JSON.stringify(decodeChange(inner)));
      expect(decodeUtf8(encodeWithdraw(inner, withdrawn)) === c.input).toBe(c.expect.canonical === true);
    });
  }
});

describe("the room for a list", () => {
  const ids = Array.from({ length: maxWithdrawn }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);

  it("never makes a proposal too long, and leaves no room for one more", () => {
    for (const length of [2, 4000, 4200, 5000, 8000, 8100, 8191, maxProposalBytes]) {
      const inner = utf8(`"${"x".repeat(length - 2)}"`);
      const room = withdrawRoom(length);
      if (room > 0) {
        expect(encodeWithdraw(inner, ids.slice(0, room)).length <= maxProposalBytes).toBe(true);
      }
      if (room < maxWithdrawn) {
        expect(encodeWithdraw(inner, ids.slice(0, room + 1)).length > maxProposalBytes).toBe(true);
      }
    }
    expect(withdrawRoom(2)).toBe(maxWithdrawn);
    expect(withdrawRoom(maxProposalBytes)).toBe(0);
  });
});
