import { useEffect, useRef, useState } from "preact/hooks";
import { language } from "../i18n/current";
import { formatCount } from "../i18n/format";
import { type MessageKey, t } from "../i18n/i18n";
import type { KeyInfo } from "../keystore/keystore";
import type { Loaded } from "../net/sync";
import { ViewHead } from "./chrome";
import { Icon } from "./icons";
import { staleDays, syncedAt } from "./SyncLine";

/** The first 8 bytes of a hex key ID, in four groups: enough to compare by eye. */
export function fingerprint(keyIdHex: string): string {
  return (keyIdHex.slice(0, 16).match(/.{4}/g) ?? []).join(" ");
}

interface Props {
  readonly keys: KeyInfo;
  /** The answer of navigator.storage.persist() / persisted(); undefined before it resolves. */
  readonly persisted?: boolean | undefined;
  /** The loaded snapshot, once there is one. */
  readonly loaded?: Loaded | undefined;
}

export interface DataStatus {
  readonly ok: boolean;
  readonly problems: readonly string[];
}

/**
 * Overall status of the Data page (Design details, Data): green "Everything is in order" when the
 * snapshot is less than a day old, the keys are not exportable and storage is persisted; otherwise
 * amber, naming each problem.
 */
export function dataStatus(input: {
  readonly keys: KeyInfo;
  readonly persisted?: boolean | undefined;
  readonly loaded?: Loaded | undefined;
  readonly nowMs?: number;
}): DataStatus {
  const { keys, persisted, loaded, nowMs = Date.now() } = input;
  const problems: string[] = [];
  if (loaded !== undefined) {
    const days = staleDays(loaded.createdAtMs, nowMs);
    if (days !== null) {
      problems.push(days === 1 ? t("data.problem.staleOne") : t("data.problem.staleDays", { count: String(days) }));
    }
  }
  if (keys.exportable) {
    problems.push(t("data.problem.exportable"));
  }
  if (persisted === false) {
    problems.push(t("data.problem.notPersisted"));
  }

  return { ok: problems.length === 0, problems };
}

export interface TimingSegment {
  readonly step: string;
  readonly label: string;
  readonly ms: number;
  readonly share: number;
  readonly colour: string;
}

export interface TimingBarData {
  readonly totalMs: number;
  readonly segments: readonly TimingSegment[];
}

const stepKeys: Readonly<Record<string, MessageKey>> = {
  split: "data.step.split",
  header: "data.step.header",
  supported: "data.step.supported",
  pins: "data.step.pins",
  signature: "data.step.signature",
  version: "data.step.version",
  unwrap: "data.step.unwrap",
  decrypt: "data.step.decrypt",
  inflate: "data.step.inflate",
  validate: "data.step.validate",
  load: "data.step.load",
  anchors: "data.step.anchors",
  commit: "data.step.commit",
};

const stepColours = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-6)",
  "var(--chart-7)",
  "var(--chart-8)",
] as const;

/**
 * Turns `loaded.timings` into a single proportional bar (Design details, Data): `total` (`totalMs`)
 * is the label, never a segment; each remaining step is named in words.
 */
export function timingBreakdown(timings: Readonly<Record<string, number>>): TimingBarData {
  const entries = Object.entries(timings).filter(([name, ms]) => name !== "totalMs" && name !== "total" && Number.isFinite(ms) && ms > 0);
  const sum = entries.reduce((total, [, ms]) => total + ms, 0);
  const totalMs = typeof timings["totalMs"] === "number" && Number.isFinite(timings["totalMs"]) ? timings["totalMs"] : sum;
  const denom = sum > 0 ? sum : 1;
  const segments: TimingSegment[] = entries.map(([raw, ms], index) => {
    const step = raw.replace(/Ms$/, "");
    const key = stepKeys[step];

    return {
      step,
      label: key === undefined ? step : t(key),
      ms,
      share: ms / denom,
      colour: stepColours[index % stepColours.length]!,
    };
  });

  return { totalMs, segments };
}

export interface TableGroup {
  readonly id: string;
  readonly label: string;
  readonly rows: readonly { readonly table: string; readonly label: string; readonly count: number }[];
}

const groupDefs: readonly {
  readonly id: string;
  readonly heading: MessageKey;
  readonly tables: readonly { readonly name: string; readonly label: MessageKey }[];
}[] = [
  {
    id: "money",
    heading: "data.group.money",
    tables: [
      { name: "user_accounts", label: "data.table.user_accounts" },
      { name: "transactions", label: "data.table.transactions" },
      { name: "transaction_split_legs", label: "data.table.transaction_split_legs" },
      { name: "ledger_accounts", label: "data.table.ledger_accounts" },
      { name: "ledger_entries", label: "data.table.ledger_entries" },
    ],
  },
  {
    id: "names",
    heading: "data.group.names",
    tables: [
      { name: "categories", label: "data.table.categories" },
      { name: "payees", label: "data.table.payees" },
      { name: "tags", label: "data.table.tags" },
      { name: "transaction_tags", label: "data.table.transaction_tags" },
    ],
  },
  {
    id: "receipts",
    heading: "data.group.receipts",
    tables: [
      { name: "receipts", label: "data.table.receipts" },
      { name: "receipt_lines", label: "data.table.receipt_lines" },
      { name: "receipt_product_memories", label: "data.table.receipt_product_memories" },
      { name: "products", label: "data.table.products" },
      { name: "product_texts", label: "data.table.product_texts" },
      { name: "receipt_line_quantities", label: "data.table.receipt_line_quantities" },
    ],
  },
  {
    id: "review",
    heading: "data.group.review",
    tables: [
      { name: "transaction_review_reasons", label: "data.table.transaction_review_reasons" },
      { name: "transaction_reporting_dates", label: "data.table.transaction_reporting_dates" },
    ],
  },
];

/** Groups snapshot row counts into Money, Names and labels, Receipts, and Review and reporting. */
export function groupedRowCounts(rowCounts: Readonly<Record<string, number>>): readonly TableGroup[] {
  const seen = new Set<string>();
  const groups: TableGroup[] = [];
  for (const def of groupDefs) {
    const rows: { table: string; label: string; count: number }[] = [];
    for (const entry of def.tables) {
      const count = rowCounts[entry.name];
      if (count !== undefined) {
        seen.add(entry.name);
        rows.push({ table: entry.name, label: t(entry.label), count });
      }
    }
    if (rows.length > 0) {
      groups.push({ id: def.id, label: t(def.heading), rows });
    }
  }
  const extra = Object.entries(rowCounts)
    .filter(([table]) => !seen.has(table))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([table, count]) => ({ table, label: table, count }));
  if (extra.length > 0) {
    groups.push({ id: "other", label: t("data.group.other"), rows: extra });
  }

  return groups;
}

function kilobytes(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatMs(ms: number): string {
  return ms < 10 ? ms.toFixed(1) : String(Math.round(ms));
}

function FingerprintRow(props: { readonly id: string; readonly buttonId: string; readonly label: string; readonly value: string }) {
  const { id, buttonId, label, value } = props;
  const codeRef = useRef<HTMLElement>(null);
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  useEffect(
    () => () => {
      if (timer.current !== undefined) {
        window.clearTimeout(timer.current);
      }
    },
    [],
  );

  const selectFallback = (): void => {
    const node = codeRef.current;
    const selection = window.getSelection();
    if (node === null || selection === null) {
      return;
    }
    const range = document.createRange();
    range.selectNodeContents(node);
    selection.removeAllRanges();
    selection.addRange(range);
  };

  const copy = (): void => {
    const write = navigator.clipboard?.writeText?.bind(navigator.clipboard);
    if (write === undefined) {
      selectFallback();

      return;
    }
    void write(value).then(
      () => {
        setCopied(true);
        if (timer.current !== undefined) {
          window.clearTimeout(timer.current);
        }
        timer.current = window.setTimeout(() => {
          setCopied(false);
        }, 2000);
      },
      () => {
        selectFallback();
      },
    );
  };

  return (
    <div class="data-fp">
      <code ref={codeRef} id={id} class="mono">
        {value}
      </code>
      <button
        type="button"
        id={buttonId}
        class="data-copy"
        aria-label={t("data.copyLabel", { label })}
        title={copied ? t("data.copied") : t("data.copyLabel", { label })}
        data-copied={copied ? "true" : undefined}
        onClick={copy}
      >
        <Icon name={copied ? "check" : "copy"} size={14} />
      </button>
      <span class="visually-hidden" role="status">
        {copied ? t("data.copied") : ""}
      </span>
    </div>
  );
}

/** What a schema minor adds, in words: "review reasons and reporting dates included" (P11). */
export function formatAdditions(minor: number): string {
  const added: MessageKey[] = ["data.format.receipts", "data.format.inbox", "data.format.reviewReasons", "data.format.reportingDates", "data.format.products"];
  const parts = added.slice(0, Math.max(0, minor)).map((key) => t(key));
  if (parts.length === 0) {
    return "";
  }

  return t("data.format.included", { parts: new Intl.ListFormat(language, { type: "conjunction" }).format(parts) });
}

/** Below this, opening the snapshot reads as fast. */
const fastMs = 500;

/** The snapshot's received line, version, format, sizes and open timing bar (P11: an inset card). */
function SnapshotInfo({ loaded }: { readonly loaded: Loaded }) {
  const timings = timingBreakdown(loaded.timings);
  const received = syncedAt(loaded.createdAtMs, loaded.interfaceLanguage);
  const sourceText = loaded.source === "cache" ? t("data.source.cache") : t("data.source.server");
  const additions = formatAdditions(loaded.minor);

  return (
    <section id="snapshot-info" class="data-inset" aria-labelledby="snapshot-info-heading">
      <h3 id="snapshot-info-heading">{t("data.latestSnapshot")}</h3>
      <dl class="data-kv">
        <dt>{t("data.received")}</dt>
        <dd id="snapshot-received">
          {received} <span class="muted">· {sourceText}</span>
        </dd>
        <dt>{t("data.version")}</dt>
        <dd id="snapshot-version">{loaded.version}</dd>
        <dt>{t("data.format")}</dt>
        <dd>
          {t("data.schema")} <span id="snapshot-minor">1.{loaded.minor}</span>
          {additions !== "" && <span class="muted"> · {additions}</span>}
        </dd>
        <dt>{t("data.size")}</dt>
        <dd>
          {t("data.encrypted", { size: kilobytes(loaded.envelopeLength) })}{" "}
          <span class="muted">· {t("data.opened", { size: kilobytes(loaded.contentLength) })}</span>
        </dd>
      </dl>
      <div class="data-timings" id="snapshot-timings">
        <div class="data-timings-head">
          <p class="data-timings-label" id="snapshot-timings-total">
            {t("data.openedIn", { ms: formatMs(timings.totalMs) })}
          </p>
          {timings.totalMs < fastMs && <span class="data-fast">{t("data.fast")}</span>}
        </div>
        {timings.segments.length > 0 && (
          <>
            <div
              class="share-bar"
              role="img"
              aria-label={t("data.timingsBarLabel", {
                ms: formatMs(timings.totalMs),
                steps: timings.segments.map((segment) => `${segment.label} ${formatMs(segment.ms)} ms`).join(", "),
              })}
            >
              {timings.segments.map((segment) => (
                <span
                  key={segment.step}
                  class="share-part"
                  data-step={segment.step}
                  style={{ width: `${String(segment.share * 100)}%`, background: segment.colour }}
                />
              ))}
            </div>
            <ul class="share-legend data-timings-legend">
              {timings.segments.map((segment) => (
                <li key={segment.step} data-step={segment.step}>
                  <span class="share-dot" style={{ background: segment.colour }} aria-hidden="true" />
                  <span class="share-name">{segment.label}</span>
                  <span class="share-percent">{t("data.ms", { ms: formatMs(segment.ms) })}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </section>
  );
}

const groupHues: Readonly<Record<string, string>> = { money: "blue", names: "amber", receipts: "violet", review: "rose" };

/** Rows per table in hairline group cards, each with a bar scaled to the largest table (P11). */
function SnapshotContents({ loaded, technical }: { readonly loaded: Loaded; readonly technical: boolean }) {
  const groups = groupedRowCounts(loaded.rowCounts);
  const largest = Math.max(1, ...groups.flatMap((group) => group.rows.map((row) => row.count)));

  return (
    <section class="card" id="snapshot-contents" aria-labelledby="snapshot-contents-heading">
      <div class="data-contents-head">
        <h3 id="snapshot-contents-heading">{t("data.whatsInSnapshot")}</h3>
        <span class="data-contents-sub">{t("data.whatsInSnapshotSub")}</span>
      </div>
      <div id="snapshot-rows" class="data-groups">
        {groups.map((group) => (
          <section key={group.id} class={`data-group hue-${groupHues[group.id] ?? "slate"}`} data-group={group.id} aria-labelledby={`data-group-${group.id}`}>
            <h4 id={`data-group-${group.id}`}>{group.label}</h4>
            <table>
              <thead>
                <tr>
                  <th scope="col">{t("data.table")}</th>
                  <th scope="col" class="number">
                    {t("data.rows")}
                  </th>
                  <th scope="col" class="data-bar-col">
                    <span class="visually-hidden">{t("data.relativeSize")}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {group.rows.map((row) => (
                  <tr key={row.table}>
                    <th scope="row" class={technical ? "mono" : undefined}>
                      {technical ? row.table : row.label}
                    </th>
                    <td class="number" data-table={row.table}>
                      {formatCount(row.count, language)}
                    </td>
                    <td class="data-bar-col">
                      <span class="data-bar" aria-hidden="true">
                        <span style={{ width: row.count > 0 ? `max(3px, ${String((row.count / largest) * 100)}%)` : "0" }} />
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ))}
      </div>
    </section>
  );
}

/** "Storage is not persisted; the snapshot is 2 days old.": the problems as a sentence. */
function problemsSentence(problems: readonly string[]): string {
  const text = t("data.status.problemsLine", { problems: problems.join("; ") });

  return text.charAt(0).toLocaleUpperCase(language) + text.slice(1);
}

/**
 * What this browser holds (Design details, Data, R30, P11). Card 1: the heading with the Technical
 * names switch, one status banner ("Everything is in order" when fresh, non-exportable and persisted,
 * else amber naming each problem), then the latest snapshot and this browser side by side. Card 2:
 * the snapshot's rows per table, grouped.
 */
export function DataPanel({ keys, persisted, loaded }: Props) {
  const status = dataStatus({ keys, persisted, loaded });
  const [technical, setTechnical] = useState(false);

  return (
    <div class="view-stack" id="data-panel">
      <section class="card" aria-labelledby="data-panel-heading">
        <ViewHead
          id="data-panel-heading"
          icon="database"
          hue="slate"
          subtitle={t("data.subtitle")}
          actions={
            loaded === undefined ? undefined : (
              <label class="toggle-switch">
                <input
                  id="data-technical-names"
                  type="checkbox"
                  checked={technical}
                  onChange={(event) => {
                    setTechnical(event.currentTarget.checked);
                  }}
                />
                <span class="toggle-track" aria-hidden="true">
                  <span class="toggle-knob" />
                </span>
                {t("data.technicalNames")}
              </label>
            )
          }
        >
          {t("data.heading")}
        </ViewHead>
        <div id="data-status" class={status.ok ? "data-status ok" : "data-status warn"} data-status={status.ok ? "ok" : "warn"} role="status">
          <span class="data-status-icon" aria-hidden="true">
            <Icon name={status.ok ? "check" : "alert"} size={20} />
          </span>
          <div class="data-status-text">
            <p class="data-status-title" id="data-status-title">
              {status.ok ? t("data.status.ok") : t("data.status.attention")}
            </p>
            <p class="data-status-line" id="data-status-line">
              {status.ok ? t("data.status.okLine") : problemsSentence(status.problems)}
            </p>
          </div>
        </div>
        <div class="data-grid">
          {loaded === undefined ? null : <SnapshotInfo loaded={loaded} />}
          <section id="this-browser" class="data-inset" aria-labelledby="this-browser-heading">
            <h3 id="this-browser-heading">{t("data.thisBrowser")}</h3>
            <dl class="data-kv">
              <dt>{t("data.label")}</dt>
              <dd id="browser-label">{keys.label}</dd>
              <dt>{t("data.recipientKey")}</dt>
              <dd>
                <FingerprintRow
                  id="recipient-fingerprint"
                  buttonId="copy-recipient-fingerprint"
                  label={t("data.recipientKeyFingerprint")}
                  value={fingerprint(keys.recipientKeyId)}
                />
              </dd>
              <dt>{t("data.signingKey")}</dt>
              <dd>
                <FingerprintRow
                  id="signing-fingerprint"
                  buttonId="copy-signing-fingerprint"
                  label={t("data.signingKeyFingerprint")}
                  value={fingerprint(keys.signingKeyId)}
                />
              </dd>
            </dl>
            <p class="data-compare">{t("data.compare")}</p>
            <div class="data-checks">
              <p id="keys-exportable" class={keys.exportable ? "data-check neg" : "data-check ok"}>
                <Icon name={keys.exportable ? "alert" : "check"} size={16} />
                {keys.exportable ? t("data.keysExportable") : t("data.keysNotExportable")}
              </p>
              {persisted === undefined ? null : (
                <p id="storage-persisted" class={persisted ? "data-check ok" : "data-check warn"}>
                  <Icon name={persisted ? "check" : "alert"} size={16} />
                  {persisted ? t("data.storagePersisted") : t("data.storageNotPersisted")}
                </p>
              )}
            </div>
          </section>
        </div>
      </section>
      {loaded === undefined ? null : <SnapshotContents loaded={loaded} technical={technical} />}
    </div>
  );
}
