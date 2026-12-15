import i18n from 'i18next';
import {initReactI18next} from 'react-i18next';
import {getLocales} from 'react-native-localize';

// Feature-namespaced resource tree (D-11) — a deliberate, documented improvement over
// Authority's single flat ~48KB `translation` namespace. Each namespace stays co-located
// with the flow that owns it, so later phases only touch the namespace they're building.
// Shell-only starter key set (D-12) seeded EN+ES in lockstep (I18N-01) from the
// 39-UI-SPEC.md Copywriting Contract — this `resources` export is the source of truth the
// 39-08 namespace-aware parity test walks.
const resources = {
	en: {
		common: {
			tabVote: 'Vote',
			// Phase 59 (D-13) — fifth bottom tab, second position (Vote · Timeline · Registration ·
			// Scan · Settings). Placed here (after tabVote) so property order mirrors D-13's locked
			// tab order.
			tabTimeline: 'Timeline',
			tabRegistration: 'Registration',
			tabScan: 'Scan',
			tabSettings: 'Settings',
			placeholderBody: "This screen isn't built yet — check back in a future update.",
			close: 'Close',
			// Detail inside the "Learn about this …" info dialogs.
			'info.unavailable': "This information isn't available right now.",
			'info.openLink': 'More information',
			// Fallback inside sentences ("Register for the voting network") while no network is open.
			networkName: 'voting network',
			// Header title while no network is open.
			noNetworkTitle: 'No network joined',
			notifications: 'Notifications',
			'breadcrumb.home': 'Home',
			'breadcrumb.ballot': 'Ballot',
			configNotConfigured: 'Not configured',
			unsharedChanges: 'Saved on this phone, not yet on the election network: {{count}}',
			// Quick task 260928-kkf — the boot re-attach's "still syncing" label, shown
			// under the loading spinner while a joiner waits on cadre-core's first-sync
			// gate (mirrors the authority app's SyncChip copy, `syncSyncing`).
			syncSyncing: 'Syncing',
			connectingToNetwork: 'Connecting to the network… This updates by itself once connected.',
			// The ongoing notification while a long operation keeps running in the background (Android).
			'background.channel': 'Background work',
			'background.text': 'You can leave the app. It keeps working and this notice goes away when it is done.',
			'background.network-join.title': 'Joining the election network…',
			'background.registration.title': 'Sending your registration…',
			'background.vote-send.title': 'Sending your vote…',
			'background.share-changes.title': 'Sharing your changes with the network…',
			'background.generic.title': 'Working in the background…',
			'background.approval.title': 'Open VoteTorrent to approve',
			'background.approval.text': 'A step needs your fingerprint or face. Open the app to continue.',
			// The officer issued the registration's challenge while the voter was away: the answer needs them.
			'background.approval.registration.title': 'Registration approved',
			'background.approval.registration.text': 'Open VoteTorrent to confirm with Face ID.',
			'background.approval.registration.text.android': 'Open VoteTorrent to confirm with your fingerprint.',
			// After the answer: the app keeps checking whether the voter is registered.
			'background.registration-outcome.title': 'Checking your registration…',
			// One-off notices when the registration is decided (Android; tapping opens the app).
			'registrationOutcome.channel': 'Registration updates',
			'registrationOutcome.registered.title': "You're registered to vote",
			'registrationOutcome.registered.text': 'Your registration is approved.',
			'registrationOutcome.registered.textElection': 'You can vote in {{election}}.',
			'registrationOutcome.rejected.title': "Your registration wasn't approved",
			'registrationOutcome.rejected.text': 'Open VoteTorrent to check your registration.',
			// One-off notices when an "Update registration" is decided.
			'registrationOutcome.updated.title': 'Your registration details are updated',
			'registrationOutcome.updated.text': 'The election office approved your new details.',
			'registrationOutcome.updateRejected.title': "Your registration update wasn't approved",
			'registrationOutcome.updateRejected.text': 'Your registration stays as it was. Open VoteTorrent to check it.',
			// Boot failure screens: translated copy only, raw engine text goes to the console.
			'bootError.generic': "We couldn't open the voting network on this phone.",
			// The network holds data this build's schema cannot be applied to (AppSchemaRefusedError).
			'bootError.updateNeeded.title': 'Update VoteTorrent to open this voting network',
			'bootError.updateNeeded.body':
				"This voting network has data that this version of the app can't open. Install the latest version, then try again. Nothing on this phone has been deleted.",
			'bootError.tryAgain': 'Try Again',
			'bootError.continueWithoutNetwork': 'Continue without a network',
			'bootError.identityLost.title': "This phone's voter identity can't be unlocked",
			'bootError.identityLost.body':
				'The key that protects your voter identity on this phone is gone. This can happen after restoring a backup or resetting the phone\'s security. It cannot be recovered.',
			'bootError.identityLost.create': 'Create a new identity',
			'bootError.identityLost.confirmBody':
				'Create a new identity on this phone? The old one cannot be recovered. You will need to register again, or ask your authority to approve this phone.',
			'bootError.identityLost.confirm': 'Confirm',
			'bootError.identityLost.cancel': 'Cancel',
			'bootError.identityLost.replaceFailed': "We couldn't create a new identity. Try again.",
			// OfflineBanner under the header (run 2026-12-08): no connection at all, then online but no phone answers.
			'offlineBanner.offline': "This phone is offline. Check Wi-Fi or mobile data. Saves will wait until it's back.",
			'offlineBanner.noPeers':
				"Can't reach the other phones. This phone is online, but none of the election network's phones answer yet. Saves will wait until one does.",
		},
		home: {
			headerTitle: 'Vote',
			// Phase 40 (HOME-01/02/03) — flat dotted keys (property names literally contain
			// dots), required by `keySeparator: false` below. See i18n-parity.test.ts (D-14):
			// walking Object.keys(namespace) shallowly gives full per-key EN/ES coverage only
			// when keys stay flat — a nested { states: { open: {...} } } object would leave
			// sub-keys unchecked and silently break lockstep.
			voteNowCta: 'Vote now',
			learnAboutElection: 'Learn about this election',
			viewResultsCta: 'View results',
			// "Learn about this election" info dialog (Figma Candidate Info frame, election variant).
			'electionInfo.title': 'Election Info',
			'electionInfo.subtitle': 'Informational Page about this election',
			'electionInfo.body': '"The following information has been provided by the election authority"',
			'electionInfo.authority': 'Election authority',
			'electionInfo.date': 'Election day',
			'electionInfo.instructions': 'Instructions',
			'electionInfo.tags': 'Tags',
			'progressLabel': '{{percent}}% complete',
			'countdown.hours': 'hours',
			'countdown.minutes': 'minutes',
			'countdown.seconds': 'seconds',
			'countdown.days': 'days',
			validationDetailsTitle: 'Validation Details',
			'states.upcoming.summary':
				"Voting hasn't opened yet — check back when the polls open.",
			'states.open.summary': 'Cast your vote before the polls close.',
			// [ASSUMED] RESEARCH Pitfall 4/A1 — no dedicated Home-card Figma frame for
			// ReviewSelections; non-canonical placeholder copy, safe to revise later.
			'states.reviewSelections.summary': 'Continue reviewing your ballot selections.',
			'states.releasingKeys.summary': '{{released}}/{{total}} election keys released.',
			'states.validation.summary':
				'Validation status {{checksComplete}}/{{checksTotal}} checks.',
			'states.validationDetails.summary':
				'Validation status {{checksComplete}}/{{checksTotal}} checks — view the full evidence.',
			// [ASSUMED] RESEARCH A2 — no exact compact-card CTA string documented in the
			// extract; authored to match the drill-in screen's own title 1:1.
			'states.validationDetails.cta': 'View Validation Details',
			'states.complete.summary': 'Certified ✓',
			// Fallbacks for a real election read: these states' counted copy above needs data with
			// no engine source yet (keys released, validation checks, certification), so the card
			// states only what the timeline establishes.
			'states.releasingKeys.pendingSummary': 'Voting has closed. Results stay locked until the election keys are released.',
			'states.validation.pendingSummary': 'Election keys released — results are being tallied and validated.',
			'states.complete.closedSummary': 'This election is closed.',
			electionUnavailable: 'No election is available on this network yet.',
			// Home while the joined network reconnects (engines/home-cache.ts).
			'connecting.title': 'Connecting to {{name}}…',
			'connecting.saved': 'Showing what this phone saved on {{time}}. It updates once connected.',
			'connecting.noSnapshot': 'Your election will appear here once this phone is connected.',
			'connecting.slow': 'This is taking longer than usual. No other member of the network may be online.',
			'connecting.continueWithout': 'Continue without a network',
			'validationDetails.columnCheck': 'Check',
			'validationDetails.columnResult': 'Result',
			'validationDetails.columnTime': 'Time',
			'validationDetails.columnStatus': 'Status',
			'validationDetails.overallCount': '{{verified}}/{{total}} checks verified',
			'validationDetails.fingerprintLabel': 'Fingerprint',
			'validationDetails.recordedInBlockchain':
				'Validation report recorded in blockchain',
			'validationDetails.verified': 'Verified',
			'validationDetails.pending': 'Pending',
			'validationDetails.check1.name': 'Search for voter record',
			'validationDetails.check1.result': 'Voter record found',
			'validationDetails.check2.name': 'Verify voter record',
			'validationDetails.check2.result': 'IDs match',
			'validationDetails.check3.name': 'Check election integrity',
			'validationDetails.check3.result': 'Adjacent blocks and tree path verified',
		},
		ballot: {
			headerTitle: 'Ballot',
			individualQuestionTitle: 'Individual Question',
			// Phase 42 (VOTE-01/02/04) — Ballot Page / Individual Question / Review & Submit UI copy.
			'progressLabel': '{{completed}}/{{total}} questions completed',
			'voteForN': 'Vote for {{n}}',
			'saveExitCta': 'Save & Exit',
			'reviewCta': 'Review & Submit Ballot',
			'continueVotingCta': 'Continue Voting',
			'nextCta': 'Next Question',
			'previousCta': 'Previous Question',
			'submitCta': 'Submit',
			'notYetAnswered': 'Not yet answered',
			'learnAboutOffice': 'Learn about this office',
			'learnAboutCandidate': 'Learn about this candidate',
			// "Learn about this …" info dialogs (Figma Candidate Info frame).
			'candidateInfo.title': 'Candidate Info',
			'candidateInfo.subtitle': 'Informational Page about your selected candidate',
			'candidateInfo.body': '"The following information has been provided by the candidate"',
			'officeInfo.title': 'Office Info',
			'officeInfo.subtitle': 'Informational Page about this office',
			'officeInfo.body': '"The following information has been provided by the office"',
			'officeInfo.instructions': 'Instructions',
			'officeInfo.voteFor': 'You may choose',
			'officeInfo.voteForValue': 'Up to {{count}}',
			'candidateInfo.name': 'Name',
			'candidateInfo.details': 'Details',
			'reviewSubmitTitle': 'Review & Submit',
			// Office titles, candidate names and party lines are NOT keys: they are the authority's
			// published ballot text (Question.title / Option.title / Option.details), shown as-is.
			ballotUnavailable: "This election's ballot isn't available yet.",
			unsupportedQuestions_one: "{{count}} question on this ballot can't be answered in this app yet.",
			unsupportedQuestions_other: "{{count}} questions on this ballot can't be answered in this app yet.",
			// Vote receipt (saved on this phone, not sent).
			'receipt.title': 'Vote saved',
			'receipt.loading': 'Loading your saved vote…',
			'receipt.status': 'Your vote is saved on this phone. It has not been sent to the election yet.',
			'receipt.statusSent': 'Your vote has been sent to the election. A copy is still saved on this phone.',
			'receipt.loss': "Your vote exists only on this phone. Clearing this app's data or reinstalling the app deletes it.",
			'receipt.stale': 'The election changed after you voted. Please vote again.',
			'receipt.revisionUnknown': "We couldn't check whether the election has changed since you voted.",
			'receipt.none': 'No vote is saved on this phone for this election.',
			'receipt.unreadable': "Your saved vote can't be read on this phone.",
			'receipt.revealCta': 'Show my choices and vote codes',
			// Biometric copy: base key = iOS (Face ID), '<key>.android' = Android (fingerprint); screens pick by Platform.OS (D-101).
			'receipt.revealHint': "You'll be asked for Face ID.",
			'receipt.revealHint.android': "You'll be asked for your fingerprint.",
			'receipt.revealCanceled': 'Your choices are still hidden.',
			'receipt.revealBiometricUnavailable': "Face ID can't be checked right now. Make sure Face ID is set up on this iPhone, then try again.",
			'receipt.revealBiometricUnavailable.android': "Your fingerprint can't be checked right now. Make sure a fingerprint is set up on this phone, then try again.",
			'receipt.revealFailed': "We couldn't open your saved vote. Try again.",
			'receipt.choicesHeading': 'Your choices',
			'receipt.leftBlank': 'Left blank',
			'receipt.nonceLabel': 'Your vote code',
			'receipt.copyCta': 'Copy code',
			'receipt.copyWarning': 'Anyone with this code can find how you voted.',
			'receipt.copied': 'Copied',
			'receipt.copyFailed': "Copying isn't available on this phone.",
			'receipt.doneCta': 'Done',
			'receipt.prompt.title': 'Show your saved vote',
			'receipt.prompt.subtitle': 'Use Face ID to see your choices and vote codes',
			'receipt.prompt.subtitle.android': 'Use your fingerprint to see your choices and vote codes',
			'receipt.prompt.negativeButton': 'Cancel',
			// Sending a saved vote to the election (vote pools).
			'send.heading': 'Send your vote',
			'send.explain': 'Your vote is sent together with the votes of at least 2 other voters, so nobody can tell which vote is yours. It is encrypted on this phone first.',
			'send.cta': 'Send my vote',
			'send.retryCta': 'Try again',
			'send.hint': "You'll be asked for Face ID to open your saved vote, and again to confirm each group it is sent in.",
			'send.hint.android': "You'll be asked for your fingerprint to open your saved vote, and again to confirm each group it is sent in.",
			// Run 2026-12-08 finding 2: the vote pool sends only when at least {{min}} voters send at the same time
			// (POOL_MIN_BLOCK_SIZE); {{count}} is how many more are needed. Leaving this screen stops the wait,
			// and after voting closes a vote can no longer be sent.
			'send.waiting_one':
				'Saved on this phone, not sent yet. It is sent together with other votes once {{count}} more voter is sending at the same time ({{size}} of {{min}} so far). Keep this screen open. If voting closes first, your vote is not sent and will not be counted.',
			'send.waiting_other':
				'Saved on this phone, not sent yet. It is sent together with other votes once {{count}} more voters are sending at the same time ({{size}} of {{min}} so far). Keep this screen open. If voting closes first, your vote is not sent and will not be counted.',
			'send.waitingFull': 'Saved on this phone. Enough voters are sending now, so it is sent shortly. Keep this screen open.',
			'send.joined': 'Joined a group of voters. Waiting for it to fill…',
			'send.confirming': 'Confirm with Face ID to send.',
			'send.confirming.android': 'Confirm with your fingerprint to send.',
			'send.sent': 'Sent to the election.',
			'send.allSent': 'Your vote has been sent to the election.',
			'send.notSentClosed': 'Not sent: voting closed before enough voters were ready, so this vote was not counted. It is still saved on this phone.',
			'send.notSent': "Not sent yet. Your vote is still saved on this phone; try again later.",
			'send.noNetwork': "This phone isn't connected to an election network yet. Join your election's network first.",
			'send.noRendezvous': "This phone doesn't know how to reach your election's network. Join it again from Settings.",
			'send.votingClosed': 'Voting has closed. Your vote was not sent.',
			'send.keyMissing': "The election isn't ready to receive votes yet. Try again later.",
			'send.windowUnreadable': "We couldn't read when voting closes. Try again later.",
			'send.canceled': 'Sending was cancelled. Your vote is still saved.',
			'send.biometricUnavailable': "Face ID can't be checked right now. Make sure Face ID is set up on this iPhone, then try again.",
			'send.biometricUnavailable.android': "Your fingerprint can't be checked right now. Make sure a fingerprint is set up on this phone, then try again.",
			'send.failed': "We couldn't send your vote. It is still saved on this phone; try again.",
			'send.ballotLabel': 'Ballot {{index}}',
			'send.consentPrompt.title': 'Send your vote',
			'send.consentPrompt.subtitle': 'Confirm you are sending your vote in this group',
			'send.consentPrompt.negativeButton': 'Cancel',
			'send.recordPrompt.title': 'Open your saved vote',
			'send.recordPrompt.subtitle': 'Use Face ID to send your saved vote',
			'send.recordPrompt.subtitle.android': 'Use your fingerprint to send your saved vote',
			'send.recordPrompt.negativeButton': 'Cancel',
			// Review & Submit: local vote saving (saved on this phone, not sent).
			'submit.signPrompt.title': "Confirm your vote",
			'submit.signPrompt.subtitle': "Sign your vote with your device key",
			'submit.signPrompt.negativeButton': "Cancel",
			'submit.recordPrompt.title': "Save your vote",
			// Biometric copy: base key = iOS (Face ID), '<key>.android' = Android; screens pick by Platform.OS (D-101).
			'submit.recordPrompt.subtitle': "Use Face ID to protect your saved vote",
			'submit.recordPrompt.subtitle.android': "Use your fingerprint to protect your saved vote",
			'submit.recordPrompt.negativeButton': "Cancel",
			'submit.checking': "Checking whether you can vote…",
			'submit.saving': "Saving your vote…",
			'submit.localNote': "Submitting saves your vote only on this phone. It isn't sent to the election yet.",
			'submit.blankHeading': "You left these questions blank:",
			'submit.blankRequiredTag': "Required",
			'submit.allBlank': "Every question is blank. Your vote will be saved with no choices.",
			'submit.staleReplace': "The election changed after you voted. Please vote again. Your new vote replaces the one saved earlier.",
			'submit.reason.electionUnavailable': "This election can't be read on this phone right now, so your vote can't be saved.",
			'submit.reason.windowClosed': "Voting isn't open for this election right now.",
			'submit.reason.ballotUnconfirmed': "This ballot hasn't been confirmed by the election authority yet, so it can't be voted.",
			'submit.reason.noBallots': "This election has no ballot to vote on yet.",
			'submit.reason.unsupportedQuestion': "This ballot has a question this app can't show yet, so it can't be voted here.",
			'submit.reason.dependentQuestion': "This ballot has a question that depends on another answer, which this app can't handle yet, so it can't be voted here.",
			'submit.reason.selectionInvalid': "Some of your choices don't match this ballot. Go back and check your answers.",
			'submit.reason.requiredUnanswered': "Answer every required question before you submit.",
			'submit.reason.belowMinimum': "Some questions need more choices. Go back and choose at least the minimum number.",
			'submit.reason.deviceCheckFailed': "We couldn't check this phone's voting key. Try again.",
			'submit.reason.notRegistered': "This phone is not registered to vote in this election, or its voting key has changed. Register this phone again.",
			'submit.reason.registrationAmbiguous': "This phone is linked to more than one registration for this election, so it can't tell which one should vote.",
			'submit.reason.unreadableKey': "This phone's voting key can't be read, so your vote can't be signed.",
			'submit.reason.alreadySaved': "A vote is already saved on this phone for this election.",
			'submit.failure.canceled': "Your vote was not saved. The Face ID check was canceled.",
			'submit.failure.canceled.android': "Your vote was not saved. The fingerprint check was canceled.",
			'submit.failure.biometricUnavailable': "Your vote was not saved. Face ID can't be checked right now. Make sure Face ID is set up on this iPhone, then try again.",
			'submit.failure.biometricUnavailable.android': "Your vote was not saved. Your fingerprint can't be checked right now. Make sure a fingerprint is set up on this phone, then try again.",
			'submit.failure.signFailed': "Your vote was not saved. It couldn't be signed on this phone. Try again.",
			'submit.failure.signatureInvalid': "Your vote was not saved. This phone's voting key didn't match its registration. Register this phone again.",
			'submit.failure.buildFailed': "Your vote was not saved. It couldn't be prepared. Try again.",
			'submit.failure.keyInvalidated': "Your vote was not saved. The Face ID settings on this iPhone changed, so the vote couldn't be protected.",
			'submit.failure.keyInvalidated.android': "Your vote was not saved. The fingerprint settings on this phone changed, so the vote couldn't be protected.",
			'submit.failure.sealFailed': "Your vote was not saved. It couldn't be protected on this phone. Try again.",
			'submit.failure.storeFailed': "Your vote was not saved. This phone couldn't store it. Try again.",
			'submit.failure.storeUnreadable': "Your vote was not saved. A vote already on this phone can't be read, so a new one can't replace it.",
			'submit.failure.unexpected': "Your vote was not saved. Something went wrong. Try again.",
			// Saved-vote status on Home and Timeline (saved on this phone, not sent).
			'savedVote.status': 'Vote saved — not sent',
			'savedVote.viewCta': 'View saved vote',
		},
		registration: {
			headerTitle: 'Registration',
			// RegistrationInfo (the "(?)" help / network-header target): live status + deadline + how it works.
			'info.statusHeading': 'Your registration',
			'info.network': 'Network',
			'info.election': 'Election',
			'info.deadline': 'Registration closes',
			'info.deadlinePassed': 'Registration has closed',
			'info.noElection': 'No election is open for registration on this network.',
			'info.howHeading': 'How registration works',
			'info.step1': 'Your device is checked to confirm it is genuine and secure.',
			'info.step2': 'You enter the personal details the election authority asks for.',
			'info.step3': 'You confirm the request with your device unlock (face, fingerprint or passcode).',
			'info.step4': 'The election authority reviews your request. Once approved you are registered and receive a registration code.',
			deviceAttestationTitle: 'Verifying Your Device',
			confirmationTitle: "You're All Set",
			// Phase 41 (REG-01..05) — flat dotted keys, transcribed verbatim from
			// 41-UI-SPEC.md's Copywriting Contract. `[AUTHORED]` strings noted in the
			// contract are marked below for traceability.
			'notRegistered.heading': 'You are not registered',
			'notRegistered.body':
				'To participate in the {{network}} you will need to register',
			'notRegistered.cta': 'Register now',
			'registered.heading': "You're registered to vote",
			'registered.body': 'You have successfully registered for the {{network}}',
			'registered.identityLine': '{{fullName}}: {{party}} {{dob}}',
			'registered.validThrough': 'Valid through {{validThrough}}',
			'registered.updatePrompt':
				'Have you recently made any changes to your personal info?',
			'registered.updateCta': 'Update registration',
			'deviceAttestation.heading': 'Verifying your device...',
			// [AUTHORED]
			'deviceAttestation.caption': 'Confirming your device is secure',
			// [AUTHORED] — Phase 45-06 (D-09) terminal capability-probe wall.
			'deviceAttestation.terminalHeading': "This device can't be used to vote",
			// [AUTHORED]
			'deviceAttestation.terminalBody':
				'This device lacks the secure hardware required to protect a vote, so it cannot be used to register.',
			'form.sectionTitle': 'Register for the {{network}}',
			'form.firstName': 'First Name',
			'form.lastName': 'Last Name',
			'form.dob': 'Date of Birth',
			'form.email': 'Email',
			'form.phone': 'Phone Number',
			// [AUTHORED]
			'form.dobPlaceholder': 'MM/DD/YYYY',
			// [AUTHORED]
			'form.continueCta': 'Continue',
			// [AUTHORED]
			'form.backCta': 'Back',
			// [AUTHORED]
			'form.submitCta': 'Submit',
			// [AUTHORED] — inline field-validation messages (REG-03 validation, added post-QA)
			'form.errors.required': 'This field is required',
			'form.errors.email': 'Enter a valid email address',
			'form.errors.phone': 'Enter a valid phone number',
			'form.errors.dob': 'Enter your date of birth as MM/DD/YYYY',
			'form.errors.party': 'Select your party',
			// [AUTHORED]
			'form.stepLabel': 'Step {{step}} of 3',
			'form.addressLine1': 'Address line 1',
			'form.addressLine2': 'Address line 2 (optional)',
			'form.addressLine3': 'Address line 3 (optional)',
			'form.selectParty': 'Select Your Party',
			'form.district': 'District',
			'form.optionalField': '{{name}} (optional)',
			'form.noElectionTitle': 'Join the election first',
			'form.noElectionBody':
				"This phone hasn't joined an election yet, so there are no registration questions to answer. Join with the code from the election office, then try again.",
			'form.questionsFailedTitle': "Couldn't load the registration questions",
			'form.questionsFailedBody':
				"The election's registration questions couldn't be read from the network. Check your connection and try again.",
			'form.questionsRetry': 'Try again',
			// [AUTHORED]
			'form.party.democratic': 'Democratic Party',
			// [AUTHORED]
			'form.party.republican': 'Republican Party',
			// [AUTHORED]
			'form.party.independent': 'Independent',
			// [AUTHORED]
			'form.party.other': 'Other',
			'form.confirmInstruction': 'Check to ensure all information is correct',
			'form.review.fullName': 'Full Name',
			'form.review.dob': 'Date of Birth',
			'form.review.email': 'Email',
			'form.review.phone': 'Phone Number',
			'form.review.party': 'Registered Party',
			'form.review.district': 'District',
			'form.review.address': 'Address',
			'confirmation.heading': "You're all set!",
			'confirmation.body': 'Confirm your registration with Face ID',
			// [AUTHORED]
			'confirmation.cta': 'Confirm with Face ID',
			// [AUTHORED]
			'confirmation.caption': 'Look at your device to confirm',
			// [AUTHORED] — Android variants of the three confirm strings above. The Android ceremony
			// is a BIOMETRIC_STRONG prompt (fingerprint or class-3 face unlock, no PIN fallback),
			// so the iOS Face ID framing is wrong there. The screen picks by Platform.OS.
			'confirmation.body.android': 'Confirm your registration with your fingerprint or face unlock',
			// [AUTHORED]
			'confirmation.cta.android': 'Confirm with biometrics',
			// [AUTHORED]
			'confirmation.caption.android': 'Follow the prompt on your device to confirm',
			// [AUTHORED] — Phase 45-06 (D-09) three-way attestation failure UX.
			// Biometric copy: base key = iOS (Face ID), '<key>.android' = Android; screens pick by Platform.OS (D-101).
			'confirmation.error.biometricNotEnrolled': "Set up Face ID to continue",
			'confirmation.error.biometricNotEnrolled.android': 'Set up fingerprint or face unlock to continue',
			// [AUTHORED]
			'confirmation.error.setupCta': 'Set up device unlock',
			// [AUTHORED]
			'confirmation.error.transient': 'Something went wrong verifying your device. Try again.',
			// [AUTHORED]
			'confirmation.error.terminal': "This device can't be used to vote",
			// [AUTHORED] — the authority's intake refused the request (vote-engine IntakeError): the
			// device is fine, so this must not blame it.
			'confirmation.error.intakeUnavailable': "We couldn't send your registration to the authority right now. Try again later.",
			'confirmation.error.noElection': 'There is no election to register for on this phone yet.',
			// [AUTHORED] — the retry label on the confirm/retry buttons after a failed attempt.
			'confirmation.retryCta': 'Try Again',
			// Shown in the confirm button while the registration is being sent, before any prompt or wait view.
			'confirmation.submitting': 'Confirming your registration…',
			// [AUTHORED] — shown once the requests are submitted and the authority's decision is pending.
			// It promises no notification: the screen itself updates when the election office approves.
			'confirmation.pending': 'Your registration has been submitted. This screen updates when the election office approves your device.',
			// [AUTHORED] — the completed state, once the device's association is recorded.
			'confirmation.registered': 'Your device is registered. You can vote in this election.',
			// The election office refused the answered request (its decision notice reads refused).
			'confirmation.rejected': "The election office didn't approve this registration.",
			// Update registration: the new details go to the election office; the registration and this phone's
			// voting key stay. Base key = iOS (Face ID), '.android' = Android.
			'confirmation.update.heading': 'Update your registration',
			'confirmation.update.body': "Confirm your new details with Face ID. Your registration and this phone's voting key stay the same.",
			'confirmation.update.body.android':
				"Confirm your new details with your fingerprint or face unlock. Your registration and this phone's voting key stay the same.",
			'confirmation.update.updated': 'Your registration details are updated.',
			'confirmation.update.rejected': "The election office didn't approve these changes. Your registration stays as it was.",
			'confirmation.update.notRegistered': "This phone isn't registered here, so there are no details to update.",
			'confirmation.doneCta': 'Done',
			'confirmation.pendingBackCta': 'Back to registration',
			'confirmation.pendingCheckLater': 'Still waiting for the election office. Open this screen again later to check.',
			// Registration Confirm: the wait for the decision. Platform-true: Android keeps waiting in the background
			// and notifies; iOS suspends the app, so it asks the voter to keep it open or come back.
			'confirmation.waiting': 'Keep VoteTorrent open, or reopen it later to continue.',
			'confirmation.waiting.android': "You can leave the app. We'll notify you when the election office approves.",
			'confirmation.waitingCancel': 'Stop waiting',
			'confirmation.notShared':
				'Your request is saved on this phone only, so far. The election office cannot see it until it reaches the election network, so keep the app open and connected.',
			'confirmation.error.waitStopped': 'You stopped waiting, so tap Try Again when the election office has approved your registration.',
			// Run 2026-12-08 finding 11: this phone already finished registering for the current election, and
			// a new registration would replace its voting key. Shown instead of starting one.
			'alreadyRegistered.heading': 'This phone already registered',
			'alreadyRegistered.body':
				'This phone already registered for this election at {{time}}. The election office may not have synced yet; wait and refresh.',
			'alreadyRegistered.refreshCta': 'Refresh',
			'alreadyRegistered.refreshing': 'Checking…',
			'alreadyRegistered.notSyncedYet': 'Not showing as registered yet. Wait a minute, then refresh again.',
			'alreadyRegistered.registerAgainCta': "Register again (replaces this phone's voting key)",
			'alreadyRegistered.registerAgainNote':
				'Only if the election office asks you to. The registration this phone already has stops working.',
			// [AUTHORED] — native-stack header titles for the form-step routes (41-08).
			formHeaderTitle: 'Register',
			confirmHeaderTitle: 'Confirm',
		},
		// The Scan tab hosts the Join a network screen, so its body copy is the `join` namespace's.
		scan: {
			headerTitle: 'Scan',
		},
		settings: {
			headerTitle: 'Settings',
			language: 'Language',
			// Endonyms in both locales (mobile-locale-picker convention) — a user who can't
			// read the current UI language can still recognize their own language's name.
			languageEnglish: 'English',
			languageSpanish: 'Español',
			joinNetworkRow: 'Join a network',
		},
		// Spike 100 — joining an election authority's network from a join code (Settings → Join a
		// network, and the Registration tab's entry link while no network is open). Flat dotted keys.
		join: {
			headerTitle: 'Join a network',
			entryLink: "Join your election authority's network",
			intro: "Scan the QR code your election authority showed you, or paste the join code. It connects this phone to the authority's voting network.",
			codeLabel: 'Join code',
			codePlaceholder: 'Paste the join code',
			pasteButton: 'Paste',
			invalidCode: "This isn't a valid join code. Check that you copied all of it, or ask your election authority for a new one.",
			newerCode: 'This join code needs a newer version of the app. Update the app and try again.',
			previewNetwork: 'Network',
			previewFingerprint: 'Network fingerprint',
			previewCheck: 'Before you join, check that this fingerprint matches the one your election authority published.',
			joinButton: 'Join network',
			'step.admitting': "Joining the election authority's network…",
			'step.syncing': 'Downloading the network…',
			'step.verifying': 'Checking the network matches the code…',
			'step.done': 'Joined',
			// Under the join progress: whether the voter can switch away while it runs.
			leaveAppAndroid: 'You can leave the app while it joins. A notification shows until it is done.',
			leaveAppIos: 'Keep the app open until it joins. If you leave, iPhone pauses the join after a few seconds.',
			joinedTitle: 'You joined {{name}}',
			doneButton: 'Done',
			'error.invitationExpired': 'This join code has expired. Ask your election authority for a new one.',
			'error.notAdmitted':
				"The election authority's network did not accept this code. It may have been used up or withdrawn. Ask your election authority for a new one.",
			'error.noPeers': "We couldn't reach the election authority's network. Check your connection and try again.",
			// The join timeout ended with no member accepting or refusing: the officer refused nothing.
			'error.unreachable':
				"The election office's phone didn't answer in time, so this phone hasn't joined yet. Ask the election office to keep their app open and connected, then try again.",
			'error.notSynced': 'The network is taking too long to download. Check your connection and try again.',
			'error.digestMismatch':
				"This network doesn't match the join code, so this phone did not join it. Ask your election authority for a new code.",
			'error.openFailed': "We couldn't open the network on this phone. Try again.",
			'error.otherCadre':
				"This phone already belongs to another election authority's network, and it can only be in one at a time for now. Joining this one needs the app to be reinstalled.",
			'error.generic': 'Something went wrong while joining. Try again.',
			// Scan, camera states and the typed join-failure copy.
			scanButton: 'Scan QR code',
			scanTitle: 'Scan the join code',
			scanInstruction: 'Point the camera at the QR code from your election authority.',
			scanSlow: 'Hold the phone steady and move closer until the whole QR code fills the frame, or paste the code instead.',
			scanStarting: 'Starting the camera…',
			scanClose: 'Close scanner',
			scanPasteInstead: 'Paste instead',
			scannedNotice: 'Code scanned. Check the network name and fingerprint below, then tap Join network.',
			scanNotJoinCode: "That QR code isn't a VoteTorrent join code, so scan the one from your election authority or paste the code instead.",
			// Run 2026-12-08 finding 19: the short verdict shown right under the viewfinder.
			scanNotJoinCodeShort: "This QR isn't a VoteTorrent join code",
			cameraDenied: "Camera access was not allowed, so this phone can't scan. Try again, or paste the join code instead.",
			cameraBlocked: 'Camera access is turned off for VoteTorrent. Turn it on in Settings, or paste the join code instead.',
			cameraNone: 'This phone has no camera to scan with. Paste the join code instead.',
			cameraFailed: 'The camera could not start. Close other apps that use the camera and try again, or paste the join code instead.',
			openSettings: 'Open Settings',
			// Choose image, inside the scanner and next to a camera notice: read the QR from a photo or screenshot.
			scanImageButton: 'Choose image',
			scanImageLabel: 'Choose a photo or screenshot of the QR code',
			scanImageCancelled: 'No image was chosen. Point the camera at the QR code, or choose an image again.',
			scanImageNoCode: 'No QR code was found in that image. Choose a sharper picture that shows the whole QR code, or paste the join code instead.',
			scanImageUnreadable: "That image couldn't be read. Choose another picture, or paste the join code instead.",
			scanImageUnavailable: "Choosing an image isn't available in this version of the app. Scan the QR code or paste the join code instead.",
			olderCode: 'This join code was made by an older version of VoteTorrent, so ask your election authority for a new one.',
			notJoinCode: "This isn't a VoteTorrent join code, so paste the one from your election authority or scan their QR code.",
			'error.invitationUsedUp': 'This join code can no longer be used, so ask the election office for a new one.',
		},
		// Phase 59 (D-13/D-21) — the voter's Timeline tab. A NEW namespace (not reuse of `home`):
		// `home.states.releasingKeys.summary` already exists and speaks a different sentence for a
		// different surface (ElectionCard's mock lifecycle summary vs. this tab's real row copy) —
		// reusing `home` risks exactly that collision. Flat dotted-string property names
		// (`keySeparator: false` below) — never nested objects. Keys mirror the ElectionEvent
		// member each row's dot/date represents (D-21's row identifier), not the LifecycleState
		// interval, so a row-title key stays stable regardless of which interval an instant
		// currently falls in.
		timeline: {
			'stage.registrationEnds.title': 'Registration Ends',
			'stage.ballotsFinal.title': 'Ballots Finalized',
			'stage.votingPeriod.title': 'Voting Period',
			'stage.accruingVotes.title': 'Accruing Votes',
			'stage.hashingVotes.title': 'Hashing Votes',
			'stage.releasingKeys.title': 'Releasing Keys',
			'stage.tallyingStarts.title': 'Tallying',
			'stage.validation.title': 'Validation',
			'stage.certificationStarts.title': 'Certification',
			'stage.closed.title': 'Election Closed',
			'help.accessibilityLabel': 'More information about {{stage}}',
			'subtitle.yesterday': 'Yesterday',
			'subtitle.today': 'Today - {{weekday}}',
			'subtitle.futureWeekday': '{{weekday}}',
			'subtitle.pastDate': '{{date}}',
			'subtitle.futureDate': '{{date}}',
			'header.dateRange': '{{startDate}} - {{endDate}}',
			headerTitle: 'Timeline',
			'rail.now': 'Now',
			// The UI-SPEC's bold run ("You **are registered** ...") is rendered via a nested <Text>
			// split, NOT markdown-in-string (no rich-text library is used anywhere in this app).
			// `{{bold}}` is a sentinel the consumer splits on; resolving it to
			// `registration.isRegisteredBold`'s own text yields the plain sentence for the panel's
			// `accessibilityLabel`. No third key, no leading/trailing spaces in either resource.
			'registration.isRegistered': 'You {{bold}} in the {{network}}',
			'registration.isRegisteredBold': 'are registered',
			// `pending`/`notRegistered`/`unknown` implement D-23(d)'s three honest states
			// (registered / pending / not registered) plus D-03's explicit-indeterminate path —
			// additions beyond the UI-SPEC's printed "registered" copy, required so 59-09 does not
			// have to reopen this file. Revoked ('r') / suspended ('s') registrants resolve to
			// `notRegistered` — a wiring call made by 59-09, not this namespace.
			'registration.pending': 'Your registration in the {{network}} is awaiting a decision.',
			'registration.notRegistered': 'You are not registered in the {{network}}.',
			'registration.unknown': "We couldn't check your registration status right now.",
			'registration.viewCta': 'View registration',
			'registration.editCta': 'Edit registration',
			'voting.previewBallotCta': 'Preview ballot',
			'voting.voteNowCta': 'Vote now',
			// Opens the saved-vote receipt; offered only when a vote is saved on this phone.
			'voting.viewSubmissionCta': 'View saved vote',
			'row.detailsCta': 'See details',
			'keyholders.viewCta': 'View Keyholders',
			'keyholders.screenTitle': 'Keyholders',
			'keyholders.releasedCount': '{{released}} of {{total}} keys released',
			'keyholders.emptyHeading': 'No keyholders yet',
			'keyholders.emptyBody': 'This election has no keyholders assigned yet.',
			'results.viewCta': 'View results',
			'results.screenTitle': 'Results',
			'results.computing': 'Decrypting and counting the votes on this phone…',
			'results.loadFailed': "The results couldn't be read on this phone. Try again in a moment.",
			'results.noElection': 'There is no election on this phone yet.',
			'results.lockedTitle': 'Results are locked',
			'results.lockedBody': 'The votes stay encrypted until enough keyholders release their keys.',
			'results.releasedCount': '{{released}} of {{needed}} needed keys released',
			'results.noKey': "The keyholders haven't finished creating the election key yet.",
			'results.unavailableTitle': "The results couldn't be worked out",
			'results.unavailable.keyMismatch': "The released key shares don't match this election's key, so the votes can't be decrypted.",
			'results.unavailable.keyNotRebuilt': "The election key couldn't be rebuilt from the key shares this phone has received.",
			'results.unavailable.electionIncomplete': "This phone doesn't have the current version of the election yet. Wait a minute, then tap Refresh.",
			'results.unavailable.voteDataFailed': "Some of the vote data on this phone didn't pass its checks, so it can't be counted.",
			'results.unavailable.readFailed': "This phone couldn't read the election data. Try again in a moment.",
			'results.unavailable.general': "The votes can't be counted on this phone right now.",
			'results.validVotes': 'Valid votes: {{count}}',
			'results.notCountedVotes': 'Votes not counted: {{count}}',
			// A voter who sent two different votes (from two devices): the tally keeps the first one recorded.
			'results.disputed_one': '1 voter disputed: sent two different votes. Only the first one recorded is counted.',
			'results.disputed_other': '{{count}} voters disputed: each sent two different votes. Only the first one recorded is counted.',
			'results.optionCount': '{{count}} ({{percent}}%)',
			'results.blank': 'Left blank: {{count}}',
			'results.questionNotCounted': "This question type isn't counted yet.",
			'results.noBallots': 'No confirmed ballot was found for this election.',
			'results.checkedNote': 'Counted on this phone from the vote blocks it has received so far. Tap Refresh to count again.',
			'results.noBlocksYet': 'No vote blocks have reached this phone yet, so nothing is counted. Wait a minute, then tap Refresh.',
			'results.refreshCta': 'Refresh',
			'results.notPublished': 'An election officer has not published the official count yet.',
			'results.publishedMatches': 'An election officer published the official count on {{date}}. It matches the count on this phone.',
			'results.publishedDiffers': 'An election officer published a count from {{published}} vote blocks, and this phone counted {{local}}. This phone may not have every vote block yet.',
			'results.publishedInvalid': 'A count was published, but it failed its signature or consistency check. Do not rely on it.',
			'indeterminate.heading': "We can't show this election's timeline right now",
			'indeterminate.body':
				"The election schedule could not be read or doesn't make sense yet. Try again in a moment.",
			'indeterminate.retryCta': 'Try again',
			// __DEV__-only clock-offset control (D-05) — styled with colors.warning, never a
			// production-affordance color, so it cannot be mistaken for a real control.
			'dev.clockOffsetLabel': 'DEV: Clock offset',
			// WR-04: the probe stop's suffix. It was an inline English literal concatenated onto the
			// translated prefix, so under es the control read 'DEV: Ajuste de reloj Periodo de Votacion
			// final day'. The i18n-parity test only walks literal single-argument translate call
			// sites, so it was structurally unable to see it.
			'dev.finalDayStop': 'final day',
		},
		// Phase 62 (D-31/D-36/D-40/D-41/D-43/D-45) — the `continuity` namespace: device-continuity
		// surfaces (registration code display, continue-on-another-device, retired device, restart a
		// pending registration). Flat dotted-string property names (`keySeparator: false` below) —
		// never nested objects. Consumers use `useTranslation('continuity')`.
		continuity: {
			'code.heading': 'Your Registration Code',
			'code.body':
				"Save this code. If you ever need to continue your registration on another device, you'll enter it there.",
			'code.copyButton': 'Copy Code',
			'code.copiedConfirm': 'Copied',
			'code.showAgainLink': 'Show my registration code',
			'code.unavailable':
				"Your registration code isn't available right now. Try again in a moment.",
			'code.checking': 'Checking your registration…',
			'code.notAvailableOnDevice':
				"A registration code isn't available on this device. If you move to another device, you'll confirm your identity there instead.",
			'newDevice.screenTitle': 'Continue on This Device',
			'newDevice.codeFieldLabel': 'Registration Code',
			'newDevice.codeFieldPlaceholder': 'Enter your code',
			'newDevice.submitButton': 'Continue with Code',
			'newDevice.lostCodeLink': "I don't have my code",
			'newDevice.identityFallbackHeading': 'Confirm Your Identity',
			'newDevice.identityFallbackBody':
				'An officer will match these details to your existing registration. This may take longer than using a code.',
			'newDevice.identityFallbackSubmitButton': 'Submit for Review',
			'newDevice.pendingHeading': 'Waiting for approval',
			'newDevice.pendingBody':
				'An officer needs to approve this device change before you can continue.',
			'newDevice.approvedHeading': 'Device approved',
			'newDevice.rejectedHeading': 'Request not approved',
			'newDevice.rejectedBody':
				'This device change request was not approved. Contact your election authority for help.',
			'newDevice.entryLink': 'Already registered on another device?',
			'newDevice.codeRequired': 'Enter your registration code to continue.',
			'newDevice.submitError': 'Could not send your request. Check your connection and try again.',
			'newDevice.backToCodeLink': 'Use my code instead',
			'newDevice.restartLink': 'My registration is still pending',
			'newDevice.retryButton': 'Try Again',
			'code.retryButton': 'Try Again',
			'newDevice.checkBackLaterButton': 'Check Back Later',
			'newDevice.checkBackLaterBody':
				'Your request stays with the authority. Come back to this screen to see whether it was approved.',
			'newDevice.backToRegistrationButton': 'Back to Registration',
			'deviceRetired.heading': 'This device has been retired',
			'deviceRetired.body':
				'Your voting registration was moved to another device. This device can no longer be used to vote.',
			'restart.heading': 'Start a New Registration',
			'restart.body':
				'Your previous registration is still pending and tied to your other device. Continuing here starts a brand-new registration from scratch on this device.',
			'restart.confirmButton': 'Start New Registration',
		},
	},
	es: {
		common: {
			tabVote: 'Votar',
			// Phase 59 (D-13) — see the `en.common` block's comment.
			tabTimeline: 'Cronograma',
			tabRegistration: 'Registro',
			tabScan: 'Escanear',
			tabSettings: 'Ajustes',
			placeholderBody: 'Esta pantalla aún no está lista — vuelve a consultar más adelante.',
			close: 'Cerrar',
			'info.unavailable': 'Esta información no está disponible en este momento.',
			'info.openLink': 'Más información',
			networkName: 'red de votación',
			noNetworkTitle: 'Sin red',
			notifications: 'Notificaciones',
			'breadcrumb.home': 'Inicio',
			'breadcrumb.ballot': 'Papeleta',
			configNotConfigured: 'Sin configurar',
			unsharedChanges: 'Guardado en este teléfono, aún no en la red electoral: {{count}}',
			syncSyncing: 'Sincronizando',
			connectingToNetwork: 'Conectando con la red… Se actualizará solo al conectarse.',
			'background.channel': 'Trabajo en segundo plano',
			'background.text': 'Puedes salir de la app. Sigue trabajando y este aviso desaparece cuando termina.',
			'background.network-join.title': 'Uniéndote a la red electoral…',
			'background.registration.title': 'Enviando tu registro…',
			'background.vote-send.title': 'Enviando tu voto…',
			'background.share-changes.title': 'Compartiendo tus cambios con la red…',
			'background.generic.title': 'Trabajando en segundo plano…',
			'background.approval.title': 'Abre VoteTorrent para aprobar',
			'background.approval.text': 'Un paso necesita tu huella o tu cara. Abre la app para continuar.',
			'background.approval.registration.title': 'Registro aprobado',
			'background.approval.registration.text': 'Abre VoteTorrent para confirmar con Face ID.',
			'background.approval.registration.text.android': 'Abre VoteTorrent para confirmar con tu huella digital.',
			'background.registration-outcome.title': 'Comprobando tu registro…',
			'registrationOutcome.channel': 'Novedades del registro',
			'registrationOutcome.registered.title': 'Ya estás registrado para votar',
			'registrationOutcome.registered.text': 'Tu registro fue aprobado.',
			'registrationOutcome.registered.textElection': 'Puedes votar en {{election}}.',
			'registrationOutcome.rejected.title': 'Tu registro no fue aprobado',
			'registrationOutcome.rejected.text': 'Abre VoteTorrent para revisar tu registro.',
			'registrationOutcome.updated.title': 'Se actualizaron los datos de tu registro',
			'registrationOutcome.updated.text': 'La oficina electoral aprobó tus nuevos datos.',
			'registrationOutcome.updateRejected.title': 'No se aprobó la actualización de tu registro',
			'registrationOutcome.updateRejected.text': 'Tu registro sigue como estaba. Abre VoteTorrent para revisarlo.',
			'bootError.generic': 'No pudimos abrir la red de votación en este teléfono.',
			'bootError.updateNeeded.title': 'Actualiza VoteTorrent para abrir esta red de votación',
			'bootError.updateNeeded.body':
				'Esta red de votación tiene datos que esta versión de la aplicación no puede abrir. Instala la versión más reciente y vuelve a intentarlo. No se ha borrado nada de este teléfono.',
			'bootError.tryAgain': 'Intentar de nuevo',
			'bootError.continueWithoutNetwork': 'Continuar sin red',
			'bootError.identityLost.title': 'No se puede desbloquear la identidad de votante de este teléfono',
			'bootError.identityLost.body':
				'La clave que protege tu identidad de votante en este teléfono ya no existe. Esto puede ocurrir al restaurar una copia de seguridad o restablecer la seguridad del teléfono. No se puede recuperar.',
			'bootError.identityLost.create': 'Crear una nueva identidad',
			'bootError.identityLost.confirmBody':
				'¿Crear una nueva identidad en este teléfono? La anterior no se puede recuperar. Tendrás que registrarte de nuevo o pedir a tu autoridad que apruebe este teléfono.',
			'bootError.identityLost.confirm': 'Confirmar',
			'bootError.identityLost.cancel': 'Cancelar',
			'bootError.identityLost.replaceFailed': 'No pudimos crear una nueva identidad. Inténtalo de nuevo.',
			'offlineBanner.offline': 'Este teléfono no tiene conexión. Revisa el Wi-Fi o los datos móviles. Lo que guardes esperará hasta que vuelva la conexión.',
			'offlineBanner.noPeers':
				'No se puede llegar a los otros teléfonos. Este teléfono tiene conexión, pero ningún teléfono de la red electoral responde todavía. Lo que guardes esperará hasta que uno responda.',
		},
		home: {
			headerTitle: 'Votar',
			voteNowCta: 'Votar ahora',
			learnAboutElection: 'Conoce más sobre esta elección',
			viewResultsCta: 'Ver resultados',
			// "Learn about this election" info dialog (Figma Candidate Info frame, election variant).
			'electionInfo.title': 'Información de la elección',
			'electionInfo.subtitle': 'Página informativa sobre esta elección',
			'electionInfo.body': '"La siguiente información ha sido proporcionada por la autoridad electoral"',
			'electionInfo.authority': 'Autoridad electoral',
			'electionInfo.date': 'Día de la elección',
			'electionInfo.instructions': 'Instrucciones',
			'electionInfo.tags': 'Etiquetas',
			'progressLabel': '{{percent}}% completado',
			'countdown.hours': 'horas',
			'countdown.minutes': 'minutos',
			'countdown.seconds': 'segundos',
			'countdown.days': 'días',
			validationDetailsTitle: 'Detalles de Validación',
			'states.upcoming.summary':
				'La votación aún no ha comenzado — vuelve cuando se abran las urnas.',
			'states.open.summary': 'Emite tu voto antes de que cierren las urnas.',
			// [ASSUMED] RESEARCH Pitfall 4/A1 — see EN comment above.
			'states.reviewSelections.summary':
				'Continúa revisando tus selecciones de la boleta.',
			'states.releasingKeys.summary': '{{released}}/{{total}} claves de elección liberadas.',
			'states.validation.summary':
				'Estado de validación {{checksComplete}}/{{checksTotal}} verificaciones.',
			'states.validationDetails.summary':
				'Estado de validación {{checksComplete}}/{{checksTotal}} verificaciones — ver toda la evidencia.',
			// [ASSUMED] RESEARCH A2 — see EN comment above.
			'states.validationDetails.cta': 'Ver Detalles de Validación',
			'states.complete.summary': 'Certificada ✓',
			'states.releasingKeys.pendingSummary':
				'La votación ha cerrado. Los resultados permanecen bloqueados hasta que se liberen las claves de la elección.',
			'states.validation.pendingSummary':
				'Claves de la elección liberadas — los resultados se están contando y validando.',
			'states.complete.closedSummary': 'Esta elección ha cerrado.',
			electionUnavailable: 'Aún no hay ninguna elección disponible en esta red.',
			'connecting.title': 'Conectando con {{name}}…',
			'connecting.saved': 'Mostrando lo que este teléfono guardó el {{time}}. Se actualizará al conectarse.',
			'connecting.noSnapshot': 'Tu elección aparecerá aquí cuando este teléfono esté conectado.',
			'connecting.slow': 'Esto está tardando más de lo normal. Puede que ningún otro miembro de la red esté en línea.',
			'connecting.continueWithout': 'Continuar sin red',
			'validationDetails.columnCheck': 'Verificación',
			'validationDetails.columnResult': 'Resultado',
			'validationDetails.columnTime': 'Tiempo',
			'validationDetails.columnStatus': 'Estado',
			'validationDetails.overallCount': '{{verified}}/{{total}} verificaciones completadas',
			'validationDetails.fingerprintLabel': 'Huella digital',
			'validationDetails.recordedInBlockchain':
				'Informe de validación registrado en la cadena de bloques',
			'validationDetails.verified': 'Verificado',
			'validationDetails.pending': 'Pendiente',
			'validationDetails.check1.name': 'Buscar registro de votante',
			'validationDetails.check1.result': 'Registro de votante encontrado',
			'validationDetails.check2.name': 'Verificar registro de votante',
			'validationDetails.check2.result': 'Las identificaciones coinciden',
			'validationDetails.check3.name': 'Verificar la integridad de la elección',
			'validationDetails.check3.result':
				'Bloques adyacentes y ruta del árbol verificados',
		},
		ballot: {
			headerTitle: 'Boleta',
			individualQuestionTitle: 'Pregunta Individual',
			'progressLabel': '{{completed}}/{{total}} preguntas completadas',
			'voteForN': 'Vote por {{n}}',
			'saveExitCta': 'Guardar y salir',
			'reviewCta': 'Revisar y enviar boleta',
			'continueVotingCta': 'Continuar votando',
			'nextCta': 'Siguiente pregunta',
			'previousCta': 'Pregunta anterior',
			'submitCta': 'Enviar',
			'notYetAnswered': 'Aún no respondido',
			'learnAboutOffice': 'Conoce más sobre este cargo',
			'learnAboutCandidate': 'Conoce más sobre este candidato',
			// "Learn about this …" info dialogs (Figma Candidate Info frame).
			'candidateInfo.title': 'Información del candidato',
			'candidateInfo.subtitle': 'Página informativa sobre el candidato seleccionado',
			'candidateInfo.body': '"La siguiente información ha sido proporcionada por el candidato"',
			'officeInfo.title': 'Información del cargo',
			'officeInfo.subtitle': 'Página informativa sobre este cargo',
			'officeInfo.body': '"La siguiente información ha sido proporcionada por el cargo"',
			'officeInfo.instructions': 'Instrucciones',
			'officeInfo.voteFor': 'Puedes elegir',
			'officeInfo.voteForValue': 'Hasta {{count}}',
			'candidateInfo.name': 'Nombre',
			'candidateInfo.details': 'Detalles',
			'reviewSubmitTitle': 'Revisar y enviar',
			ballotUnavailable: 'La boleta de esta elección aún no está disponible.',
			unsupportedQuestions_one: '{{count}} pregunta de esta boleta aún no se puede responder en esta aplicación.',
			unsupportedQuestions_other: '{{count}} preguntas de esta boleta aún no se pueden responder en esta aplicación.',
			// Vote receipt (saved on this phone, not sent).
			'receipt.title': 'Voto guardado',
			'receipt.loading': 'Cargando tu voto guardado…',
			'receipt.status': 'Tu voto está guardado en este teléfono. Todavía no se ha enviado a la elección.',
			'receipt.statusSent': 'Tu voto se envió a la elección. Una copia sigue guardada en este teléfono.',
			'receipt.loss': 'Tu voto existe solo en este teléfono. Si borras los datos de esta aplicación o la reinstalas, se elimina.',
			'receipt.stale': 'La elección cambió después de que votaste. Vota de nuevo.',
			'receipt.revisionUnknown': 'No pudimos comprobar si la elección cambió desde que votaste.',
			'receipt.none': 'No hay ningún voto guardado en este teléfono para esta elección.',
			'receipt.unreadable': 'Tu voto guardado no se puede leer en este teléfono.',
			'receipt.revealCta': 'Mostrar mis opciones y códigos de voto',
			// Biometric copy: base key = iOS (Face ID), '<key>.android' = Android (fingerprint); screens pick by Platform.OS (D-101).
			'receipt.revealHint': 'Se te pedirá Face ID.',
			'receipt.revealHint.android': 'Se te pedirá tu huella digital.',
			'receipt.revealCanceled': 'Tus opciones siguen ocultas.',
			'receipt.revealBiometricUnavailable': 'Face ID no se puede comprobar ahora. Asegúrate de que Face ID esté configurado en este iPhone y vuelve a intentarlo.',
			'receipt.revealBiometricUnavailable.android': 'No podemos comprobar tu huella digital ahora. Asegúrate de tener una huella configurada en este teléfono e inténtalo de nuevo.',
			'receipt.revealFailed': 'No pudimos abrir tu voto guardado. Inténtalo de nuevo.',
			'receipt.choicesHeading': 'Tus opciones',
			'receipt.leftBlank': 'En blanco',
			'receipt.nonceLabel': 'Tu código de voto',
			'receipt.copyCta': 'Copiar código',
			'receipt.copyWarning': 'Cualquier persona con este código puede saber cómo votaste.',
			'receipt.copied': 'Copiado',
			'receipt.copyFailed': 'Copiar no está disponible en este teléfono.',
			'receipt.doneCta': 'Listo',
			'receipt.prompt.title': 'Mostrar tu voto guardado',
			'receipt.prompt.subtitle': 'Usa Face ID para ver tus opciones y códigos de voto',
			'receipt.prompt.subtitle.android': 'Usa tu huella digital para ver tus opciones y códigos de voto',
			'receipt.prompt.negativeButton': 'Cancelar',
			// Envío de un voto guardado a la elección (grupos de votos).
			'send.heading': 'Enviar tu voto',
			'send.explain': 'Tu voto se envía junto con los votos de al menos otras 2 personas, para que nadie sepa cuál es el tuyo. Primero se cifra en este teléfono.',
			'send.cta': 'Enviar mi voto',
			'send.retryCta': 'Intentar de nuevo',
			'send.hint': 'Se te pedirá Face ID para abrir tu voto guardado, y otra vez para confirmar cada grupo en el que se envía.',
			'send.hint.android': 'Se te pedirá tu huella digital para abrir tu voto guardado y otra vez para confirmar cada grupo en el que se envía.',
			// Ver el bloque en.
			'send.waiting_one':
				'Guardado en este teléfono, aún no enviado. Se envía junto con otros votos cuando {{count}} votante más esté enviando al mismo tiempo ({{size}} de {{min}} hasta ahora). Mantén esta pantalla abierta. Si la votación cierra antes, tu voto no se envía y no se contará.',
			'send.waiting_other':
				'Guardado en este teléfono, aún no enviado. Se envía junto con otros votos cuando {{count}} votantes más estén enviando al mismo tiempo ({{size}} de {{min}} hasta ahora). Mantén esta pantalla abierta. Si la votación cierra antes, tu voto no se envía y no se contará.',
			'send.waitingFull': 'Guardado en este teléfono. Ya hay suficientes votantes enviando, así que se envía en breve. Mantén esta pantalla abierta.',
			'send.joined': 'Te uniste a un grupo de votantes. Esperando a que se complete…',
			'send.confirming': 'Confirma con Face ID para enviar.',
			'send.confirming.android': 'Confirma con tu huella digital para enviar.',
			'send.sent': 'Enviado a la elección.',
			'send.allSent': 'Tu voto se envió a la elección.',
			'send.notSentClosed': 'No enviado: la votación cerró antes de que hubiera suficientes votantes, así que este voto no se contó. Sigue guardado en este teléfono.',
			'send.notSent': 'Aún no enviado. Tu voto sigue guardado en este teléfono; inténtalo más tarde.',
			'send.noNetwork': 'Este teléfono aún no está conectado a una red electoral. Primero únete a la red de tu elección.',
			'send.noRendezvous': 'Este teléfono no sabe cómo llegar a la red de tu elección. Vuelve a unirte desde Ajustes.',
			'send.votingClosed': 'La votación cerró. Tu voto no se envió.',
			'send.keyMissing': 'La elección aún no puede recibir votos. Inténtalo más tarde.',
			'send.windowUnreadable': 'No pudimos leer cuándo cierra la votación. Inténtalo más tarde.',
			'send.canceled': 'Se canceló el envío. Tu voto sigue guardado.',
			'send.biometricUnavailable': 'Face ID no se puede comprobar ahora. Asegúrate de que Face ID esté configurado en este iPhone y vuelve a intentarlo.',
			'send.biometricUnavailable.android': 'No se puede comprobar tu huella digital ahora. Asegúrate de tener una huella configurada en este teléfono e inténtalo de nuevo.',
			'send.failed': 'No pudimos enviar tu voto. Sigue guardado en este teléfono; inténtalo de nuevo.',
			'send.ballotLabel': 'Boleta {{index}}',
			'send.consentPrompt.title': 'Enviar tu voto',
			'send.consentPrompt.subtitle': 'Confirma que envías tu voto en este grupo',
			'send.consentPrompt.negativeButton': 'Cancelar',
			'send.recordPrompt.title': 'Abrir tu voto guardado',
			'send.recordPrompt.subtitle': 'Usa Face ID para enviar tu voto guardado',
			'send.recordPrompt.subtitle.android': 'Usa tu huella digital para enviar tu voto guardado',
			'send.recordPrompt.negativeButton': 'Cancelar',
			// Review & Submit: local vote saving (saved on this phone, not sent).
			'submit.signPrompt.title': "Confirma tu voto",
			'submit.signPrompt.subtitle': "Firma tu voto con la clave de tu dispositivo",
			'submit.signPrompt.negativeButton': "Cancelar",
			'submit.recordPrompt.title': "Guarda tu voto",
			// Biometric copy: base key = iOS (Face ID), '<key>.android' = Android; screens pick by Platform.OS (D-101).
			'submit.recordPrompt.subtitle': "Usa Face ID para proteger tu voto guardado",
			'submit.recordPrompt.subtitle.android': "Usa tu huella digital para proteger tu voto guardado",
			'submit.recordPrompt.negativeButton': "Cancelar",
			'submit.checking': "Comprobando si puedes votar…",
			'submit.saving': "Guardando tu voto…",
			'submit.localNote': "Tu voto se guardará solo en este teléfono. Todavía no se enviará a la elección.",
			'submit.blankHeading': "Dejaste estas preguntas en blanco:",
			'submit.blankRequiredTag': "Obligatoria",
			'submit.allBlank': "Todas las preguntas están en blanco. Tu voto se guardará sin opciones.",
			'submit.staleReplace': "La elección cambió después de que votaste. Vota de nuevo. Tu nuevo voto reemplaza al que guardaste antes.",
			'submit.reason.electionUnavailable': "No se puede leer esta elección en este teléfono ahora, así que tu voto no se puede guardar.",
			'submit.reason.windowClosed': "La votación no está abierta para esta elección en este momento.",
			'submit.reason.ballotUnconfirmed': "La autoridad electoral aún no ha confirmado esta boleta, así que todavía no se puede votar.",
			'submit.reason.noBallots': "Esta elección aún no tiene una boleta para votar.",
			'submit.reason.unsupportedQuestion': "Esta boleta tiene una pregunta que esta aplicación aún no puede mostrar, así que no se puede votar aquí.",
			'submit.reason.dependentQuestion': "Esta boleta tiene una pregunta que depende de otra respuesta, algo que esta aplicación aún no puede manejar, así que no se puede votar aquí.",
			'submit.reason.selectionInvalid': "Algunas de tus opciones no coinciden con esta boleta. Regresa y revisa tus respuestas.",
			'submit.reason.requiredUnanswered': "Responde todas las preguntas obligatorias antes de enviar tu voto.",
			'submit.reason.belowMinimum': "Algunas preguntas necesitan más opciones. Regresa y elige al menos el mínimo indicado.",
			'submit.reason.deviceCheckFailed': "No pudimos comprobar la clave de voto de este teléfono. Inténtalo de nuevo.",
			'submit.reason.notRegistered': "Este teléfono no está registrado para votar en esta elección, o su clave de voto cambió. Registra este teléfono de nuevo.",
			'submit.reason.registrationAmbiguous': "Este teléfono está vinculado a más de un registro para esta elección, así que no puede saber cuál debe votar.",
			'submit.reason.unreadableKey': "La clave de voto de este teléfono no se puede leer, así que tu voto no se puede firmar.",
			'submit.reason.alreadySaved': "Ya hay un voto guardado en este teléfono para esta elección.",
			'submit.failure.canceled': "Tu voto no se guardó. Se canceló la comprobación de Face ID.",
			'submit.failure.canceled.android': "Tu voto no se guardó. Se canceló la comprobación de huella digital.",
			'submit.failure.biometricUnavailable': "Tu voto no se guardó. Face ID no se puede comprobar ahora. Asegúrate de que Face ID esté configurado en este iPhone y vuelve a intentarlo.",
			'submit.failure.biometricUnavailable.android': "Tu voto no se guardó. No podemos comprobar tu huella digital ahora. Asegúrate de tener una huella configurada en este teléfono e inténtalo de nuevo.",
			'submit.failure.signFailed': "Tu voto no se guardó. No se pudo firmar en este teléfono. Inténtalo de nuevo.",
			'submit.failure.signatureInvalid': "Tu voto no se guardó. La clave de voto de este teléfono no coincidió con su registro. Registra este teléfono de nuevo.",
			'submit.failure.buildFailed': "Tu voto no se guardó. No se pudo preparar. Inténtalo de nuevo.",
			'submit.failure.keyInvalidated': "Tu voto no se guardó. Cambió la configuración de Face ID en este iPhone, así que el voto no se pudo proteger.",
			'submit.failure.keyInvalidated.android': "Tu voto no se guardó. La configuración de huellas de este teléfono cambió, así que el voto no se pudo proteger.",
			'submit.failure.sealFailed': "Tu voto no se guardó. No se pudo proteger en este teléfono. Inténtalo de nuevo.",
			'submit.failure.storeFailed': "Tu voto no se guardó. Este teléfono no pudo almacenarlo. Inténtalo de nuevo.",
			'submit.failure.storeUnreadable': "Tu voto no se guardó. Un voto que ya está en este teléfono no se puede leer, así que no se puede reemplazar.",
			'submit.failure.unexpected': "Tu voto no se guardó. Algo salió mal. Inténtalo de nuevo.",
			// Saved-vote status on Home and Timeline (saved on this phone, not sent).
			'savedVote.status': 'Voto guardado — no enviado',
			'savedVote.viewCta': 'Ver voto guardado',
		},
		registration: {
			headerTitle: 'Registro',
			'info.statusHeading': 'Tu registro',
			'info.network': 'Red',
			'info.election': 'Elección',
			'info.deadline': 'El registro cierra',
			'info.deadlinePassed': 'El registro ha cerrado',
			'info.noElection': 'No hay ninguna elección abierta para registro en esta red.',
			'info.howHeading': 'Cómo funciona el registro',
			'info.step1': 'Se verifica tu dispositivo para confirmar que es auténtico y seguro.',
			'info.step2': 'Ingresas los datos personales que solicita la autoridad electoral.',
			'info.step3': 'Confirmas la solicitud con el desbloqueo de tu dispositivo (rostro, huella o código).',
			'info.step4': 'La autoridad electoral revisa tu solicitud. Una vez aprobada quedas registrado y recibes un código de registro.',
			deviceAttestationTitle: 'Verificando Tu Dispositivo',
			confirmationTitle: 'Todo Listo',
			'notRegistered.heading': 'No estás registrado',
			'notRegistered.body':
				'Para participar en la {{network}} necesitarás registrarte',
			'notRegistered.cta': 'Regístrate ahora',
			'registered.heading': 'Estás registrado para votar',
			'registered.body': 'Te has registrado exitosamente en la {{network}}',
			'registered.identityLine': '{{fullName}}: {{party}} {{dob}}',
			'registered.validThrough': 'Válido hasta {{validThrough}}',
			'registered.updatePrompt':
				'¿Has hecho cambios recientes en tu información personal?',
			'registered.updateCta': 'Actualizar registro',
			'deviceAttestation.heading': 'Verificando tu dispositivo...',
			'deviceAttestation.caption': 'Confirmando que tu dispositivo es seguro',
			'deviceAttestation.terminalHeading': 'Este dispositivo no se puede usar para votar',
			'deviceAttestation.terminalBody':
				'Este dispositivo no cuenta con el hardware seguro necesario para proteger un voto, por lo que no se puede usar para registrarte.',
			'form.sectionTitle': 'Regístrate en la {{network}}',
			'form.firstName': 'Nombre',
			'form.lastName': 'Apellido',
			'form.dob': 'Fecha de Nacimiento',
			'form.email': 'Correo Electrónico',
			'form.phone': 'Número de Teléfono',
			'form.dobPlaceholder': 'MM/DD/AAAA',
			'form.continueCta': 'Continuar',
			'form.backCta': 'Atrás',
			'form.submitCta': 'Enviar',
			'form.errors.required': 'Este campo es obligatorio',
			'form.errors.email': 'Introduce un correo electrónico válido',
			'form.errors.phone': 'Introduce un número de teléfono válido',
			'form.errors.dob': 'Introduce tu fecha de nacimiento como MM/DD/AAAA',
			'form.errors.party': 'Selecciona tu partido',
			'form.stepLabel': 'Paso {{step}} de 3',
			'form.addressLine1': 'Dirección línea 1',
			'form.addressLine2': 'Dirección línea 2 (opcional)',
			'form.addressLine3': 'Dirección línea 3 (opcional)',
			'form.selectParty': 'Selecciona Tu Partido',
			'form.district': 'Distrito',
			'form.optionalField': '{{name}} (opcional)',
			'form.noElectionTitle': 'Primero únete a la elección',
			'form.noElectionBody':
				'Este teléfono aún no se ha unido a una elección, así que no hay preguntas de registro que responder. Únete con el código de la oficina electoral y vuelve a intentarlo.',
			'form.questionsFailedTitle': 'No se pudieron cargar las preguntas de registro',
			'form.questionsFailedBody':
				'No se pudieron leer de la red las preguntas de registro de la elección. Revisa tu conexión y vuelve a intentarlo.',
			'form.questionsRetry': 'Intentar de nuevo',
			'form.party.democratic': 'Partido Demócrata',
			'form.party.republican': 'Partido Republicano',
			'form.party.independent': 'Independiente',
			'form.party.other': 'Otro',
			'form.confirmInstruction': 'Verifica que toda la información sea correcta',
			'form.review.fullName': 'Nombre Completo',
			'form.review.dob': 'Fecha de Nacimiento',
			'form.review.email': 'Correo Electrónico',
			'form.review.phone': 'Número de Teléfono',
			'form.review.party': 'Partido Registrado',
			'form.review.district': 'Distrito',
			'form.review.address': 'Dirección',
			'confirmation.heading': '¡Todo listo!',
			'confirmation.body': 'Confirma tu registro con Face ID',
			'confirmation.cta': 'Confirmar con Face ID',
			'confirmation.caption': 'Mira tu dispositivo para confirmar',
			'confirmation.body.android': 'Confirma tu registro con tu huella o desbloqueo facial',
			'confirmation.cta.android': 'Confirmar con biometría',
			'confirmation.caption.android': 'Sigue las indicaciones de tu dispositivo para confirmar',
			// Biometric copy: base key = iOS (Face ID), '<key>.android' = Android; screens pick by Platform.OS (D-101).
			'confirmation.error.biometricNotEnrolled': "Configura Face ID para continuar",
			'confirmation.error.biometricNotEnrolled.android': 'Configura el desbloqueo por huella o rostro para continuar',
			'confirmation.error.setupCta': 'Configurar desbloqueo del dispositivo',
			'confirmation.error.transient': 'Algo salió mal al verificar tu dispositivo. Inténtalo de nuevo.',
			'confirmation.error.terminal': 'Este dispositivo no se puede usar para votar',
			'confirmation.error.intakeUnavailable': 'No pudimos enviar tu registro a la autoridad en este momento. Inténtalo más tarde.',
			'confirmation.error.noElection': 'Todavía no hay una elección para registrarte en este teléfono.',
			'confirmation.retryCta': 'Intentar de nuevo',
			'confirmation.submitting': 'Confirmando tu registro…',
			'confirmation.pending': 'Tu registro se envió. Esta pantalla se actualiza cuando la oficina electoral apruebe tu dispositivo.',
			'confirmation.registered': 'Tu dispositivo está registrado. Puedes votar en esta elección.',
			'confirmation.rejected': 'La oficina electoral no aprobó este registro.',
			'confirmation.update.heading': 'Actualiza tu registro',
			'confirmation.update.body': 'Confirma tus nuevos datos con Face ID. Tu registro y la clave de votación de este teléfono no cambian.',
			'confirmation.update.body.android':
				'Confirma tus nuevos datos con tu huella digital o desbloqueo facial. Tu registro y la clave de votación de este teléfono no cambian.',
			'confirmation.update.updated': 'Se actualizaron los datos de tu registro.',
			'confirmation.update.rejected': 'La oficina electoral no aprobó estos cambios. Tu registro sigue como estaba.',
			'confirmation.update.notRegistered': 'Este teléfono no está registrado aquí, así que no hay datos que actualizar.',
			'confirmation.doneCta': 'Listo',
			'confirmation.pendingBackCta': 'Volver al registro',
			'confirmation.pendingCheckLater': 'Seguimos esperando a la oficina electoral. Vuelve a abrir esta pantalla más tarde para comprobarlo.',
			// Ver el bloque en.
			'confirmation.waiting': 'Mantén VoteTorrent abierto o vuelve a abrirlo más tarde para continuar.',
			'confirmation.waiting.android': 'Puedes salir de la aplicación. Te avisaremos cuando la oficina electoral lo apruebe.',
			'confirmation.waitingCancel': 'Dejar de esperar',
			'confirmation.notShared':
				'Por ahora tu solicitud solo está guardada en este teléfono. La oficina electoral no puede verla hasta que llegue a la red electoral, así que mantén la aplicación abierta y conectada.',
			'confirmation.error.waitStopped': 'Dejaste de esperar, así que toca Intentar de nuevo cuando la oficina electoral haya aprobado tu registro.',
			// Ver el bloque en.
			'alreadyRegistered.heading': 'Este teléfono ya se registró',
			'alreadyRegistered.body':
				'Este teléfono ya se registró para esta elección a las {{time}}. Puede que la oficina electoral aún no se haya sincronizado; espera y actualiza.',
			'alreadyRegistered.refreshCta': 'Actualizar',
			'alreadyRegistered.refreshing': 'Comprobando…',
			'alreadyRegistered.notSyncedYet': 'Aún no aparece como registrado. Espera un minuto y vuelve a actualizar.',
			'alreadyRegistered.registerAgainCta': 'Registrarse de nuevo (reemplaza la clave de voto de este teléfono)',
			'alreadyRegistered.registerAgainNote':
				'Solo si la oficina electoral te lo pide. El registro que este teléfono ya tiene deja de funcionar.',
			formHeaderTitle: 'Registrarse',
			confirmHeaderTitle: 'Confirmar',
		},
		scan: {
			headerTitle: 'Escanear',
		},
		settings: {
			headerTitle: 'Ajustes',
			language: 'Idioma',
			// Endonyms in both locales (mobile-locale-picker convention).
			languageEnglish: 'English',
			languageSpanish: 'Español',
			joinNetworkRow: 'Unirse a una red',
		},
		// Spike 100 — see the `en.join` block's comment.
		join: {
			headerTitle: 'Unirse a una red',
			entryLink: 'Unirte a la red de tu autoridad electoral',
			intro: 'Escanea el código QR que te mostró tu autoridad electoral o pega el código de acceso. Conecta este teléfono a la red de votación de la autoridad.',
			codeLabel: 'Código de acceso',
			codePlaceholder: 'Pega el código de acceso',
			pasteButton: 'Pegar',
			invalidCode: 'Este no es un código de acceso válido. Comprueba que lo copiaste completo o pide uno nuevo a tu autoridad electoral.',
			newerCode: 'Este código de acceso necesita una versión más reciente de la aplicación. Actualiza la aplicación e inténtalo de nuevo.',
			previewNetwork: 'Red',
			previewFingerprint: 'Huella de la red',
			previewCheck: 'Antes de unirte, comprueba que esta huella coincide con la que publicó tu autoridad electoral.',
			joinButton: 'Unirse a la red',
			'step.admitting': 'Uniéndote a la red de la autoridad electoral…',
			'step.syncing': 'Descargando la red…',
			'step.verifying': 'Comprobando que la red coincide con el código…',
			'step.done': 'Unido',
			leaveAppAndroid: 'Puedes salir de la app mientras se une. Verás una notificación hasta que termine.',
			leaveAppIos: 'Mantén la app abierta hasta que se una. Si sales, el iPhone pausa la unión a los pocos segundos.',
			joinedTitle: 'Te uniste a {{name}}',
			doneButton: 'Listo',
			'error.invitationExpired': 'Este código de acceso ha caducado. Pide uno nuevo a tu autoridad electoral.',
			'error.notAdmitted':
				'La red de la autoridad electoral no aceptó este código. Puede que se haya agotado o retirado. Pide uno nuevo a tu autoridad electoral.',
			'error.noPeers': 'No pudimos conectar con la red de la autoridad electoral. Revisa tu conexión e inténtalo de nuevo.',
			'error.unreachable':
				'El teléfono de la oficina electoral no respondió a tiempo, así que este teléfono aún no se ha unido. Pide a la oficina electoral que mantenga su aplicación abierta y conectada, y vuelve a intentarlo.',
			'error.notSynced': 'La red está tardando demasiado en descargarse. Revisa tu conexión e inténtalo de nuevo.',
			'error.digestMismatch':
				'Esta red no coincide con el código de acceso, así que este teléfono no se unió. Pide un código nuevo a tu autoridad electoral.',
			'error.openFailed': 'No pudimos abrir la red en este teléfono. Inténtalo de nuevo.',
			'error.otherCadre':
				'Este teléfono ya pertenece a la red de otra autoridad electoral y, por ahora, solo puede estar en una a la vez. Para unirte a esta, hay que reinstalar la aplicación.',
			'error.generic': 'Algo salió mal al unirse. Inténtalo de nuevo.',
			// Ver el bloque en.
			scanButton: 'Escanear código QR',
			scanTitle: 'Escanea el código de acceso',
			scanInstruction: 'Apunta la cámara al código QR de tu autoridad electoral.',
			scanSlow: 'Sostén el teléfono firme y acércalo hasta que todo el código QR llene el marco, o pega el código.',
			scanStarting: 'Iniciando la cámara…',
			scanClose: 'Cerrar escáner',
			scanPasteInstead: 'Pegar el código',
			scannedNotice: 'Código escaneado. Revisa el nombre y la huella de la red que aparecen abajo y toca Unirse a la red.',
			scanNotJoinCode: 'Ese código QR no es un código de acceso de VoteTorrent, así que escanea el de tu autoridad electoral o pega el código.',
			scanNotJoinCodeShort: 'Este QR no es un código de acceso de VoteTorrent',
			cameraDenied: 'No se permitió el acceso a la cámara, así que este teléfono no puede escanear. Inténtalo de nuevo o pega el código de acceso.',
			cameraBlocked: 'El acceso a la cámara está desactivado para VoteTorrent. Actívalo en Ajustes o pega el código de acceso.',
			cameraNone: 'Este teléfono no tiene cámara para escanear. Pega el código de acceso.',
			cameraFailed: 'No se pudo iniciar la cámara. Cierra otras aplicaciones que usen la cámara e inténtalo de nuevo, o pega el código de acceso.',
			openSettings: 'Abrir Ajustes',
			// Elegir imagen, dentro del escáner y junto a un aviso de la cámara: leer el QR de una foto o captura.
			scanImageButton: 'Elegir imagen',
			scanImageLabel: 'Elegir una foto o captura de pantalla del código QR',
			scanImageCancelled: 'No se eligió ninguna imagen. Apunta la cámara al código QR o vuelve a elegir una imagen.',
			scanImageNoCode: 'No se encontró ningún código QR en esa imagen. Elige una foto más nítida donde se vea todo el código QR, o pega el código de acceso.',
			scanImageUnreadable: 'No se pudo leer esa imagen. Elige otra foto, o pega el código de acceso.',
			scanImageUnavailable: 'Elegir una imagen no está disponible en esta versión de la aplicación. Escanea el código QR o pega el código de acceso.',
			olderCode: 'Este código de acceso lo creó una versión anterior de VoteTorrent, así que pide uno nuevo a tu autoridad electoral.',
			notJoinCode: 'Este no es un código de acceso de VoteTorrent, así que pega el de tu autoridad electoral o escanea su código QR.',
			'error.invitationUsedUp': 'Este código de acceso ya no se puede usar, así que pide uno nuevo a la oficina electoral.',
		},
		// Phase 59 (D-13/D-21) — see the `en.timeline` block's comment.
		timeline: {
			'stage.registrationEnds.title': 'Fin del Registro',
			'stage.ballotsFinal.title': 'Boletas Finalizadas',
			'stage.votingPeriod.title': 'Período de Votación',
			'stage.accruingVotes.title': 'Acumulando Votos',
			'stage.hashingVotes.title': 'Verificando Votos',
			'stage.releasingKeys.title': 'Liberando Claves',
			'stage.tallyingStarts.title': 'Escrutinio',
			'stage.validation.title': 'Validación',
			'stage.certificationStarts.title': 'Certificación',
			'stage.closed.title': 'Elección Cerrada',
			'help.accessibilityLabel': 'Más información sobre {{stage}}',
			'subtitle.yesterday': 'Ayer',
			'subtitle.today': 'Hoy - {{weekday}}',
			'subtitle.futureWeekday': '{{weekday}}',
			'subtitle.pastDate': '{{date}}',
			'subtitle.futureDate': '{{date}}',
			'header.dateRange': '{{startDate}} - {{endDate}}',
			headerTitle: 'Cronograma',
			'rail.now': 'Ahora',
			// Spanish word order leads with the bold run — see the `en.timeline` block's comment
			// for the sentinel-split mechanism.
			'registration.isRegistered': '{{bold}} en la {{network}}',
			'registration.isRegisteredBold': 'Estás registrado',
			'registration.pending': 'Tu registro en la {{network}} está esperando una decisión.',
			'registration.notRegistered': 'No estás registrado en la {{network}}.',
			'registration.unknown': 'No pudimos verificar tu estado de registro en este momento.',
			'registration.viewCta': 'Ver registro',
			'registration.editCta': 'Editar registro',
			'voting.previewBallotCta': 'Vista previa de la boleta',
			'voting.voteNowCta': 'Votar ahora',
			'voting.viewSubmissionCta': 'Ver voto guardado',
			'row.detailsCta': 'Ver detalles',
			'keyholders.viewCta': 'Ver Custodios de Claves',
			'keyholders.screenTitle': 'Custodios de Claves',
			'keyholders.releasedCount': '{{released}} de {{total}} claves liberadas',
			'keyholders.emptyHeading': 'Aún no hay custodios',
			'keyholders.emptyBody': 'Esta elección aún no tiene custodios asignados.',
			'results.viewCta': 'Ver resultados',
			'results.screenTitle': 'Resultados',
			'results.computing': 'Descifrando y contando los votos en este teléfono…',
			'results.loadFailed': 'No se pudieron leer los resultados en este teléfono. Inténtalo de nuevo en un momento.',
			'results.noElection': 'Aún no hay ninguna elección en este teléfono.',
			'results.lockedTitle': 'Los resultados están bloqueados',
			'results.lockedBody': 'Los votos siguen cifrados hasta que suficientes custodios liberen sus claves.',
			'results.releasedCount': '{{released}} de {{needed}} claves necesarias liberadas',
			'results.noKey': 'Los custodios aún no han terminado de crear la clave de la elección.',
			'results.unavailableTitle': 'No se pudieron calcular los resultados',
			'results.unavailable.keyMismatch': 'Las partes de la clave liberadas no coinciden con la clave de esta elección, así que los votos no se pueden descifrar.',
			'results.unavailable.keyNotRebuilt': 'No se pudo reconstruir la clave de la elección con las partes de la clave que ha recibido este teléfono.',
			'results.unavailable.electionIncomplete': 'Este teléfono aún no tiene la versión actual de la elección. Espera un minuto y toca Actualizar.',
			'results.unavailable.voteDataFailed': 'Parte de los datos de votación de este teléfono no pasó sus comprobaciones, así que no se puede contar.',
			'results.unavailable.readFailed': 'Este teléfono no pudo leer los datos de la elección. Inténtalo de nuevo en un momento.',
			'results.unavailable.general': 'Los votos no se pueden contar en este teléfono ahora mismo.',
			'results.validVotes': 'Votos válidos: {{count}}',
			'results.notCountedVotes': 'Votos no contados: {{count}}',
			'results.disputed_one': '1 votante en disputa: envió dos votos diferentes. Solo se cuenta el primero registrado.',
			'results.disputed_other': '{{count}} votantes en disputa: cada uno envió dos votos diferentes. Solo se cuenta el primero registrado.',
			'results.optionCount': '{{count}} ({{percent}}%)',
			'results.blank': 'En blanco: {{count}}',
			'results.questionNotCounted': 'Este tipo de pregunta aún no se cuenta.',
			'results.noBallots': 'No se encontró ninguna boleta confirmada para esta elección.',
			'results.checkedNote': 'Contado en este teléfono con los bloques de votos que ha recibido hasta ahora. Toca Actualizar para volver a contar.',
			'results.noBlocksYet': 'Todavía no ha llegado ningún bloque de votos a este teléfono, así que no se cuenta nada. Espera un minuto y toca Actualizar.',
			'results.refreshCta': 'Actualizar',
			'results.notPublished': 'Un funcionario electoral aún no ha publicado el recuento definitivo.',
			'results.publishedMatches': 'Un funcionario electoral publicó el recuento definitivo el {{date}}. Coincide con el recuento de este teléfono.',
			'results.publishedDiffers': 'Un funcionario electoral publicó un recuento de {{published}} bloques de votos, y este teléfono contó {{local}}. Puede que este teléfono aún no tenga todos los bloques de votos.',
			'results.publishedInvalid': 'Se publicó un recuento, pero no superó su comprobación de firma o de coherencia. No confíes en él.',
			'indeterminate.heading': 'No podemos mostrar el cronograma de esta elección en este momento',
			'indeterminate.body':
				'No se pudo leer el cronograma de la elección o aún no es válido. Inténtalo de nuevo en un momento.',
			'indeterminate.retryCta': 'Intentar de nuevo',
			'dev.clockOffsetLabel': 'DEV: Ajuste de reloj',
			'dev.finalDayStop': 'último día',
		},
		// Phase 62 — see the `en.continuity` block's comment.
		continuity: {
			'code.heading': 'Tu Código de Registro',
			'code.body':
				'Guarda este código. Si alguna vez necesitas continuar tu registro en otro dispositivo, lo introducirás allí.',
			'code.copyButton': 'Copiar Código',
			'code.copiedConfirm': 'Copiado',
			'code.showAgainLink': 'Mostrar mi código de registro',
			'code.unavailable':
				'Tu código de registro no está disponible en este momento. Inténtalo de nuevo en un momento.',
			'code.checking': 'Comprobando tu registro…',
			'code.notAvailableOnDevice':
				'No hay un código de registro disponible en este dispositivo. Si cambias a otro dispositivo, confirmarás tu identidad allí.',
			'newDevice.screenTitle': 'Continuar en Este Dispositivo',
			'newDevice.codeFieldLabel': 'Código de Registro',
			'newDevice.codeFieldPlaceholder': 'Introduce tu código',
			'newDevice.submitButton': 'Continuar con el código',
			'newDevice.lostCodeLink': 'No tengo mi código',
			'newDevice.identityFallbackHeading': 'Confirma tu Identidad',
			'newDevice.identityFallbackBody':
				'Un funcionario comparará estos datos con tu registro existente. Esto puede tardar más que usar un código.',
			'newDevice.identityFallbackSubmitButton': 'Enviar para Revisión',
			'newDevice.pendingHeading': 'Esperando aprobación',
			'newDevice.pendingBody':
				'Un funcionario debe aprobar este cambio de dispositivo antes de que puedas continuar.',
			'newDevice.approvedHeading': 'Dispositivo aprobado',
			'newDevice.rejectedHeading': 'Solicitud no aprobada',
			'newDevice.rejectedBody':
				'Esta solicitud de cambio de dispositivo no fue aprobada. Contacta a tu autoridad electoral para obtener ayuda.',
			'newDevice.entryLink': '¿Ya te registraste en otro dispositivo?',
			'newDevice.codeRequired': 'Introduce tu código de registro para continuar.',
			'newDevice.submitError': 'No se pudo enviar tu solicitud. Revisa tu conexión e inténtalo de nuevo.',
			'newDevice.backToCodeLink': 'Usar mi código en su lugar',
			'newDevice.restartLink': 'Mi registro aún está pendiente',
			'newDevice.retryButton': 'Intentar de nuevo',
			'code.retryButton': 'Intentar de nuevo',
			'newDevice.checkBackLaterButton': 'Volver más tarde',
			'newDevice.checkBackLaterBody':
				'Tu solicitud sigue con la autoridad. Vuelve a esta pantalla para ver si fue aprobada.',
			'newDevice.backToRegistrationButton': 'Volver al registro',
			'deviceRetired.heading': 'Este dispositivo ha sido retirado',
			'deviceRetired.body':
				'Tu registro de votación se trasladó a otro dispositivo. Este dispositivo ya no se puede usar para votar.',
			'restart.heading': 'Iniciar un Nuevo Registro',
			'restart.body':
				'Tu registro anterior sigue pendiente y vinculado a tu otro dispositivo. Continuar aquí inicia un registro completamente nuevo desde cero en este dispositivo.',
			'restart.confirmButton': 'Iniciar Nuevo Registro',
		},
	},
};

const deviceLanguage = getLocales()[0]?.languageCode ?? 'en';

// Guard: a re-evaluation of this module (Fast Refresh) must not re-run init() and reset the
// language the user chose back to the device locale.
if (!i18n.isInitialized)
	i18n.use(initReactI18next).init({
	resources: resources,
	ns: Object.keys(resources.en),
	defaultNS: 'common',
	lng: deviceLanguage,
	fallbackLng: 'en',
	// Phase 40 (D-12 lockstep / D-14 parity coverage) — `home.*` keys are authored as FLAT
	// dotted-string property names (e.g. 'states.open.summary'), not nested objects. With the
	// i18next default '.' keySeparator, a flat key like 'states.open.summary' would be
	// misinterpreted as a nested path ({ states: { open: { summary } } }) and fail to resolve at
	// runtime. Existing single-segment keys (headerTitle, tabVote, etc.) are unaffected.
	keySeparator: false,
	interpolation: {
		escapeValue: false,
	},
});

export {resources};
export default i18n;
