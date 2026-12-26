import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { language, setLanguage } from "../i18n/current";
import { formatCount } from "../i18n/format";
import { InboxClient } from "../inbox/client";
import { acceptedKind } from "../views/TransactionsView";
import { waitingCount } from "../views/WaitingSection";
import { t } from "../i18n/i18n";
import { type DeviceRecord, type SealedToken, eraseAll, readDevice, readMirror } from "../keystore/idb";
import type { KeyInfo } from "../keystore/keystore";
import { PasskeyUnsupported, enrollPasskey, evaluatePrf, webAuthnAvailable } from "../keystore/passkey";
import { deriveWrappingKey } from "../keystore/wrap";
import { MirrorClient } from "../mirror/client";
import { ApiClient } from "../net/api";
import { dataRevision, type Loaded, Sync, type SyncState } from "../net/sync";
import { runReport } from "../reports/run";
import { cancelFileSends } from "../files/DropZone";
import { AccountsView } from "../views/AccountsView";
import { CategoriesView } from "../views/CategoriesView";
import { DashboardView } from "../views/DashboardView";
import { selectedCurrency } from "../views/currency";
import { CurrencySwitcher } from "../views/CurrencySwitcher";
import { clearAll, defaultSort, sortChoice } from "../views/filters";
import { IncomeSpendingView } from "../views/IncomeSpendingView";
import { MoneyFlowView } from "../views/MoneyFlowView";
import { PayeesView } from "../views/PayeesView";
import { periodChoice as viewPeriodChoice } from "../views/period";
import { ProductsView } from "../views/ProductsView";
import { SpendingView } from "../views/SpendingView";
import { TransactionsView } from "../views/TransactionsView";
import { waitingOpen } from "../views/WaitingPanel";
import { ReviewView, reviewAvailable } from "../review/ReviewView";
import { reviewIds } from "../review/reviewData";
import { queryOf } from "../entry/choices";
import { useAsync, useKeepReady } from "../views/useAsync";
import { currentBrowserLabel } from "./browserLabel";
import { AppShell, SoloPage } from "./chrome";
import { DataPanel } from "./DataPanel";
import { DisconnectedScreen } from "./DisconnectedScreen";
import { IdleController, watchInput } from "./idle";
import { LockScreen } from "./LockScreen";
import { type AnchorKind, MismatchBanner } from "./MismatchBanner";
import { NotSetUpScreen } from "./NotSetUpScreen";
import { PairScreen } from "./PairScreen";
import { SetupScreen } from "./SetupScreen";
import { JumpButton, JumpDialog } from "./JumpDialog";
import { defaultView, isViewId, openRoute, route, routeTo } from "./route";
import { registerChordShortcut, registerShortcut } from "./shortcuts";
import { type Screen, bootScreen } from "./state";
import { SyncLine } from "./SyncLine";
import { dismissToast, showToast } from "./Toast";
import { UnsupportedScreen } from "./UnsupportedScreen";
import { type ViewTab, type ViewTabGroup, ViewTabs } from "./ViewTabs";
import { WaitingScreen } from "./WaitingScreen";

/** An unlocked browser: the worker holding its unwrapped keys, what "This browser" shows, and its in-memory bearer token. */
interface Unlocked {
  readonly client: MirrorClient;
  readonly keys: KeyInfo;
  readonly token: string | undefined;
}

interface Props {
  /** The token from a #setup= fragment, which main.tsx removed from the address bar before render. */
  readonly setupToken: string | undefined;
}

/** Clears every module-level UI signal that can hold decrypted ledger values across a lock (F-04, S8). */
export function clearSessionState(): void {
  clearAll();
  sortChoice.value = defaultSort;
  viewPeriodChoice.value = null;
  selectedCurrency.value = "";
  waitingOpen.value = false;
  cancelFileSends();
  dismissToast();
}

/**
 * The state machine: boot reads IndexedDB and the server's state, then shows setup, not set up,
 * pair, lock, waiting, unlocked, disconnected or unsupported (app/state.ts). The worker exists only
 * while the browser is unlocked; locking terminates it, which drops the keys.
 */
export function App({ setupToken }: Props) {
  const [screen, setScreen] = useState<Screen>({ kind: "boot" });
  const [unlocked, setUnlocked] = useState<Unlocked | undefined>(undefined);
  const [persisted, setPersisted] = useState<boolean | undefined>(undefined);
  const [lockState, setLockState] = useState<{ busy: boolean; error?: string }>({ busy: false });
  // Kept in memory so that a click handler's first await can be the WebAuthn ceremony.
  const record = useRef<DeviceRecord | undefined>(undefined);
  const current = useRef<Unlocked | undefined>(undefined);
  current.current = unlocked;
  const [syncState, setSyncState] = useState<SyncState | undefined>(undefined);
  const sync = useRef<Sync | undefined>(undefined);
  /** The outbox follower of the unlocked session; the entry form and the waiting section use it. */
  const inbox = useRef<InboxClient | undefined>(undefined);

  /** Drops the keys: the worker is terminated, and nothing decrypted survives it. */
  const dropKeys = useCallback(() => {
    sync.current?.stop();
    sync.current = undefined;
    inbox.current = undefined;
    setSyncState(undefined);
    setPersisted(undefined);
    current.current?.client.terminate();
    current.current = undefined;
    setUnlocked(undefined);
    clearSessionState();
  }, []);

  /** Erases the whole local state (web-pair.md part 3, "Erasing"). Terminate the worker first so no in-flight ingest repopulates IndexedDB. */
  const eraseLocal = useCallback(async () => {
    dropKeys();
    record.current = undefined;
    await eraseAll().catch(() => undefined);
  }, [dropKeys]);

  const api = useMemo(
    () =>
      new ApiClient({
        onErase: () => {
          void eraseLocal().then(() => {
            setScreen({ kind: "disconnected" });
          });
        },
      }),
    [eraseLocal],
  );

  const boot = useCallback(async () => {
    setScreen({ kind: "boot" });
    record.current = await readDevice().catch(() => undefined);
    // D9: the lock and pairing screens use the last snapshot's language, if there is one.
    const cached = await readMirror().catch(() => undefined);
    if (cached !== undefined && cached.interfaceLanguage !== "") {
      setLanguage(cached.interfaceLanguage);
    }
    const serverState = await api.status().catch(() => undefined);
    setScreen(bootScreen({ setupToken, record: record.current, serverState, webAuthn: webAuthnAvailable() }));
  }, [api, setupToken]);

  useEffect(() => {
    void boot();
  }, [boot]);

  const lock = useCallback(() => {
    dropKeys();
    setLockState({ busy: false });
    setScreen(record.current?.stage === "paired" ? { kind: "lock" } : { kind: "pair" });
  }, [dropKeys]);

  const erased = useCallback(() => {
    void eraseLocal().then(() => {
      setScreen({ kind: "disconnected" });
    });
  }, [eraseLocal]);

  /** A paired, unlocked browser follows the server: cached envelope first, then live updates. */
  const startSync = useCallback(
    (open: Unlocked) => {
      const device = record.current;
      if (device?.stage !== "paired" || sync.current !== undefined || open.token === undefined) {
        return;
      }
      const outbox = new InboxClient(open.client, {
        onErase: erased,
        onLateApplied: (count) => {
          showToast({
            message: count === 1 ? t("toast.lateApplied.one") : t("toast.lateApplied.other", { count: formatCount(count, language) }),
          });
        },
      });
      const follower = new Sync({ api, client: open.client, device, token: open.token, onState: setSyncState, onErase: erased, inbox: outbox });
      sync.current = follower;
      inbox.current = outbox;
      setSyncState(follower.state);
      void follower.start().catch(() => undefined);
    },
    [api, erased],
  );

  // The 15-minute idle relock runs whenever keys are unlocked.
  useEffect(() => {
    if (unlocked === undefined) {
      return undefined;
    }
    const idle = new IdleController(lock);
    idle.start();
    const unwatch = watchInput(idle, document);

    return () => {
      unwatch();
      idle.stop();
    };
  }, [unlocked, lock]);

  useEffect(() => {
    if (unlocked === undefined || persisted !== undefined) {
      return undefined;
    }
    let cancelled = false;
    void navigator.storage?.persisted?.().then(
      (yes) => {
        if (!cancelled) {
          setPersisted(yes);
        }
      },
      () => {
        if (!cancelled) {
          setPersisted(false);
        }
      },
    );

    return () => {
      cancelled = true;
    };
  }, [unlocked, persisted]);

  /** Unlocks this browser's keys, enrolling a passkey first if there is none. */
  const ensureKeys = useCallback(async () => {
    if (current.current !== undefined) {
      return;
    }
    let client: MirrorClient | undefined;
    try {
      const enrolled = record.current;
      let keys: KeyInfo;
      let token: string | undefined;
      if (enrolled === undefined) {
        const enrollment = await enrollPasskey(t("passkey.userName"));
        const wrappingKey = await deriveWrappingKey(enrollment.prfOutput, "enroll");
        client = new MirrorClient();
        keys = await client.enrollKeys({
          wrappingKey,
          credentialId: enrollment.credentialId,
          prfSalt: enrollment.prfSalt,
          label: currentBrowserLabel(),
        });
        record.current = await readDevice();
      } else {
        const prfOutput = await evaluatePrf(enrolled.credentialId, enrolled.prfSalt);
        const wrappingKey = await deriveWrappingKey(prfOutput, "unlock");
        client = new MirrorClient();
        const result = await client.unlockKeys(wrappingKey);
        keys = result.info;
        token = result.token;
        record.current = await readDevice();
      }
      const next: Unlocked = { client, keys, token };
      current.current = next;
      setUnlocked(next);
    } catch (error) {
      client?.terminate();
      if (error instanceof PasskeyUnsupported) {
        setScreen({ kind: "unsupported" });
      }
      throw error;
    }
  }, []);

  const unlock = async () => {
    setLockState({ busy: true });
    try {
      await ensureKeys();
      setLockState({ busy: false });
      if (current.current !== undefined) {
        startSync(current.current);
      }
      setScreen({ kind: "waiting" });
    } catch {
      setLockState({ busy: false, error: t("lock.failed") });
    }
  };

  switch (screen.kind) {
    case "boot":
      return (
        <SoloPage id="boot" icon="spinner" busy>
          <p class="lede" role="status">
            {t("views.loading")}
          </p>
        </SoloPage>
      );
    case "offline":
      return (
        <SoloPage id="offline" icon="offline" hue="warn">
          <div>
            <h1>{t("app.title")}</h1>
            <p class="lede">{t("app.offline")}</p>
          </div>
          <div class="actions">
            <button type="button" id="retry" class="lg" onClick={() => void boot()}>
              {t("app.retry")}
            </button>
          </div>
        </SoloPage>
      );
    case "unsupported":
      return <UnsupportedScreen />;
    case "setup":
      return (
        <SetupScreen
          api={api}
          setupToken={screen.setupToken}
          onClaimed={() => {
            setScreen({ kind: "pair" });
          }}
        />
      );
    case "notSetUp":
      return <NotSetUpScreen />;
    case "pair":
      return (
        <PairScreen
          api={api}
          ensureKeys={ensureKeys}
          sealToken={async (token: string, deviceId: string, installationId: string): Promise<SealedToken> => {
            if (current.current === undefined) {
              throw new Error("keys are not unlocked");
            }

            return current.current.client.sealToken(token, deviceId, installationId);
          }}
          onPaired={(paired, token, persistedNow) => {
            record.current = paired;
            setPersisted(persistedNow);
            if (current.current !== undefined) {
              const withToken: Unlocked = { ...current.current, token };
              current.current = withToken;
              setUnlocked(withToken);
              startSync(withToken);
            }
            setScreen({ kind: "waiting" });
          }}
          onRefused={eraseLocal}
        />
      );
    case "lock":
      return <LockScreen busy={lockState.busy} error={lockState.error} onUnlock={() => void unlock()} />;
    case "waiting":
    case "unlocked":
      return unlocked === undefined ? (
        <LockScreen busy={lockState.busy} error={lockState.error} onUnlock={() => void unlock()} />
      ) : syncState?.loaded === undefined ? (
        <AppShell onLock={lock}>
          <WaitingScreen keys={unlocked.keys} persisted={persisted} />
        </AppShell>
      ) : (
        <MirrorViews
          client={unlocked.client}
          inbox={inbox.current}
          loaded={syncState.loaded}
          syncState={syncState}
          keys={unlocked.keys}
          persisted={persisted}
          onLock={lock}
        />
      );
    case "disconnected":
      return <DisconnectedScreen onPairAgain={() => void boot()} />;
  }
}

const tab = {
  dashboard: { id: "dashboard", label: "nav.dashboard", icon: "dashboard", hue: "violet", isNew: true },
  accounts: { id: "accounts", label: "nav.accounts", icon: "wallet", hue: "blue" },
  transactions: { id: "transactions", label: "nav.transactions", icon: "list", hue: "indigo" },
  spending: { id: "spending", label: "nav.spending", icon: "bars", hue: "rose" },
  incomeSpending: { id: "income-spending", label: "nav.incomeSpending", icon: "trend", hue: "green" },
  categories: { id: "categories", label: "nav.categories", icon: "treemap", hue: "amber" },
  payees: { id: "payees", label: "nav.payees", icon: "store", hue: "amber" },
  flow: { id: "flow", label: "nav.flow", icon: "flow", hue: "teal" },
  products: { id: "products", label: "nav.products", icon: "bag", hue: "violet" },
  data: { id: "data", label: "nav.data", icon: "database", hue: "slate" },
} as const satisfies Record<string, ViewTab>;

/** The sidebar (RD3): Overview, Reports, then Data on its own. Needs review joins Overview when offered. */
function tabGroups(review: ViewTab | undefined): readonly ViewTabGroup[] {
  return [
    { id: "overview", heading: "nav.overview", tabs: review === undefined ? [tab.dashboard, tab.accounts, tab.transactions] : [tab.dashboard, tab.accounts, tab.transactions, review] },
    { id: "reports", heading: "nav.reports", tabs: [tab.spending, tab.incomeSpending, tab.categories, tab.payees, tab.flow, tab.products] },
    { id: "data", tabs: [tab.data] },
  ];
}

/**
 * Which anchors each view depends on (spec/mirror.md section 6); Products depends on none. The
 * Dashboard shows balances and category totals, so it depends on both and shows both banners.
 */
const anchorsOf: Readonly<Record<string, readonly AnchorKind[]>> = {
  dashboard: ["account", "category"],
  accounts: ["account"],
  spending: ["category"],
  "income-spending": ["category"],
  categories: ["category"],
  payees: ["category"],
  flow: ["category"],
};

interface ViewsProps {
  readonly client: MirrorClient;
  /** The outbox of the unlocked session; undefined until sync starts. */
  readonly inbox: InboxClient | undefined;
  readonly loaded: Loaded;
  readonly syncState: SyncState;
  readonly keys: KeyInfo;
  readonly persisted: boolean | undefined;
  readonly onLock: () => void;
}

/**
 * The seven views and the data panel over the loaded mirror. The report views are keyed by the data
 * revision, so they query again after each ingest (and pick up a new language), while the tab and
 * the currency stay as the owner left them. Transactions and Needs Review are not keyed: they hold
 * the owner's work (an open palette and its draft, the filter builder, the selection), so they read
 * `dataRevision` and query again by dependency, keeping what is on screen until the new data is in.
 */
export function MirrorViews({ client, inbox, loaded, syncState, keys, persisted, onLock }: ViewsProps) {
  const revision = dataRevision.value;
  // Kept while the next list loads: the views below must not unmount (and lose the owner's work) on an ingest.
  const currencies = useKeepReady(useAsync(() => runReport(client, "currencies", {}), [client, revision]));
  const known = currencies.status === "ready" ? currencies.value : [];
  if (currencies.status === "ready" && !known.includes(selectedCurrency.value)) {
    // Every view starts in the base currency, and falls back to it when a currency disappears.
    selectedCurrency.value = known.includes(loaded.baseCurrency) ? loaded.baseCurrency : (known[0] ?? loaded.baseCurrency);
  }
  const currency = selectedCurrency.value;
  const reviewOffered = reviewAvailable(loaded.minor, loaded.accepts);
  // The tab counts the flagged transactions that nothing from this browser waits on (QD7): an answer lowers it, Withdraw raises it.
  const flagged = useKeepReady(useAsync(() => (reviewOffered ? reviewIds(queryOf(client)) : Promise.resolve([] as string[])), [client, revision, reviewOffered]));
  const waitingOn = new Set(inbox?.pending.value.map((p) => p.transactionId) ?? []);
  const needing = flagged.status === "ready" ? flagged.value.filter((id) => !waitingOn.has(id)).length : 0;
  const groups = tabGroups(reviewOffered ? { id: "review", label: "nav.review", icon: "list", hue: "rose", count: needing } : undefined);
  const shownTabs = groups.flatMap((group) => group.tabs);
  // The open view comes from the address (RD1). A view this snapshot does not offer (Needs review
  // under minor 2) falls back to the default view, and the address is corrected.
  const routed = route.value.view;
  const offered = shownTabs.some((tab) => tab.id === routed);
  const active: string = offered ? routed : defaultView;
  useEffect(() => {
    if (!offered) {
      openRoute(routeTo(defaultView), { replace: true });
    }
  }, [offered]);
  const [jumping, setJumping] = useState(false);
  useEffect(() => {
    const open = (): void => {
      setJumping(true);
    };
    const offChord = registerChordShortcut("k", open);
    const offSlash = registerShortcut("/", open);

    return () => {
      offChord();
      offSlash();
    };
  }, []);
  const select = (id: string): void => {
    if (isViewId(id)) {
      openRoute(routeTo(id));
    }
  };
  const panel = (id: string, view: () => preact.JSX.Element) => {
    const kinds = anchorsOf[id] ?? [];

    return (
      <div role="tabpanel" id={`panel-${id}`} aria-labelledby={`tab-${id}`} hidden={active !== id}>
        {active === id && (
          <>
            {kinds.map((kind) => (
              <MismatchBanner
                key={`${String(revision)}-${kind}`}
                client={client}
                mismatches={loaded.mismatches}
                kind={kind}
                id={kinds.length === 1 ? `mismatch-${id}` : `mismatch-${id}-${kind}`}
              />
            ))}
            {view()}
          </>
        )}
      </div>
    );
  };

  return (
    <AppShell
      onLock={onLock}
      search={
        <JumpButton
          onOpen={() => {
            setJumping(true);
          }}
        />
      }
      nav={<ViewTabs groups={groups} active={active} onSelect={select} />}
    >
      {jumping && (
        <JumpDialog
          client={client}
          revision={revision}
          minor={loaded.minor}
          reviewOffered={reviewOffered}
          onOpen={(next) => {
            openRoute(next);
          }}
          onClose={() => {
            setJumping(false);
          }}
        />
      )}
      <main id="unlocked" class="content">
        <h1 class="visually-hidden">{t("app.title")}</h1>
        <div class="page-head">
          <SyncLine state={syncState} waiting={waitingCount(inbox?.entries.value)} />
          {currencies.status === "ready" && active !== "data" && active !== "transactions" && active !== "review" && <CurrencySwitcher currencies={known} />}
        </div>
        <div class="panels">
          {currencies.status === "ready" && (
            <>
              {panel("dashboard", () => (
                <DashboardView
                  key={revision}
                  client={client}
                  currency={currency}
                  attention={{ reviewOffered, needing, waiting: waitingCount(inbox?.entries.value), sync: syncState }}
                />
              ))}
              {panel("accounts", () => <AccountsView key={revision} client={client} currency={currency} />)}
              {panel("spending", () => <SpendingView key={revision} client={client} currency={currency} />)}
              {panel("income-spending", () => <IncomeSpendingView key={revision} client={client} currency={currency} />)}
              {panel("categories", () => <CategoriesView key={revision} client={client} currency={currency} />)}
              {panel("payees", () => <PayeesView key={revision} client={client} currency={currency} />)}
              {panel("flow", () => <MoneyFlowView key={revision} client={client} currency={currency} />)}
              {panel("products", () => <ProductsView key={revision} client={client} currency={currency} minor={loaded.minor} />)}
              {panel("transactions", () => (
                <TransactionsView
                  client={client}
                  entry={{ accepts: loaded.accepts.includes(acceptedKind), inbox, kinds: loaded.accepts }}
                />
              ))}
              {reviewOffered && panel("review", () => <ReviewView client={client} inbox={inbox} accepts={loaded.accepts} />)}
            </>
          )}
          {/* The data panel is cheap, so it stays rendered (hidden) and its figures are always current. */}
          <div role="tabpanel" id="panel-data" aria-labelledby="tab-data" hidden={active !== "data"}>
            <DataPanel key={revision} keys={keys} persisted={persisted} loaded={loaded} />
          </div>
        </div>
      </main>
    </AppShell>
  );
}
