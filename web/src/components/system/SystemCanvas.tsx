// The live architecture view (centre column). Boxes are the system's parts; a line lights for
// about a second when the followed run uses it, and the boxes say what each part is doing.
// What's waiting or working comes from the same data as the rest of the page, so it's right
// after a reload; only the flashes come from live events. The rules are in lib/system.ts.
import "@xyflow/react/dist/style.css";
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import { useEffect, useMemo, useState } from "react";
import { useFlashes } from "../../lib/flashes";
import { usePendingApprovals, useRecentRuns, useRun } from "../../lib/queries";
import { useRunDrawer } from "../../lib/run-drawer";
import {
  clearLayout,
  followedRunId,
  followingText,
  LINES,
  loadLayout,
  PARTS,
  partsOn,
  partViews,
  saveLayout,
  type PartId,
  type PartTone,
} from "../../lib/system";
import { cn } from "../../lib/utils";

interface PartData extends Record<string, unknown> {
  name: string;
  detail: string;
  tone: PartTone;
  lit: boolean;
}
type PartNode = Node<PartData, "part">;

const COLOR = { idle: "#4a4f57", line: "#2b2f35", live: "#38bdf8", human: "#f5a524" };

/** Users who ask their system for less motion get lit lines without the moving dashes. */
function useReducedMotion() {
  const query = "(prefers-reduced-motion: reduce)";
  const [reduced, setReduced] = useState(() => typeof matchMedia === "function" && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const media = matchMedia(query);
    const onChange = () => setReduced(media.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);
  return reduced;
}

const handle = "!size-1.5 !min-h-0 !min-w-0 !border-0 !bg-transparent";

function PartBox({ data }: NodeProps<PartNode>) {
  const { name, detail, tone, lit } = data;
  return (
    <div
      className={cn(
        "flex h-16 flex-col items-center justify-center rounded-[10px] border bg-panel px-3 text-center transition-colors",
        tone === "human" && "border-human bg-human-soft shadow-[0_0_0_4px_rgba(245,165,36,0.12)]",
        tone === "live" && "border-live",
        tone === "idle" && (lit ? "border-live" : "border-edge"),
      )}
    >
      <Handle type="target" position={Position.Top} isConnectable={false} className={handle} />
      <Handle type="target" id="side" position={Position.Left} isConnectable={false} className={handle} />
      <b className={cn("text-[14px] leading-5 font-semibold", tone === "human" && "text-human-bright")}>{name}</b>
      <span
        className={cn(
          "font-mono text-[11px] leading-4",
          tone === "human" ? "text-human" : tone === "live" || lit ? "text-live" : "text-muted",
        )}
      >
        {detail}
      </span>
      <Handle type="source" id="bottom-left" position={Position.Bottom} isConnectable={false} className={handle} style={{ left: "25%" }} />
      <Handle type="source" id="bottom" position={Position.Bottom} isConnectable={false} className={handle} />
      <Handle type="source" id="bottom-right" position={Position.Bottom} isConnectable={false} className={handle} style={{ left: "75%" }} />
      <Handle type="source" id="side" position={Position.Right} isConnectable={false} className={handle} />
    </div>
  );
}

const nodeTypes = { part: PartBox };

function startingNodes(): PartNode[] {
  const saved = loadLayout();
  return PARTS.map((p) => ({
    id: p.id,
    type: "part",
    position: saved[p.id] ?? p.position,
    style: { width: p.width },
    data: { name: p.name, detail: "", tone: "idle", lit: false },
    connectable: false,
    selectable: false,
    deletable: false,
  }));
}

function Canvas() {
  const { runId: drawerRunId, open } = useRunDrawer();
  const { data: runs, isPending: loadingRuns } = useRecentRuns();
  const { data: approvals } = usePendingApprovals();
  const followed = followedRunId(runs ?? [], drawerRunId);
  const { data: run } = useRun(followed);
  const lit = useFlashes(followed);
  const reducedMotion = useReducedMotion();
  const { fitView } = useReactFlow();
  const [nodes, setNodes, onNodesChange] = useNodesState<PartNode>(startingNodes());

  const views = partViews(run, approvals ?? []);
  const litParts = partsOn(lit);
  const shown = nodes.map((n) => {
    const id = n.id as PartId;
    return { ...n, data: { ...n.data, ...views[id], lit: litParts.has(id) } };
  });

  const edges: Edge[] = useMemo(
    () =>
      LINES.map((line) => {
        const on = lit.has(line.id);
        const color = on ? COLOR.live : line.human ? COLOR.human : COLOR.idle;
        return {
          id: line.id,
          source: line.from,
          target: line.to,
          sourceHandle: line.exit,
          targetHandle: line.exit === "side" ? "side" : undefined,
          // Curves, so lines that fan out from one box keep their labels apart.
          type: "default",
          label: line.label || undefined,
          animated: on && !reducedMotion,
          selectable: false,
          deletable: false,
          style: { stroke: color, strokeWidth: on ? 2.5 : 2 },
          markerEnd: { type: MarkerType.ArrowClosed, color, width: 14, height: 14 },
          labelStyle: { fill: on ? COLOR.live : line.human ? "#d9a14a" : "#8b9096", fontSize: 11, fontFamily: "var(--font-mono)" },
          labelBgStyle: { fill: "#0e0f11" },
          labelBgPadding: [4, 2] as [number, number],
        };
      }),
    [lit, reducedMotion],
  );

  const reset = () => {
    clearLayout();
    setNodes(startingNodes());
    requestAnimationFrame(() => void fitView({ padding: 0.1 }));
  };

  return (
    <section aria-label="System" className="flex min-h-[480px] min-w-0 flex-col">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 px-5 pt-4 pb-3">
        <h2 className="text-[13px] font-semibold tracking-[0.06em] text-ink-2 uppercase">System</h2>
        <p className="text-[12px] text-muted">
          {followed ? (
            <>
              Following{" "}
              <button type="button" onClick={() => open(followed)} className="font-mono text-ink hover:underline">
                {followed}
              </button>
              : {followingText(run)}
            </>
          ) : loadingRuns ? (
            "Loading…"
          ) : (
            "No runs yet"
          )}
        </p>
        <span className="flex-1" />
        <button type="button" onClick={reset} className="rounded px-1.5 text-[12px] text-muted hover:bg-raised hover:text-ink">
          Reset layout
        </button>
      </div>

      {/* The same picture in words, for screen readers. */}
      <ul className="sr-only" aria-label="Parts of the system">
        {PARTS.map((p) => (
          <li key={p.id}>
            {p.name}: {views[p.id].detail}
            {litParts.has(p.id) ? " (in use now)" : ""}
          </li>
        ))}
      </ul>

      <div className="min-h-0 flex-1">
        <ReactFlow<PartNode>
          nodes={shown}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          // The state may not have the drop yet: take the dragged boxes' final positions from the event.
          onNodeDragStop={(_e, _node, dragged) => saveLayout(nodes.map((n) => dragged.find((d) => d.id === n.id) ?? n))}
          nodesConnectable={false}
          elementsSelectable={false}
          deleteKeyCode={null}
          fitView
          fitViewOptions={{ padding: 0.1 }}
          minZoom={0.4}
          maxZoom={1.5}
          style={
            {
              "--xy-background-color": "transparent",
              "--xy-edge-label-background-color": "#0e0f11",
              "--xy-controls-button-background-color": "#15171a",
              "--xy-controls-button-background-color-hover": "#1c1f23",
              "--xy-controls-button-color": "#b4b8be",
              "--xy-controls-button-border-color": "#2b2f35",
              "--xy-attribution-background-color": "transparent",
            } as React.CSSProperties
          }
        >
          <Background color="#1c1f23" gap={20} size={1.5} />
          <Controls showInteractive={false} position="bottom-right" />
          <Panel position="bottom-left" className="flex gap-5 text-[12px] text-muted">
            <Legend color="bg-human" text="waiting for a person" />
            <Legend color="bg-live" text="in use now" />
            <Legend color="bg-idle" text="idle" />
          </Panel>
        </ReactFlow>
      </div>
    </section>
  );
}

function Legend({ color, text }: { color: string; text: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={cn("size-2 rounded-full", color)} />
      {text}
    </span>
  );
}

export function SystemCanvas() {
  return (
    <ReactFlowProvider>
      <Canvas />
    </ReactFlowProvider>
  );
}
