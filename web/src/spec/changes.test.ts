import vectors from "../../../spec/vectors/proposal-changes-v1.json";
import inboxVectors from "../../../spec/vectors/inbox-v1.json";
import { utf8 } from "../crypto/bytes";
import { describe, expect, it } from "../test/runner";
import {
  type DecodedProposal,
  decodeChange,
  deleteText,
  encodeDelete,
  encodeReview,
  encodeUpdate,
  reviewText,
  updateText,
} from "./changes";
import { SpecError } from "./errors";
import { fileText } from "./file";
import { proposalReason, proposalText } from "./proposal";

interface Case {
  name: string;
  input: string;
  expect: { ok: boolean; kind?: string; canonical?: boolean; reason?: string; code?: string };
}

const cases = vectors.cases as Case[];

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof SpecError) {
      return error.code;
    }
    throw error;
  }

  return undefined;
}

function rebuilt(decoded: DecodedProposal): string {
  switch (decoded.type) {
    case "update":
      return updateText(decoded.update);
    case "delete":
      return deleteText(decoded.delete);
    case "review":
      return reviewText(decoded.review);
    case "create":
      return proposalText(decoded.proposal);
    case "file":
      return fileText(decoded.file);
  }
}

describe("proposal-changes-v1 valid cases", () => {
  for (const c of cases.filter((x) => x.expect.ok)) {
    it(c.name, () => {
      const decoded = decodeChange(utf8(c.input));
      expect(`transaction.${decoded.type}`).toBe(c.expect.kind);
      // The builder fed the decoded fields writes exactly the vector's bytes (content bytes are
      // canonical here), and what it writes decodes to the same thing.
      const text = rebuilt(decoded);
      expect(text === c.input).toBe(c.expect.canonical === true);
      expect(JSON.parse(text)).toEqual(JSON.parse(c.input));
      expect(JSON.stringify(decodeChange(utf8(text)))).toBe(JSON.stringify(decoded));
      if (decoded.type === "update") {
        expect(Array.from(encodeUpdate(decoded.update)).join(",")).toBe(Array.from(utf8(c.input)).join(","));
      } else if (decoded.type === "delete") {
        expect(Array.from(encodeDelete(decoded.delete)).join(",")).toBe(Array.from(utf8(c.input)).join(","));
      } else if (decoded.type === "review") {
        expect(Array.from(encodeReview(decoded.review)).join(",")).toBe(Array.from(utf8(c.input)).join(","));
      }
    });
  }

  it("covers the three kinds", () => {
    const kinds = new Set(cases.filter((c) => c.expect.ok).map((c) => c.expect.kind));
    expect([...kinds].sort().join(",")).toBe("transaction.delete,transaction.review,transaction.update");
  });
});

describe("proposal-changes-v1 rejections", () => {
  const rejections = cases.filter((x) => !x.expect.ok);

  it("covers every structural reason, including change_invalid and the order cases", () => {
    const seen = new Set(rejections.map((c) => c.expect.reason));
    for (const reason of ["malformed", "unsupported", "change_invalid", "amount_invalid", "split_invalid", "transfer_invalid", "text_invalid", "date_invalid"]) {
      expect(seen.has(reason)).toBe(true);
    }
    expect(rejections.filter((c) => c.name.startsWith("order-")).length >= 8).toBe(true);
  });

  for (const c of rejections) {
    it(c.name, () => {
      expect(codeOf(() => decodeChange(utf8(c.input)))).toBe(c.expect.code);
      try {
        decodeChange(utf8(c.input));
      } catch (error) {
        expect(proposalReason(error)).toBe(c.expect.reason);
      }
    });
  }
});

describe("decodeChange and the Phase 2 vectors", () => {
  it("decodes every valid plaintext of inbox-v1 as a create", () => {
    let decoded = 0;
    for (const c of inboxVectors.cases as { expect: { ok: boolean; proposal?: string } }[]) {
      if (c.expect.ok && c.expect.proposal !== undefined) {
        expect(decodeChange(utf8(c.expect.proposal)).type).toBe("create");
        decoded++;
      }
    }
    expect(decoded >= 5).toBe(true);
  });
});
