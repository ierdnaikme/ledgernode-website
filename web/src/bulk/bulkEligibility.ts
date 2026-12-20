// Which rows a bulk action may change. `state` is a port of
// LedgerNode's BulkTransactionEligibility (Transactions/TransactionBulkMutationService.swift): the
// same blockers, in the same order, with the same messages, for the actions the website offers. The
// phone disables an action for the whole selection; the website instead sends each row that passes
// on its own and lists the others (E12), so `rowBlocker` asks the same question of one row at a time
// and adds E6 (balance adjustments, opening balances and archived accounts stay on the phone). No
// window, no document.

import type { MessageKey } from "../i18n/i18n";

/** The bulk actions of E12, named as in the Swift enum where one exists. Tags are the website's own. */
export type BulkAction = "delete" | "editDate" | "editCategory" | "editPayee" | "editNotes" | "addTag" | "removeTag";

export const bulkActions: readonly BulkAction[] = ["editCategory", "editPayee", "editDate", "editNotes", "addTag", "removeTag", "delete"];

/** BulkTransactionEligibilityBlocker, minus duplicate (not offered here). */
export type Blocker =
  | "emptySelection"
  | "requiresSimpleTransactions"
  | "requiresUnsplitTransactions"
  | "requiresSingleCurrency"
  | "requiresCompatibleCategoryKind";

/** BulkTransactionEligibilityBlocker.reason, as message keys with the same English text. */
export const blockerKeys = {
  emptySelection: "bulk.blocker.emptySelection",
  requiresSimpleTransactions: "bulk.blocker.requiresSimpleTransactions",
  requiresUnsplitTransactions: "bulk.blocker.requiresUnsplitTransactions",
  requiresSingleCurrency: "bulk.blocker.requiresSingleCurrency",
  requiresCompatibleCategoryKind: "bulk.blocker.requiresCompatibleCategoryKind",
} as const satisfies Record<Blocker, MessageKey>;

/** BulkTransactionSelectionItem. */
export interface SelectionItem {
  readonly id: string;
  readonly type: string;
  readonly currency: string;
  readonly isSplit: boolean;
}

/** BulkTransactionEligibility.isSimpleTransactionType. */
export function isSimpleType(type: string): boolean {
  return type === "expense" || type === "income" || type === "refund";
}

/** BulkTransactionEligibility.categoryKind. */
export function categoryKind(type: string): "expense" | "income" | null {
  switch (type) {
    case "expense":
    case "refund":
      return "expense";
    case "income":
      return "income";
    default:
      return null;
  }
}

/** BulkTransactionEligibility.state: null when enabled, otherwise the first blocker. */
export function state(action: BulkAction, selection: readonly SelectionItem[]): Blocker | null {
  if (selection.length === 0) {
    return "emptySelection";
  }
  switch (action) {
    case "delete":
    case "editDate":
    case "editNotes":
    case "addTag":
    case "removeTag":
      return null;
    case "editCategory": {
      if (!selection.every((item) => !item.isSplit)) {
        return "requiresUnsplitTransactions";
      }
      if (!selection.every((item) => isSimpleType(item.type))) {
        return "requiresSimpleTransactions";
      }
      const kinds = new Set(selection.map((item) => categoryKind(item.type)).filter((kind) => kind !== null));

      return kinds.size === 1 ? null : "requiresCompatibleCategoryKind";
    }
    case "editPayee":
      return selection.every((item) => isSimpleType(item.type)) ? null : "requiresSimpleTransactions";
  }
}

/** What the website knows about a selected row beyond BulkTransactionSelectionItem. */
export interface BulkItem extends SelectionItem {
  /** The account, or a transfer's other account, is archived (E6, trap 16). */
  readonly accountArchived: boolean;
}

const changeableTypes: ReadonlySet<string> = new Set(["expense", "income", "transfer", "refund"]);

/**
 * Why one row is skipped by an action, or null. The E6 rules come first, then the Swift blockers of
 * a selection of that row alone. `categoryKindWanted` is the kind of the chosen category: a row of the
 * other kind is skipped with requiresCompatibleCategoryKind.
 */
export function rowBlocker(action: BulkAction, item: BulkItem, categoryKindWanted?: "expense" | "income"): MessageKey | null {
  if (!changeableTypes.has(item.type)) {
    return "edit.blocked.type";
  }
  if (item.accountArchived) {
    return "edit.blocked.archived";
  }
  const blocker = state(action, [item]);
  if (blocker !== null) {
    return blockerKeys[blocker];
  }
  if (action === "editCategory" && categoryKindWanted !== undefined && categoryKind(item.type) !== categoryKindWanted) {
    return blockerKeys.requiresCompatibleCategoryKind;
  }

  return null;
}

/** A selection is at most the inbox's cap: one item per row (E10, E12). */
export const maxSelection = 256;
