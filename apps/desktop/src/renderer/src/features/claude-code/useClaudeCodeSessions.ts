import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectSelection, SessionSummary } from "@coilcoil/runtime-protocol";
import type { ClaudeCodeAvailability, ClaudeCodeSession, ClaudeCodeSshTarget } from "../../../../shared/claude-code";
import { ClaudeCodeSelectionController, mergeClaudeCodeSessions } from "./claudeCodeSessions";
import type { SessionActivityState } from "../workspaces/WorkspaceSidebar";

export interface ClaudeCodeSelection {
  cwd: string;
  session?: ClaudeCodeSession;
  loading: boolean;
  generation?: string;
  error?: string;
  ssh?: ClaudeCodeSshTarget;
}

export type ClaudeCodeOpenResult = { status: "opened" } | { status: "cancelled" } | { status: "failed"; error: string };

export function useClaudeCodeSessions(projects: ProjectSelection[], coilSessions: Record<string, SessionSummary[]>) {
  const [availability, setAvailability] = useState<ClaudeCodeAvailability>();
  const [sessions, setSessions] = useState<Record<string, ClaudeCodeSession[]>>({});
  const sessionsRef = useRef<Record<string, ClaudeCodeSession[]>>({});
  const [selection, setSelection] = useState<ClaudeCodeSelection>();
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const [activity, setActivity] = useState<Record<string, SessionActivityState>>({});
  const controller = useRef<ClaudeCodeSelectionController>(undefined);
  controller.current ??= new ClaudeCodeSelectionController(window.coilcoil);
  const revisions = useRef(new Map<string, number>());
  const opening = useRef(0);
  const mounted = useRef(true);

  const accept = useCallback((cwd: string, next: ClaudeCodeSession[]) => {
    const previous = sessionsRef.current[cwd] ?? [];
    sessionsRef.current = { ...sessionsRef.current, [cwd]: next };
    setSessions((current) => ({ ...current, [cwd]: next }));
    setSelection((current) => {
      const updated = next.find((item) => item.id === current?.session?.id);
      return current && updated ? { ...current, session: updated, ssh: updated.ssh } : current;
    });
    setActivity((current) => {
      const updated = { ...current };
      const paths = new Set(next.map((session) => session.path));
      for (const session of previous) if (!paths.has(session.path)) delete updated[session.path];
      for (const session of next) {
        // A launched/resumed CLI can wait for input indefinitely. Process
        // readiness is separate from a task actually executing.
        const running = session.activity === "running";
        const visible = selectionRef.current?.session?.id === session.id;
        updated[session.path] = { running, unread: visible ? false : current[session.path]?.unread === true || (current[session.path]?.running === true && !running) };
      }
      return updated;
    });
  }, []);

  useEffect(() => {
    mounted.current = true;
    void window.coilcoil.getClaudeCodeAvailability().then((value) => { if (mounted.current) setAvailability(value); })
      .catch((error: unknown) => { if (mounted.current) setAvailability({ available: false, reason: String(error) }); });
    const unsubscribe = window.coilcoil.onClaudeCodeSessionsUpdated(({ cwd, sessions }) => {
      revisions.current.set(cwd, (revisions.current.get(cwd) ?? 0) + 1);
      accept(cwd, sessions);
    });
    const unsubscribeTerminal = window.coilcoil.onClaudeCodeTerminalState((snapshot) => {
      setSelection((current) => current?.generation === snapshot.generation
        ? { ...current, session: snapshot.session, ssh: snapshot.session.ssh } : current);
    });
    return () => { mounted.current = false; opening.current += 1; unsubscribe(); unsubscribeTerminal(); };
  }, [accept]);

  useEffect(() => {
    let cancelled = false;
    for (const project of projects) {
      const revision = revisions.current.get(project.path) ?? 0;
      void window.coilcoil.listClaudeCodeSessions(project.path).then((next) => {
        if (!cancelled && revision === (revisions.current.get(project.path) ?? 0)) accept(project.path, next);
      }).catch((error: unknown) => {
        if (!cancelled) console.error("[claude-code] Failed to list sessions", error);
      });
    }
    return () => { cancelled = true; };
  }, [projects, accept]);

  const open = useCallback(async (cwd: string, session?: SessionSummary, ssh?: ClaudeCodeSshTarget): Promise<ClaudeCodeOpenResult> => {
    const revision = ++opening.current;
    const native = session?.engine === "claude-code" ? session as ClaudeCodeSession : undefined;
    const target = ssh ?? native?.ssh;
    setSelection({ cwd, session: native, ssh: target, loading: true });
    if (session) setActivity((current) => ({ ...current, [session.path]: { ...current[session.path], running: current[session.path]?.running ?? false, unread: false } }));
    try {
      const snapshot = await controller.current!.open(cwd, session?.id, ssh);
      if (mounted.current && revision === opening.current && snapshot) {
        setSelection({ cwd, session: snapshot.session, ssh: snapshot.session.ssh, generation: snapshot.generation, loading: false });
        accept(cwd, [snapshot.session, ...(sessionsRef.current[cwd] ?? []).filter((item) => item.id !== snapshot.session.id)]);
        return { status: "opened" };
      }
      return { status: "cancelled" };
    } catch (error) {
      if (!mounted.current || revision !== opening.current) return { status: "cancelled" };
      const message = error instanceof Error ? error.message : String(error);
      setSelection({ cwd, session: native, ssh: target, loading: false, error: message });
      return { status: "failed", error: message };
    }
  }, [accept]);

  const deactivate = useCallback((): Promise<void> => {
    opening.current += 1;
    setSelection(undefined);
    return controller.current!.deactivate();
  }, []);

  const remove = useCallback(async (cwd: string, session: SessionSummary): Promise<void> => {
    const selected = selectionRef.current?.cwd === cwd && selectionRef.current?.session?.id === session.id;
    if (selected) opening.current += 1;
    try {
      await controller.current!.remove(cwd, session.id, selected);
      if (!mounted.current) return;
      revisions.current.set(cwd, (revisions.current.get(cwd) ?? 0) + 1);
      accept(cwd, (sessionsRef.current[cwd] ?? []).filter((item) => item.id !== session.id));
      setSelection((current) => current?.cwd === cwd && current.session?.id === session.id ? undefined : current);
    } catch (error) {
      if (selected && mounted.current) setSelection((current) => current?.session?.id === session.id
        ? { ...current, loading: false, error: error instanceof Error ? error.message : String(error) } : current);
      throw error;
    }
  }, [accept]);

  const mergedSessions = useMemo(() => {
    const next = { ...coilSessions };
    for (const [cwd, native] of Object.entries(sessions)) next[cwd] = mergeClaudeCodeSessions(coilSessions[cwd] ?? [], native);
    return next;
  }, [coilSessions, sessions]);

  return { availability, selection, sessions: mergedSessions, activity, open, deactivate, remove };
}
