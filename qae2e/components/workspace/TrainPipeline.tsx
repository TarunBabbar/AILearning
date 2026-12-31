"use client";

// Live AI pipeline view.
//
// Two layers, both fed from the same event stream:
//  1. A journey rail — six named stations (RI → MT → AS → EX → DO → IQ) with
//     AI-judge gates between them and a locomotive that moves as each agent
//     works (and rolls back when the judge asks for a retry).
//  2. A station board — one card per agent showing status, elapsed time, live
//     activity, tools/artifacts/tests, AI-judge precision/accuracy and retry
//     count. Click any station or card to expand the full output details.

import { useEffect, useMemo, useRef, useState } from "react";
import { Card } from "@/components/ui/Card";
import { cn } from "@/lib/utils";
import {
  Sparkles,
  ListChecks,
  FileCode2,
  Container,
  GitBranch,
  Rocket,
  CheckCircle2,
  ChevronDown,
  XCircle,
  Loader2,
  Scale,
  Timer,
  Wrench,
} from "lucide-react";
import type { AgentEvent, Evaluation } from "@/lib/types";

const STATIONS: Array<{
  key: string;
  code: string;
  label: string;
  sub: string;
  agentId: string;
  stageKey: string;
  icon: React.ReactNode;
}> = [
  { key: "ri", code: "RI", label: "Requirement Intelligence", sub: "Rules · criteria · risks", agentId: "requirement-intelligence", stageKey: "analyze", icon: <Sparkles size={15} /> },
  { key: "mt", code: "MT", label: "Manual Test Cases", sub: "Editable coverage", agentId: "manual-test-case", stageKey: "coverage", icon: <ListChecks size={15} /> },
  { key: "as", code: "AS", label: "Automation Scripts", sub: "Playwright POM code", agentId: "automation-script", stageKey: "automate", icon: <FileCode2 size={15} /> },
  { key: "ex", code: "EX", label: "Execution & Defects", sub: "Cycle + evidence", agentId: "execution-defect", stageKey: "execute", icon: <Container size={15} /> },
  { key: "do", code: "DO", label: "DevOps Pipeline", sub: "CI/CD evidence", agentId: "devops-execution", stageKey: "execute", icon: <GitBranch size={15} /> },
  { key: "iq", code: "IQ", label: "Release Confidence", sub: "Readiness gauge", agentId: "quality-intelligence", stageKey: "release", icon: <Rocket size={15} /> },
];

const N = STATIONS.length - 1; // 5 segments
const stF = (k: number) => k / N;

type Phase = "pending" | "running" | "rerunning" | "done" | "error";
type JudgePhase = "idle" | "scoring" | "passed" | "return";

interface AgentState {
  phase: Phase;
  tools: string[];
  artifacts: string[];
  chunks: string[];
  runs: number;
  legStartTs: number;
  doneTs: number;
  retTs: number;
  attempts: number;
  maxAttempts: number;
  feedback: string;
  errorMessage: string;
  activity: string;
  activityTs: number;
  evaluation?: {
    precision: number;
    accuracy: number;
    rationale?: string;
    completeness?: number;
    missedCount?: number;
    hallucinatedCount?: number;
  };
  testRun?: { ok: boolean; passed: number; failed: number; total: number };
}

const EMPTY = (): AgentState => ({
  phase: "pending",
  tools: [],
  artifacts: [],
  chunks: [],
  runs: 0,
  legStartTs: 0,
  doneTs: 0,
  retTs: 0,
  attempts: 0,
  maxAttempts: 0,
  feedback: "",
  errorMessage: "",
  activity: "",
  activityTs: 0,
});

// Position in "half-station units": station k sits at u = k, and the AI-judge
// gate that inspects station k sits at u = k + 0.5 (the gap before the next
// station). SEG_MS = time to cover one full unit (station→gate→station).
const SEG_MS = 7000;
const RET_MS = 1200;

function fmtMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

function firstLine(text: string, max = 110): string {
  const line = (text || "").split("\n")[0].trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function TrainPipeline({
  events,
  evaluations,
  running,
  evaluating,
}: {
  events: AgentEvent[];
  evaluations: Record<string, Evaluation>;
  running: boolean;
  evaluating: { stage: string; agentCode: string } | null;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);

  const trackRef = useRef<HTMLDivElement | null>(null);
  const [trackW, setTrackW] = useState(760);
  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setTrackW(el.clientWidth));
    ro.observe(el);
    setTrackW(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  // ---- LIVE CLOCK: drives the train animation and running timers ----
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => setNow(Date.now()), 120);
    return () => clearInterval(id);
  }, [running]);

  // ---------------- Derive per-station + judge state from events -----------
  const { agent, judge } = useMemo(() => {
    const am = new Map<string, AgentState>();
    for (const s of STATIONS) am.set(s.key, EMPTY());
    const jm = new Map<string, JudgePhase>();
    for (const s of STATIONS) jm.set(s.key, "idle");

    const sOf = (id: string | null) => STATIONS.find((x) => x.agentId === id);
    let current: string | null = null;

    for (const e of events) {
      const sCur = sOf(current);
      const ts = e.ts ?? Date.now();
      switch (e.type) {
        case "agent_start": {
          current = e.agentId;
          const s = sOf(e.agentId);
          if (s) {
            const t = am.get(s.key)!;
            t.phase = t.phase === "done" ? "rerunning" : "running";
            t.runs += 1;
            t.legStartTs = ts;
            t.activity = "Starting agent…";
            t.activityTs = ts;
          }
          break;
        }
        case "agent_done": {
          const s = sOf(e.agentId);
          if (s) {
            const t = am.get(s.key)!;
            if (t.phase !== "error") {
              t.phase = "done";
              t.doneTs = ts;
              t.activity = "Completed";
              t.activityTs = ts;
            }
          }
          break;
        }
        case "status": {
          const s = sOf(e.agentId) || sCur;
          if (s) {
            const t = am.get(s.key)!;
            t.activity = firstLine(e.message);
            t.activityTs = ts;
          }
          break;
        }
        case "eval_start": {
          const s = sOf(e.agentId) || sCur;
          if (s) {
            jm.set(s.key, "scoring");
            const t = am.get(s.key)!;
            t.activity = "AI judge is scoring this output…";
            t.activityTs = ts;
          }
          break;
        }
        case "evaluation": {
          const s = sOf(e.agentId) || sCur;
          if (s) {
            jm.set(s.key, "passed");
            const t = am.get(s.key)!;
            t.evaluation = {
              precision: e.precision,
              accuracy: e.accuracy,
              rationale: e.rationale,
              completeness: e.completeness,
              missedCount: e.missedCount,
              hallucinatedCount: e.hallucinatedCount,
            };
            t.activity = `AI judge passed · P${e.precision} A${e.accuracy}`;
            t.activityTs = ts;
          }
          break;
        }
        case "eval_retry": {
          const s = sOf(e.agentId) || sCur;
          if (s) {
            jm.set(s.key, "return");
            const t = am.get(s.key)!;
            t.phase = "rerunning";
            t.retTs = ts;
            t.legStartTs = ts;
            t.attempts = e.attempt;
            t.maxAttempts = e.maxAttempts || 2;
            t.feedback = e.feedback || "";
            t.evaluation = {
              precision: e.precision,
              accuracy: e.accuracy,
              rationale: e.feedback,
            };
            t.activity = firstLine(e.feedback || "Judge sent this back for another attempt");
            t.activityTs = ts;
          }
          break;
        }
        case "tool_call": {
          const s = sOf(e.agentId) || sCur;
          if (s) {
            const t = am.get(s.key)!;
            if (!t.tools.includes(e.tool)) t.tools.push(e.tool);
            t.activity = `Calling tool · ${e.tool}`;
            t.activityTs = ts;
          }
          break;
        }
        case "tool_result": {
          const s = sOf(e.agentId) || sCur;
          if (s) {
            const t = am.get(s.key)!;
            t.activity = firstLine(e.summary);
            t.activityTs = ts;
          }
          break;
        }
        case "artifact": {
          const s = sOf(e.agentId) || sCur;
          if (s) {
            const t = am.get(s.key)!;
            if (!t.artifacts.includes(e.artifact)) t.artifacts.push(e.artifact);
            t.activity = `Saved artifact · ${e.artifact}`;
            t.activityTs = ts;
          }
          break;
        }
        case "chunk": {
          const s = sOf(e.agentId) || sCur;
          if (s) {
            const t = am.get(s.key)!;
            const text = e.text.trim();
            if (text && t.chunks.length < 3) t.chunks.push(text.slice(0, 300));
            if (!t.activity) {
              t.activity = "Writing output…";
              t.activityTs = ts;
            }
          }
          break;
        }
        case "test_run": {
          const s = sOf(e.agentId) || sCur;
          if (s) {
            const t = am.get(s.key)!;
            t.testRun = { ok: e.ok, passed: e.passed, failed: e.failed, total: e.total };
            t.activity = `Tests: ${e.passed}/${e.total} passed`;
            t.activityTs = ts;
          }
          break;
        }
        case "error": {
          const s = sOf(e.agentId) || sCur;
          if (s) {
            const t = am.get(s.key)!;
            t.phase = "error";
            t.errorMessage = e.message;
            t.activity = firstLine(e.message);
            t.activityTs = ts;
          }
          break;
        }
        default:
          break;
      }
    }
    return { agent: am, judge: jm };
  }, [events]);

  const liveScoringCode = evaluating?.agentCode ?? null;

  // ---------------- geometry ----------------
  const PAD = 6;
  const RAIL_Y = 18; // rail y (engine wheels sit here)
  const GATE_Y = 84; // judge gate below station labels
  const RET_Y = 112; // dashed return rail
  const TRACK_H = 142;
  const pxX = (f: number) => PAD * 0.01 * trackW + trackW * (1 - PAD * 0.02) * f;
  const toXPct = (f: number) => `${PAD + (100 - PAD * 2) * f}%`;
  const judgeX = (k: number) => pxX((k + 0.5) / N);

  // ---------------- engine position (in half-station units) ----------------
  const computeUnit = (): { u: number; returnK: number | null } => {
    const nowMs = now;
    let cur = 0;

    for (let k = 0; k < STATIONS.length; k++) {
      const t = agent.get(STATIONS[k].key)!;
      const jp = judge.get(STATIONS[k].key) ?? "idle";
      const stationU = k;
      const gateU = k + 0.5;

      if (jp === "return") {
        const retAge = nowMs - (t.retTs || nowMs);
        if (retAge >= 0 && retAge < RET_MS) return { u: gateU, returnK: k };
      }

      if (t.phase === "done" || t.phase === "error") {
        cur = jp === "scoring" || jp === "passed" ? gateU : stationU;
        continue;
      }

      if (t.phase === "running" || t.phase === "rerunning") {
        const isRerun = t.phase === "rerunning";
        const fromU = isRerun ? stationU : cur;
        const baseTs =
          isRerun && (t.legStartTs || 0) <= (t.retTs || 0) + RET_MS
            ? (t.retTs || nowMs) + RET_MS
            : t.legStartTs || nowMs;
        const since = nowMs - baseTs;
        const span = gateU - fromU;
        const dur = Math.max(1, span) * SEG_MS;
        const f = span > 0 ? Math.min(1, Math.max(0, since / dur)) : 1;
        return { u: fromU + span * f, returnK: null };
      }

      return { u: cur, returnK: null };
    }
    return { u: N, returnK: null };
  };

  const view = computeUnit();
  const xHead = pxX(Math.min(1, Math.max(0, view.u / N)));

  // ---------------- summary numbers ----------------
  const doneCount = [...agent.values()].filter((a) => a.phase === "done").length;
  const allDone = doneCount === STATIONS.length;
  const errorStation = STATIONS.find((s) => agent.get(s.key)!.phase === "error");
  const runningStation = STATIONS.find((s) => {
    const p = agent.get(s.key)!.phase;
    return p === "running" || p === "rerunning";
  });
  const returningStation = view.returnK !== null ? STATIONS[view.returnK] : null;
  const rolling = running && view.returnK === null;

  const progressFrac = running ? Math.min(1, view.u / N) : doneCount / STATIONS.length;
  const progressPct = Math.round(progressFrac * 100);

  const timeline = useMemo(() => {
    const stamps = events
      .map((e) => e.ts)
      .filter((t): t is number => typeof t === "number");
    const first = stamps.length ? Math.min(...stamps) : 0;
    const last = stamps.length ? Math.max(...stamps) : 0;
    return { first, last };
  }, [events]);
  const totalElapsedMs = timeline.first
    ? Math.max(0, (running ? now : timeline.last || now) - timeline.first)
    : 0;

  const agentElapsed = (t: AgentState): number => {
    if (t.phase === "done" && t.doneTs && t.legStartTs) return t.doneTs - t.legStartTs;
    if (t.phase === "running" || t.phase === "rerunning") return Math.max(0, now - (t.legStartTs || now));
    return 0;
  };

  const dotFor = (s: (typeof STATIONS)[number], t: AgentState) => {
    if (t.phase === "done")
      return { cls: "bg-emerald-500 border-emerald-500 text-white shadow-sm", icon: <CheckCircle2 size={14} /> };
    if (t.phase === "error")
      return { cls: "bg-red-500 border-red-500 text-white shadow-sm", icon: <XCircle size={14} /> };
    if (t.phase === "running" || t.phase === "rerunning")
      return {
        cls: "bg-amber-400 border-amber-400 text-white ring-4 ring-amber-400/30 shadow-sm",
        icon: <Loader2 size={14} className="animate-spin" />,
      };
    return { cls: "bg-bg-surface border-border text-text-muted", icon: s.icon };
  };

  const cardTone = (t: AgentState, isStopped: boolean): string => {
    if (t.phase === "done") return "border-emerald-500/30 bg-emerald-500/[0.04]";
    if (t.phase === "error") return "border-red-500/30 bg-red-500/[0.04]";
    if (t.phase === "running" || t.phase === "rerunning") {
      return isStopped
        ? "border-border bg-bg-page opacity-70"
        : "border-amber-500/50 bg-amber-500/[0.07] ring-1 ring-amber-500/20";
    }
    return "border-border bg-bg-page";
  };

  const statusPill = (t: AgentState, isStopped: boolean) => {
    if (isStopped) return { cls: "text-text-muted", dot: "bg-text-muted", label: "Stopped" };
    if (t.phase === "done") return { cls: "text-emerald-700", dot: "bg-emerald-500", label: "Done" };
    if (t.phase === "error") return { cls: "text-red-600", dot: "bg-red-500", label: "Failed" };
    if (t.phase === "rerunning") {
      const label = t.maxAttempts ? `Retry ${t.attempts}/${t.maxAttempts}` : "Retrying";
      return { cls: "text-orange-600", dot: "bg-orange-500", label };
    }
    if (t.phase === "running") return { cls: "text-amber-700", dot: "bg-amber-400", label: "Working" };
    return { cls: "text-text-muted", dot: "bg-border", label: "Queued" };
  };

  // Header status text
  let headerStatus: { cls: string; dot: string; label: string } | null = null;
  if (running && returningStation) {
    headerStatus = { cls: "text-orange-600", dot: "bg-orange-500", label: `Judge sent ${returningStation.code} back — retrying` };
  } else if (running && evaluating) {
    headerStatus = { cls: "text-emerald-700", dot: "bg-emerald-500", label: `AI judge scoring ${evaluating.agentCode}…` };
  } else if (running && runningStation) {
    headerStatus = { cls: "text-amber-700", dot: "bg-amber-400", label: `${runningStation.code} · ${runningStation.label} working…` };
  } else if (running) {
    headerStatus = { cls: "text-amber-700", dot: "bg-amber-400", label: "Starting pipeline…" };
  } else if (allDone) {
    headerStatus = { cls: "text-emerald-700", dot: "bg-emerald-500", label: "Completed · all 6 stations reached" };
  } else if (errorStation) {
    headerStatus = { cls: "text-red-600", dot: "bg-red-500", label: `Stopped on ${errorStation.code}` };
  } else if (events.length > 0 && doneCount > 0) {
    headerStatus = { cls: "text-text-muted", dot: "bg-text-muted", label: `Stopped · ${doneCount}/6 done` };
  }

  return (
    <Card className="p-5">
      {/* ==================== HEADER ==================== */}
      <div className="flex flex-wrap items-start gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-semibold text-text-primary">AI agent pipeline</h3>
            <span className="rounded-full border border-border bg-bg-page px-2 py-0.5 text-[10px] font-semibold text-text-muted">
              6 agents · live AI judge
            </span>
          </div>
          <p className="mt-0.5 text-xs text-text-muted">
            Track every agent as it works — the train moves station to station and the AI judge scores
            each output before the next stage begins.
          </p>
        </div>

        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {headerStatus && (
            <span className={cn("inline-flex items-center gap-1.5 text-xs font-semibold", headerStatus.cls)}>
              <span className={cn("h-2 w-2 rounded-full animate-pulse", headerStatus.dot)} />
              {headerStatus.label}
            </span>
          )}
          {timeline.first > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full border border-border bg-bg-page px-2 py-1 text-[11px] font-semibold text-text-secondary">
              <Timer size={11} className="text-text-muted" />
              {fmtMs(totalElapsedMs)}
            </span>
          )}
        </div>
      </div>

      {/* ==================== OVERALL PROGRESS ==================== */}
      <div className="mt-3">
        <div className="flex items-center justify-between text-[11px] text-text-muted">
          <span>
            <span className="font-semibold text-text-primary">{doneCount}</span> of {STATIONS.length} agents
            complete
            {errorStation && <span className="ml-1 font-semibold text-red-600">· {errorStation.code} failed</span>}
          </span>
          <span className="font-semibold text-text-primary">{progressPct}%</span>
        </div>
        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-border/60">
          <div
            className={cn(
              "h-full rounded-full transition-all duration-300",
              errorStation
                ? "bg-red-500"
                : allDone
                  ? "bg-emerald-500"
                  : "bg-gradient-to-r from-amber-400 to-amber-500"
            )}
            style={{ width: `${Math.max(progressPct, progressPct > 0 ? 3 : 0)}%` }}
          />
        </div>
      </div>

      <style>{`
        @keyframes retRoll { from { left: var(--r0, 0px); } to { left: var(--r1, 0px); } }
        @keyframes spinWheel { to { transform: rotate(360deg); } }
        @keyframes puff { 0%,100% { opacity: 0.15; transform: translateY(0); } 50% { opacity: 0.7; transform: translateY(-3px); } }
      `}</style>

      {/* ==================== THE JOURNEY ==================== */}
      <div className="-mx-1 mt-3 overflow-x-auto px-1 pb-1">
        <div
          ref={trackRef}
          className="relative select-none"
          style={{ height: TRACK_H, minWidth: 780 }}
        >
          {/* Main straight rail */}
          <div
            className="absolute h-[3px] rounded-full bg-border"
            style={{ top: RAIL_Y - 1.5, left: `${PAD}%`, right: `${PAD}%` }}
          />
          {/* Progress highlight */}
          <div
            className="absolute h-[3px] rounded-full bg-amber-400/70 transition-all duration-200 ease-linear"
            style={{
              top: RAIL_Y - 1.5,
              left: `${PAD}%`,
              width: `calc((100% - ${PAD * 2}%) * ${Math.min(1, Math.max(0, progressFrac))})`,
            }}
          />

          {/* Judge gates below the rail + stub line */}
          {STATIONS.slice(0, -1).map((s, k) => {
            const jp = judge.get(s.key) ?? "idle";
            const t = agent.get(s.key)!;
            const ev = s.key === "do" ? undefined : evaluations[s.stageKey];
            const isLiveScoring = liveScoringCode === s.code;
            const isScoring = jp === "scoring" || isLiveScoring;
            const isPassed = jp === "passed" || !!t.evaluation || !!ev;
            const isReturn = jp === "return";
            const xM = judgeX(k);
            const lineActive = isScoring || isPassed || isReturn;
            return (
              <div key={`judge-${s.key}`} className="absolute inset-x-0" style={{ top: 0, height: TRACK_H }}>
                <svg className="absolute overflow-visible" width={trackW} height={TRACK_H} style={{ left: 0 }}>
                  <path
                    d={`M ${xM} ${RAIL_Y + 2} L ${xM} ${GATE_Y - 5}`}
                    stroke={lineActive ? (isReturn ? "#f97316" : "#10b981") : "#d6d3d1"}
                    strokeOpacity={lineActive ? 0.8 : 0.4}
                    strokeWidth={1.5}
                    strokeDasharray="2 2"
                  />
                </svg>
                <div
                  className={cn(
                    "absolute z-10 flex items-center justify-center rounded-md border-2 transition-all duration-300",
                    isReturn
                      ? "w-[14px] h-[14px] bg-orange-500 border-orange-500 text-white"
                      : isScoring
                        ? "w-[14px] h-[14px] bg-emerald-500 border-emerald-500 text-white ring-4 ring-emerald-500/25"
                        : isPassed
                          ? "w-[12px] h-[12px] bg-emerald-500/15 border-emerald-500/70 text-emerald-600"
                          : "w-[12px] h-[12px] bg-bg-surface border-border text-text-muted"
                  )}
                  style={{ left: xM - 7, top: GATE_Y - 7 }}
                  title={
                    isReturn
                      ? `AI judge sent ${s.label} back for a retry`
                      : isScoring
                        ? `AI judge scoring ${s.label}…`
                        : isPassed
                          ? `AI judge passed ${s.label}`
                          : `AI judge gate — inspects ${s.label} output`
                  }
                >
                  {isScoring ? (
                    <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
                  ) : isReturn ? (
                    <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
                  ) : isPassed ? (
                    <CheckCircle2 size={9} />
                  ) : null}
                </div>
                <div
                  className="absolute text-center pointer-events-none"
                  style={{ left: xM - 22, top: GATE_Y + 8, width: 44 }}
                >
                  <span
                    className={cn(
                      "text-[8px] font-bold uppercase tracking-wide",
                      isReturn ? "text-orange-600" : isScoring ? "text-emerald-700" : isPassed ? "text-emerald-700/80" : "text-text-muted/70"
                    )}
                  >
                    {isReturn ? "↺ back" : isScoring ? "judge…" : isPassed ? "judged" : "judge"}
                  </span>
                </div>
              </div>
            );
          })}

          {/* Dashed return rail + orange engine returning */}
          {running && view.returnK !== null && (() => {
            const k = view.returnK!;
            const t = agent.get(STATIONS[k].key)!;
            const age = now - (t.retTs || now);
            if (age < 0 || age >= RET_MS) return null;
            const xFrom = judgeX(k);
            const xTo = pxX(k / N);
            return (
              <>
                <div
                  className="absolute h-0 border-t-2 border-dashed border-orange-400/70"
                  style={{ top: RET_Y, left: `${PAD}%`, width: `calc(100% - ${PAD * 2}%)` }}
                />
                <div
                  className="absolute z-20"
                  style={{
                    top: RET_Y - 13,
                    left: 0,
                    ["--r0" as string]: `${xFrom}px`,
                    ["--r1" as string]: `${xTo}px`,
                    animation: `retRoll ${RET_MS}ms ease-in-out forwards`,
                  }}
                >
                  <div className="relative h-[20px] w-[34px]">
                    <div className="absolute bottom-[6px] left-0 h-[11px] w-[26px] rounded-[5px] bg-orange-500" />
                    <div className="absolute bottom-[13px] left-[14px] h-[8px] w-[14px] rounded-t-[4px] bg-orange-500" />
                    {[5, 19].map((wx) => (
                      <span
                        key={wx}
                        className="absolute bottom-0 flex h-[7px] w-[7px] items-center justify-center rounded-full bg-[#5b2d00]"
                        style={{ left: wx, animation: "spinWheel 0.5s linear infinite" }}
                      >
                        <span className="h-[2px] w-[2px] rounded-full bg-orange-300" />
                      </span>
                    ))}
                  </div>
                </div>
              </>
            );
          })()}

          {/* Main amber engine rolling on the rail */}
          {rolling && (
            <div
              className="absolute z-20 transition-all duration-200 ease-linear"
              style={{ left: xHead - 25, top: RAIL_Y - 13 }}
            >
              <div className="relative h-[26px] w-[50px] origin-bottom scale-[0.72]">
                <span
                  className="absolute -top-[11px] left-[24px] h-[6px] w-[6px] rounded-full bg-stone-400/80"
                  style={{ animation: "puff 1.1s ease-in-out infinite" }}
                />
                <div className="absolute bottom-[19px] left-[24px] h-[6px] w-[7px] rounded-t-[2px] bg-stone-700" />
                <div className="absolute bottom-[7px] left-0 h-[15px] w-[18px] rounded-bl-[6px] bg-amber-500" />
                <div className="absolute bottom-[13px] left-[3px] h-[8px] w-[8px] rounded-sm bg-amber-100/80" />
                <div className="absolute bottom-[7px] left-[16px] h-[15px] w-[32px] rounded-tr-[8px] bg-amber-500" />
                <div className="absolute bottom-[10px] left-[19px] h-[9px] w-[26px] rounded-[3px] bg-amber-400/60" />
                <div className="absolute bottom-[10px] right-[2px] h-[4px] w-[4px] rounded-full bg-yellow-200" />
                {[6, 20, 35].map((wx) => (
                  <span
                    key={wx}
                    className="absolute bottom-0 flex h-[9px] w-[9px] items-center justify-center rounded-full bg-[#5b2d00] ring-1 ring-amber-900/40"
                    style={{ left: wx, animation: "spinWheel 0.5s linear infinite" }}
                  >
                    <span className="h-[2.5px] w-[2.5px] rounded-full bg-amber-200" />
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Stations: icon dot + code + full name */}
          {STATIONS.map((s, k) => {
            const t = agent.get(s.key)!;
            const isOpen = expanded === s.key;
            const d = dotFor(s, t);
            const left = toXPct(stF(k));
            return (
              <div
                key={s.key}
                className="absolute flex flex-col items-center"
                style={{ left, top: 0, transform: "translateX(-50%)" }}
              >
                <button
                  type="button"
                  onClick={() => setExpanded(isOpen ? null : s.key)}
                  className="group relative flex flex-col items-center"
                  style={{ marginTop: RAIL_Y - 13 }}
                  title={`${s.code} · ${s.label} — click to view output`}
                  aria-expanded={isOpen}
                >
                  <span
                    className={cn(
                      "z-[5] flex h-[26px] w-[26px] items-center justify-center rounded-full border-2 transition-all group-hover:scale-105",
                      d.cls
                    )}
                  >
                    {d.icon}
                  </span>
                  <span
                    className={cn(
                      "mt-1 text-center text-[10px] font-bold tracking-wide",
                      t.phase === "done" || t.phase === "running" || t.phase === "rerunning"
                        ? "text-text-primary"
                        : "text-text-muted"
                    )}
                  >
                    {s.code}
                  </span>
                  <span className="max-h-[22px] max-w-[92px] overflow-hidden text-center text-[9px] leading-[11px] text-text-muted">
                    {s.label}
                  </span>
                  {isOpen && (
                    <span className="absolute -bottom-1.5 left-1/2 h-1 w-1 -translate-x-1/2 rounded-full bg-amber-500" />
                  )}
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {/* ==================== STATION CARDS ==================== */}
      <div className="mt-2 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
        {STATIONS.map((s, k) => {
          const t = agent.get(s.key)!;
          const isOpen = expanded === s.key;
          const isStopped = !running && (t.phase === "running" || t.phase === "rerunning");
          const pill = statusPill(t, isStopped);
          const elapsed = agentElapsed(t);
          const liveEval = t.evaluation;
          const ev = s.key === "do" ? undefined : evaluations[s.stageKey];
          const precision = liveEval?.precision ?? ev?.precision;
          const accuracy = liveEval?.accuracy ?? ev?.accuracy;
          const isScoring = liveScoringCode === s.code || judge.get(s.key) === "scoring";
          const isReturn = judge.get(s.key) === "return";
          const hasEval = typeof precision === "number" && typeof accuracy === "number";
          const activity = t.activity || (t.phase === "pending" ? s.sub : "");
          return (
            <button
              key={s.key}
              type="button"
              onClick={() => setExpanded(isOpen ? null : s.key)}
              className={cn(
                "group relative flex w-full flex-col gap-1.5 rounded-xl border p-3 text-left transition-all hover:shadow-sm",
                cardTone(t, isStopped),
                isOpen && "ring-2 ring-amber-500/40"
              )}
              aria-expanded={isOpen}
            >
              <div className="flex items-center gap-2">
                <span
                  className={cn(
                    "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg",
                    t.phase === "done"
                      ? "bg-emerald-500/15 text-emerald-700"
                      : t.phase === "error"
                        ? "bg-red-500/10 text-red-600"
                        : t.phase === "running" || t.phase === "rerunning"
                          ? "bg-amber-500/15 text-amber-700"
                          : "bg-amber-500/10 text-amber-700/70"
                  )}
                >
                  {s.icon}
                </span>
                <div className="min-w-0">
                  <div className="flex items-center gap-1 text-[10px] font-bold uppercase tracking-wide text-text-muted">
                    <span>Agent {k + 1}/6</span>
                    <span>·</span>
                    <span>{s.code}</span>
                  </div>
                  <p className="truncate text-[12px] font-semibold text-text-primary">{s.label}</p>
                </div>
                <span className="ml-auto shrink-0">
                  {t.phase === "done" && !isStopped && <CheckCircle2 size={15} className="text-emerald-600" />}
                  {t.phase === "error" && <XCircle size={15} className="text-red-500" />}
                  {(t.phase === "running" || t.phase === "rerunning") && !isStopped && (
                    <Loader2 size={15} className="animate-spin text-amber-600" />
                  )}
                </span>
              </div>

              <div className="flex items-center gap-2 text-[11px]">
                <span className={cn("inline-flex items-center gap-1.5 font-semibold", pill.cls)}>
                  <span className={cn("h-1.5 w-1.5 rounded-full", pill.dot, !isStopped && (t.phase === "running" || t.phase === "rerunning") && "animate-pulse")} />
                  {pill.label}
                </span>
                {elapsed > 0 && <span className="text-text-muted">· {fmtMs(elapsed)}</span>}
                {t.runs > 1 && <span className="text-text-muted">· run {t.runs}</span>}
              </div>

              <p className="min-h-[15px] truncate text-[10.5px] text-text-muted" title={activity}>
                {activity || "\u00A0"}
              </p>

              <div className="mt-auto flex flex-wrap items-center gap-1 pt-0.5">
                {isReturn ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-orange-500/30 bg-orange-500/10 px-2 py-0.5 text-[10px] font-semibold text-orange-600">
                    Sent back — retrying
                  </span>
                ) : isScoring ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold text-emerald-700">
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" /> Judge scoring…
                  </span>
                ) : hasEval ? (
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold",
                      ev?.verdict === "needs-work" || ev?.verdict === "poor"
                        ? "border-amber-500/30 bg-amber-500/10 text-amber-700"
                        : "border-emerald-500/30 bg-emerald-500/10 text-emerald-700"
                    )}
                    title={ev?.overall || liveEval?.rationale || ev?.rationale || "AI judge score"}
                  >
                    <Scale size={10} /> P{precision} · A{accuracy}
                  </span>
                ) : null}

                {t.testRun && (
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold",
                      t.testRun.ok
                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700"
                        : "border-red-500/30 bg-red-500/10 text-red-600"
                    )}
                  >
                    Tests {t.testRun.passed}/{t.testRun.total}
                  </span>
                )}
                {t.tools.length > 0 && (
                  <span
                    className="inline-flex items-center gap-1 rounded-full border border-border bg-bg-surface px-2 py-0.5 text-[10px] text-text-secondary"
                    title={t.tools.join(", ")}
                  >
                    <Wrench size={9} /> {t.tools.length === 1 ? t.tools[0] : `${t.tools.length} tools`}
                  </span>
                )}
                {t.artifacts.length > 0 && (
                  <span
                    className="inline-flex items-center gap-1 rounded-full border border-border bg-bg-surface px-2 py-0.5 text-[10px] text-text-secondary"
                    title={t.artifacts.join(", ")}
                  >
                    {t.artifacts.length === 1 ? t.artifacts[0] : `${t.artifacts.length} artifacts`}
                  </span>
                )}
                <ChevronDown
                  size={12}
                  className={cn(
                    "ml-auto text-text-muted/70 transition-transform group-hover:text-text-secondary",
                    isOpen && "rotate-180 text-amber-600"
                  )}
                />
              </div>
            </button>
          );
        })}
      </div>

      {/* ==================== EXPANDED AGENT DETAILS ==================== */}
      {expanded && (() => {
        const s = STATIONS.find((x) => x.key === expanded)!;
        const t = agent.get(s.key)!;
        const isStopped = !running && (t.phase === "running" || t.phase === "rerunning");
        const pill = statusPill(t, isStopped);
        const elapsed = agentElapsed(t);
        const liveEval = t.evaluation;
        const ev = s.key === "do" ? undefined : evaluations[s.stageKey];
        const precision = liveEval?.precision ?? ev?.precision;
        const accuracy = liveEval?.accuracy ?? ev?.accuracy;
        const rationale = liveEval?.rationale || ev?.rationale;
        const overall = ev?.overall;
        const improvements = ev?.improvements ?? [];

        return (
          <div className="mt-3 rounded-xl border border-border bg-bg-page p-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-amber-500/10 text-amber-700">
                {s.icon}
              </span>
              <div>
                <h4 className="text-sm font-semibold text-text-primary">
                  {s.code} · {s.label}
                </h4>
                <p className="text-[11px] text-text-muted">{s.sub}</p>
              </div>
              <span className={cn("ml-auto inline-flex items-center gap-1.5 text-[11px] font-semibold", pill.cls)}>
                <span className={cn("h-1.5 w-1.5 rounded-full", pill.dot)} /> {pill.label}
                {elapsed > 0 && <span className="font-normal text-text-muted">· {fmtMs(elapsed)}</span>}
                {t.attempts > 0 && (
                  <span className="font-normal text-text-muted">
                    · attempt {t.attempts}
                    {t.maxAttempts ? `/${t.maxAttempts}` : ""}
                  </span>
                )}
              </span>
              <button
                type="button"
                onClick={() => setExpanded(null)}
                className="rounded-md p-1 text-text-muted hover:bg-bg-hover hover:text-text-primary"
                aria-label="Close details"
              >
                <ChevronDown size={15} className="rotate-180" />
              </button>
            </div>

            {t.errorMessage && (
              <p className="mt-3 rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2 text-[11px] text-red-600 whitespace-pre-wrap">
                {t.errorMessage}
              </p>
            )}

            {t.feedback && (
              <p className="mt-3 rounded-lg border border-orange-500/30 bg-orange-500/5 px-3 py-2 text-[11px] text-text-secondary whitespace-pre-wrap">
                <span className="font-bold text-orange-600">Judge feedback:</span> {t.feedback}
              </p>
            )}

            {t.tools.length > 0 && (
              <div className="mt-3">
                <p className="text-[10px] font-bold uppercase tracking-wide text-text-muted mb-1">Tools used</p>
                <div className="flex flex-wrap gap-1.5">
                  {t.tools.map((tool) => (
                    <span
                      key={tool}
                      className="inline-flex items-center gap-1 rounded-full border border-border bg-bg-surface px-2 py-0.5 text-[10px] font-medium text-text-secondary"
                    >
                      <Wrench size={9} /> {tool}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {t.artifacts.length > 0 && (
              <div className="mt-3">
                <p className="text-[10px] font-bold uppercase tracking-wide text-text-muted mb-1">Artifacts</p>
                <div className="flex flex-wrap gap-1.5">
                  {t.artifacts.map((artifact) => (
                    <span
                      key={artifact}
                      className="rounded-full border border-emerald-500/25 bg-emerald-500/5 px-2 py-0.5 text-[10px] font-medium text-emerald-700"
                    >
                      {artifact}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {t.testRun && (
              <p className="mt-3 rounded-lg border border-border bg-bg-surface px-3 py-2 text-[11px] text-text-secondary">
                <span className="font-semibold text-text-primary">Tests:</span> {t.testRun.passed} passed ·{" "}
                {t.testRun.failed} failed · {t.testRun.total} total
              </p>
            )}

            {t.chunks.length > 0 && (
              <div className="mt-3">
                <p className="text-[10px] font-bold uppercase tracking-wide text-text-muted mb-1">Output preview</p>
                <div className="max-h-40 space-y-1.5 overflow-y-auto">
                  {t.chunks.map((c, i) => (
                    <p
                      key={i}
                      className="rounded-md border border-border/60 bg-bg-surface p-2 text-[11px] text-text-muted whitespace-pre-wrap"
                    >
                      {c}
                    </p>
                  ))}
                </div>
              </div>
            )}

            {(typeof precision === "number" || typeof accuracy === "number") ? (
              <div
                className={cn(
                  "mt-3 rounded-lg border px-3 py-2 text-[11px] text-text-secondary",
                  ev?.verdict === "needs-work" || ev?.verdict === "poor"
                    ? "border-amber-500/30 bg-amber-500/5"
                    : "border-emerald-500/25 bg-emerald-500/5"
                )}
              >
                <p className="font-bold text-emerald-700 flex items-center gap-1.5">
                  <Scale size={12} /> AI judge · precision {precision ?? "—"}% · accuracy {accuracy ?? "—"}%
                </p>
                {overall && <p className="mt-1">{overall}</p>}
                {rationale && <p className="mt-1 text-text-muted">{rationale}</p>}
                {improvements.length > 0 && (
                  <ul className="mt-1.5 space-y-0.5 pl-4 list-disc text-text-muted">
                    {improvements.slice(0, 4).map((imp, i) => (
                      <li key={i}>{imp}</li>
                    ))}
                  </ul>
                )}
              </div>
            ) : t.phase === "done" ? (
              <p className="mt-3 text-[11px] text-text-muted">No AI judge score for this station.</p>
            ) : null}

            {t.phase === "pending" && (
              <p className="mt-3 text-[11px] text-text-muted">
                This agent hasn&apos;t started yet — it runs after the earlier stations are judged.
              </p>
            )}
          </div>
        );
      })()}

      {/* ==================== LEGEND / FOOTER ==================== */}
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[10px] text-text-muted">
        <span className="flex items-center gap-1">
          <span className="h-2 w-2 rounded-full bg-emerald-500" /> Completed
        </span>
        <span className="flex items-center gap-1">
          <span className="h-2 w-2 rounded-full bg-amber-400" /> Working
        </span>
        <span className="flex items-center gap-1">
          <span className="h-2 w-2 rounded-full border border-border bg-bg-surface" /> Queued
        </span>
        <span className="flex items-center gap-1">
          <span className="h-2 w-2 rounded-full bg-red-500" /> Failed
        </span>
        <span className="flex items-center gap-1">
          <Scale size={10} /> AI judge gate between stations
        </span>
        <span className="ml-auto flex items-center gap-1">
          <ChevronDown size={10} /> Click a station for full output
        </span>
      </div>

      {!running && doneCount === 0 && events.length === 0 && (
        <p className="mt-3 text-xs text-text-muted">
          Run the pipeline — the train leaves RI, the AI judge scores each output, and every station&apos;s
          details appear here.
        </p>
      )}
      {!running && allDone && (
        <p className="mt-2 text-xs font-semibold text-emerald-700">
          All stations reached — release ready. ✓
        </p>
      )}
    </Card>
  );
}
