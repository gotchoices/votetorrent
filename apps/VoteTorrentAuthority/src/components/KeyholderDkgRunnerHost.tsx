/**
 * KeyholderDkgRunnerHost — starts the app-level key-generation runner (engines/keyholder-dkg-runner.ts)
 * and tells it when to look for this phone's keyholder seats again: when a network is open (and whenever
 * the open network or the engine accessor changes), and when a seat, a revision or an election key changes
 * on the open network. It also re-checks the active seats at once when a key-generation table changes
 * (`nudge`), which lets the runner re-check rarely while a seat only waits on other people. Mounted once
 * under AppProvider in App.tsx; renders nothing.
 *
 * Looking for seats never prompts and costs nothing on a phone with no keyholder identity. Seats
 * stopped by a declined prompt stay stopped until the Keyholder page or the Tasks tab opens.
 */
import { useEffect } from "react";
import { useApp } from "../providers/AppProvider";
import { keyholderDkgRunner } from "../engines/keyholder-dkg-runner";
import { strandChanges } from "../engines/strand-changes";

const SEAT_TABLES = ["App.Keyholder", "App.ElectionRevision", "App.ElectionKey"];
/**
 * What can move a seat that is waiting on other people: another keyholder's round or binding, an
 * acceptance, or an invitation answered or cancelled. A change re-checks at once (`nudge`), so the
 * runner can re-check rarely while it waits. No backstop: the runner has its own interval.
 */
const PROGRESS_TABLES = [
	"App.KeyholderDkgMessage",
	"App.KeyholderDkgBinding",
	"App.Keyholder",
	"App.InviteResult",
	"App.InviteCancellation",
	"App.InviteSlot",
];

export function KeyholderDkgRunnerHost() {
	const { getEngine, hasNetwork } = useApp();

	useEffect(() => {
		const runner = keyholderDkgRunner();
		runner.setGetEngine(getEngine);
		if (hasNetwork) void runner.discover();
	}, [getEngine, hasNetwork]);

	useEffect(
		() => strandChanges.subscribe(SEAT_TABLES, () => void keyholderDkgRunner().discover(), { label: "keyholder-dkg-runner" }),
		[],
	);

	useEffect(
		() =>
			strandChanges.subscribe(PROGRESS_TABLES, () => void keyholderDkgRunner().nudge(), {
				label: "keyholder-dkg-progress",
				backstopMs: 0,
			}),
		[],
	);

	return null;
}
