import { Canvas, Scroll, token, View } from "nsh";
import type { CanvasRenderingContext2D, CanvasSize } from "nsh";
import { planStatus, toolStatus } from "./RunBlock";
import type { PersistedRun, Run } from "../../model";
import { t } from "nsh/i18n";
import { Glyph, Press, hint } from "../atoms";
import { runHasFailure, runHasPendingPermission } from "./rows";
import type { ForkMarker, Row } from "./rows";

const AXIS = 10;
const STEP_OFFSET = 12;
const STEP_INDENT = 10;

function gutter(row: Row) {
  const track = row.track;
  const base = track ? Math.max(34, Math.ceil(26 + track.span)) : 34;
  return base + (row.kind === "execution" && row.nested === true ? STEP_INDENT : 0);
}

export function ForkMarkers(props: { items: () => ForkMarker[]; onToggle: (id: string) => void }) {
  return (
    <Scroll horizontal class="shrink min-w-0 h-6" contentClass="flex-row items-center gap-1">
      <Each of={props.items()} key={(item) => item.id}>
        {(item) => {
          const label = () => {
            const state = item().state;
            return state === "idle" ? item().title : `${item().title} · ${t(`status.${state}`)}`;
          };
          return (
            <Press testID={`fork-toggle-${item().id}`} expanded={item().open} disclosure
              label={label()} tooltip={hint(label())} onPress={() => props.onToggle(item().id)}
              size="xs" class="w-6 h-6 p-0 shrink-0" selected={item().open}>
              <Glyph mark="⑂" class={item().state === "pending" ? "text-warn" : item().state === "running" ? "text-verified" : "text-subtle"} />
            </Press>
          );
        }}
      </Each>
    </Scroll>
  );
}

/** Each virtual cell owns its edge fragments, including variable-height replies. */
export function Topology(props: { row: () => Row; live: () => Run | null }) {
  return (
    <View class="relative shrink-0 self-stretch" style={{ width: gutter(props.row()) }}>
      <Canvas class="absolute inset-0" accessible={false} accessibilityElementsHidden
        draw={(cx, size) => drawTopology(cx, size, props.row(), props.row().kind === "execution" ? props.live() : null)} />
    </View>
  );
}

function drawTopology(cx: CanvasRenderingContext2D, size: CanvasSize, row: Row, live: Run | null) {
  const height = size.height;
  if (height <= 0) return;
  const track = row.track;
  const center = row.kind === "execution"
    ? (row.nested === true
      ? (row.event === "plan" ? 18 : 16)
      : (row.event === "plan" ? 24 : row.event === "tool" || row.event === "diff" ? 16 : 18))
    : row.kind === "activity" || row.kind === "run" || row.kind === "history" || (row.kind === "message" && row.message.role === "assistant") ? 22
    : row.kind === "fork" ? 20 : 18;
  const y = Math.min(center, height / 2);
  const ink = token("ink");
  const muted = token("subtle");
  const paper = token("background");
  const colorFor = (tone: "idle" | "run" | "error" | "ok") =>
    tone === "error" ? token("danger") : tone === "run" ? token("warn") : tone === "ok" ? token("verified") : muted;
  const failed = (run: Run | PersistedRun | null) => run !== null && runHasFailure(run);
  const blocked = (run: Run | PersistedRun | null) => run !== null && runHasPendingPermission(run);
  cx.lineCap = "round";
  cx.lineJoin = "round";
  const rail = (x: number, start: number, end: number, main = false, nested = false) => {
    if (end <= start) return;
    cx.beginPath();
    cx.moveTo(x, start);
    cx.lineTo(x, end);
    cx.strokeStyle = main ? ink : muted;
    cx.globalAlpha = nested ? 0.55 : main ? 0.8 : 0.72;
    cx.lineWidth = nested ? 1.1 : main ? 1.6 : 1.25;
    cx.stroke();
    cx.globalAlpha = 1;
  };
  const openTail = (x: number, start: number, end: number) => {
    if (end <= start) return;
    cx.save();
    cx.setLineDash([2, 3]);
    rail(x, start, end, false, true);
    cx.restore();
  };
  const curve = (x1: number, x2: number, start: number, end: number, nested = false) => {
    const mid = (start + end) / 2;
    const direction = Math.sign(x2 - x1);
    const radius = Math.min(7, (end - start) / 2, Math.abs(x2 - x1) / 2);
    const bend = radius * 0.55228475;
    cx.beginPath();
    cx.moveTo(x1, start);
    cx.lineTo(x1, mid - radius);
    cx.bezierCurveTo(x1, mid - radius + bend, x1 + direction * (radius - bend), mid, x1 + direction * radius, mid);
    cx.lineTo(x2 - direction * radius, mid);
    cx.bezierCurveTo(x2 - direction * (radius - bend), mid, x2, mid + radius - bend, x2, mid + radius);
    cx.lineTo(x2, end);
    // Clear only the crossing, never the parent rail or the node outline.
    if (track) for (const lane of track.through) {
      const cross = AXIS + lane * track.pitch;
      if (cross <= Math.min(x1, x2) || cross >= Math.max(x1, x2)) continue;
      cx.fillStyle = paper;
      cx.fillRect(cross - 2, mid - 3, 4, 6);
    }
    cx.strokeStyle = muted;
    cx.globalAlpha = nested ? 0.55 : 1;
    cx.lineWidth = nested ? 1.1 : 1.4;
    cx.stroke();
    cx.globalAlpha = 1;
  };
  const node = (x: number, fill: string, stroke: string, radius = 4, weight = 1.7) => {
    cx.beginPath();
    cx.arc(x, y, radius, 0, Math.PI * 2);
    cx.fillStyle = fill;
    cx.fill();
    cx.strokeStyle = stroke;
    cx.lineWidth = weight;
    cx.stroke();
  };

  const fork = row.kind === "fork";
  const splitY = Math.max(0, y - 18);
  rail(AXIS, row.first ? (fork ? splitY : y) : 0, row.last ? (fork ? splitY : y) : height, true);
  if (track) {
    const x = (lane: number) => AXIS + lane * track.pitch;
    for (const lane of track.through) rail(x(lane), 0, height);
    if (track.nested) {
      const xMain = x(track.lane);
      const xSub = xMain + STEP_OFFSET;
      if (track.nestStart) curve(xMain, xSub, 0, y, true);
      const activeTail = row.kind === "execution" && row.nested === true &&
        row.persisted === undefined && live !== null && !blocked(live) &&
        track.nestEnd === true && !track.nestRejoin;
      if (activeTail) {
        if (!track.nestStart) rail(xSub, 0, y, false, true);
        rail(xSub, y, Math.min(y + 3, height), false, true);
        openTail(xSub, Math.min(height, y + 4), height);
      } else {
        rail(xSub, track.nestStart ? y : 0, height, false, true);
      }
      const current = row.kind === "execution" && row.nested === true ? row.persisted ?? live : null;
      let color = muted;
      if (row.kind === "execution" && row.nested === true) {
        if (row.event === "tool") {
          const tool = current?.tools.find((item) => item.callId === row.item);
          const tone = tool ? toolStatus(tool.status).tone : "idle";
          color = colorFor(tone);
        } else if (row.event === "plan") {
          const tones = (current?.plan ?? []).map((item) => planStatus(item.status).tone);
          color = tones.includes("error")
            ? token("danger")
            : tones.includes("run") ? token("warn") : muted;
        } else if (row.event === "permission") {
          color = token("warn");
        } else if (failed(current)) {
          color = token("danger");
        }
      }
      node(xSub, paper, color, 2.7, 1.25);
      return;
    }
    if (track.rejoin) curve(AXIS + track.lane * track.pitch + STEP_OFFSET, x(track.lane), 0, y, true);
    if (track.from !== null && !track.through.includes(track.from)) rail(x(track.from), 0, splitY);
    if (row.kind === "execution") {
      const branch = x(track.lane);
      if (!track.continues) rail(branch, 0, y);
      const current = row.persisted ?? live;
      let color = muted;
      let solid = false;
      if (row.event === "permission") {
        color = token("warn");
        solid = true;
      } else if (row.event === "agent") {
        solid = true;
        color = blocked(current)
          ? token("warn")
          : failed(current) ? token("danger") : live ? token("verified") : muted;
      } else if (row.event === "tool") {
        const tool = current?.tools.find((item) => item.callId === row.item);
        color = colorFor(tool ? toolStatus(tool.status).tone : "idle");
      } else if (row.event === "plan") {
        const tones = (current?.plan ?? []).map((item) => planStatus(item.status).tone);
        color = tones.includes("error")
          ? token("danger")
          : tones.includes("run") ? token("warn") : muted;
      } else if (row.event === "result") {
        solid = true;
        color = failed(current) ? token("danger") : muted;
      } else if (row.event === "diff" && failed(current)) {
        color = token("danger");
      }
      node(branch, solid ? color : paper, color, solid ? 3.5 : 2.5);
      return;
    }
    if (fork) {
      const branch = x(track.lane);
      curve(x(track.from ?? 0), branch, splitY, y);
      if (track.continues) rail(branch, y, height);
      node(branch, paper, muted);
      return;
    }
    if (row.kind === "merge" && track.from !== null) curve(x(track.from), AXIS, splitY, y);
  }
  if (row.kind === "message" && row.markers) {
    cx.beginPath();
    cx.moveTo(AXIS, y);
    cx.bezierCurveTo(AXIS + 10, y, 18, y + 4, 29, y + 4);
    cx.strokeStyle = muted;
    cx.lineWidth = 1.4;
    cx.stroke();
  }
  if (row.kind === "merge") {
    node(AXIS, paper, ink, 5);
    node(AXIS, ink, ink, 1.3);
  } else if (row.kind === "activity") {
    const current = row.run;
    const pending = runHasPendingPermission(current);
    const failedRun = runHasFailure(current);
    node(AXIS, paper, pending ? token("warn") : failedRun ? token("danger") : row.live ? token("verified") : muted);
  } else if (row.kind === "message" && row.message.role === "user") {
    node(AXIS, paper, ink);
  } else if (row.kind === "run") {
    node(AXIS, paper, runHasPendingPermission(row.run)
      ? token("warn")
      : runHasFailure(row.run) ? token("danger") : token("verified"));
  } else if (row.kind === "history" || (row.kind === "message" && row.message.role === "assistant")) {
    node(AXIS, paper, failed(row.run ?? null) ? token("danger") : muted);
  }
  const liveOpen = row.kind === "run"
    ? !blocked(row.run) && !failed(row.run)
    : row.kind === "activity"
      ? row.live && !blocked(row.run) && !failed(row.run)
      : false;
  if (liveOpen && row.last) {
    openTail(AXIS, Math.min(height, y + 4), height);
  }
}
