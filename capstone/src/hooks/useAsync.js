import { useCallback, useEffect, useRef, useState } from "react";

// Generic loading/data/error hook backing every list/detail page. Centralizing
// this means every page gets the same loading, empty, and error handling
// instead of re-implementing it (and instead of silently pretending a failed
// request succeeded).
export function useAsync(fn, deps = []) {
  const [state, setState] = useState({ data: null, loading: true, error: null });
  const mounted = useRef(false);
  const requestId = useRef(0);

  useEffect(
    () => {
      // React Strict Mode replays effects in development. Reset the flag on
      // every setup so the replayed request can still update this component.
      mounted.current = true;
      return () => {
        mounted.current = false;
      };
    },
    []
  );

  const reload = useCallback(async ({ background = false } = {}) => {
    const currentRequestId = ++requestId.current;
    if (!background) setState(s => ({ ...s, loading: true, error: null }));
    try {
      const data = await fn();
      if (mounted.current && currentRequestId === requestId.current) {
        setState({ data, loading: false, error: null });
      }
      return { data, error: null };
    } catch (error) {
      if (mounted.current && currentRequestId === requestId.current) {
        setState(s => background && !s.loading && s.data != null ? s : { data: null, loading: false, error });
      }
      return { data: null, error };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    reload();
  }, [reload]);

  // setData(next) or setData(previous => next). A realtime result is newer
  // than any in-flight REST request, so that request's answer is dropped.
  // An updater that returns undefined (e.g. nothing loaded yet) keeps the
  // current state.
  const setData = useCallback(next => {
    requestId.current += 1;
    if (!mounted.current) return;
    setState(s => {
      const data = typeof next === "function" ? next(s.data) : next;
      if (data === undefined) return s;
      return { data, loading: false, error: null };
    });
  }, []);

  return { ...state, setData, reload };
}
