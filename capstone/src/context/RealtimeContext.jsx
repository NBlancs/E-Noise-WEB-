import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { getWsUrl } from "../services/apiClient";

// ONE WebSocket per browser tab, shared by the admin layout and every admin
// page (they subscribe through useRealtime). Mounted in AppLayout, so it stays
// open while the admin moves between pages.
//
// The server pushes:
//   { type: "table:update", table }          one table's full live state
//   { type: "incident:created", incident }   a new incident
//   { type: "incident:updated", incident }   sound metadata or an administrator changed the incident
// Reconnects by itself (2 s, growing to 15 s). Close code 4001 = the token was
// rejected: the app signs out.

const RealtimeContext = createContext(null);

export const REALTIME_EVENT_TYPES = ["table:update", "incident:created", "incident:updated"];

export function RealtimeProvider({ children }) {
  const [connected, setConnected] = useState(false);
  const listeners = useRef(new Set());

  useEffect(() => {
    let cancelled = false;
    let socket = null;
    let reconnectTimer = null;
    let reconnectDelay = 2000;

    const scheduleReconnect = () => {
      if (cancelled) return;
      reconnectTimer = setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 1.5, 15000);
    };

    function connect() {
      if (cancelled) return;
      try {
        socket = new WebSocket(getWsUrl());
      } catch {
        scheduleReconnect();
        return;
      }
      socket.onopen = () => {
        if (cancelled) return;
        reconnectDelay = 2000;
        setConnected(true);
      };
      socket.onmessage = event => {
        if (cancelled) return;
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!REALTIME_EVENT_TYPES.includes(msg.type)) return;
        for (const listener of listeners.current) listener(msg);
      };
      socket.onclose = event => {
        if (cancelled) return;
        setConnected(false);
        if (event?.code === 4001) {
          // The server rejected the token: sign out everywhere in this tab.
          window.dispatchEvent(new Event("enoise:auth-expired"));
          return;
        }
        scheduleReconnect();
      };
      socket.onerror = () => socket?.close();
    }

    connect();
    return () => {
      cancelled = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (socket?.readyState === WebSocket.CONNECTING) {
        // Closing a socket that is still connecting prints a browser warning
        // (React runs effects twice in development). Close it once it opens.
        socket.onopen = () => socket.close();
        socket.onclose = null;
        socket.onerror = null;
      } else {
        socket?.close();
      }
    };
  }, []);

  const subscribe = useCallback(listener => {
    listeners.current.add(listener);
    return () => listeners.current.delete(listener);
  }, []);

  const value = useMemo(() => ({ connected, subscribe }), [connected, subscribe]);
  return <RealtimeContext.Provider value={value}>{children}</RealtimeContext.Provider>;
}

/** { connected, subscribe(listener) -> unsubscribe }, or null outside the admin layout. */
export function useRealtimeConnection() {
  return useContext(RealtimeContext);
}
