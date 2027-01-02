import { View } from "nsh";
import type { JSX } from "nsh";
import { pageMorphKey, branchTransition } from "./motion";

/**
 * A source view for a full-page morph. It releases its shared key while its
 * destination is open, so NSH pairs the outgoing and incoming bounds in the
 * same commit and plays the transition in both directions.
 */
export function MorphSource(props: {
  id: string;
  class?: string;
  children?: JSX.Element;
}) {
  const visible = () => pageMorphKey() !== props.id;
  return (
    <If when={visible()}>
      <View
        class={props.class ?? "flex-row items-center"}
        sharedBounds={props.id}
        sharedResize="clip"
        sharedTransition={branchTransition.enter}
      >
        {props.children}
      </View>
    </If>
  );
}

/** Starts a full-page transition from a concrete source control. */
export function openMorphPage(id: string, open: () => void): void {
  pageMorphKey.set(id);
  open();
}
