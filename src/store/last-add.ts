import type { Added } from './repo';

/** The add just made from "Add issues", waiting for its list's screen to offer Undo. */
type LastAdd = { parentId: string; label: string; added: Added };
let last: LastAdd | null = null;

export const setLastAdd = (v: LastAdd) => {
  last = v;
};

/** Hands the add to the list it was made in, once. */
export const takeLastAdd = (parentId: string): LastAdd | null => {
  if (last?.parentId !== parentId) return null;
  const v = last;
  last = null;
  return v;
};
