import vectors from "../../../spec/vectors/file-v1.json";
import { bytesToHex, utf8 } from "../crypto/bytes";
import { describe, expect, it } from "../test/runner";
import { decodeChange } from "./changes";
import { SpecError } from "./errors";
import { encodeFile, fileKind, fileText, maxFileName, maxFileSize } from "./file";
import { proposalReason } from "./proposal";

interface Case {
  name: string;
  input: string;
  expect: { ok: boolean; kind?: string; canonical?: boolean; reason?: string; code?: string };
}

const cases = vectors.proposal_cases as Case[];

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

describe("file-v1 proposal cases", () => {
  it("has the limits of inbox.md 7.1", () => {
    expect(vectors.limits.max_size).toBe(maxFileSize);
    expect(vectors.limits.max_name_scalars).toBe(maxFileName);
  });

  for (const c of cases.filter((x) => x.expect.ok)) {
    it(c.name, () => {
      const decoded = decodeChange(utf8(c.input));
      if (decoded.type !== "file") {
        throw new Error(`decoded as ${decoded.type}`);
      }
      expect(c.expect.kind).toBe(fileKind);
      const text = fileText(decoded.file);
      expect(text === c.input).toBe(c.expect.canonical === true);
      expect(JSON.parse(text)).toEqual(JSON.parse(c.input));
      if (c.expect.canonical === true) {
        expect(bytesToHex(encodeFile(decoded.file))).toBe(bytesToHex(utf8(c.input)));
      }
    });
  }

  const rejections = cases.filter((x) => !x.expect.ok);
  it("covers the three reasons a file proposal can have", () => {
    expect([...new Set(rejections.map((c) => c.expect.reason))].sort().join(",")).toBe("malformed,text_invalid,unsupported");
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
