/**
 * cadre-node-context.ts — the CadreNode context on its own, without the provider's native imports.
 *
 * CadreNodeProvider fills this context. Components that only need to read the node (and must render
 * outside a provider, e.g. in a screen test) use `useCadreNodeIfAny`, which returns null instead of
 * throwing when no provider is mounted. `useCadreNode` (in CadreNodeProvider) keeps throwing.
 */
import { createContext, useContext } from "react";

// The provider's full context value; typed loosely here so this module imports nothing native.
export const CadreNodeContext = createContext<any | null>(null);

/** This phone's live node, or null before it started or outside a provider. Never throws. */
export function useCadreNodeIfAny(): unknown {
	const ctx = useContext(CadreNodeContext) as { node?: unknown } | null;
	return ctx?.node ?? null;
}
