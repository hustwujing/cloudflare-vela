import type { ExecutionEdge, ExecutionNode, ExecutionView } from "../../../src/contracts/execution";

export const width = 188,
  height = 100;
const gap = 68,
  pitch = 136;
export const edgeName: Record<ExecutionEdge["kind"], string> = {
  proposal: "提案",
  dispatch: "派发",
  dependency: "依赖",
  review: "评审",
  join: "汇合",
  resume: "继续",
  checkpoint: "恢复",
};
type Place = { node: ExecutionNode; rank: number; x: number; y: number };

// Longest-path ranks keep the implicit review gates and physical checkpoints intact.
// Edges skipping ranks run around the outside, in separate lanes above/below the cards.
export function layout(v: ExecutionView) {
  const pending = new Set(v.nodes.map((n) => n.id));
  const layers: ExecutionNode[][] = [];
  while (pending.size) {
    const blocked = new Set(v.edges.filter((e) => pending.has(e.from)).map((e) => e.to));
    const ready = v.nodes.filter((n) => pending.has(n.id) && !blocked.has(n.id));
    if (!ready.length) {
      layers.push(v.nodes.filter((n) => pending.has(n.id)));
      break;
    }
    layers.push(ready);
    for (const n of ready) pending.delete(n.id);
  }
  const rows = Math.max(1, ...layers.map((layer) => layer.length));
  const depth = (rows - 1) * pitch + height;
  const places = new Map<string, Place>();
  layers.forEach((layer, rank) =>
    layer.forEach((node, i) =>
      places.set(node.id, {
        node,
        rank,
        x: rank * (width + gap),
        y: ((rows - layer.length) / 2 + i) * pitch,
      }),
    ),
  );
  let upper = 0,
    lower = 0;
  const paths = v.edges.flatMap((edge) => {
    const a = places.get(edge.from),
      b = places.get(edge.to);
    if (!a || !b) return [];
    const x = a.x + width,
      y = a.y + height / 2,
      end = b.y + height / 2;
    if (b.rank === a.rank + 1) {
      const mid = x + gap / 2;
      return [
        {
          edge,
          d: "M" + x + " " + y + " C" + mid + " " + y + " " + mid + " " + end + " " + (b.x - 4) + " " + end,
          labelX: mid,
          labelY: (y + end) / 2,
        },
      ];
    }
    const above = y + end < depth;
    const lane = above ? -28 - 14 * (upper++ % 6) : depth + 28 + 14 * (lower++ % 6);
    const s = above ? -1 : 1;
    const d = [
      "M",
      x,
      y,
      "h",
      9,
      "q",
      12,
      0,
      12,
      12 * s,
      "V",
      lane - 12 * s,
      "q",
      0,
      12 * s,
      12,
      12 * s,
      "H",
      b.x - 33,
      "q",
      12,
      0,
      12,
      -12 * s,
      "V",
      end + 12 * s,
      "q",
      0,
      -12 * s,
      12,
      -12 * s,
      "H",
      b.x - 4,
    ].join(" ");
    return [{ edge, d, labelX: (x + b.x) / 2, labelY: lane }];
  });
  const top = upper ? 28 + 14 * Math.min(upper, 6) : 0;
  const bottom = lower ? 28 + 14 * Math.min(lower, 6) : 0;
  return { places, paths, top, w: Math.max(1, layers.length) * (width + gap) - gap, h: depth + top + bottom };
}
