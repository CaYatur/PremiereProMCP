/**
 * Pure framing math for reframing an edit into another aspect (#16).
 *
 * Premiere's Motion effect: Scale is a percentage of the clip's own picture
 * size (100 = one media pixel per sequence pixel, pixel aspect applied) and
 * Position is the picture's anchor point (its centre by default) in
 * normalized sequence-frame coordinates (0.5, 0.5 = centre).
 *
 * A focus point is given in the clip's own picture, normalized 0-1 (what
 * workflow_reframe_preview shows). The picture is scaled to fill the target
 * frame (times `zoom`), then moved so the focus point sits at the centre of
 * the frame, as far as possible without showing an edge.
 *
 * No Premiere access: unit-tested in scripts/test-reframe.mjs.
 */

export type Aspect = "9:16" | "1:1" | "4:5" | "16:9" | "4:3";
export interface Size {
  width: number;
  height: number;
}
export interface Point {
  x: number;
  y: number;
}

export interface Framing {
  /** Motion Scale, percent. */
  scale: number;
  /** Motion Position, normalized frame coordinates. */
  position: Point;
  /** Part of the clip's picture that stays in frame, normalized. */
  visible: { x0: number; y0: number; x1: number; y1: number };
  /** True when the focus point couldn't be centred without showing an edge. */
  clamped: boolean;
}

const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
const even = (x: number) => Math.max(2, Math.round(x / 2) * 2);

/** Target frame size for an aspect, keeping the source's short side (1920x1080 -> 1080x1920, 1080x1080, 1080x1350). */
export function targetFrameSize(source: Size, aspect: Aspect): Size {
  const [aw, ah] = aspect.split(":").map(Number) as [number, number];
  const short = Math.min(source.width, source.height);
  return aw <= ah ? { width: even(short), height: even((short * ah) / aw) } : { width: even((short * aw) / ah), height: even(short) };
}

export function anchorFocus(anchor: "center" | "left" | "right"): Point {
  return { x: anchor === "left" ? 0 : anchor === "right" ? 1 : 0.5, y: 0.5 };
}

export function frameClip(picture: Size, target: Size, focus: Point, zoom = 1): Framing {
  if (!(picture.width > 0 && picture.height > 0 && target.width > 0 && target.height > 0)) throw new Error("[UNKNOWN_SOURCE_SIZE] Picture and frame sizes must be positive.");
  const fill = Math.max(target.width / picture.width, target.height / picture.height) * Math.max(1, zoom);
  // Round the percentage up so rounding never leaves a one-pixel gap.
  const scale = Math.ceil(fill * 10000 - 1e-6) / 100;
  const s = scale / 100;
  const imgW = picture.width * s;
  const imgH = picture.height * s;
  const fx = clamp(focus.x, 0, 1);
  const fy = clamp(focus.y, 0, 1);
  const wantX = target.width / 2 + (0.5 - fx) * imgW;
  const wantY = target.height / 2 + (0.5 - fy) * imgH;
  const cx = clamp(wantX, target.width - imgW / 2, imgW / 2);
  const cy = clamp(wantY, target.height - imgH / 2, imgH / 2);
  const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
  const x0 = 0.5 - cx / imgW;
  const y0 = 0.5 - cy / imgH;
  return {
    scale,
    position: { x: r6(cx / target.width), y: r6(cy / target.height) },
    visible: { x0: r6(x0), y0: r6(y0), x1: r6(x0 + target.width / imgW), y1: r6(y0 + target.height / imgH) },
    clamped: Math.abs(cx - wantX) > 0.5 || Math.abs(cy - wantY) > 0.5,
  };
}

/** Does a point given in normalized source-frame coordinates land outside the target's title-safe area when the frame is reframed? */
export function outsideSafeArea(position: Point, margin = 0.1): boolean {
  return position.x < margin || position.x > 1 - margin || position.y < margin || position.y > 1 - margin;
}
