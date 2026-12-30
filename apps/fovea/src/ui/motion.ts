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

// Native matching only pairs endpoints that change in the same commit. With no
// visible source (e.g. a recycled list row), navigation lands directly at rest.
export const branchTransition = {
  enter: { type: "bezier", duration: motionTokens.duration.emphasized, bezier: motionTokens.easing.enter },
  back: { type: "bezier", duration: motionTokens.duration.normal, bezier: motionTokens.easing.exit },
} as const;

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

/** One travel distance for every direction, on both axes. */
export const motionTravel = 10;

const directionalChannels = {
  rise: { channel: "translateY", from: motionTravel },
  drop: { channel: "translateY", from: -motionTravel },
  fromLeft: { channel: "translateX", from: -motionTravel },
  fromRight: { channel: "translateX", from: motionTravel },
} as const;

function startChannels(intent: MotionIntent): {
  opacity?: number;
  translateX?: number;
  translateY?: number;
  scale?: number;
} {
  if (intent === "fade") return { opacity: 0 };
  if (intent === "pop") return { opacity: 0, scale: 0.96 };
  return { opacity: 0, [directionalChannels[intent].channel]: directionalChannels[intent].from };
}

export function motionSpec(
  intent: MotionIntent,
  speed: MotionSpeed = "fast",
  entering = true,
): MotionSpec {
  const duration = motionTokens.duration[speed];
  if (intent === "fade") {
    return {
      duration,
      easing: entering ? motionTokens.easing.enter : motionTokens.easing.exit,
      keyframes: { opacity: entering ? [0, 1] : [1, 0] },
    };
  }
  if (intent === "pop") {
    return {
      duration,
      easing: entering ? motionTokens.easing.enter : motionTokens.easing.exit,
      keyframes: entering
        ? { opacity: [0, 1], scale: [0.96, 1] }
        : { opacity: [1, 0], scale: [1, 0.98] },
    };
  }
  const { channel, from } = directionalChannels[intent];
  if (entering) {
    return {
      duration,
      easing: motionTokens.easing.enter,
      keyframes: { opacity: [0, 1], [channel]: [from, 0] },
    };
  }
  return {
    duration,
    easing: motionTokens.easing.exit,
    spring: motionTokens.spring.exit,
    keyframes: { opacity: [1, 0], [channel]: [0, from] },
  };
}

/** A one-shot entrance for content mounted when it becomes relevant. */
export function enterMotion(intent: MotionIntent = "rise", speed: MotionSpeed = "fast"): Motion {
  return createMotion({
    initial: startChannels(intent),
    enter: motionSpec(intent, speed, true),
  });
}

export interface PresenceOptions {
  /** A responsive layout change mounts or unmounts immediately, even mid-exit. */
  enabled?: Accessor<boolean>;
  /** Animate the local sibling reflow only when a user action changes layout. */
  onReflow?: () => void;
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
  let enabled = options.enabled?.() ?? true;
  let sequence = 0;

  effect(() => {
    const active = options.enabled?.() ?? true;
    const layoutChanged = active !== enabled;
    const want = active && open();
    if (want === shown && !layoutChanged) return;
    enabled = active;
    shown = want;
    const current = ++sequence;
    if (layoutChanged || reduceMotion()) {
      motion.reset();
      mounted.set(want);
    } else if (want) {
      // A spring resumes the native channels at their current position and velocity.
      const reversing = mounted();
      if (!reversing) options.onReflow?.();
      mounted.set(true);
      void motion.play(enter, reversing ? { spring: motionTokens.spring.exit } : undefined);
    } else {
      void motion.play(exit).then(({ finished }) => {
        if (!finished || sequence !== current || open()) return;
        if (!reduceMotion()) options.onReflow?.();
        mounted.set(false);
      });
    }
  });

  return { mounted, motion };
}
