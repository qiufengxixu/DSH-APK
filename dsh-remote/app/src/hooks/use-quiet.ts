import { useEffect, useState } from 'react';

/**
 * True once `text` has stopped changing for `ms`.
 *
 * The live reasoning block opens while the model thinks. It used to stay open
 * until the whole message landed — for providers that send the answer in one
 * piece, that is the end of the turn, so the block looked stuck open. Quiet
 * text means the thinking is over (tools or the answer come next), so the block
 * can fold even though the turn is still running.
 */
export function useQuiet(text: string, ms = 1500): boolean {
  const [quiet, setQuiet] = useState(false);
  useEffect(() => {
    if (text.length === 0) {
      setQuiet(false);
      return;
    }
    const timer = setTimeout(() => setQuiet(true), ms);
    return () => {
      clearTimeout(timer);
      setQuiet(false);
    };
  }, [text, ms]);
  return quiet;
}
