// The mirror's tables: the frozen mirror shape of spec/mirror.md section 5. It is the Swift
// database schema's final shape for the tables the mirror carries, without `transactions.source_text`
// (raw voice and import text never leave the phone), and it still mirrors the Swift DDL (ledgernode
// LedgerNodeCore/Database/DatabaseMigrations.swift, the authority for every constant below) so the
// report SQL runs unchanged. web/mirrorddl_test.go keeps it equal to the spec's copy, table by
// table. The one allowed difference is a non-unique index: the spec leaves those out, and this file
// keeps the ones Phase 0 created for the report queries.

/** `user_accounts`. Source: ledgernode LedgerNodeCore/Database/DatabaseMigrations.swift, about line 160. Kept both unique indexes (invariants). */
export const userAccountsDdl = `
CREATE TABLE user_accounts (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) > 0),
    name TEXT NOT NULL CHECK (length(name) > 0),
    normalized_name TEXT NOT NULL CHECK (length(normalized_name) > 0),
    type TEXT NOT NULL
        CHECK (type IN ('checking', 'cash', 'savings', 'credit_card', 'other', 'loan', 'property')),
    currency TEXT NOT NULL
        CHECK (length(currency) = 3 AND currency = upper(currency)),
    opening_balance_minor INTEGER NOT NULL,
    opened_on TEXT NOT NULL
        CHECK (opened_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    balance_start_date TEXT NOT NULL
        CHECK (
            balance_start_date
            GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
        ),
    is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
    credit_balance_style TEXT NOT NULL DEFAULT 'owed'
        CHECK (credit_balance_style IN ('owed', 'signed')),
    is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
    created_at TEXT NOT NULL CHECK (length(created_at) > 0),
    updated_at TEXT NOT NULL CHECK (length(updated_at) > 0)
) STRICT;

CREATE UNIQUE INDEX user_accounts_normalized_name_unique
    ON user_accounts(normalized_name);

CREATE UNIQUE INDEX user_accounts_active_default_unique
    ON user_accounts(is_default)
    WHERE is_default = 1 AND is_archived = 0;
`;

/** `categories`. Source: ledgernode LedgerNodeCore/Database/DatabaseMigrations.swift, about line 206. Kept both unique indexes (invariants). */
export const categoriesDdl = `
CREATE TABLE categories (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) > 0),
    name TEXT NOT NULL CHECK (length(name) > 0),
    normalized_name TEXT NOT NULL CHECK (length(normalized_name) > 0),
    kind TEXT NOT NULL CHECK (kind IN ('expense', 'income')),
    description TEXT CHECK (description IS NULL OR length(description) <= 300),
    system_role TEXT
        CHECK (
            system_role IS NULL
            OR system_role IN ('uncategorized_expense', 'uncategorized_income')
        ),
    icon_name TEXT
        CHECK (
            icon_name IS NULL OR icon_name IN (
                'cart.fill', 'fork.knife', 'car.fill', 'airplane',
                'cross.case.fill', 'house.fill', 'bolt.fill', 'ticket.fill',
                'bag.fill', 'creditcard.fill', 'tag.fill', 'shippingbox.fill',
                'pawprint.fill', 'graduationcap.fill', 'gift.fill', 'figure.run',
                'gamecontroller.fill', 'phone.fill'
            )
        ),
    tint_name TEXT
        CHECK (
            tint_name IS NULL OR tint_name IN (
                'red', 'orange', 'yellow', 'green', 'mint', 'teal',
                'blue', 'indigo', 'purple', 'pink', 'brown'
            )
        ),
    is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
    created_at TEXT NOT NULL CHECK (length(created_at) > 0),
    updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
    CHECK (
        system_role IS NULL
        OR (system_role = 'uncategorized_expense' AND kind = 'expense')
        OR (system_role = 'uncategorized_income' AND kind = 'income')
    )
) STRICT;

CREATE UNIQUE INDEX categories_normalized_name_unique
    ON categories(normalized_name);

CREATE UNIQUE INDEX categories_system_role_unique
    ON categories(system_role)
    WHERE system_role IS NOT NULL;
`;

/** `payees`. Source: ledgernode LedgerNodeCore/Database/DatabaseMigrations.swift, about line 270. Kept the partial unique index on active names; left out payees_status_name and payees_merged_into. */
export const payeesDdl = `
CREATE TABLE payees (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) > 0),
    name TEXT NOT NULL
        CHECK (length(trim(name)) > 0 AND length(name) <= 200),
    normalized_name TEXT NOT NULL CHECK (length(normalized_name) > 0),
    deleted_at TEXT,
    merged_into_payee_id TEXT
        REFERENCES payees(id) ON DELETE RESTRICT,
    created_at TEXT NOT NULL CHECK (length(created_at) > 0),
    updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
    CHECK (merged_into_payee_id IS NULL OR merged_into_payee_id != id),
    CHECK (merged_into_payee_id IS NULL OR deleted_at IS NOT NULL)
) STRICT;

CREATE UNIQUE INDEX payees_active_normalized_name_unique
    ON payees(normalized_name)
    WHERE deleted_at IS NULL;
`;

/** `transactions`. Source: ledgernode LedgerNodeCore/Database/DatabaseMigrations.swift, about line 312. Kept only the plain indexes on transaction_date, account_id and category_id, which the reports lean on. */
export const transactionsDdl = `
CREATE TABLE transactions (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) > 0),
    type TEXT NOT NULL
        CHECK (
            type IN (
                'expense',
                'income',
                'transfer',
                'refund',
                'balance_adjustment',
                'opening_balance'
            )
        ),
    transaction_date TEXT NOT NULL
        CHECK (
            transaction_date
            GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
        ),
    amount_minor INTEGER NOT NULL,
    currency TEXT NOT NULL
        CHECK (length(currency) = 3 AND currency = upper(currency)),
    account_id TEXT NOT NULL REFERENCES user_accounts(id),
    to_account_id TEXT REFERENCES user_accounts(id),
    to_amount_minor INTEGER,
    to_currency TEXT
        CHECK (
            to_currency IS NULL
            OR (length(to_currency) = 3 AND to_currency = upper(to_currency))
        ),
    category_id TEXT REFERENCES categories(id),
    payee_id TEXT REFERENCES payees(id) ON DELETE RESTRICT,
    note TEXT,
    target_balance_minor INTEGER,
    linked_transaction_id TEXT
        REFERENCES transactions(id) ON DELETE SET NULL,
    source TEXT NOT NULL
        CHECK (source IN ('manual', 'voice', 'csv_import', 'bank_import', 'connector_import')),
    created_at TEXT NOT NULL CHECK (length(created_at) > 0),
    updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
    semantic_revision INTEGER NOT NULL DEFAULT 0 CHECK (semantic_revision >= 0),
    CHECK (
        (type IN ('expense', 'income', 'transfer', 'refund') AND amount_minor > 0)
        OR (type = 'balance_adjustment' AND amount_minor != 0)
        OR type = 'opening_balance'
    ),
    CHECK (
        (
            type = 'transfer'
            AND to_account_id IS NOT NULL
            AND to_account_id != account_id
            AND to_amount_minor > 0
            AND to_currency IS NOT NULL
        )
        OR (
            type != 'transfer'
            AND to_account_id IS NULL
            AND to_amount_minor IS NULL
            AND to_currency IS NULL
        )
    ),
    CHECK (
        type IN ('expense', 'income')
        OR (type = 'refund' AND category_id IS NOT NULL)
        OR (
            type IN ('transfer', 'balance_adjustment', 'opening_balance')
            AND category_id IS NULL
        )
    ),
    CHECK (
        (type = 'balance_adjustment' AND target_balance_minor IS NOT NULL)
        OR (type != 'balance_adjustment' AND target_balance_minor IS NULL)
    ),
    CHECK (
        type IN ('expense', 'income', 'refund')
        OR payee_id IS NULL
    ),
    CHECK (type = 'refund' OR linked_transaction_id IS NULL)
) STRICT;

CREATE INDEX transactions_date ON transactions(transaction_date);

CREATE INDEX transactions_account ON transactions(account_id);

CREATE INDEX transactions_category ON transactions(category_id);
`;

/** `transaction_split_legs`. Source: ledgernode LedgerNodeCore/Database/DatabaseMigrations.swift, about line 488. No indexes. */
export const transactionSplitLegsDdl = `
CREATE TABLE transaction_split_legs (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) > 0),
    transaction_id TEXT NOT NULL
        REFERENCES transactions(id) ON DELETE CASCADE,
    category_id TEXT NOT NULL
        REFERENCES categories(id) ON DELETE RESTRICT,
    amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
    note TEXT,
    line_order INTEGER NOT NULL CHECK (line_order >= 0),
    created_at TEXT NOT NULL CHECK (length(created_at) > 0),
    UNIQUE (transaction_id, line_order),
    UNIQUE (transaction_id, category_id)
) STRICT;
`;

/** `ledger_accounts`. Source: ledgernode LedgerNodeCore/Database/DatabaseMigrations.swift, about line 425. Kept the three partial unique indexes (invariants). */
export const ledgerAccountsDdl = `
CREATE TABLE ledger_accounts (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) > 0),
    kind TEXT NOT NULL
        CHECK (
            kind IN (
                'user_account',
                'expense_category',
                'income_category',
                'opening_equity',
                'adjustment_equity',
                'fx_clearing'
            )
        ),
    currency TEXT NOT NULL
        CHECK (length(currency) = 3 AND currency = upper(currency)),
    user_account_id TEXT REFERENCES user_accounts(id) ON DELETE CASCADE,
    category_id TEXT REFERENCES categories(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL CHECK (length(created_at) > 0),
    CHECK (
        (
            kind = 'user_account'
            AND user_account_id IS NOT NULL
            AND category_id IS NULL
        )
        OR (
            kind IN ('expense_category', 'income_category')
            AND user_account_id IS NULL
            AND category_id IS NOT NULL
        )
        OR (
            kind IN ('opening_equity', 'adjustment_equity', 'fx_clearing')
            AND user_account_id IS NULL
            AND category_id IS NULL
        )
    )
) STRICT;

CREATE UNIQUE INDEX ledger_accounts_user_account_unique
    ON ledger_accounts(user_account_id)
    WHERE kind = 'user_account';
CREATE UNIQUE INDEX ledger_accounts_category_currency_unique
    ON ledger_accounts(category_id, currency)
    WHERE kind IN ('expense_category', 'income_category');
CREATE UNIQUE INDEX ledger_accounts_internal_currency_unique
    ON ledger_accounts(kind, currency)
    WHERE kind IN ('opening_equity', 'adjustment_equity', 'fx_clearing');
`;

/** `ledger_entries`. Source: ledgernode LedgerNodeCore/Database/DatabaseMigrations.swift, about line 472. Kept both plain indexes (every report joins on them). */
export const ledgerEntriesDdl = `
CREATE TABLE ledger_entries (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) > 0),
    transaction_id TEXT NOT NULL
        REFERENCES transactions(id) ON DELETE CASCADE,
    ledger_account_id TEXT NOT NULL
        REFERENCES ledger_accounts(id) ON DELETE RESTRICT,
    side TEXT NOT NULL CHECK (side IN ('debit', 'credit')),
    amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
    line_order INTEGER NOT NULL CHECK (line_order >= 0),
    created_at TEXT NOT NULL CHECK (length(created_at) > 0),
    UNIQUE (transaction_id, line_order)
) STRICT;

CREATE INDEX ledger_entries_transaction ON ledger_entries(transaction_id);
CREATE INDEX ledger_entries_ledger_account ON ledger_entries(ledger_account_id);
`;

/** `tags`. Source: ledgernode LedgerNodeCore/Database/TagsMigration.swift, about line 7. STRICT, as in Swift. */
export const tagsDdl = `
CREATE TABLE tags (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) > 0),
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
    normalized_name TEXT NOT NULL UNIQUE CHECK (length(normalized_name) > 0),
    is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
    created_at TEXT NOT NULL CHECK (length(created_at) > 0),
    updated_at TEXT NOT NULL CHECK (length(updated_at) > 0)
) STRICT;
`;

/** `transaction_tags`. Source: ledgernode LedgerNodeCore/Database/TagsMigration.swift, about line 16. The plain index transaction_tags_tag is left out. */
export const transactionTagsDdl = `
CREATE TABLE transaction_tags (
    transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL CHECK (length(created_at) > 0),
    PRIMARY KEY (transaction_id, tag_id)
) STRICT;
`;

/** `receipts`. Source: ledgernode LedgerNodeCore/Database/ReceiptSchema.swift, about line 12. Not STRICT in Swift either. */
export const receiptsDdl = `
CREATE TABLE receipts (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) > 0),
    transaction_id TEXT NOT NULL UNIQUE
        REFERENCES transactions(id) ON DELETE CASCADE,
    currency TEXT NOT NULL CHECK (length(currency) = 3 AND currency = upper(currency)),
    receipt_date TEXT CHECK (
        receipt_date IS NULL
        OR receipt_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    ),
    lines_total_minor INTEGER NOT NULL CHECK (lines_total_minor > 0),
    paid_another_way_minor INTEGER NOT NULL CHECK (paid_another_way_minor >= 0),
    paid_another_way_coverage TEXT NOT NULL
        CHECK (paid_another_way_coverage IN ('all_lines', 'food_lines')),
    applied_amount_minor INTEGER NOT NULL CHECK (applied_amount_minor > 0),
    parser_version INTEGER NOT NULL CHECK (parser_version > 0),
    created_at TEXT NOT NULL CHECK (length(created_at) > 0),
    updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
    CHECK (lines_total_minor - paid_another_way_minor = applied_amount_minor),
    CHECK (paid_another_way_minor > 0 OR paid_another_way_coverage = 'all_lines')
);
`;

/** `receipt_lines`. Source: ledgernode LedgerNodeCore/Database/ReceiptSchema.swift, about line 32. Not STRICT in Swift either. */
export const receiptLinesDdl = `
CREATE TABLE receipt_lines (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) > 0),
    receipt_id TEXT NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
    line_order INTEGER NOT NULL CHECK (line_order >= 0),
    description TEXT NOT NULL,
    normalized_key TEXT NOT NULL,
    gross_minor INTEGER NOT NULL CHECK (gross_minor > 0),
    discount_minor INTEGER NOT NULL CHECK (discount_minor >= 0),
    net_minor INTEGER NOT NULL CHECK (net_minor >= 0),
    product_type TEXT NOT NULL CHECK (length(product_type) > 0),
    category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
    UNIQUE (receipt_id, line_order),
    CHECK (net_minor = gross_minor - discount_minor)
);
`;

/** `receipt_product_memories`. Source: ledgernode LedgerNodeCore/Database/ReceiptSchema.swift, about line 51. Not STRICT in Swift either. */
export const receiptProductMemoriesDdl = `
CREATE TABLE receipt_product_memories (
    normalized_key TEXT PRIMARY KEY NOT NULL CHECK (length(normalized_key) > 0),
    display_text TEXT NOT NULL CHECK (length(display_text) > 0),
    product_type TEXT NOT NULL CHECK (length(product_type) > 0),
    category_override_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
    confirmed_count INTEGER NOT NULL CHECK (confirmed_count > 0),
    updated_at TEXT NOT NULL CHECK (length(updated_at) > 0)
);
`;

/**
 * `transaction_review_reasons` (schema 1.3). Source: spec/mirror.md section 5. Unlike the Swift table it does
 * not list the reasons in a CHECK, so a reason the app adds later cannot fail a load (E9).
 */
export const transactionReviewReasonsDdl = `
CREATE TABLE transaction_review_reasons (
    transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 64),
    status TEXT NOT NULL CHECK (status IN ('active', 'dismissed')),
    created_at TEXT NOT NULL CHECK (length(created_at) > 0),
    updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
    PRIMARY KEY (transaction_id, reason)
) STRICT;
`;

/** `transaction_reporting_dates` (schema 1.4). Source: spec/mirror.md section 5. */
export const transactionReportingDatesDdl = `
CREATE TABLE transaction_reporting_dates (
    transaction_id TEXT PRIMARY KEY NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    reporting_date TEXT NOT NULL CHECK (reporting_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
) STRICT;
`;

/** `products` (schema 1.5). Source: spec/mirror.md section 5. */
export const productsDdl = `
CREATE TABLE products (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) > 0),
    name TEXT NOT NULL CHECK (length(name) > 0),
    common_name TEXT CHECK (common_name IS NULL OR length(common_name) > 0)
) STRICT;
`;

/** `product_texts` (schema 1.5). Source: spec/mirror.md section 5. */
export const productTextsDdl = `
CREATE TABLE product_texts (
    normalized_key TEXT PRIMARY KEY NOT NULL CHECK (length(normalized_key) > 0),
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE
) STRICT;
`;

/** `receipt_line_quantities` (schema 1.5). Source: spec/mirror.md section 5. */
export const receiptLineQuantitiesDdl = `
CREATE TABLE receipt_line_quantities (
    receipt_line_id TEXT PRIMARY KEY NOT NULL REFERENCES receipt_lines(id) ON DELETE CASCADE,
    amount INTEGER NOT NULL CHECK (amount > 0),
    unit TEXT NOT NULL CHECK (unit IN ('ml', 'g', 'piece'))
) STRICT;
`;

/** The DDL in creation order: parents before the tables that reference them. */
export const schemaDdl: readonly { readonly table: string; readonly sql: string }[] = [
  { table: "user_accounts", sql: userAccountsDdl },
  { table: "categories", sql: categoriesDdl },
  { table: "payees", sql: payeesDdl },
  { table: "transactions", sql: transactionsDdl },
  { table: "transaction_split_legs", sql: transactionSplitLegsDdl },
  { table: "ledger_accounts", sql: ledgerAccountsDdl },
  { table: "ledger_entries", sql: ledgerEntriesDdl },
  { table: "tags", sql: tagsDdl },
  { table: "transaction_tags", sql: transactionTagsDdl },
  { table: "receipts", sql: receiptsDdl },
  { table: "receipt_lines", sql: receiptLinesDdl },
  { table: "receipt_product_memories", sql: receiptProductMemoriesDdl },
  { table: "transaction_review_reasons", sql: transactionReviewReasonsDdl },
  { table: "transaction_reporting_dates", sql: transactionReportingDatesDdl },
  { table: "products", sql: productsDdl },
  { table: "product_texts", sql: productTextsDdl },
  { table: "receipt_line_quantities", sql: receiptLineQuantitiesDdl },
];
