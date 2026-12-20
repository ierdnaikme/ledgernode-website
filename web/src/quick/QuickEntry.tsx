// Quick entry: one keyboard-first palette
// that reads as a sentence. It has its add mode, its entry mode for correcting a waiting entry (the
// proposal it is given replaces the earlier item), and its edit mode with the delete and blocked
// views for one transaction of the list, and its review mode (edit mode opened from Needs Review,
// with the reason's word active), and the bulk mode of BulkMode.tsx for the selected rows.
// The amount is typed above the sentence; Tab walks the words; Enter picks a word's option and
// moves on; Cmd or Ctrl+Enter sends. It hands the proposal to the outbox, which seals it to the
// phone, and shows a toast with Undo (which withdraws).
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { buildDelete } from "../inbox/changes";
import { showToast } from "../app/Toast";
import { t } from "../i18n/i18n";
import type { Entry } from "../inbox/client";
import type { ReportClient } from "../reports/run";
import type { Proposal } from "../spec/proposal";
import { Dialog } from "../ui/Dialog";
import { useAsync } from "../views/useAsync";
import { readChoices } from "../entry/choices";
import { localToday } from "../entry/entryModel";
import type { NotSent } from "../bulk/SelectionBar";
import type { BulkAction } from "../bulk/bulkEligibility";
import { reviewItemId } from "../review/reviewData";
import { BulkMode } from "./BulkMode";
import { BlockedView, DeleteView } from "./Parts";
import { type ChangeRequest, loadChange } from "./quickLoad";
import { type EditContext, Form } from "./QuickForm";
import { type Outbox, undoSent } from "./QuickOutbox";

interface Props {
  readonly client: ReportClient;
  readonly inbox: Outbox;
  readonly onClose: () => void;
  /** Entry mode: the waiting entry's proposal to start from; sending replaces `replaces`. */
  readonly initialProposal?: Proposal | undefined;
  readonly replaces?: string | undefined;
  /** Entry mode: the state and reason of the entry being corrected, for the banner and the refused word. */
  readonly replacesState?: Entry["state"] | undefined;
  readonly reason?: string | null | undefined;
  /** Edit or delete mode: one transaction of the list. The proposal props are unused then. */
  readonly change?: ChangeRequest | undefined;
  /** The proposal kinds the phone takes (`inbox.accepts`); edit mode needs the update and delete kinds. */
  readonly accepts?: readonly string[] | undefined;
  /** Bulk mode: the selected transactions and the action to start on; the other props are unused then. */
  readonly bulk?: BulkRequest | undefined;
  /** The browser's local date; a test passes its own. */
  readonly today?: string | undefined;
}

/** What the palette needs to change the selected rows (QD8). */
export interface BulkRequest {
  readonly ids: readonly string[];
  readonly action: BulkAction;
  /** The actions the phone takes, for the tabs. */
  readonly actions: readonly BulkAction[];
  /** After a send: the rows left out, which stay selected. */
  readonly onDone: (notSent: readonly NotSent[]) => void;
}

export function QuickEntry(props: Props) {
  const { bulk } = props;
  if (bulk !== undefined) {
    return (
      <BulkMode
        client={props.client}
        inbox={props.inbox}
        ids={bulk.ids}
        action={bulk.action}
        actions={bulk.actions}
        undo={(itemIds) => undoSent(props.inbox, itemIds)}
        onClose={props.onClose}
        onDone={bulk.onDone}
        today={props.today}
      />
    );
  }

  return <Palette {...props} />;
}

function Palette({ client, inbox, onClose, initialProposal, replaces, replacesState, reason, change, accepts = [], today }: Props) {
  const data = useAsync(async () => {
    const choices = await readChoices(client);

    return { choices, loaded: change === undefined ? undefined : await loadChange(client, inbox, change, accepts, choices) };
  }, [client, change]);
  const [view, setView] = useState<"form" | "delete">(change?.mode === "delete" ? "delete" : "form");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // The form tells the dialog whether Escape should only close the open word.
  const cancel = useRef<() => boolean | undefined>(() => undefined);
  const entryMode = initialProposal !== undefined;
  const ready = data.status === "ready" ? data.value : null;
  const loaded = ready?.loaded;
  const deleting = view === "delete" && loaded?.canDelete === true;
  const blockedMessage = deleting || loaded === undefined || loaded === null ? null : loaded.blocked;
  const blocked = blockedMessage !== null;
  const mode = deleting ? "delete" : blocked ? "blocked" : change !== undefined ? (change.reviewReason === undefined ? "edit" : "review") : entryMode ? "entry" : "add";
  const formEdit: EditContext | undefined =
    loaded === undefined || loaded === null || loaded.blocked !== null || loaded.original === null || loaded.initial === null
      ? undefined
      : {
          row: loaded.facts.row,
          rules: loaded.rules,
          original: loaded.original,
          initial: loaded.initial,
          waitingItemId: loaded.waitingItemId,
          waitingDelete: loaded.waitingDelete,
          name: loaded.name,
          onDelete: loaded.canDelete && !loaded.waitingDelete ? () => setView("delete") : undefined,
        };

  // Esc in the delete view goes back to the form; it does not close the palette (when there is one).
  const back = (): void => {
    if (change?.mode === "delete") {
      onClose();
    } else {
      setFailed(false);
      setView("form");
    }
  };
  useLayoutEffect(() => {
    if (ready !== null && change !== undefined) {
      document.getElementById(deleting ? "qe-delete-back" : "qe-delete")?.focus();
    }
  }, [deleting]);

  const confirmDelete = async (): Promise<void> => {
    if (loaded === undefined || loaded === null) {
      return;
    }
    setBusy(true);
    setFailed(false);
    try {
      const sent = await inbox.propose(buildDelete(loaded.facts.row));
      showToast({ message: t("toast.sentDelete"), undo: () => undoSent(inbox, [sent.itemId]) });
      onClose();
    } catch {
      setBusy(false);
      setFailed(true);
    }
  };

  // Closing returns the focus to the transaction's row: in Transactions, or in the Needs review list.
  const returnTo =
    change === undefined
      ? document.getElementById("entry-open")
      : change.reviewReason === undefined
        ? document.querySelector<HTMLElement>(`#transactions-table tr.tx-row[data-transaction-id="${CSS.escape(change.transactionId)}"]`)
        : document.querySelector<HTMLElement>(`#review-list li[data-row-id="${CSS.escape(reviewItemId(change.reviewReason, change.transactionId))}"]`);
  const title = loaded === undefined || loaded === null ? "" : loaded.title;

  return (
    <Dialog
      id="quick-entry"
      class="quick-entry"
      data-mode={mode}
      aria-labelledby="qe-heading"
      returnTo={returnTo}
      onClose={onClose}
      onCancel={() => {
        if (deleting && change?.mode !== "delete") {
          back();

          return false;
        }

        return cancel.current();
      }}
    >
      <h2 id="qe-heading" class="visually-hidden">
        {mode === "delete" ? t("delete.heading") : change !== undefined ? t("edit.heading") : entryMode ? t("entry.editHeading") : t("entry.heading")}
      </h2>
      {data.status === "error" && <p class="error qe-state">{t("views.error")}</p>}
      {data.status === "loading" && (
        <p role="status" class="qe-state">
          {t("views.loading")}
        </p>
      )}
      {loaded === null && (
        <div class="qe-blocked">
          <div class="qe-main">
            <p class="hint" id="edit-gone">
              {t("edit.gone")}
            </p>
          </div>
          <div class="qe-foot">
            <span class="qe-keys" />
            <button type="button" class="outline" id="qe-blocked-close" onClick={onClose}>
              {t("quick.close")}
            </button>
          </div>
        </div>
      )}
      {blockedMessage !== null && (
        <BlockedView
          message={t(blockedMessage)}
          title={title}
          onDelete={loaded?.canDelete === true ? () => setView("delete") : undefined}
          onClose={onClose}
        />
      )}
      {deleting && (
        <DeleteView
          title={title}
          busy={busy}
          failed={failed}
          onBack={back}
          onConfirm={() => {
            void confirmDelete();
          }}
        />
      )}
      {ready !== null && (change === undefined || formEdit !== undefined) && (
        <div class="qe-slot" hidden={deleting}>
          <Form
            choices={ready.choices}
            inbox={inbox}
            onClose={onClose}
            initialProposal={initialProposal}
            replaces={replaces}
            replacesState={replacesState}
            reason={reason}
            edit={formEdit}
            reviewReason={change?.reviewReason}
            today={today ?? localToday()}
            cancel={cancel}
          />
        </div>
      )}
    </Dialog>
  );
}
