import { useState } from "react";
import { CatAvatar, type CatState } from "../../components/cat-avatar";
import type { CatAppearance } from "../../components/cat-catalog";

export function ReplyCatAvatar({ appearance, state, animated, from }: {
  appearance: CatAppearance; state: CatState; animated: boolean; from?: CatState;
}) {
  if (appearance !== "auto" || !animated || (state === "idle" && !from)) {
    return <CatAvatar appearance={appearance} state={state} animated={animated && state !== "idle"} className="kulo-chat-cat-avatar" />;
  }
  return <AutoReplyCat state={state} from={from} />;
}

function AutoReplyCat({ state, from }: { state: CatState; from?: CatState }) {
  const [faces, setFaces] = useState({ current: state, previous: from });
  if (faces.current !== state) {
    setFaces({ current: state, previous: faces.current });
    return null;
  }
  // Keep the old face opaque until the new portrait or sprite sheet is
  // ready. The keyed layer survives the transition from thinking to speech.
  return (
    <span className="kulo-reply-cat" onAnimationEnd={event => {
      if (event.animationName === "kulo-reply-cat-out") setFaces({ current: state, previous: undefined });
    }}>
      <CatAvatar key={state} state={state} animated={state !== "idle"} className="kulo-chat-cat-avatar" />
      {faces.previous && <CatAvatar key={faces.previous} state={faces.previous} animated={false} className="kulo-chat-cat-avatar" />}
    </span>
  );
}
