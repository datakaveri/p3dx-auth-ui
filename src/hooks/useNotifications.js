import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  getMyNotifications,
  markNotificationRead,
  respondToNotification,
  dismissNotification,
  subscribeToNotifications,
} from "../api/auth";
import { listMyInfraPolicies } from "../api/policies";

export function parseNotificationPayload(n) {
  try {
    return typeof n?.payload === "string" ? JSON.parse(n.payload || "{}") : (n?.payload || {});
  } catch {
    return {};
  }
}

// Everything the notification bell / panel / FL-session-start sign-in flow
// needs, mounted once in AppShell so it works on any page. The server already
// leaves answered and dismissed notifications out of the list (and the SSE
// nudges), so rows are simply removed locally after respond / dismiss.
export function useNotifications(token, user) {
  const navigate = useNavigate();
  const username = user?.username;
  const roles = useMemo(() => user?.roles || [], [user]);
  const hasDataProvider = roles.includes("provider");
  const hasInfraRole = roles.includes("infra_provider");

  const tokenRef = useRef(token);
  useEffect(() => { tokenRef.current = token; }, [token]);
  const getToken = () => sessionStorage.getItem("access_token") || tokenRef.current;

  const [notifications, setNotifications] = useState([]);
  const [loading, setLoading] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [connected, setConnected] = useState(false);
  const [actionError, setActionError] = useState(null);
  const [responseDrafts, setResponseDrafts] = useState({});
  const [respondingId, setRespondingId] = useState(null);

  // FL-session-start sign-in modal (auto-opened on a live push, or from the panel).
  const [sessionStartModal, setSessionStartModal] = useState({ open: false, notification: null });
  // Notification ids already auto-popped, so an unread one doesn't reopen the
  // modal on every refetch.
  const autoOpenedSessionStartIds = useRef(new Set());

  // A data provider also needs the infra_provider role + a filled infra form
  // to be able to say "willing" (enforced by gov_layer).
  const [hasInfraRegistration, setHasInfraRegistration] = useState(null);
  useEffect(() => {
    if (!token || !hasDataProvider || !hasInfraRole) return undefined;
    let cancelled = false;
    listMyInfraPolicies(token)
      .then(res => { if (!cancelled) setHasInfraRegistration(Array.isArray(res?.data) && res.data.length > 0); })
      .catch(() => { if (!cancelled) setHasInfraRegistration(false); });
    return () => { cancelled = true; };
  }, [token, hasDataProvider, hasInfraRole]);
  const canJoinFl = hasDataProvider && hasInfraRole && hasInfraRegistration === true;

  // `isLiveUpdate`: only a fresh SSE push may auto-pop the sign-in modal;
  // initial loads mark existing invites as already seen.
  const fetchNotifications = useCallback(async (isLiveUpdate = false) => {
    const t = getToken();
    if (!t) return;
    setLoading(true);
    try {
      const res = await getMyNotifications(t);
      if (res?.status === "SUCCESS") {
        const list = Array.isArray(res.notifications) ? res.notifications : [];
        setNotifications(list);
        setUnreadCount(res.unread_count || 0);

        const unreadSessionStarts = list.filter(
          (n) => !n.read && parseNotificationPayload(n).kind === "fl_session_start"
        );
        if (isLiveUpdate) {
          const pending = unreadSessionStarts.find((n) => !autoOpenedSessionStartIds.current.has(n.id));
          if (pending) {
            // Marked seen right away so a refetch during the delay can't queue
            // a second pop; the popup is held a few seconds after the owner's
            // sign-in so it doesn't fire in the same instant.
            autoOpenedSessionStartIds.current.add(pending.id);
            setTimeout(() => {
                        setSessionStartModal({ open: true, notification: pending });
            }, 5000);
          }
        } else {
          unreadSessionStarts.forEach((n) => autoOpenedSessionStartIds.current.add(n.id));
        }
      }
    } catch (err) {
      console.warn("Failed to fetch notifications:", err);
    } finally {
      setLoading(false);
    }
  }, []);

  // Real-time nudges via SSE, then refetch the canonical list.
  useEffect(() => {
    if (!username) return undefined;
    const close = subscribeToNotifications({
      key: username,
      onOpen: () => setConnected(true),
      onNotification: () => fetchNotifications(true),
      onError: () => setConnected(false),
    });
    fetchNotifications();
    return () => close();
  }, [username, fetchNotifications]);

  const handleMarkRead = useCallback(async (notificationId) => {
    const t = getToken();
    if (!t) return;
    try {
      await markNotificationRead(notificationId, t);
      let wasUnread = false;
      setNotifications(prev => prev.map(n => {
        if (n.id !== notificationId) return n;
        wasUnread = !n.read;
        return { ...n, read: true, read_at: new Date().toISOString() };
      }));
      setUnreadCount(prev => (wasUnread ? Math.max(0, prev - 1) : prev));
    } catch (err) {
      console.warn("Failed to mark notification as read:", err);
    }
  }, []);

  const removeLocal = (notificationId) => {
    setNotifications(prev => {
      const target = prev.find(n => n.id === notificationId);
      if (target && !target.read) setUnreadCount(c => Math.max(0, c - 1));
      return prev.filter(n => n.id !== notificationId);
    });
  };

  // Server-side dismiss (persists).
  const handleDismiss = async (notificationId) => {
    const t = getToken();
    if (!t) return;
    try {
      await dismissNotification(notificationId, t);
      removeLocal(notificationId);
    } catch (err) {
      console.warn("Failed to dismiss notification:", err);
      setActionError(err.message || "Failed to dismiss notification");
    }
  };

  // Answer a participation request ("accepted" | "declined"), optional reason.
  const handleRespond = async (notificationId, response) => {
    const t = getToken();
    if (!t) return;
    const message = (responseDrafts[notificationId] || "").trim();
    setRespondingId(notificationId);
    setActionError(null);
    try {
      await respondToNotification(notificationId, response, message, t);
      removeLocal(notificationId);
    } catch (err) {
      console.warn("Failed to send participation response:", err);
      setActionError(err.message || "Failed to send participation response");
    } finally {
      setRespondingId(null);
    }
  };

  const setDraft = (id, value) => setResponseDrafts(prev => ({ ...prev, [id]: value }));

  // Provider joins an FL session from its start invite: mark the invite read
  // and go straight to the run page (which asks for their P3DX password).
  const joinSession = (notification) => {
    const payload = parseNotificationPayload(notification);
    if (notification?.id) handleMarkRead(notification.id);
    setSessionStartModal({ open: false, notification: null });
    if (payload.submission_id) {
      navigate(`/app/services/fl/orchestrator/${encodeURIComponent(payload.submission_id)}`, {
        state: { role: "data-provider", submissionId: payload.submission_id },
      });
    }
  };

  const closeSessionStartModal = () => setSessionStartModal({ open: false, notification: null });
  const openSessionStartModal = (notification) => {
    setSessionStartModal({ open: true, notification });
  };

  // Per session, only the newest participation request can be answered.
  const latestAskBySession = useMemo(() => {
    const latest = {};
    notifications.forEach(n => {
      const p = parseNotificationPayload(n);
      if (p.kind !== "participation_request") return;
      const key = p.submission_id || "";
      const prev = latest[key];
      if (!prev || new Date(n.created_at) > new Date(prev.created_at)) latest[key] = n;
    });
    const ids = {};
    Object.entries(latest).forEach(([k, n]) => { ids[k] = n.id; });
    return ids;
  }, [notifications]);

  return {
    notifications, loading, unreadCount, connected, actionError, setActionError,
    responseDrafts, setDraft, respondingId, canJoinFl, latestAskBySession,
    refresh: () => fetchNotifications(),
    handleMarkRead, handleDismiss, handleRespond, getToken,
    sessionStartModal, joinSession,
    closeSessionStartModal, openSessionStartModal,
  };
}
