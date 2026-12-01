import { useCallback, useEffect, useRef, useState } from "react";
import { getWebSocketTicket } from "../api/ws-auth.js";

/**
 * Generic WebSocket hook with ticket-based auto-reconnect.
 */
export default function useWebSocket(url, onMessage = null) {
  const [connected, setConnected] = useState(false);
  const wsRef = useRef(null);
  const reconnectRef = useRef(null);
  const onMessageRef = useRef(onMessage);

  useEffect(() => {
    onMessageRef.current = onMessage;
  }, [onMessage]);

  useEffect(() => {
    if (!url) return;

    let isMounted = true;

    async function connect() {
      if (!isMounted) return;

      try {
        let finalUrl = url;
        // Only tickets are admitted; a failed ticket retries on the normal timer.
        if (!finalUrl.includes("ticket=")) {
          const match = finalUrl.match(/\/ws\/(?:engagement|teacher)\/([^/?#]+)/);
          if (match && match[1]) {
            const sessionId = match[1];
            const channel = finalUrl.includes("/ws/teacher/") ? "teacher" : "engagement";
            try {
              const ticket = await getWebSocketTicket(sessionId, channel);
              if (!isMounted) return;
              const delimiter = finalUrl.includes("?") ? "&" : "?";
              finalUrl = `${finalUrl}${delimiter}ticket=${ticket}`;
            } catch {
              if (!isMounted) return;
              reconnectRef.current = setTimeout(connect, 2500);
              return;
            }
          }
        }

        const ws = new WebSocket(finalUrl);
        wsRef.current = ws;

        ws.onopen = () => {
          if (!isMounted) return;
          setConnected(true);
        };

        ws.onmessage = (ev) => {
          if (!isMounted) return;
          try {
            const msg = JSON.parse(ev.data);
            if (onMessageRef.current) onMessageRef.current(msg);
          } catch (err) {
            console.error("WS parse error", err);
          }
        };

        ws.onclose = () => {
          if (!isMounted) return;
          setConnected(false);
          wsRef.current = null;

          reconnectRef.current = setTimeout(connect, 2500);
        };

        ws.onerror = () => {
          if (!isMounted) return;
          setConnected(false);
        };
      } catch (err) {
        console.error("WS connect error:", err);
        reconnectRef.current = setTimeout(connect, 2500);
      }
    }

    connect();

    return () => {
      isMounted = false;
      if (reconnectRef.current) clearTimeout(reconnectRef.current);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [url]);

  const send = useCallback((data) => {
    try {
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify(data));
      }
    } catch (err) {
      console.error("WS send error:", err);
    }
  }, []);

  return { connected, send };
}
