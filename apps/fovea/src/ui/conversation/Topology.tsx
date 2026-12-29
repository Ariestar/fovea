import { Canvas, token } from "nsh";
import type { CanvasRenderingContext2D, CanvasSize } from "nsh";
import type { Row } from "./rows";

const GUTTER_W = 34;
const AXIS_X = 13;
const LANE_X = 25;
const NODE_Y = 20;

/** The main axis, a message's node, and branch curves drawn per virtualized row. */
export function Topology(props: { row: () => Row }) {
  return (
    <Canvas
      class="w-[34px] shrink-0 self-stretch"
      accessible={false}
      accessibilityElementsHidden
      draw={(cx, size) => drawTopology(cx, size, props.row())}
    />
  );
}

function drawTopology(cx: CanvasRenderingContext2D, size: CanvasSize, row: Row) {
  const height = size.height;
  if (height <= 0) return;
  cx.lineCap = "round";
  cx.lineJoin = "round";
  const line = (color: string, width: number) => {
    cx.strokeStyle = color;
    cx.lineWidth = width;
  };

  if (row.kind === "fork") {
    if (!row.last) {
      cx.beginPath();
      cx.moveTo(AXIS_X, 0);
      cx.lineTo(AXIS_X, height);
      line(token("rule"), 1.25);
      cx.stroke();
    }
    const midY = height / 2;
    cx.save();
    cx.globalAlpha = 0.8;
    cx.beginPath();
    cx.moveTo(AXIS_X, 0);
    cx.bezierCurveTo(AXIS_X, midY * 0.55, LANE_X - 8, midY, LANE_X, midY);
    line(token("subtle"), 1.25);
    cx.stroke();
    cx.beginPath();
    cx.moveTo(LANE_X, midY);
    cx.lineTo(GUTTER_W, midY);
    cx.stroke();
    cx.restore();
    cx.beginPath();
    cx.arc(LANE_X, midY, 3.5, 0, Math.PI * 2);
    cx.fillStyle = token("card");
    cx.fill();
    line(token("ink"), 1.5);
    cx.stroke();
    return;
  }

  const nodeY = Math.min(NODE_Y, height);
  const hasNode = row.kind === "message" || row.kind === "run";
  const top = hasNode && row.first ? nodeY : 0;
  const bottom = hasNode && row.last ? nodeY : height;
  if (bottom > top) {
    cx.beginPath();
    cx.moveTo(AXIS_X, top);
    cx.lineTo(AXIS_X, bottom);
    line(token("rule"), 1.25);
    cx.stroke();
  }
  if (row.kind === "message") {
    cx.beginPath();
    cx.arc(AXIS_X, nodeY, 4.5, 0, Math.PI * 2);
    if (row.message.role === "user") {
      cx.fillStyle = token("card");
      cx.fill();
      line(token("ink"), 2);
      cx.stroke();
    } else {
      cx.fillStyle = token("verified");
      cx.fill();
    }
  } else if (row.kind === "run") {
    cx.save();
    cx.globalAlpha = 0.18;
    cx.beginPath();
    cx.arc(AXIS_X, nodeY, 4.5, 0, Math.PI * 2);
    line(token("warn"), 6);
    cx.stroke();
    cx.restore();
    cx.beginPath();
    cx.arc(AXIS_X, nodeY, 4.5, 0, Math.PI * 2);
    cx.fillStyle = token("warn");
    cx.fill();
  }
}
