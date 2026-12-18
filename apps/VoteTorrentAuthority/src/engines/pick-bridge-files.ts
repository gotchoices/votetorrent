/**
 * pick-bridge-files.ts — the phone's half of the filesystem bridge: the officer picks one or more
 * staged bridge files (registration requests, association requests, association answers; JSON)
 * and this seam hands back their text for `importPickedBridgeFiles` (@votetorrent/workflows/authority).
 *
 * Same conventions as `pick-founding-bundle-file.ts`:
 *   - the picker package is `require`d lazily, inside the call, so its module scope (a TurboModule
 *     absent under jest) never loads in App/screen tests that only import this file;
 *   - sizes are checked BEFORE any read: the picker-reported size when there is one, otherwise the
 *     size of the local copy; the decoded text is re-checked after reading;
 *   - it never throws, and returns a typed result;
 *   - it never logs a uri, a file name or any content — only a fixed reason word. The file name is
 *     returned to the caller (its `<seq>-` prefix orders the import) but goes nowhere else.
 *
 * Nothing here touches Node built-ins: reads go through `fetch` on the local copy's uri, exactly
 * as the founding-bundle seam does, so the RN bundle stays free of `node:fs`.
 */
import type { PickedBridgeFile } from '@votetorrent/workflows/authority'
import {
	type PickerModuleSubset,
	utf8ByteLength,
} from './pick-founding-bundle-file'

/** A staged bridge file is a small JSON document; anything bigger is not one. */
export const MAX_BRIDGE_FILE_BYTES = 524288
/** The most files one pick may carry. A bigger pick is refused whole: pick fewer and repeat. */
export const MAX_BRIDGE_FILES_PER_PICK = 200
/** The most text one pick reads in total; files past it are counted as too large and not read. */
export const MAX_BRIDGE_PICK_TOTAL_BYTES = 16777216

export type PickedBridgeFiles =
	| {
			readonly kind: 'picked'
			/** The readable files, in pick order. */
			readonly files: readonly PickedBridgeFile[]
			/** Files skipped for size (their own size, or the pick's running total). */
			readonly tooLarge: number
			/** Files that could not be copied or read. */
			readonly unreadable: number
	  }
	| { readonly kind: 'cancelled' }
	| { readonly kind: 'too-many' }
	| { readonly kind: 'unreadable'; readonly reason: 'picker-error' }

export interface PickBridgeFilesDeps {
	picker?: PickerModuleSubset
	readText?: (uri: string) => Promise<string>
	sizeOfLocalCopy?: (uri: string) => Promise<number>
	deleteLocalCopy?: (uri: string) => Promise<unknown>
}

const DEFAULT_BRIDGE_FILE_NAME = 'bridge-file.json'

function getPicker(): PickerModuleSubset {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	return require('@react-native-documents/picker') as PickerModuleSubset
}

function defaultReadText(uri: string): Promise<string> {
	return fetch(uri).then((response) => response.text())
}

async function defaultSizeOfLocalCopy(uri: string): Promise<number> {
	const blob = (await (await fetch(uri)).blob()) as Blob & { close?: () => void }
	const size = blob.size
	blob.close?.()
	if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) throw new Error('size unavailable')
	return size
}

function defaultDeleteLocalCopy(uri: string): Promise<unknown> {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const native = require('@votetorrent/attestation-native') as { deleteCachedFile: (uri: string) => Promise<boolean> }
	return native.deleteCachedFile(uri)
}

function logFailure(reason: string): void {
	console.info(`[bridge-files] pick: ${reason}`)
}

type ReadOne = { kind: 'read'; text: string; bytes: number } | { kind: 'too-large' } | { kind: 'unreadable' }

export async function pickBridgeFiles(deps?: PickBridgeFilesDeps): Promise<PickedBridgeFiles> {
	let picker: PickerModuleSubset
	try {
		picker = deps?.picker ?? getPicker()
	} catch {
		logFailure('picker-error')
		return { kind: 'unreadable', reason: 'picker-error' }
	}
	const readText = deps?.readText ?? defaultReadText
	const sizeOfLocalCopy = deps?.sizeOfLocalCopy ?? defaultSizeOfLocalCopy
	const deleteLocalCopy = deps?.deleteLocalCopy ?? defaultDeleteLocalCopy

	let picked: readonly { uri: string; name: string | null; size: number | null }[]
	try {
		picked = await picker.pick({
			mode: 'import',
			type: [picker.types.allFiles],
			allowMultiSelection: true,
		})
	} catch (error) {
		try {
			if (picker.isErrorWithCode(error) && error.code === picker.errorCodes.OPERATION_CANCELED) {
				return { kind: 'cancelled' }
			}
		} catch {
			/* not a recognisable cancel: report it as a picker error below */
		}
		logFailure('picker-error')
		return { kind: 'unreadable', reason: 'picker-error' }
	}
	if (picked.length === 0) return { kind: 'cancelled' }
	if (picked.length > MAX_BRIDGE_FILES_PER_PICK) {
		logFailure('too-many')
		return { kind: 'too-many' }
	}

	const files: PickedBridgeFile[] = []
	let tooLarge = 0
	let unreadable = 0
	let totalBytes = 0

	const readOne = async (uri: string, name: string, size: number | null): Promise<ReadOne> => {
		if (size !== null && (size > MAX_BRIDGE_FILE_BYTES || totalBytes + size > MAX_BRIDGE_PICK_TOTAL_BYTES)) {
			return { kind: 'too-large' }
		}
		let localUri: string
		try {
			const copyResults = await picker.keepLocalCopy({
				files: [{ uri, fileName: name }],
				destination: 'cachesDirectory',
			})
			const copyResult = copyResults[0]
			if (!copyResult || copyResult.status !== 'success') return { kind: 'unreadable' }
			localUri = copyResult.localUri
		} catch {
			return { kind: 'unreadable' }
		}
		try {
			if (size === null) {
				const localSize = await sizeOfLocalCopy(localUri)
				if (localSize > MAX_BRIDGE_FILE_BYTES || totalBytes + localSize > MAX_BRIDGE_PICK_TOTAL_BYTES) {
					return { kind: 'too-large' }
				}
			}
			const text = await readText(localUri)
			const bytes = utf8ByteLength(text)
			if (bytes > MAX_BRIDGE_FILE_BYTES || totalBytes + bytes > MAX_BRIDGE_PICK_TOTAL_BYTES) return { kind: 'too-large' }
			return { kind: 'read', text, bytes }
		} catch {
			return { kind: 'unreadable' }
		} finally {
			try {
				await deleteLocalCopy(localUri)
			} catch {
				/* best effort: the cache directory is the platform's to clear */
			}
		}
	}

	for (const entry of picked) {
		const name = entry.name ?? undefined
		const result = await readOne(entry.uri, name ?? DEFAULT_BRIDGE_FILE_NAME, entry.size)
		if (result.kind === 'read') {
			totalBytes += result.bytes
			files.push(name === undefined ? { text: result.text } : { name, text: result.text })
		} else if (result.kind === 'too-large') {
			tooLarge++
		} else {
			unreadable++
		}
	}
	if (tooLarge > 0) logFailure(`too-large x${tooLarge}`)
	if (unreadable > 0) logFailure(`unreadable x${unreadable}`)
	return { kind: 'picked', files, tooLarge, unreadable }
}
