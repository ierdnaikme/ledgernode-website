import inboxVectors from "../../../spec/vectors/inbox-v1.json";
import vectors from "../../../spec/vectors/proposal-v1.json";
import { utf8 } from "../crypto/bytes";
import { describe, expect, it } from "../test/runner";
import { SpecError } from "./errors";
import { type Proposal, decodeProposal, encodeProposal, proposalReason, proposalText, validText } from "./proposal";

interface Case {
  name: string;
  input: string;
  expect: { ok: boolean; canonical?: boolean; note?: string; reason?: string; code?: string };
}

const cases = vectors.cases as Case[];

function reasonOf(run: () => unknown): string | undefined {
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

describe("proposal-v1 valid cases", () => {
  for (const c of cases.filter((x) => x.expect.ok)) {
    it(c.name, () => {
      const proposal = decodeProposal(utf8(c.input));
      // A builder fed the decoded fields writes exactly the canonical bytes.
      const rebuilt = proposalText(proposal);
      expect(rebuilt === c.input).toBe(c.expect.canonical === true);
      if (c.expect.canonical) {
        expect(Array.from(encodeProposal(proposal)).join(",")).toBe(Array.from(utf8(c.input)).join(","));
      }
      // The canonical text decodes to the same proposal again.
      expect(JSON.stringify(decodeProposal(utf8(rebuilt)))).toBe(JSON.stringify(proposal));
      if (c.expect.note) {
        expect(proposal.transaction.note).toBe(c.expect.note);
      }
    });
  }

  it("has the cases the plan names", () => {
    const names = cases.filter((c) => c.expect.ok).map((c) => c.name);
    for (const want of ["valid-simple-expense", "valid-split-expense", "valid-income", "valid-same-currency-transfer", "valid-cross-currency-transfer", "valid-refund", "valid-surrogate-pair-escape"]) {
      expect(names.includes(want)).toBe(true);
    }
  });
});

describe("proposal-v1 rejections", () => {
  const rejections = cases.filter((x) => !x.expect.ok);

  it("covers every structural reason", () => {
    const seen = new Set(rejections.map((c) => c.expect.reason));
    for (const reason of ["malformed", "unsupported", "amount_invalid", "split_invalid", "transfer_invalid", "text_invalid", "date_invalid"]) {
      expect(seen.has(reason)).toBe(true);
    }
    expect(rejections.filter((c) => c.name.startsWith("order-")).length >= 7).toBe(true);
  });

  for (const c of rejections) {
    it(c.name, () => {
      expect(reasonOf(() => decodeProposal(utf8(c.input)))).toBe(c.expect.code);
      try {
        decodeProposal(utf8(c.input));
      } catch (error) {
        expect(proposalReason(error)).toBe(c.expect.reason);
      }
    });
  }
});

describe("proposal plaintext bytes", () => {
  // An item's plaintext is bytes inside the ciphertext, so invalid UTF-8 and a byte order mark can
  // only be tested there. The decoder starts from bytes.
  it("refuses the invalid-UTF-8 and BOM plaintexts of inbox-v1", () => {
    const names = ["proposal-plaintext-invalid-utf8", "proposal-plaintext-bom", "proposal-plaintext-is-not-json", "proposal-smallest-plaintext"];
    for (const name of names) {
      const c = (inboxVectors.cases as { name: string; item_hex: string; expect: { code?: string; step?: number } }[]).find((x) => x.name === name)!;
      expect(c.expect.code).toBe("proposal.malformed");
      expect(c.expect.step).toBe(7);
    }
  });

  it("refuses 0xFF in the note, and a byte order mark", () => {
    const good = cases.find((c) => c.name === "valid-simple-expense")!;
    const bytes = utf8(good.input.replace('"note":null', '"note":"abc"'));
    const at = bytes.indexOf(0x62); // the b of abc
    const broken = bytes.slice();
    broken[at] = 0xff;
    expect(reasonOf(() => decodeProposal(bytes))).toBe(undefined);
    expect(reasonOf(() => decodeProposal(broken))).toBe("proposal.malformed");
    expect(reasonOf(() => decodeProposal(new Uint8Array([0xef, 0xbb, 0xbf, ...bytes])))).toBe("proposal.malformed");
    // Overlong and truncated sequences are invalid UTF-8 too.
    expect(reasonOf(() => decodeProposal(new Uint8Array([...bytes.slice(0, at), 0xc0, 0x80, ...bytes.slice(at + 1)])))).toBe("proposal.malformed");
    expect(reasonOf(() => decodeProposal(new Uint8Array([...bytes.slice(0, at), 0xe2, 0x82, ...bytes.slice(at + 1)])))).toBe("proposal.malformed");
    expect(reasonOf(() => decodeProposal(new Uint8Array(0)))).toBe("proposal.malformed");
  });

  it("decodes every plaintext of a valid inbox-v1 case", () => {
    let decoded = 0;
    for (const c of inboxVectors.cases as { expect: { ok: boolean; proposal?: string } }[]) {
      if (c.expect.ok && c.expect.proposal !== undefined) {
        decodeProposal(utf8(c.expect.proposal));
        decoded++;
      }
    }
    expect(decoded >= 5).toBe(true);
  });
});

describe("text rules", () => {
  it("counts Unicode scalar values, not UTF-16 units", () => {
    expect(validText("😀".repeat(200), 200)).toBe(true);
    expect(validText("😀".repeat(201), 200)).toBe(false);
  });

  it("refuses the lone surrogates that JSON.parse would keep", () => {
    const base = cases.find((c) => c.name === "valid-simple-expense")!.input;
    for (const escape of ["\\ud800", "\\udc00", "\\udc00\\ud800", "\\ud83d\\u0041"]) {
      const input = base.replace('"note":null', `"note":"x${escape}y"`);
      expect(reasonOf(() => decodeProposal(utf8(input)))).toBe("proposal.malformed");
      // The platform parser alone accepts the same text, which is why the decoder checks.
      expect(typeof JSON.parse(input).transaction.note).toBe("string");
    }
  });
});

describe("the builder and U+2028, U+2029", () => {
  // The same literal text as TestMarshalWritesLineSeparatorsRaw in internal/proposal: both
  // builders write the two separators raw. JSON requires no escape for them.
  it("writes them raw, like the Go builder", () => {
    const ls = "\u2028";
    const ps = "\u2029";
    const note = `a${ls}b${ps}c`;
    const want =
      '{"kind":"transaction.create","transaction":{"account_id":"A1","amount_minor":1250,"category_id":"C1",' +
      `"currency":"EUR","note":"a${ls}b${ps}c","payee_id":null,"payee_name":"Corner Café","split_legs":[],"tag_ids":[],` +
      '"to_account_id":null,"to_amount_minor":null,"to_currency":null,"transaction_date":"2026-11-09","type":"expense"},"v":1}';
    const proposal: Proposal = {
      kind: "transaction.create",
      v: 1,
      transaction: {
        account_id: "A1", amount_minor: 1250, category_id: "C1", currency: "EUR", note, payee_id: null, payee_name: "Corner Café",
        split_legs: [], tag_ids: [], to_account_id: null, to_amount_minor: null, to_currency: null, transaction_date: "2026-11-09", type: "expense",
      },
    };
    expect(proposalText(proposal)).toBe(want);
    expect(decodeProposal(utf8(want)).transaction.note).toBe(note);
  });
});
