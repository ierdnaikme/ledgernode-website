import { useEffect, useRef, useState } from "preact/hooks";

export type Async<T> =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly error: unknown }
  | { readonly status: "ready"; readonly value: T };

type Settled<T> = { readonly version: number } & (
  | { readonly status: "error"; readonly error: unknown }
  | { readonly status: "ready"; readonly value: T }
);

function sameDeps(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
}

/**
 * Runs `load` when `deps` change and ignores results that arrive after a newer run or unmount.
 * While the dependencies have changed and the new result is not in, the state is "loading": a
 * result for the old dependencies is never returned (a view would show old data under a new
 * currency).
 */
export function useAsync<T>(load: () => Promise<T>, deps: readonly unknown[]): Async<T> {
  const [settled, setSettled] = useState<Settled<T> | null>(null);
  const last = useRef(deps);
  const version = useRef(0);
  if (!sameDeps(last.current, deps)) {
    last.current = deps;
    version.current += 1;
  }
  const current = version.current;

  useEffect(() => {
    let live = true;
    load().then(
      (value) => {
        if (live) {
          setSettled({ version: current, status: "ready", value });
        }
      },
      (error: unknown) => {
        if (live) {
          setSettled({ version: current, status: "error", error });
        }
      },
    );

    return () => {
      live = false;
    };
    // The caller lists the dependencies; `current` changes exactly when they do.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  if (settled === null || settled.version !== current) {
    return { status: "loading" };
  }

  return settled;
}

/**
 * The last ready value while a newer load runs, so a refresh by dependency does not turn the view
 * into "loading" and unmount what the owner has open. Errors and the first load pass through. With a
 * `scope` (such as the currency), a value is kept only while the scope is the same: a month or a
 * range may keep the old figures on screen, a new currency never shows the old currency's.
 */
export function useKeepReady<T>(now: Async<T>, scope?: string): Async<T> {
  const kept = useRef<{ readonly value: Async<T>; readonly scope: string | undefined } | null>(null);
  if (now.status === "ready") {
    kept.current = { value: now, scope };
  } else if (now.status === "error" || kept.current?.scope !== scope) {
    kept.current = null;
  }

  return now.status === "loading" && kept.current !== null ? kept.current.value : now;
}
