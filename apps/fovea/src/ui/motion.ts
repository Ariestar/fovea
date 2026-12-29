import { LayoutAnimation, createMotion, effect, reduceMotion, signal } from "nsh";
import type { Accessor, Motion, MotionSpec, MotionSpring, ViewStyle } from "nsh";

/**
 * The app's one motion vocabulary. Components take durations, curves and
 * springs from here instead of inventing their own.
 */
export const motionTokens = {
  /** Milliseconds. */
  duration: {
    instant: 100,
    fast: 140,
    normal: 180,
    emphasized: 240,
  },
  easing: {
    standard: [0.2, 0, 0, 1] as [number, number, number, number],
    enter: [0.16, 1, 0.3, 1] as [number, number, number, number],
    exit: [0.4, 0, 1, 1] as [number, number, number, number],
  },
  spring: {
    /** Native reveal (Collapsible) and quiet spring exits. */
    reveal: { stiffness: 360, damping: 32, mass: 1 },
    exit: { stiffness: 4000, damping: 128, mass: 1 },
  },
};

export type MotionSpeed = keyof typeof motionTokens.duration;
export type MotionEase = keyof typeof motionTokens.easing;
export type MotionSpringToken = keyof typeof motionTokens.spring;

/** The shapes a view can enter or leave with. */
export type MotionIntent = "fade" | "rise" | "drop" | "fromLeft" | "fromRight" | "pop";

export function cssEasing(ease: MotionEase): `cubic-bezier(${string})` {
  return `cubic-bezier(${motionTokens.easing[ease].join(", ")})`;
}

export function motionSpring(token: MotionSpringToken): MotionSpring {
  return motionTokens.spring[token];
}

/**
 * Native transition props for hover, press, focus and theme changes.
 * Returns no transition while the user asks for less motion.
 */
export function transitionStyle(
  properties = "background-color, border-color, color, opacity",
  speed: MotionSpeed = "fast",
  ease: MotionEase = "standard",
): ViewStyle {
  if (reduceMotion()) return {};
  return {
    transitionProperty: properties,
    transitionDuration: motionTokens.duration[speed],
    transitionTimingFunction: cssEasing(ease),
  };
}

/** Animates the next layout commit (folded rows, list changes) with the shared timing. */
export function animateLayout(speed: MotionSpeed = "fast"): void {
  if (reduceMotion()) return;
  LayoutAnimation.configureNext(
    LayoutAnimation.create(motionTokens.duration[speed], "easeInEaseOut", "opacity"),
  );
}

function startChannels(intent: MotionIntent): {
  opacity?: number;
  translateX?: number;
  translateY?: number;
  scale?: number;
} {
  switch (intent) {
    case "rise":
      return { opacity: 0, translateY: 4 };
    case "drop":
      return { opacity: 0, translateY: -4 };
    case "fromLeft":
      return { opacity: 0, translateX: -10 };
    case "fromRight":
      return { opacity: 0, translateX: 10 };
    case "pop":
      return { opacity: 0, scale: 0.96 };
    default:
      return { opacity: 0 };
  }
}

export function motionSpec(
  intent: MotionIntent,
  speed: MotionSpeed = "fast",
  entering = true,
): MotionSpec {
  const duration = motionTokens.duration[speed];
  if (entering) {
    const easing = motionTokens.easing.enter;
    switch (intent) {
      case "rise":
        return { duration, easing, keyframes: { opacity: [0, 1], translateY: [4, 0] } };
      case "drop":
        return { duration, easing, keyframes: { opacity: [0, 1], translateY: [-4, 0] } };
      case "fromLeft":
        return { duration, easing, keyframes: { opacity: [0, 1], translateX: [-10, 0] } };
      case "fromRight":
        return { duration, easing, keyframes: { opacity: [0, 1], translateX: [10, 0] } };
      case "pop":
        return { duration, easing, keyframes: { opacity: [0, 1], scale: [0.96, 1] } };
      default:
        return { duration, easing, keyframes: { opacity: [0, 1] } };
    }
  }
  const easing = motionTokens.easing.exit;
  switch (intent) {
    case "rise":
      return { duration, easing, keyframes: { opacity: [1, 0], translateY: [0, -2] } };
    case "drop":
      return { duration, easing, keyframes: { opacity: [1, 0], translateY: [0, 2] } };
    case "fromLeft":
      return {
        duration,
        easing,
        spring: motionTokens.spring.exit,
        keyframes: { opacity: [1, 0], translateX: [0, -8] },
      };
    case "fromRight":
      return {
        duration,
        easing,
        spring: motionTokens.spring.exit,
        keyframes: { opacity: [1, 0], translateX: [0, 8] },
      };
    case "pop":
      return { duration, easing, keyframes: { opacity: [1, 0], scale: [1, 0.98] } };
    default:
      return { duration, easing, keyframes: { opacity: [1, 0] } };
  }
}

/** A one-shot entrance for content mounted when it becomes relevant. */
export function enterMotion(intent: MotionIntent = "rise", speed: MotionSpeed = "fast"): Motion {
  return createMotion({
    initial: startChannels(intent),
    enter: motionSpec(intent, speed, true),
  });
}

export interface PresenceOptions {
  enter?: MotionIntent;
  exit?: MotionIntent;
  enterSpeed?: MotionSpeed;
  exitSpeed?: MotionSpeed;
}

export interface Presence {
  /** Whether the view stays in the tree (true through its exit motion). */
  readonly mounted: Accessor<boolean>;
  /** Bind `motion.style` to the view; it carries opacity and transform. */
  readonly motion: Motion;
}

/**
 * Keeps a conditional view mounted through its exit motion. Enter and exit
 * run through NSH's native `createMotion`; with reduced motion the view
 * appears and disappears at once with no travel.
 */
export function createPresence(open: () => boolean, options: PresenceOptions = {}): Presence {
  const enterIntent = options.enter ?? "fade";
  const exitIntent = options.exit ?? "fade";
  const enter = motionSpec(enterIntent, options.enterSpeed ?? "fast", true);
  const exit = motionSpec(exitIntent, options.exitSpeed ?? "instant", false);
  const motion = createMotion({ initial: startChannels(enterIntent) });
  const mounted = signal(false);
  let shown = false;
  let sequence = 0;

  effect(() => {
    const want = open();
    if (want === shown) return;
    shown = want;
    const current = ++sequence;
    if (want) {
      mounted.set(true);
      if (reduceMotion()) motion.reset();
      else void motion.play(enter);
    } else if (reduceMotion()) {
      mounted.set(false);
      motion.reset();
    } else {
      void motion.play(exit).then(({ finished }) => {
        if (finished && sequence === current && !open()) mounted.set(false);
      });
    }
  });

  return { mounted, motion };
}
