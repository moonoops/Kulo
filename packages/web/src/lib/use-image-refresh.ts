import { useLayoutEffect, useRef } from "react";
import { ensureMediaSession, resetMediaSession } from "../kulo-api-rest";

/** A late refresh must not retry a different image, even after switching back. */
export function useImageRefresh(src: string | undefined) {
  const generation = useRef(0);
  useLayoutEffect(() => () => { generation.current++; }, [src]);

  return (finish: (renewed: boolean) => void) => {
    if (!src?.startsWith("/api/uploads/")) return finish(false);
    const request = ++generation.current;
    const complete = (renewed: boolean) => {
      if (generation.current === request) finish(renewed);
    };
    // Discard the cached session but join any refresh already in flight.
    // A forced reconnect would cancel the other images' requests.
    resetMediaSession();
    void ensureMediaSession().then(() => complete(true), () => complete(false));
  };
}
