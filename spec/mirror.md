# Mirror content, schema 1.0, 1.1, 1.2, 1.3, 1.4 and 1.5

> **Status: frozen.** Mirror content schema 1.0 through 1.5.

The mirror is the JSON that sits inside an envelope ([`envelope.md`](envelope.md)). It is a
versioned projection of the phone's ledger. It is not the backup snapshot, which changes with every
pre-release baseline reset. [`mirror-schema-v1.json`](mirror-schema-v1.json) states the same
shape as JSON Schema (draft 2020-12). Both are frozen together. If they
ever disagree, this document wins, and the fix needs a version bump.

## 1. Top level

Schema 1.0 has exactly these members:

```json
{
  "anchors": { "account_balances": [ ], "category_months": [ ], "months": [ ] },
  "base_currency": "EUR",
  "interface_language": "en",
  "tables": {
    "categories": [ ], "ledger_accounts": [ ], "ledger_entries": [ ], "payees": [ ], "tags": [ ],
    "transaction_split_legs": [ ], "transaction_tags": [ ], "transactions": [ ], "user_accounts": [ ]
  }
}
```

Schema 1.1 adds `receipts`, `receipt_lines` and `receipt_product_memories` to `tables`, and adds
nothing else.

Schema 1.2 adds one top-level member, `inbox`, to the members of 1.1 and adds no table (section 9):

```json
{
  "anchors": { },
  "base_currency": "EUR",
  "inbox": { "accepts": [ ], "outcomes": [ ] },
  "interface_language": "en",
  "tables": { }
}
```

Schema 1.3 adds one table, `transaction_review_reasons`, to the tables of 1.2 and adds no top-level
member (section 10). The members are those of 1.2, and `tables` also holds
`transaction_review_reasons`.

Schema 1.4 adds one table, `transaction_reporting_dates`, to the tables of 1.3 and adds no top-level
member (section 11). The members are those of 1.3, and `tables` also holds
`transaction_reporting_dates`.

Schema 1.5 adds three tables, `products`, `product_texts` and `receipt_line_quantities`, to the tables
of 1.4 and adds no top-level member (section 12). The members are those of 1.4, and `tables` also
holds the three.

- `base_currency` is three uppercase ASCII letters.
- `interface_language` is one of `en`, `fr`, `de`, `pt` and `ro`. It is the app's resolved
  interface language (D9): `system` becomes the language the app actually shows.
- The envelope header's `mirror_schema_major` is `1`, and `mirror_schema_minor` is `0`, `1`, `2`,
  `3`, `4` or `5`. Content of minor 0 has the 1.0 members. Content of minor 1 has the 1.1 members.
  Content of minor 2 has the 1.2 members: the 1.1 members and `inbox`. Content of minor 3 has the
  1.3 members: the 1.2 members, with `transaction_review_reasons` among the tables. Content of minor
  4 has the 1.4 members: the 1.3 members, with `transaction_reporting_dates` among the tables. Content
  of minor 5 has the 1.5 members: the 1.4 members, with the three product tables among the tables.

## 2. Rows

Each table is an array of row objects (the same shape the app stores, one object per SQLite row).

- A row's members are **exactly** that table's frozen columns, listed in section 4. Every column is
  present. A missing, extra or renamed member is `mirror.malformed`.
- Column names are the SQLite names: snake_case.
- NULL is the JSON value `null`. A column that is not nullable MUST NOT be `null`.
- TEXT is a JSON string. INTEGER is a JSON integer within plus or minus (2^53 - 1), and a boolean
  is the integer 0 or 1. No column is REAL.
- `transactions.source_text` is not a column of the mirror. It holds raw voice and import text,
  and no view needs it.

**Row keys.** TEXT key columns (`id`, `*_id`, and `normalized_key`) carry the text the app
stores. For the identifiers that is Swift's upper-case `uuidString` today. They are **not**
protocol UUIDs, and the lowercase rule of [`conventions.md`](conventions.md) does not apply to
them. A reader checks row values only through the DDL in section 5: types, CHECK, UNIQUE and
foreign keys. It does not parse them, lowercase them or compare them to a pattern.

**Row order.** Writers order rows by primary key, comparing the UTF-8 bytes of the text. That is
SQLite's BINARY collation, and it equals ASCII order for ASCII text. `transaction_tags` is ordered
by `transaction_id`, then `tag_id`. `transaction_review_reasons` is ordered by `transaction_id`, then
`reason`. This exists so that equal ledgers give equal bytes. A reader
MUST NOT check the order and MUST NOT depend on it.

**Which rows ship.** Every row of every table, except:

- `payees`: only payees referenced by `transactions.payee_id`, plus, repeatedly, the payees their
  `merged_into_payee_id` points to. (The owner's data has 1,360 payees for 1,179 transactions.)
- `receipt_product_memories`: only memories whose `normalized_key` appears in a shipped
  `receipt_lines` row.

`transaction_review_reasons` ships every row, active and dismissed, for every shipped transaction.

`transaction_reporting_dates` ships one row for every shipped transaction that has a non-null
`reporting_date`, ordered by `transaction_id` (UTF-8 bytes).

`products`, `product_texts` and `receipt_line_quantities` ship only what a shipped receipt line leads to
(section 12).

The foreign keys in the DDL hold within the shipped rows. A reader loads the rows with foreign keys
enforced and reports a violation as `mirror.constraint`.

## 3. The minor-version rule

Within major version 1, a new minor may add top-level members and new tables, and nothing else.
Take a reader that supports minor *m* and an envelope with minor *n*:

- If *n* <= *m*, the content MUST have exactly the members defined for *n*.
- If *n* > *m*, the members defined up to *m* are required and checked strictly. Any other top-level
  member or table is ignored and not loaded.

Rows of a table the reader knows MUST always have exactly that table's columns. A view that needs
a later minor than the envelope carries says so ("Update LedgerNode on your iPhone to see
products"), and the other views keep working. A new major version is a new envelope version.

## 4. Frozen tables and columns

"Since" is the minor that added the table. Types are SQLite storage classes. The order within a
table is the DDL order.

| Table | Since | Column | Type | Nullable |
|---|---|---|---|---|
| `user_accounts` | 1.0 | `id` | TEXT | no |
| `user_accounts` | 1.0 | `name` | TEXT | no |
| `user_accounts` | 1.0 | `normalized_name` | TEXT | no |
| `user_accounts` | 1.0 | `type` | TEXT | no |
| `user_accounts` | 1.0 | `currency` | TEXT | no |
| `user_accounts` | 1.0 | `opening_balance_minor` | INTEGER | no |
| `user_accounts` | 1.0 | `opened_on` | TEXT | no |
| `user_accounts` | 1.0 | `balance_start_date` | TEXT | no |
| `user_accounts` | 1.0 | `is_default` | INTEGER | no |
| `user_accounts` | 1.0 | `credit_balance_style` | TEXT | no |
| `user_accounts` | 1.0 | `is_archived` | INTEGER | no |
| `user_accounts` | 1.0 | `created_at` | TEXT | no |
| `user_accounts` | 1.0 | `updated_at` | TEXT | no |
| `categories` | 1.0 | `id` | TEXT | no |
| `categories` | 1.0 | `name` | TEXT | no |
| `categories` | 1.0 | `normalized_name` | TEXT | no |
| `categories` | 1.0 | `kind` | TEXT | no |
| `categories` | 1.0 | `description` | TEXT | yes |
| `categories` | 1.0 | `system_role` | TEXT | yes |
| `categories` | 1.0 | `icon_name` | TEXT | yes |
| `categories` | 1.0 | `tint_name` | TEXT | yes |
| `categories` | 1.0 | `is_archived` | INTEGER | no |
| `categories` | 1.0 | `created_at` | TEXT | no |
| `categories` | 1.0 | `updated_at` | TEXT | no |
| `payees` | 1.0 | `id` | TEXT | no |
| `payees` | 1.0 | `name` | TEXT | no |
| `payees` | 1.0 | `normalized_name` | TEXT | no |
| `payees` | 1.0 | `deleted_at` | TEXT | yes |
| `payees` | 1.0 | `merged_into_payee_id` | TEXT | yes |
| `payees` | 1.0 | `created_at` | TEXT | no |
| `payees` | 1.0 | `updated_at` | TEXT | no |
| `transactions` | 1.0 | `id` | TEXT | no |
| `transactions` | 1.0 | `type` | TEXT | no |
| `transactions` | 1.0 | `transaction_date` | TEXT | no |
| `transactions` | 1.0 | `amount_minor` | INTEGER | no |
| `transactions` | 1.0 | `currency` | TEXT | no |
| `transactions` | 1.0 | `account_id` | TEXT | no |
| `transactions` | 1.0 | `to_account_id` | TEXT | yes |
| `transactions` | 1.0 | `to_amount_minor` | INTEGER | yes |
| `transactions` | 1.0 | `to_currency` | TEXT | yes |
| `transactions` | 1.0 | `category_id` | TEXT | yes |
| `transactions` | 1.0 | `payee_id` | TEXT | yes |
| `transactions` | 1.0 | `note` | TEXT | yes |
| `transactions` | 1.0 | `target_balance_minor` | INTEGER | yes |
| `transactions` | 1.0 | `linked_transaction_id` | TEXT | yes |
| `transactions` | 1.0 | `source` | TEXT | no |
| `transactions` | 1.0 | `created_at` | TEXT | no |
| `transactions` | 1.0 | `updated_at` | TEXT | no |
| `transactions` | 1.0 | `semantic_revision` | INTEGER | no |
| `transaction_split_legs` | 1.0 | `id` | TEXT | no |
| `transaction_split_legs` | 1.0 | `transaction_id` | TEXT | no |
| `transaction_split_legs` | 1.0 | `category_id` | TEXT | no |
| `transaction_split_legs` | 1.0 | `amount_minor` | INTEGER | no |
| `transaction_split_legs` | 1.0 | `note` | TEXT | yes |
| `transaction_split_legs` | 1.0 | `line_order` | INTEGER | no |
| `transaction_split_legs` | 1.0 | `created_at` | TEXT | no |
| `ledger_accounts` | 1.0 | `id` | TEXT | no |
| `ledger_accounts` | 1.0 | `kind` | TEXT | no |
| `ledger_accounts` | 1.0 | `currency` | TEXT | no |
| `ledger_accounts` | 1.0 | `user_account_id` | TEXT | yes |
| `ledger_accounts` | 1.0 | `category_id` | TEXT | yes |
| `ledger_accounts` | 1.0 | `created_at` | TEXT | no |
| `ledger_entries` | 1.0 | `id` | TEXT | no |
| `ledger_entries` | 1.0 | `transaction_id` | TEXT | no |
| `ledger_entries` | 1.0 | `ledger_account_id` | TEXT | no |
| `ledger_entries` | 1.0 | `side` | TEXT | no |
| `ledger_entries` | 1.0 | `amount_minor` | INTEGER | no |
| `ledger_entries` | 1.0 | `line_order` | INTEGER | no |
| `ledger_entries` | 1.0 | `created_at` | TEXT | no |
| `tags` | 1.0 | `id` | TEXT | no |
| `tags` | 1.0 | `name` | TEXT | no |
| `tags` | 1.0 | `normalized_name` | TEXT | no |
| `tags` | 1.0 | `is_archived` | INTEGER | no |
| `tags` | 1.0 | `created_at` | TEXT | no |
| `tags` | 1.0 | `updated_at` | TEXT | no |
| `transaction_tags` | 1.0 | `transaction_id` | TEXT | no |
| `transaction_tags` | 1.0 | `tag_id` | TEXT | no |
| `transaction_tags` | 1.0 | `created_at` | TEXT | no |
| `receipts` | 1.1 | `id` | TEXT | no |
| `receipts` | 1.1 | `transaction_id` | TEXT | no |
| `receipts` | 1.1 | `currency` | TEXT | no |
| `receipts` | 1.1 | `receipt_date` | TEXT | yes |
| `receipts` | 1.1 | `lines_total_minor` | INTEGER | no |
| `receipts` | 1.1 | `paid_another_way_minor` | INTEGER | no |
| `receipts` | 1.1 | `paid_another_way_coverage` | TEXT | no |
| `receipts` | 1.1 | `applied_amount_minor` | INTEGER | no |
| `receipts` | 1.1 | `parser_version` | INTEGER | no |
| `receipts` | 1.1 | `created_at` | TEXT | no |
| `receipts` | 1.1 | `updated_at` | TEXT | no |
| `receipt_lines` | 1.1 | `id` | TEXT | no |
| `receipt_lines` | 1.1 | `receipt_id` | TEXT | no |
| `receipt_lines` | 1.1 | `line_order` | INTEGER | no |
| `receipt_lines` | 1.1 | `description` | TEXT | no |
| `receipt_lines` | 1.1 | `normalized_key` | TEXT | no |
| `receipt_lines` | 1.1 | `gross_minor` | INTEGER | no |
| `receipt_lines` | 1.1 | `discount_minor` | INTEGER | no |
| `receipt_lines` | 1.1 | `net_minor` | INTEGER | no |
| `receipt_lines` | 1.1 | `product_type` | TEXT | no |
| `receipt_lines` | 1.1 | `category_id` | TEXT | no |
| `receipt_product_memories` | 1.1 | `normalized_key` | TEXT | no |
| `receipt_product_memories` | 1.1 | `display_text` | TEXT | no |
| `receipt_product_memories` | 1.1 | `product_type` | TEXT | no |
| `receipt_product_memories` | 1.1 | `category_override_id` | TEXT | yes |
| `receipt_product_memories` | 1.1 | `confirmed_count` | INTEGER | no |
| `receipt_product_memories` | 1.1 | `updated_at` | TEXT | no |
| `transaction_review_reasons` | 1.3 | `transaction_id` | TEXT | no |
| `transaction_review_reasons` | 1.3 | `reason` | TEXT | no |
| `transaction_review_reasons` | 1.3 | `status` | TEXT | no |
| `transaction_review_reasons` | 1.3 | `created_at` | TEXT | no |
| `transaction_review_reasons` | 1.3 | `updated_at` | TEXT | no |
| `transaction_reporting_dates` | 1.4 | `transaction_id` | TEXT | no |
| `transaction_reporting_dates` | 1.4 | `reporting_date` | TEXT | no |
| `products` | 1.5 | `id` | TEXT | no |
| `products` | 1.5 | `name` | TEXT | no |
| `products` | 1.5 | `common_name` | TEXT | yes |
| `product_texts` | 1.5 | `normalized_key` | TEXT | no |
| `product_texts` | 1.5 | `product_id` | TEXT | no |
| `receipt_line_quantities` | 1.5 | `receipt_line_id` | TEXT | no |
| `receipt_line_quantities` | 1.5 | `amount` | INTEGER | no |
| `receipt_line_quantities` | 1.5 | `unit` | TEXT | no |

## 5. Reference DDL

This is the DDL the browser loads the rows into. It is the Swift schema's final shape for these
tables, without `transactions.source_text` and without non-unique indexes. The checks it states
are part of the contract: a row that breaks one is `mirror.constraint`. Receipt tables are not
`STRICT` in Swift, so they are not here either, and the reader's own type checks cover the gap.

`transaction_review_reasons` (1.3) is the one place where this DDL deliberately differs from the
Swift DDL: the Swift table lists the reasons the app has today in a CHECK, and this one does not
(section 10). A reason the app adds later therefore cannot fail a browser's load.

The product tables (1.5) are not the app's tables: the phone builds their rows for the mirror
(section 12).

```sql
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

CREATE TABLE tags (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) > 0),
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
    normalized_name TEXT NOT NULL UNIQUE CHECK (length(normalized_name) > 0),
    is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
    created_at TEXT NOT NULL CHECK (length(created_at) > 0),
    updated_at TEXT NOT NULL CHECK (length(updated_at) > 0)
) STRICT;

CREATE TABLE transaction_tags (
    transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL CHECK (length(created_at) > 0),
    PRIMARY KEY (transaction_id, tag_id)
) STRICT;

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

CREATE TABLE receipt_product_memories (
    normalized_key TEXT PRIMARY KEY NOT NULL CHECK (length(normalized_key) > 0),
    display_text TEXT NOT NULL CHECK (length(display_text) > 0),
    product_type TEXT NOT NULL CHECK (length(product_type) > 0),
    category_override_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
    confirmed_count INTEGER NOT NULL CHECK (confirmed_count > 0),
    updated_at TEXT NOT NULL CHECK (length(updated_at) > 0)
);

CREATE TABLE transaction_review_reasons (
    transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 64),
    status TEXT NOT NULL CHECK (status IN ('active', 'dismissed')),
    created_at TEXT NOT NULL CHECK (length(created_at) > 0),
    updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
    PRIMARY KEY (transaction_id, reason)
) STRICT;

CREATE TABLE transaction_reporting_dates (
    transaction_id TEXT PRIMARY KEY NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    reporting_date TEXT NOT NULL CHECK (reporting_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
) STRICT;

CREATE TABLE products (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) > 0),
    name TEXT NOT NULL CHECK (length(name) > 0),
    common_name TEXT CHECK (common_name IS NULL OR length(common_name) > 0)
) STRICT;

CREATE TABLE product_texts (
    normalized_key TEXT PRIMARY KEY NOT NULL CHECK (length(normalized_key) > 0),
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE
) STRICT;

CREATE TABLE receipt_line_quantities (
    receipt_line_id TEXT PRIMARY KEY NOT NULL REFERENCES receipt_lines(id) ON DELETE CASCADE,
    amount INTEGER NOT NULL CHECK (amount > 0),
    unit TEXT NOT NULL CHECK (unit IN ('ml', 'g', 'piece'))
) STRICT;
```

## 6. Anchors

The phone computes the anchors from its own database. The browser recomputes them from the mirror
with ln-web's own SQL (not ported Swift) and compares.

- `months`: exactly four `"YYYY-MM"` strings, strictly ascending: the phone's current local month
  and the three before it. A reader checks the count, the format and the strict order, not that
  they are consecutive.
- `account_balances`: one row per `user_accounts` row, archived accounts included, sorted by
  `account_id`: `{"account_id","balance_minor","currency"}`. `balance_minor` is
  sum of debits minus sum of credits over the `ledger_entries` on that account's
  `kind = 'user_account'` ledger account, over all dates. This equals Swift's
  `accountBalances(includeArchived: true)`.
- `category_months`: one row per category ledger account (`expense_category` or
  `income_category`) and month in `months` that has at least one entry whose transaction date
  falls in that month, sorted by `category_id`, `currency` and `month`:
  `{"category_id","currency","month","net_minor"}`. `net_minor` is the sum of debits minus the sum
  of credits for an expense category, and credits minus debits for an income category. (The sort
  is by UTF-8 bytes. A reader does not check it.)

The browser compares the recomputed rows with the shipped rows as sets. Every missing, extra or
different row is a mismatch. An account mismatch puts the banner on Accounts. A category mismatch
puts it on Spending, Income and spending, Categories and Money flow. The banner names the account
or category and the month, and the numbers stay visible (D4). A mismatch is not an envelope error.

## 7. Content bytes

The content is UTF-8 JSON without a byte order mark. Writers SHOULD write compact JSON. Readers
MUST accept any JSON whitespace and any valid string escaping, including `\/`. The bytes are not
canonical across implementations, and nothing compares them (see [`envelope.md`](envelope.md),
section 5).

## 8. Reader errors

| Code | When |
|---|---|
| `mirror.malformed` | Not JSON, not an object, wrong top-level members, a wrong table set, a row with a missing, extra or wrongly typed member, an unsafe integer, a bad `interface_language`, `base_currency` or `months`. Under 1.2, also a bad `inbox` (section 9). |
| `mirror.constraint` | The SQLite load failed (CHECK, UNIQUE, NOT NULL, a foreign key). The report names the table and the row index. |

A reader reports the first failure it finds, scanning the top level first and then the tables in
the order of section 4.

## 9. The `inbox` member (schema 1.2)

`inbox` tells the browser what the phone accepts and what it decided about the browser's items
([`inbox.md`](inbox.md)):

```json
"inbox": {
  "accepts": ["transaction.create.v1"],
  "outcomes": [
    {"browser_device_id":"…","decided_at_ms":1762700000000,"item_id":"…",
     "outcome":"applied","reason":null,"transaction_id":"…"}
  ]
}
```

`inbox` has exactly the members `accepts` and `outcomes`.

- `accepts`: 0 to 16 unique strings, each 1 to 64 bytes of `[a-z0-9.]`. The phone lists the
  proposal kinds it accepts: the proposal's `kind`, then `.v`, then the `v` number (for example
  `transaction.create.v1`). Supported v1 entries are `transaction.create.v1`,
  `transaction.update.v1`, `transaction.delete.v1`, `transaction.review.v1` ([`inbox.md`](inbox.md),
  part 6), `file.import.v1` ([`inbox.md`](inbox.md), part 7) and `inbox.withdraw.v1`
  ([`inbox.md`](inbox.md), part 8). A browser offers each action only
  when `accepts` lists its kind. The
  minor does not change: `accepts` was always open.
- `outcomes`: 0 to 1,000 rows with exactly the members `browser_device_id`, `decided_at_ms`,
  `item_id`, `outcome`, `reason` and `transaction_id`, and unique `item_id`.
  - `browser_device_id` and `item_id` are protocol UUIDs (lowercase, hyphenated).
  - `decided_at_ms` is an integer from 0: when the phone decided the item.
  - `outcome` is `applied`, `declined`, `invalid` or `conflicted`. `conflicted` is written for an
    update or a deletion whose base no longer holds and which the owner did not apply, with a null `reason`
    and a null `transaction_id` ([`inbox.md`](inbox.md), part 6.7). An applied update or review
    answer carries the transaction's ID, and an applied deletion carries `null`.
  - `reason` is non-null exactly when `outcome` is `invalid`, and then is 1 to 32 bytes of
    `[a-z_]`.
  - `transaction_id` is a mirror row key or `null`. It may be non-null only for `applied`. It is
    `null` once the person has deleted that transaction.
- **Which rows ship.** Results for currently paired browsers, decided in the 90 days before the
  snapshot's `created_at_ms`, newest first, at most 1,000. Writers sort the rows they ship by
  `item_id` (UTF-8 bytes). Readers do not check the order, and do not check that a browser or a
  transaction exists. A reader ignores a result for an item it does not know.
- **A reader's checks.** A wrong `inbox` shape is `mirror.malformed`: a missing or extra member, a
  wrong type, a bad format, a duplicate `item_id` or `accepts` value, too many rows, a `reason` on a
  result that is not `invalid` (or none on one that is), or a `transaction_id` on a result that is
  not `applied`. The `inbox` member is checked in the top-level scan, before the tables. The anchors
  and the tables are unchanged, so every report that holds on 1.1 holds on 1.2.
- **Older readers.** A reader that supports minor 1 and gets minor 2 content ignores `inbox` under
  the minor rule (section 3). A reader that supports minor 2 and gets minor 0 or 1 content has no
  `accepts`, so it offers no entry form.

## 10. The `transaction_review_reasons` table (schema 1.3)

Schema 1.3 adds this table to `tables` and changes nothing else: no top-level member, no anchor, no
other table. `inbox` keeps its shape. The columns are the app's (section 4), and the DDL is in
section 5.

- **Rows.** Every row ships, active and dismissed, for every shipped transaction. Writers order rows
  by `transaction_id`, then `reason` (UTF-8 bytes). A reader does not check the order.
- **`status`** is `active` or `dismissed`. A dismissed reason stays so that the browser can tell a
  dismissed reason from one that was never raised.
- **The reason is open.** The DDL checks only `length(reason) BETWEEN 1 AND 64` (characters, as
  SQLite counts them), so a reason the app adds later cannot fail a browser's load
  (`mirror.constraint`). The reasons the app has today are `uncategorized`,
  `suggested_new_category`, `missing_payee`, `low_confidence_date`, `possible_duplicate` and
  `possible_reconciled_transfer_collision`. A reader shows a reason it does not know as "Needs
  review" and offers no action for it.
- **Foreign key.** `transaction_id` references a shipped transaction. A row for a transaction that
  is not shipped, a duplicate (`transaction_id`, `reason`), a `status` outside the two values, a
  reason that is empty or longer than 64 characters are `mirror.constraint`. A missing or extra
  column, or a wrongly typed member, is `mirror.malformed`.
- **Older readers.** A reader that supports minor 2 and gets minor 3 content ignores the table under
  the minor rule (section 3). A reader that supports minor 3 and gets minor 0, 1 or 2 content has no
  table, so Needs Review on the website is not offered (it needs minor 3 and an `accepts` entry for
  the answer it offers).
- **Reports.** Every report that holds on 1.1 and 1.2 holds on 1.3, because the anchors and the other
  tables are unchanged.

## 11. The `transaction_reporting_dates` table (schema 1.4)

Schema 1.4 adds `transaction_reporting_dates` to `tables` and changes nothing else: no top-level
member, no anchor, no column of any existing table.

- **Rows.** One row per shipped transaction that has a non-null `reporting_date` (an optional
  `YYYY-MM-DD` override for when spending/income reports, trends and drill-downs count the
  transaction). Writers order rows by `transaction_id` (UTF-8 bytes). A reader does not check the
  order.
- **Foreign key and format.** `transaction_id` references a shipped transaction and is the primary
  key; `reporting_date` matches `YYYY-MM-DD`. A violation is `mirror.constraint`.
- **Anchors.** `anchors.category_months` stays anchored on `transactions.transaction_date` (section
  6) so 1.0–1.3 and 1.4 readers agree on anchor verification.
- **Older readers.** A reader that supports minor 3 and gets minor 4 content ignores
  `transaction_reporting_dates` under the minor rule (section 3). A reader that supports minor 4
  and gets minor 0–3 content treats the table as empty.

## 12. The product tables (schema 1.5)

Schema 1.5 adds `products`, `product_texts` and `receipt_line_quantities` to `tables` and changes
nothing else: no top-level member, no anchor, no column of any existing table.

They say which product a receipt line bought, and how much of it. The phone works out both. A reader
only joins the tables to `receipt_lines` and never derives a product or a quantity itself.

- **`products`.** One row for each product that a shipped `product_texts` row leads to. `name` is the
  finished name, as the phone shows it (*Rosport Blue*). `common_name` says what the product is in
  general (*Water*), or is null when the phone does not know. It can equal `name`. Both are text in
  `interface_language`, to be shown as they are. Two products can have the same `name`: only `id`
  tells them apart.
- **`product_texts`.** One row for each distinct, non-empty `normalized_key` of the shipped
  `receipt_lines` that the phone counts for a product. Every spelling has a row of its own, so a
  reader finds a line's product by an equal `normalized_key`, byte for byte, and MUST NOT match
  similar text. A line without a row has no product: the phone has no name for it, or it is not
  goods (a deposit, a fee, a service).
- **`receipt_line_quantities`.** One row for each shipped line whose quantity the phone knows, with or
  without a product. `amount` is what the whole line bought, in `unit`: `ml` (millilitres), `g`
  (grams) or `piece`. Six bottles of 1.5 litres are 9,000 `ml`. The price of a unit is the line's
  `net_minor` divided by `amount`. A line without a row has an unknown quantity, which is not zero
  and not one. Fuel and what is not goods have no row. The units are a closed set, and none can be
  converted into another.
- **Rows.** Writers order rows by the primary key (UTF-8 bytes): `id`, `normalized_key` and
  `receipt_line_id`. They leave out a quantity above 2^53 - 1. A reader does not check the order, and
  does not check that a `product_texts` row belongs to a shipped line.
- **Foreign keys and checks.** `product_id` references a shipped product and `receipt_line_id` a
  shipped receipt line. A row that breaks one, a duplicate key, an empty text, an `amount` below 1
  or an unknown `unit` is `mirror.constraint`. A missing or extra column, or a wrongly typed member,
  is `mirror.malformed`.
- **Older readers.** A reader that supports minor 4 and gets minor 5 content ignores the three tables
  under the minor rule (section 3). A reader that supports minor 5 and gets minor 0 to 4 content
  treats them as empty, and shows products by their printed text.

## Constants

| Name | Value or meaning |
|---|---|
| Top-level members, 1.0 | `anchors`, `base_currency`, `interface_language`, `tables` |
| Top-level members, 1.1 | the same four; `tables` also holds `receipts`, `receipt_lines`, `receipt_product_memories` |
| Top-level members, 1.2 | the four of 1.1 and `inbox`; `tables` is unchanged from 1.1 |
| Top-level members, 1.3 | the five of 1.2; `tables` also holds `transaction_review_reasons` |
| Top-level members, 1.4 | the five of 1.3; `tables` also holds `transaction_reporting_dates` |
| Top-level members, 1.5 | the five of 1.4; `tables` also holds `products`, `product_texts`, `receipt_line_quantities` |
| `inbox` members | `accepts`, `outcomes` |
| `outcomes` row members | `browser_device_id`, `decided_at_ms`, `item_id`, `outcome`, `reason`, `transaction_id` |
| `outcome` | `applied`, `declined`, `invalid`, `conflicted` |
| `accepts` entries | `transaction.create.v1`, `transaction.update.v1`, `transaction.delete.v1`, `transaction.review.v1`, `file.import.v1`, `inbox.withdraw.v1` |
| `anchors` members | `account_balances`, `category_months`, `months` |
| `account_balances` row members | `account_id`, `balance_minor`, `currency` |
| `category_months` row members | `category_id`, `currency`, `month`, `net_minor` |
| `interface_language` | `en`, `fr`, `de`, `pt`, `ro` |
| Tables, 1.0 | `user_accounts`, `categories`, `payees`, `transactions`, `transaction_split_legs`, `ledger_accounts`, `ledger_entries`, `tags`, `transaction_tags` |
| Tables, 1.1 | the 1.0 tables plus `receipts`, `receipt_lines`, `receipt_product_memories` |
| Tables, 1.2 | the same as 1.1 |
| Tables, 1.3 | the 1.2 tables plus `transaction_review_reasons` |
| Tables, 1.4 | the 1.3 tables plus `transaction_reporting_dates` |
| Tables, 1.5 | the 1.4 tables plus `products`, `product_texts`, `receipt_line_quantities` |
| `transaction_review_reasons` members | `transaction_id`, `reason`, `status`, `created_at`, `updated_at` |
| `transaction_reporting_dates` members | `transaction_id`, `reporting_date` |
| `products` members | `id`, `name`, `common_name` |
| `product_texts` members | `normalized_key`, `product_id` |
| `receipt_line_quantities` members | `receipt_line_id`, `amount`, `unit` |
| `status` | `active`, `dismissed` |
| `unit` | `ml`, `g`, `piece` |
| Review reasons the app has | `uncategorized`, `suggested_new_category`, `missing_payee`, `low_confidence_date`, `possible_duplicate`, `possible_reconciled_transfer_collision` (the set is open: 1 to 64 characters) |
| Error codes | `mirror.malformed`, `mirror.constraint` |
| Limits | content at most 64 MiB inflated; months exactly 4; `accepts` 0 to 16; `outcomes` 0 to 1,000, decided in the last 90 days; a review `reason` 1 to 64 characters |
