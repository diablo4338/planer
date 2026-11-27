import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { getCurrentUser, logout } from "./api/generated/client";
import {
  clearWorkspace,
  endSession,
  errorMessage,
  isCurrent,
  isStatus,
  needsSessionRefresh,
  noticeKey,
  sessionKey,
  sessionRequest,
  sessionWorkspaceKey,
  workspaceKey,
  type Session,
} from "./query";

export function useSession() {
  const client = useQueryClient();
  const channel = useRef<BroadcastChannel | null>(null);
  const announced = useRef(false);
  const session = useQuery({
    queryKey: sessionKey,
    queryFn: async ({ signal }): Promise<Session | null> => {
      try {
        const user = await getCurrentUser({ signal, cache: "no-store" });
        signal.throwIfAborted();
        const previous = client.getQueryData<Session | null>(sessionKey);
        if (
          previous?.user.id === user.id &&
          previous.user.csrf_token === user.csrf_token
        ) {
          return { generation: previous.generation, user };
        }
        if (previous) clearWorkspace(client);
        client.setQueryData(noticeKey, false);
        return { generation: crypto.randomUUID(), user };
      } catch (error) {
        signal.throwIfAborted();
        if (!isStatus(error, 401)) throw error;
        if (client.getQueryData(sessionKey)) {
          client.setQueryData(noticeKey, true);
          clearWorkspace(client);
        }
        return null;
      }
    },
    refetchOnReconnect: true,
    staleTime: 0,
  });

  useEffect(() => {
    const check = () => {
      void client.cancelQueries({ queryKey: sessionKey });
      void client.invalidateQueries({ queryKey: sessionKey });
    };
    const resumed = (event: PageTransitionEvent) => {
      if (event.persisted) check();
    };
    window.addEventListener("pageshow", resumed);

    if (typeof window.BroadcastChannel === "function") {
      const bus = new window.BroadcastChannel("family-plan-auth");
      channel.current = bus;
      bus.onmessage = (event: MessageEvent<unknown>) => {
        // A logout notice may arrive after a different tab has already signed in.
        if (event.data === "signed-out" || event.data === "signed-in") {
          check();
        }
      };
    }
    return () => {
      window.removeEventListener("pageshow", resumed);
      channel.current?.close();
      channel.current = null;
    };
  }, [client]);

  const active = session.data;
  const generation = active?.generation;
  useEffect(() => {
    // A retiring observer can register its query again before React unmounts it.
    // Sweep after the workspace switch without touching the new generation.
    const retired = {
      queryKey: workspaceKey,
      predicate: (query: { queryKey: readonly unknown[] }) =>
        query.queryKey[1] !== generation,
    };
    void client.cancelQueries(retired);
    client.removeQueries(retired);
  }, [client, generation]);
  useEffect(() => {
    // Announce the first settled login in this document. Refreshes triggered by
    // another tab never re-broadcast after that.
    if (active && !announced.current) {
      announced.current = true;
      channel.current?.postMessage("signed-in");
    }
  }, [active]);

  const exitKey = active
    ? [...sessionWorkspaceKey(active), "logout"]
    : ["logout"];
  const exit = useMutation({
    mutationKey: exitKey,
    mutationFn: (initiator: Session) =>
      logout(sessionRequest(client, initiator)),
    onSuccess: (_result, initiator) => {
      if (!isCurrent(client, initiator)) return;
      endSession(client);
      channel.current?.postMessage("signed-out");
    },
    onError: (error, initiator) => {
      if (isCurrent(client, initiator) && !needsSessionRefresh(error)) {
        toast.error(errorMessage(error));
      }
    },
  });
  return {
    session,
    logoutPending:
      exit.isPending && exit.variables?.generation === active?.generation,
    logout: () => {
      if (
        active &&
        isCurrent(client, active) &&
        !client.isMutating({ mutationKey: exitKey })
      ) {
        exit.mutate(active);
      }
    },
  };
}
